import {
  buildAutomationContextKey,
  type AutomationEventContext,
} from "./whatsapp-automation-context";
import { buildDirectCheckoutUrl } from "./shopify-cart-permalink";

async function admin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as any;
}

function discountCode(rawData: any): string | null {
  const snake = rawData?.discount_codes?.[0];
  if (typeof snake === "string") return snake;
  if (snake?.code) return String(snake.code);
  const camel = rawData?.discountCodes?.[0];
  if (typeof camel === "string") return camel;
  if (camel?.code) return String(camel.code);
  return null;
}

function shippingTitle(rawData: any): string | null {
  return (
    rawData?.shipping_lines?.[0]?.title ||
    rawData?.shippingLine?.title ||
    rawData?.shippingLines?.edges?.[0]?.node?.title ||
    null
  );
}

export async function captureAutomationEventContext(
  customerId: string,
  options?: {
    orderId?: string;
    landingPageId?: string;
    /** Evento de carrinho abandonado: usa este checkout e não carrega nenhum pedido. */
    checkoutId?: string;
    /** Evento só do cliente (ex.: contato novo): não carrega pedido nem carrinho antigo. */
    customerOnly?: boolean;
  },
): Promise<{
  context: AutomationEventContext;
  contextKey: string;
}> {
  const db = await admin();
  const capturedAt = new Date().toISOString();

  const skipOrder = Boolean(options?.checkoutId || options?.customerOnly);
  let orderQuery = db
    .from("shopify_orders")
    .select("id, order_number, total_price, financial_status, fulfillment_status, raw_data, processed_at, created_at")
    .eq("customer_id", customerId);
  orderQuery = options?.orderId
    ? orderQuery.eq("id", options.orderId)
    : orderQuery.order("processed_at", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false });

  const landingPagePromise = options?.landingPageId
    ? db
        .from("landing_pages")
        .select("id, nome, slug, conteudo")
        .eq("id", options.landingPageId)
        .maybeSingle()
    : Promise.resolve({ data: null });

  const [{ data: orderRow }, { data: checkoutRow }, { data: settingsRow }, { data: landingPageRow }] = await Promise.all([
    skipOrder ? Promise.resolve({ data: null }) : orderQuery.limit(1).maybeSingle(),
    options?.customerOnly
      ? Promise.resolve({ data: null })
      : (() => {
          let q = db.from("shopify_abandoned_checkouts").select("id, checkout_url, total_price, created_at");
          q = options?.checkoutId ? q.eq("id", options.checkoutId) : q.eq("customer_id", customerId).order("created_at", { ascending: false }).limit(1);
          return q.maybeSingle();
        })(),
    db.from("store_settings").select("storefront_domain").order("created_at", { ascending: true }).limit(1).maybeSingle(),
    landingPagePromise,
  ]);

  let items: NonNullable<AutomationEventContext["items"]> = [];
  let fulfillment: NonNullable<AutomationEventContext["fulfillment"]> | null = null;
  let paymentUrl: string | null = null;
  if (orderRow?.id) {
    const [{ data: itemRows }, { data: fulfillmentRow }] = await Promise.all([
      db
        .from("shopify_order_items")
        .select("title, variant_title, variant_id, quantity")
        .eq("order_id", orderRow.id),
      db
        .from("shopify_fulfillments")
        .select("tracking_number, tracking_url, status, updated_at")
        .eq("order_id", orderRow.id)
        .order("updated_at", { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle(),
    ]);
    items = (itemRows ?? []).map((item: any) => ({
      title: String(item.title ?? "Produto"),
      variantTitle: item.variant_title ? String(item.variant_title) : null,
      quantity: Math.max(1, Number(item.quantity ?? 1)),
    }));
    paymentUrl = buildDirectCheckoutUrl(
      (settingsRow as { storefront_domain: string | null } | null)?.storefront_domain,
      (itemRows ?? []).map((item: any) => ({ variantId: item.variant_id, quantity: Number(item.quantity ?? 1) })),
    );
    if (fulfillmentRow) {
      fulfillment = {
        trackingNumber: fulfillmentRow.tracking_number ?? null,
        trackingUrl: fulfillmentRow.tracking_url ?? null,
        status: fulfillmentRow.status ?? null,
      };
    }
  }

  // Cupom de cashback do pedido — congelado junto com o restante do contexto.
  let cashback: AutomationEventContext["cashback"] = null;
  if (orderRow?.id) {
    try {
      const { loadCashbackForOrder } = await import("./cashback.server");
      cashback = await loadCashbackForOrder(String(orderRow.id));
    } catch (error) {
      console.error("Falha ao carregar cashback para o contexto da automação:", error);
    }
  }

  const rawData = orderRow?.raw_data ?? null;
  const context: AutomationEventContext = {
    capturedAt,
    order: orderRow
      ? {
          id: String(orderRow.id),
          orderNumber: String(orderRow.order_number ?? orderRow.id),
          totalPrice: Number(orderRow.total_price ?? 0),
          financialStatus: orderRow.financial_status ?? null,
          fulfillmentStatus: orderRow.fulfillment_status ?? null,
          discountCode: discountCode(rawData),
          shippingTitle: shippingTitle(rawData),
          paymentUrl,
        }
      : null,
    items,
    fulfillment,
    checkout: checkoutRow
      ? {
          id: String(checkoutRow.id),
          checkoutUrl: checkoutRow.checkout_url ?? null,
          totalPrice: checkoutRow.total_price == null ? null : Number(checkoutRow.total_price),
          createdAt: checkoutRow.created_at ?? null,
        }
      : null,
    cashback,
    landingPage: landingPageRow
      ? {
          id: String(landingPageRow.id),
          name: String(landingPageRow.nome ?? "Landing page"),
          slug: String(landingPageRow.slug ?? ""),
          groupId:
            (landingPageRow.conteudo as any)?.integracoes?.whatsappGroupId
              ? String((landingPageRow.conteudo as any).integracoes.whatsappGroupId)
              : null,
          groupLink:
            (landingPageRow.conteudo as any)?.hero?.ctaUrl
              ? String((landingPageRow.conteudo as any).hero.ctaUrl)
              : null,
        }
      : null,
  };

  return { context, contextKey: buildAutomationContextKey(context, customerId) };
}

export async function loadAutomationContextsForCampaign(
  campaignId: string,
): Promise<Map<string, AutomationEventContext>> {
  const db = await admin();
  // A campanha de uma etapa é reaproveitada para sempre, então ela acumula milhares de execuções.
  // Só interessam as que estão sendo enfileiradas agora ("waiting_send", marcadas logo antes do
  // enfileiramento). Ler todas trazia só as primeiras 1.000 e, para quem tem dois pedidos/carrinhos,
  // podia pegar o evento antigo: a mensagem do evento novo não entrava na fila.
  // Em ordem de atualização, a execução mais recente de cada cliente fica por último e prevalece.
  const waiting = await db
    .from("whatsapp_automation_runs")
    .select("customer_id, event_context")
    .eq("campaign_id", campaignId)
    .eq("status", "waiting_send")
    .order("updated_at", { ascending: true });
  if (waiting.error) throw new Error(`Erro ao carregar contexto congelado da automação: ${waiting.error.message}`);
  let data = waiting.data;
  if (!data?.length) {
    const all = await db.from("whatsapp_automation_runs").select("customer_id, event_context").eq("campaign_id", campaignId);
    if (all.error) throw new Error(`Erro ao carregar contexto congelado da automação: ${all.error.message}`);
    data = all.data;
  }

  const result = new Map<string, AutomationEventContext>();
  for (const row of data ?? []) {
    if (!row.customer_id || !row.event_context || typeof row.event_context !== "object") continue;
    result.set(String(row.customer_id), row.event_context as AutomationEventContext);
  }
  return result;
}
