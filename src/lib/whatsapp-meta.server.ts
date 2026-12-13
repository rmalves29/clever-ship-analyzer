import { SESSION_TEXT_TEMPLATE, sessionImageUrl, sessionTextError } from "./whatsapp-session";
import { GOALS, type SegmentType } from "./crm-mock";
import { buildBodyParameters } from "./whatsapp-template-body-tokens";
import { findFirstTouchCampaign } from "./whatsapp-attribution";
import type { AutomationEventContext } from "./whatsapp-automation-context";
import { extractShopifyOrderPhones, normalizeShopifyPhone } from "./shopify-order-phone";
import { META_GRAPH_API_VERSION } from "./whatsapp-phone-registration";

const DAY_MS = 86_400_000;
const META_GRAPH_BASE = `https://graph.facebook.com/${META_GRAPH_API_VERSION}`;

export function normalizeCouponCode(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

export function extractOrderDiscountCodes(rawData: unknown): string[] {
  const raw = rawData as any;
  const candidates = Array.isArray(raw?.discountCodes)
    ? raw.discountCodes
    : Array.isArray(raw?.discount_codes)
      ? raw.discount_codes
      : [];
  return Array.from(
    new Set(
      candidates
        .map((entry: unknown) => normalizeCouponCode(typeof entry === "string" ? entry : (entry as any)?.code))
        .filter(Boolean),
    ),
  );
}

export type MessageType = "marketing" | "utility";

export type WhatsappSettings = {
  accessToken: string | null;
  phoneNumberId: string | null;
  templateName: string | null;
  templateLanguage: string;
  wabaId: string | null;
  verifyToken: string | null;
  costMarketing: number | null;
  costUtility: number | null;
  appId: string | null;
  appSecret: string | null;
  configId: string | null;
};

async function admin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

/**
 * Valida a assinatura `X-Hub-Signature-256` que a Meta envia no webhook do WhatsApp,
 * calculada com HMAC-SHA256 sobre o CORPO CRU usando o App Secret. Comparação em
 * tempo constante.
 *
 * Retorna:
 *  - `{ configured: false }` quando o App Secret ainda não está configurado
 *    (comportamento público atual é preservado, com aviso no log);
 *  - `{ configured: true, valid }` quando dá pra validar de fato.
 */
export async function verifyWhatsappWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
): Promise<{ configured: boolean; valid: boolean }> {
  const { appSecret } = await loadSettings();
  if (!appSecret) return { configured: false, valid: false };
  if (!signatureHeader?.startsWith("sha256=")) return { configured: true, valid: false };

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const computed = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const provided = signatureHeader.slice("sha256=".length).trim().toLowerCase();
  if (computed.length !== provided.length) return { configured: true, valid: false };
  let diff = 0;
  for (let i = 0; i < computed.length; i++) diff |= computed.charCodeAt(i) ^ provided.charCodeAt(i);
  return { configured: true, valid: diff === 0 };
}

export async function loadSettings(): Promise<WhatsappSettings & { id: string | null }> {
  const supabaseAdmin = await admin();
  const { data } = await supabaseAdmin
    .from("store_settings")
    .select(
      "id, whatsapp_meta_access_token, whatsapp_meta_phone_number_id, whatsapp_meta_template_name, whatsapp_meta_template_language, whatsapp_meta_waba_id, whatsapp_meta_verify_token, whatsapp_cost_marketing, whatsapp_cost_utility, whatsapp_meta_app_id, whatsapp_meta_app_secret, whatsapp_meta_config_id",
    )
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  return {
    id: data?.id ?? null,
    accessToken: data?.whatsapp_meta_access_token ?? null,
    phoneNumberId: data?.whatsapp_meta_phone_number_id ?? null,
    templateName: data?.whatsapp_meta_template_name ?? null,
    templateLanguage: data?.whatsapp_meta_template_language ?? "pt_BR",
    wabaId: data?.whatsapp_meta_waba_id ?? null,
    verifyToken: data?.whatsapp_meta_verify_token ?? null,
    costMarketing: data?.whatsapp_cost_marketing ?? null,
    costUtility: data?.whatsapp_cost_utility ?? null,
    appId: data?.whatsapp_meta_app_id ?? null,
    appSecret: data?.whatsapp_meta_app_secret ?? null,
    configId: data?.whatsapp_meta_config_id ?? null,
  };
}

/** Troca o "code" do Embedded Signup por um token de acesso e salva tudo automaticamente. */
export async function exchangeEmbeddedSignupCode(params: { code: string; phoneNumberId: string; wabaId: string }) {
  const settings = await loadSettings();
  if (!settings.appId || !settings.appSecret) {
    return { success: false as const, error: "Configure o App ID e o App Secret da Meta em Configurações primeiro." };
  }
  if (!settings.id) {
    return { success: false as const, error: "Configure primeiro a conexão com o Shopify em Configurações." };
  }

  const tokenUrl = new URL(`${META_GRAPH_BASE}/oauth/access_token`);
  tokenUrl.searchParams.set("client_id", settings.appId);
  tokenUrl.searchParams.set("client_secret", settings.appSecret);
  tokenUrl.searchParams.set("code", params.code);

  const res = await fetch(tokenUrl.toString());
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json?.access_token) {
    return { success: false as const, error: json?.error?.message ?? "Falha ao trocar o código pelo token de acesso." };
  }

  const accessToken = json.access_token as string;

  // Inscreve o app pra receber os webhooks dessa WABA (status de entrega/leitura).
  try {
    await fetch(`${META_GRAPH_BASE}/${params.wabaId}/subscribed_apps`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch {
    // Não crítico — o usuário ainda pode reenviar/re-inscrever depois.
  }

  const supabaseAdmin = await admin();
  const { error } = await supabaseAdmin
    .from("store_settings")
    .update({
      whatsapp_meta_access_token: accessToken,
      whatsapp_meta_phone_number_id: params.phoneNumberId,
      whatsapp_meta_waba_id: params.wabaId,
      updated_at: new Date().toISOString(),
    } as never)
    .eq("id", settings.id);

  if (error) return { success: false as const, error: error.message };
  return { success: true as const };
}

/** Converte telefone para E.164, garantindo DDI 55 para números BR se necessário. */
export function toE164(raw: string | null | undefined): string | null {
  return normalizeShopifyPhone(raw);
}

/** IDs de clientes que batem com o segmento — calculado sobre o histórico completo, não o período do dashboard. */
export async function getSegmentCustomerIds(segmentType: SegmentType | string, segmentId?: string): Promise<string[]> {
  const supabaseAdmin = await admin();

  // Prioridade para o segmentId se fornecido, ou se segmentType parecer um UUID
  const isUuid = (val: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
  const finalSegmentType = segmentId || segmentType;
  const isCustomSegment = isUuid(finalSegmentType);

  // NOVO: Segmento de Carrinho Abandonado (Individual)
  if (finalSegmentType === "carrinho" || finalSegmentType === "abandoned_cart") {
    const { data: abandonedCheckouts } = await supabaseAdmin
      .from("shopify_abandoned_checkouts")
      .select("customer_id");
    
    const ids = new Set<string>();
    abandonedCheckouts?.forEach(ac => {
      if (ac.customer_id) ids.add(ac.customer_id);
    });
    return Array.from(ids);
  }

  if (finalSegmentType === "envio_atrasado") {
    const cutoff = new Date(Date.now() - 30 * DAY_MS).toISOString();
    const { data: fulfillments } = await supabaseAdmin
      .from("shopify_fulfillments")
      .select("updated_at, shopify_orders!inner(customer_id, processed_at)")
      .not("tracking_number", "is", null)
      .gte("updated_at", cutoff);

    const ids = new Set<string>();
    for (const f of fulfillments ?? []) {
      const order = f.shopify_orders as unknown as { customer_id: string | null; processed_at: string | null } | null;
      if (!order?.customer_id || !order?.processed_at || !f.updated_at) continue;
      const hours = (new Date(f.updated_at).getTime() - new Date(order.processed_at).getTime()) / 3_600_000;
      if (hours / 24 > GOALS.tempoMedioEnvio.regular) ids.add(order.customer_id);
    }
    return Array.from(ids);
  }

  const { data: orders } = await supabaseAdmin
    .from("shopify_orders")
    .select("customer_id, total_price, processed_at, created_at")
    .neq("financial_status", "VOIDED")
    .neq("financial_status", "REFUNDED");

  const byCustomer = new Map<string, { dates: number[]; total: number }>();
  for (const o of orders ?? []) {
    if (!o.customer_id) continue;
    const at = new Date(o.processed_at ?? o.created_at).getTime();
    const agg = byCustomer.get(o.customer_id) ?? { dates: [], total: 0 };
    agg.dates.push(at);
    agg.total += Number(o.total_price ?? 0);
    byCustomer.set(o.customer_id, agg);
  }

  const now = Date.now();
  const ids: string[] = [];
  for (const [customerId, agg] of byCustomer) {
    const count = agg.dates.length;
    const avgTicket = agg.total / count;
    
    let match = false;
    if (!isCustomSegment) {
      if (finalSegmentType === "ticket_alto") match = avgTicket > GOALS.ticketMedio.regular;
      else if (finalSegmentType === "sem_recompra") match = count === 1; 
      else if (finalSegmentType === "recorrencia") match = count > 1;
      else if (finalSegmentType === "recompra_30d") match = count >= 1;
      else if (finalSegmentType === "recompra_60d") match = count >= 1;
      else if (finalSegmentType === "envio_atrasado") match = true;

      if (match) ids.push(customerId);
    }
  }

  if (ids.length > 0 || !isCustomSegment) return ids;

  const { data: customSegment } = await supabaseAdmin
    .from("crm_segments")
    .select("id, regras")
    .eq("id", finalSegmentType)
    .maybeSingle();

  if (customSegment) {
    const { loadStaticListMemberIds } = await import("./crm-static-list-members.server");
    const staticMemberIds = await loadStaticListMemberIds(finalSegmentType);

    if (staticMemberIds.length) return staticMemberIds;

    const { data: allCustomers } = await supabaseAdmin
      .from("shopify_customers")
      .select("id, email, city, province, phone, tags, tags_custom");

    if (allCustomers && (customSegment.regras as any)?.groups) {
      const groups = (customSegment.regras as any).groups;
      const customerIdsWithOrders = new Set((orders ?? []).map((o) => o.customer_id).filter(Boolean));

      // Mapear regras para ids
      const filtered = allCustomers.filter(c => {
        return groups.some((g: any) => {
          if (!g.conditions?.length) return false;
          return g.conditions.every((cond: any) => {
            const field = cond.field;
            const operator = cond.operator;
            const value = cond.value;
            const target = String(value || "").toLowerCase();

            if (field === "tags_custom") {
              const tagsCustom = ((c as any).tags_custom ?? []) as string[];
              if (operator === "contains") return tagsCustom.includes(value);
              if (operator === "not_contains") return !tagsCustom.includes(value);
              if (operator === "eq") return tagsCustom.length === 1 && tagsCustom[0] === value;
              return false;
            }

            if (field === "customer_tag") {
              const tags = ((c as any).tags ?? []) as string[];
              if (operator === "contains") return tags.includes(value);
              if (operator === "not_contains") return !tags.includes(value);
              if (operator === "eq") return tags.length === 1 && tags[0] === value;
              return false;
            }

            if (field === "checkout_abandonado") {
              const tags = ((c as any).tags ?? []) as string[];
              const isMatch = tags.includes("Carrinho Abandonado") || tags.includes("Checkout") || tags.includes("CAR24");
              return value === "sim" ? (operator === "eq" ? isMatch : !isMatch) : true;
            }

            if (field === "data_pedido_hoje" || field === "data_pedido_24h" || field === "data_envio_hoje") {
              // Estes campos dependem de subqueries complexas. No filter client-side, 
              // vamos assumir falso para evitar processamento pesado aqui.
              return false;
            }


            if (field === "total_pedidos" || field === "recorrencia") {
              const numVal = Number(value);
              const orderCount = orders?.filter(o => o.customer_id === c.id).length || 0;

              if (field === "total_pedidos") {
                if (operator === "eq") return orderCount === numVal;
                if (operator === "gt") return orderCount > numVal;
                if (operator === "gte") return orderCount >= numVal;
                if (operator === "lt") return orderCount < numVal;
                if (operator === "lte") return orderCount <= numVal;
              }
              if (field === "recorrencia") {
                const isRecurring = orderCount > 1;
                return operator === "eq" ? isRecurring === (target === "true" || target === "1") : true;
              }
            }

            // "perfil" não é uma coluna de shopify_customers — replica a mesma lógica usada em
            // crm-segmentation.functions.ts (editor de segmentos) pros valores conhecidos, senão
            // esse filtro sempre bate vazio (c["perfil"] é sempre undefined).
            if (field === "perfil") {
              const hasOrders = customerIdsWithOrders.has(c.id);
              const tags = ((c as any).tags ?? []) as string[];
              const hasExcludedTag = tags.includes("Carrinho Abandonado") || tags.includes("Checkout") || tags.includes("CAR24");

              if (value === "acesso_sem_compra" || value === "lead") {
                const isMatch = !hasOrders && !hasExcludedTag;
                return operator === "eq" ? isMatch : !isMatch;
              }
              if (value === "primeira_compra") {
                const orderCount = orders?.filter(o => o.customer_id === c.id).length || 0;
                const isMatch = orderCount === 1;
                return operator === "eq" ? isMatch : !isMatch;
              }
              if (value === "carrinho") {
                // Já coberto pelo branch dedicado "carrinho"/"abandoned_cart" acima; mantido aqui
                // só pra combinações de segmento que decidam checar via crm_segments mesmo assim.
                return operator === "eq" ? hasExcludedTag : !hasExcludedTag;
              }
              return false;
            }

            const val = String(c[field as keyof typeof c] || "").toLowerCase();
            if (operator === "eq") return val === target;
            if (operator === "neq") return val !== target;
            if (operator === "contains") return val.includes(target);
            if (operator === "starts_with") return val.startsWith(target);
            return false;
          });
        });
      });

      return filtered.map(c => c.id);
    }
  }

  return ids;
}

export async function getCustomersWithPhone(ids: string[]) {
  if (ids.length === 0) return [];
  const supabaseAdmin = await admin();
  // Listas grandes (milhares de ids) estouram o tamanho da querystring do PostgREST e voltavam
  // vazias silenciosamente — por isso a busca é feita em blocos.
  const CHUNK = 200;
  const rows: { id: string; phone: string; first_name: string | null }[] = [];
  for (let start = 0; start < ids.length; start += CHUNK) {
    const batch = ids.slice(start, start + CHUNK);
    const { data, error } = await supabaseAdmin
      .from("shopify_customers")
      .select("id, phone, first_name")
      .in("id", batch);
    if (error) throw new Error(`Erro ao carregar destinatários: ${error.message}`);
    rows.push(...((data ?? []) as typeof rows));
  }
  return rows.filter((c) => Boolean(c.phone));
}

export async function countSegmentRecipients(segmentType: SegmentType | string, segmentId?: string) {
  const ids = await getSegmentCustomerIds(segmentType, segmentId);
  const customers = await getCustomersWithPhone(ids);
  
  // Validar se o telefone convertido para E164 é válido para o WhatsApp
  const validos = customers.filter((c) => {
    const e164 = toE164(c.phone);
    return e164 && e164.length >= 12; // Mínimo +55 + DDD + 8 dígitos
  });
  
  return { 
    clientes: ids.length, 
    comTelefone: customers.length, 
    destinatarios: validos.length 
  };
}

/** Chamada crua à Meta. Uso restrito ao worker da fila (`whatsapp-queue.server.ts`).
 *  Não chame direto em fluxos de campanha — tudo passa pela queue. */
export async function sendTemplateMessage(params: {
  accessToken: string;
  phoneNumberId: string;
  to: string;
  templateName: string;
  templateLanguage: string;
  bodyParams: string[];
  bodyParamTokens?: string[];
  mediaId?: string;
  mediaUrl?: string;
}) {
  const components: any[] = [];

  if (params.bodyParams.length) {
    components.push({
      type: "body",
      parameters: buildBodyParameters(params.bodyParams, params.bodyParamTokens),
    });
  }

  // Validação disruptiva de mídia: só inclui header se tiver ID ou URL absoluta válida (não placeholder)
  // Ignora explicitamente strings que parecem ser placeholders ou caminhos relativos
  const isUrl = (s: string) => /^https?:\/\//i.test(s);
  const isPlaceholder = (s: string) => 
    !s || 
    s.includes("placeholder") || 
    s.includes("default") || 
    s.includes("undefined") ||
    s.length < 10 || 
    !s.includes(".");

  const hasValidMedia = Boolean(
    params.mediaId || 
    (params.mediaUrl && isUrl(params.mediaUrl) && !isPlaceholder(params.mediaUrl))
  );

  if (hasValidMedia) {
    const url = params.mediaUrl?.toLowerCase() || "";
    const isVideo = url.includes(".mp4") || url.includes("video");
    const mediaType = isVideo ? "video" : "image";

    components.push({
      type: "header",
      parameters: [
        {
          type: mediaType,
          [mediaType]: params.mediaId ? { id: params.mediaId } : { link: params.mediaUrl },
        },
      ],
    });
  }

  const res = await fetch(`${META_GRAPH_BASE}/${params.phoneNumberId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${params.accessToken}` },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: params.to,
      type: "template",
      template: {
        name: params.templateName,
        language: { code: params.templateLanguage },
        ...(components.length ? { components } : {}),
      },
    }),
  });

  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`[sendTemplateMessage] Falha na API da Meta (To: ${params.to}, Template: ${params.templateName}):`, { status: res.status, body: json });
    return { ok: false as const, error: json?.error?.error_user_msg || json?.error?.message || `Erro Meta: ${res.status}` };
  }
  const waMessageId: string | undefined = json?.messages?.[0]?.id;
  console.log("[sendTemplateMessage] Success", { waMessageId, to: params.to });
  return { ok: true as const, waMessageId };
}

/** Envia uma mensagem de teste (etapa de automação ainda sendo editada) pro número informado.
 *  Cria uma campanha real de 1 destinatário (origin "teste", filtrada da listagem de Campanhas
 *  em `listWaCampaigns`) no motor único (wa_campaigns/wa_campaign_recipients/wa_jobs) — reaproveita
 *  rate limit, retry e o espelhamento em Conversas, sem poluir a lista de campanhas de verdade.
 *  Antes disso, o teste gravava numa tabela legada (`whatsapp_message_queue`) que nenhum worker lê
 *  mais desde a migração pro motor wa_jobs: a chamada retornava sucesso mas a mensagem nunca saía.
 *  Se o telefone bater com um cliente real, resolve as variáveis com o pedido mais recente dele
 *  (igual a um envio de verdade); senão usa valores de fallback ("Cliente", "—", etc.). */
export async function sendAutomationTestMessage(input: {
  phone: string;
  templateName: string;
  templateLanguage: string;
  bodyParams: string[];
  bodyParamTokens?: string[] | undefined;
  messageType?: "marketing" | "utility" | undefined;
}): Promise<{ success: true } | { success: false; error: string }> {
  const supabaseAdmin = await admin();
  const phone = toE164(input.phone);
  if (!phone) return { success: false as const, error: "Telefone inválido." };
  if (!input.templateName.trim()) return { success: false as const, error: "Selecione um template aprovado antes de testar." };

  // .maybeSingle() falha (silenciosamente, já que só o `data` é usado) quando há mais de 1
  // cliente com o mesmo telefone — dado real que já vimos acontecer (cadastro duplicado). Pega o
  // mais recente em vez de deixar o teste cair no fallback genérico "Teste" sem pedido nenhum.
  const { data: customerRows } = await (supabaseAdmin.from("shopify_customers") as any)
    .select("id, first_name")
    .eq("phone", phone)
    .order("updated_at", { ascending: false })
    .limit(1);
  const customerRow = customerRows?.[0] ?? null;

  const { captureAutomationEventContext } = await import("./whatsapp-automation-context.server");
  const { resolveAutomationBodyParams } = await import("./whatsapp-automation-context");

  let context: AutomationEventContext = { capturedAt: new Date().toISOString() };
  let firstName = "Teste";
  let customerId: string | null = null;
  if (customerRow) {
    customerId = String((customerRow as any).id);
    firstName = (customerRow as any).first_name || "Cliente";
    const captured = await captureAutomationEventContext(customerId);
    context = captured.context;
  }

  const resolvedParams = resolveAutomationBodyParams(input.bodyParams, context, {
    firstName,
    checkoutUrl: context.checkout?.checkoutUrl ?? null,
  });

  const { CAMPAIGNS_TABLE, RECIPIENTS_TABLE, JOBS_TABLE, processWhatsappQueueBatch } = await import("./wa-campaigns.server");
  const now = new Date().toISOString();

  const { data: campaignRow, error: campaignError } = await (supabaseAdmin.from(CAMPAIGNS_TABLE) as any)
    .insert({
      name: `Teste — ${input.templateName}`,
      status: "enviando",
      origin: "teste",
      audience_kind: "teste",
      audience_label: "teste",
      template_name: input.templateName,
      template_language: input.templateLanguage,
      message_type: input.messageType ?? "utility",
      body_params: input.bodyParams,
      body_param_tokens: input.bodyParamTokens ?? null,
      total_recipients: 1,
    })
    .select("id")
    .single();
  if (campaignError) return { success: false as const, error: campaignError.message };
  const campaignId = campaignRow.id as string;

  const { data: recipientRow, error: recipientError } = await (supabaseAdmin.from(RECIPIENTS_TABLE) as any)
    .insert({
      campaign_id: campaignId,
      customer_id: customerId,
      name: firstName,
      phone,
      params: resolvedParams,
      status: "queued",
    })
    .select("id")
    .single();
  if (recipientError) return { success: false as const, error: recipientError.message };
  const recipientId = recipientRow.id as string;

  // Prioridade mais alta que qualquer campanha real (default 100, campanhas normais usam 5) pra
  // garantir que o worker pegue este job na mesma chamada, mesmo com a fila real cheia.
  const { error: jobError } = await (supabaseAdmin.from(JOBS_TABLE) as any).insert({
    campaign_id: campaignId,
    recipient_id: recipientId,
    status: "queued",
    priority: 0,
    scheduled_at: now,
    next_attempt_at: now,
  });
  if (jobError) return { success: false as const, error: jobError.message };

  const processed = await processWhatsappQueueBatch({ limit: 5 });
  if (!processed.success) return { success: false as const, error: `Mensagem enfileirada, mas o processamento imediato falhou: ${processed.error}` };

  // Confere o destinatário específico deste teste em vez de confiar nos contadores agregados do
  // lote — o worker pode ter processado outros jobs reais junto (prioridade mais baixa, mas ainda
  // dentro do limite de 5), e um erro deles não pode ser relatado como falha do teste.
  const { data: finalRecipient } = await (supabaseAdmin.from(RECIPIENTS_TABLE) as any)
    .select("status, error_message")
    .eq("id", recipientId)
    .maybeSingle();
  if (finalRecipient?.status === "failed") {
    return { success: false as const, error: finalRecipient.error_message || "A Meta recusou o envio de teste. Confira o template e os parâmetros." };
  }
  if (finalRecipient?.status !== "sent" && finalRecipient?.status !== "delivered" && finalRecipient?.status !== "read") {
    return { success: false as const, error: "Mensagem enfileirada, mas ainda não foi processada — tente de novo em alguns segundos." };
  }
  return { success: true as const };
}

export async function listMetaTemplates() {

  const settings = await loadSettings();
  if (!settings.accessToken || !settings.wabaId) {
    console.log("[listMetaTemplates] Missing credentials", { wabaId: settings.wabaId, hasToken: !!settings.accessToken });
    return { success: false as const, error: "Configure o token de acesso e o WABA ID em Configurações.", templates: [] };
  }

  const allRows: any[] = [];
  let nextUrl: string | null = `${META_GRAPH_BASE}/${settings.wabaId}/message_templates?limit=100`;
  let page = 0;
  while (nextUrl && page < 20) {
    page++;
    const res = await fetch(nextUrl, { headers: { Authorization: `Bearer ${settings.accessToken}` } });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { success: false as const, error: json?.error?.message ?? `Meta respondeu ${res.status}`, templates: [] };
    }
    allRows.push(...(json.data ?? []));
    nextUrl = typeof json?.paging?.next === "string" ? json.paging.next : null;
  }
  console.log("[listMetaTemplates] API Response", { count: allRows.length, pages: page, wabaId: settings.wabaId });

  const templates = allRows.map((t: any) => ({
    id: t.id as string,
    name: t.name as string,
    status: t.status as string,
    category: t.category as string,
    language: t.language as string,
    components: (t.components ?? []) as { type: string; text?: string; format?: string }[],
  }));
  return { success: true as const, templates };
}

async function rememberCampaignCouponCode(
  supabaseAdmin: Awaited<ReturnType<typeof admin>>,
  campaignId: string,
  rawCode: unknown,
): Promise<void> {
  const code = normalizeCouponCode(rawCode);
  if (!code) return;

  const table = supabaseAdmin.from("whatsapp_campaign_coupon_codes" as never) as any;
  const now = new Date().toISOString();
  const { error: resetError } = await table
    .update({ is_current: false, updated_at: now })
    .eq("campaign_id", campaignId)
    .neq("code", code);
  if (resetError) throw new Error(`Falha ao preservar histórico de cupons: ${resetError.message}`);

  const { error } = await table.upsert(
    { campaign_id: campaignId, code, is_current: true, updated_at: now },
    { onConflict: "campaign_id,code" },
  );
  if (error) throw new Error(`Falha ao salvar o cupom da campanha: ${error.message}`);
}

export type NewCampaignInput = {
  deliveryMode?: "template" | "session";
  freeText?: string | undefined;
  /** Só na mensagem livre: imagem enviada junto (o texto vira a legenda). */
  imageUrl?: string | undefined;
  nome: string;
  segmentType: string;
  segmentId?: string | undefined;
  messageType: MessageType;
  templateName?: string | undefined;
  templateLanguage?: string | undefined;
  bodyParams: string[];
  bodyParamTokens?: string[] | undefined;
  couponCode?: string | undefined;
  origem?: string | undefined;
  automationId?: string | undefined;
  /** Chave de reaproveitamento: disparos sucessivos da mesma etapa de automação somam
   *  na mesma campanha em vez de criar uma nova a cada execução do tick. */
  automationStepId?: string | undefined;
  campaignTag?: string | undefined;
  /** Usado por lotes de automação, onde o tamanho real do lote já é conhecido — evita recalcular o segmento inteiro. */
  totalDestinatariosOverride?: number | undefined;
};

/** Cria a campanha no banco (sem enviar). Status inicial define se vai pra fila de aprovação. */
export async function createCampaignRow(input: NewCampaignInput, status: "aguardando_aprovacao" | "enviando" | "agendada") {
  const supabaseAdmin = await admin();
  const settings = await loadSettings();

  const session = input.deliveryMode === "session";
  const sessionImage = session ? sessionImageUrl(input.imageUrl) : null;
  if (session) {
    const error = sessionTextError(input.freeText ?? "", sessionImage);
    if (error) return { success: false as const, error };
  }
  const templateName = session ? SESSION_TEXT_TEMPLATE : input.templateName?.trim() || settings.templateName;
  const bodyParams = session ? [(input.freeText ?? "").trim()] : input.bodyParams;
  const bodyParamTokens = session ? null : input.bodyParamTokens ?? null;
  const messageType = session ? "marketing" : input.messageType;
  const segmentId = input.segmentId;

  if (!settings.accessToken || !settings.phoneNumberId || !templateName) {
    return {
      success: false as const,
      error: "Configure o token de acesso, o Phone Number ID e o template do WhatsApp (Meta) em Configurações.",
    };
  }

  const destinatarios =
    input.totalDestinatariosOverride ?? (await countSegmentRecipients(input.segmentType, segmentId)).destinatarios;

  const templateLanguage = input.templateLanguage?.trim() || settings.templateLanguage;

  // Fonte da verdade: wa_campaigns. A tabela antiga recebe um espelho com o MESMO id, porque
  // o histórico (automações, cupons, relatórios antigos) ainda aponta pra ela por chave estrangeira.
  const { data: campaign, error } = await supabaseAdmin
    .from("wa_campaigns" as any)
    .insert({
      name: input.nome,
      status,
      origin: input.origem ?? "crm",
      audience_kind: input.segmentId ? "segmento" : "predefinido",
      audience_id: segmentId || null,
      audience_label: input.segmentType,
      template_name: templateName,
      template_language: templateLanguage,
      message_type: messageType,
      body_params: bodyParams,
      body_param_tokens: bodyParamTokens,
      ...(sessionImage ? { header_media_url: sessionImage } : {}),
      coupon_code: normalizeCouponCode(input.couponCode) || null,
      automation_id: input.automationId ?? null,
      automation_step_id: input.automationStepId ?? null,
      campaign_tag: input.campaignTag || null,
      total_recipients: destinatarios,
    } as any)
    .select("id")
    .single();

  if (error || !campaign) return { success: false as const, error: error?.message ?? "Falha ao criar a campanha." };
  const campaignId = (campaign as unknown as { id: string }).id;

  const { error: mirrorError } = await supabaseAdmin
    .from("whatsapp_campaigns")
    .insert({
      id: campaignId,
      nome: input.nome,
      status,
      segment_type: input.segmentType,
      segment_id: segmentId || null,
      template_name: templateName,
      template_language: templateLanguage,
      message_type: messageType,
      body_params: bodyParams,
      body_param_tokens: bodyParamTokens,
      coupon_code: normalizeCouponCode(input.couponCode) || null,
      origem: input.origem ?? "crm",
      automation_id: input.automationId ?? null,
      automation_step_id: input.automationStepId ?? null,
      total_destinatarios: destinatarios,
      campaign_tag: input.campaignTag || null,
    } as any);
  if (mirrorError) console.error("[createCampaignRow] falha ao espelhar campanha antiga", mirrorError.message);

  if (input.couponCode) await rememberCampaignCouponCode(supabaseAdmin, campaignId, input.couponCode);
  return { success: true as const, campaignId, destinatarios };
}


/** Campanha já existente pra essa etapa de automação (a mais antiga, se houver mais de uma
 *  de execuções antes desse reaproveitamento existir) — usada pra somar disparos sucessivos
 *  do tick na mesma campanha em vez de criar uma nova a cada execução. */
export async function findAutomationStepCampaignId(automationId: string, automationStepId: string): Promise<string | null> {
  const supabaseAdmin = await admin();
  const { data } = await (supabaseAdmin.from("whatsapp_campaigns") as any)
    .select("id")
    .eq("automation_id", automationId)
    .eq("automation_step_id", automationStepId)
    .order("created_at", { ascending: true })
    .limit(200);
  const row = await firstCampaignInQueue((data ?? []) as { id: string }[]);
  return row?.id ?? null;
}

/** Desde 24/09 o envio roda pela fila nova (`wa_campaigns`). Campanhas de automação criadas antes
 *  disso só existem na tabela antiga (`whatsapp_campaigns`): se o motor reaproveitasse uma delas, o
 *  enfileiramento falharia com "Campanha não encontrada." (foi o que derrubou 65% a 71% das execuções
 *  das réguas antigas). Aqui só vale a campanha que também existe na fila nova; sem nenhuma, o motor
 *  cria uma nova (nas duas tabelas). Recebe as linhas em ordem de criação e devolve a mais antiga válida. */
async function firstCampaignInQueue<T extends { id: string }>(rows: T[]): Promise<T | null> {
  if (rows.length === 0) return null;
  const supabaseAdmin = await admin();
  const { CAMPAIGNS_TABLE } = await import("./wa-campaigns.server");
  const { data } = await (supabaseAdmin.from(CAMPAIGNS_TABLE) as any).select("id").in("id", rows.map((r) => r.id));
  const live = new Set(((data ?? []) as { id: string }[]).map((r) => r.id));
  return rows.find((r) => live.has(r.id)) ?? null;
}

/** Uma campanha reaproveitada guarda uma cópia congelada da mensagem (template, variáveis, tipo)
 *  tirada em algum disparo passado — se a automação for editada depois (nova variável, outro
 *  template), a campanha reaproveitada nunca saberia disso sozinha e continuaria mandando a
 *  versão antiga pra sempre. Chamado sempre que uma campanha é reaproveitada, pros dois
 *  reaproveitamentos (direto e com aprovação) ficarem sempre com a config atual da etapa. */
export async function syncCampaignMessageConfig(
  campaignId: string,
  step: {
    messageType: "marketing" | "utility";
    templateName?: string | null;
    templateLanguage?: string | null;
    bodyParams: string[];
    bodyParamTokens?: string[] | null;
    couponCode?: string | null;
  },
): Promise<void> {
  const supabaseAdmin = await admin();
  const updates: Record<string, unknown> = {
    message_type: step.messageType,
    body_params: step.bodyParams,
    body_param_tokens: step.bodyParamTokens ?? null,
    coupon_code: normalizeCouponCode(step.couponCode) || null,
  };
  if (step.templateName?.trim()) updates["template_name"] = step.templateName.trim();
  if (step.templateLanguage?.trim()) updates["template_language"] = step.templateLanguage.trim();
  await (supabaseAdmin.from("whatsapp_campaigns") as any).update(updates).eq("id", campaignId);
  if (step.couponCode) await rememberCampaignCouponCode(supabaseAdmin, campaignId, step.couponCode);
}

/** Só pra automações com aprovação: acha a campanha dessa etapa (se já existir, seja qual for o
 *  status) pra unificar SEMPRE num único registro, igual ao envio direto. A visibilidade de
 *  "precisa de aprovação" não depende do status agregado dessa campanha (que reflete o envio já
 *  feito e pode ser reescrito a qualquer momento por refreshCampaignStatus) — depende só de existir
 *  run com status "pending_approval" pra ela (ver aprovações em whatsapp-meta.functions.ts). Por
 *  isso só reescrevemos o status de volta pra "aguardando_aprovacao" quando a campanha ainda não
 *  tem nenhum envio real (enviadas=0): nesse caso é seguro, e mantém a UI simples pro caso comum. */
export async function findPendingApprovalCampaignId(automationId: string, automationStepId: string): Promise<{ id: string; totalDestinatarios: number; status: string; enviadas: number } | null> {
  const supabaseAdmin = await admin();
  const { data: candidates } = await (supabaseAdmin.from("whatsapp_campaigns") as any)
    .select("id, total_destinatarios, status, enviadas")
    .eq("automation_id", automationId)
    .eq("automation_step_id", automationStepId)
    .order("created_at", { ascending: true })
    .limit(200);
  // Só reaproveita campanha que também existe na fila nova (ver firstCampaignInQueue).
  const data = await firstCampaignInQueue((candidates ?? []) as { id: string; total_destinatarios: number | null; status: string; enviadas: number | null }[]);
  if (!data) return null;
  return {
    id: data.id as string,
    totalDestinatarios: Number(data.total_destinatarios ?? 0),
    status: data.status as string,
    enviadas: Number(data.enviadas ?? 0),
  };
}

/** Resolve os destinatários reais de um segmento — inclui a lógica especial de Carrinho Abandonado
 *  (que puxa de `shopify_abandoned_checkouts`, não de `shopify_customers`). Reaproveitado por
 *  `dispatchCampaign` e pelo motor de automação (`automations-engine.server.ts`). */
export async function resolveSegmentRecipients(segmentType: string, ids: string[]) {
  const supabaseAdmin = await admin();
  const isAbandonedCartSegment = segmentType === "carrinho" || segmentType === "abandoned_cart";

  if (isAbandonedCartSegment) {
    const { data: abandonedEvents } = await (supabaseAdmin
      .from("shopify_abandoned_checkouts")
      .select("customer_id, phone, checkout_url, shopify_customers(first_name)") as any)
      .in("customer_id", ids);

    return (abandonedEvents ?? [])
      .map((ae: any) => ({
        id: ae.customer_id as string,
        phone: ae.phone as string,
        first_name: (ae.shopify_customers?.first_name ?? null) as string | null,
        checkout_url: ae.checkout_url as string | null,
      }))
      .filter((r: { phone: string }) => Boolean(r.phone));
  }

  return getCustomersWithPhone(ids);
}

/** Enfileira a campanha já criada. NÃO envia nada direto — o envio real é feito pelo worker
 *  (`processWhatsappQueueBatch` em `whatsapp-queue.server.ts`).
 *  `restrictToCustomerIds`, quando informado, pula o recálculo do segmento inteiro e enfileira só
 *  pra essa lista — usado pelo motor de automação pra não reenviar pra quem já recebeu antes. */
export async function dispatchCampaign(campaignId: string, restrictToCustomerIds?: string[]) {
  const { enqueueCampaign } = await import("./wa-campaigns.server");
  const result = await enqueueCampaign(campaignId, restrictToCustomerIds);
  if (!result.success) return result;

  return {
    success: true as const,
    campaignId,
    total: result.total,
    queued: result.queued,
    skipped: result.skipped,
    // Envio é assíncrono: os contadores reais são preenchidos pelo worker via refreshCampaignStatus.
    sent: 0,
    failed: 0,
    sampleErrors: [] as string[],
  };
}


/** Chamado pelo webhook da Meta (ver src/server.ts) — atualiza status de entrega/leitura
 *  no motor novo (wa_campaign_recipients). */
export async function applyMetaStatusUpdate(status: {
  id: string;
  status: string;
  timestamp?: string;
  errors?: { code?: number; title?: string; message?: string }[];
}): Promise<void> {
  const { applyMetaStatusUpdate: apply } = await import("./wa-campaigns.server");
  await apply(status);
}


/** Verify token guardado — usado pelo handshake GET do webhook em src/server.ts. */
export async function getStoredVerifyToken(): Promise<string | null> {
  const settings = await loadSettings();
  return settings.verifyToken;
}

export type TemplateButtonInput =
  | { type: "QUICK_REPLY"; text: string }
  | { type: "URL"; text: string; url: string; example?: string[] | undefined };

export type TemplateComponentInput =
  | { type: "HEADER"; format: "TEXT"; text: string }
  | { type: "BODY"; text: string; example?: { body_text: string[][] } | undefined }
  | { type: "FOOTER"; text: string }
  | { type: "BUTTONS"; buttons: TemplateButtonInput[] };

/** Cria um template novo no WABA e manda pra fila de revisão da Meta (fica "PENDING" até ela decidir). */
export async function createTemplate(input: {
  name: string;
  category: "MARKETING" | "UTILITY" | "AUTHENTICATION";
  language: string;
  components: TemplateComponentInput[];
}) {
  const settings = await loadSettings();
  if (!settings.accessToken || !settings.wabaId) {
    return { success: false as const, error: "Configure o token de acesso e o WABA ID em Configurações." };
  }

  const name = input.name.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
  if (!name) return { success: false as const, error: "Nome inválido." };

  const res = await fetch(`${META_GRAPH_BASE}/${settings.wabaId}/message_templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.accessToken}` },
    body: JSON.stringify({ name, category: input.category, language: input.language, components: input.components }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("[createTemplate] Error", { status: res.status, body: json });
    return { success: false as const, error: json?.error?.error_user_msg ?? json?.error?.message ?? `Meta respondeu ${res.status}` };
  }

  const supabaseAdmin = await admin();
  await supabaseAdmin.from("whatsapp_template_events").insert({
    template_id: json.id ?? null,
    template_name: name,
    template_language: input.language,
    category: input.category,
    event: json.status ?? "PENDING",
    reason: null,
  } as never);

  return { success: true as const, id: json.id as string | undefined, name, status: (json.status as string) ?? "PENDING" };
}

/** Grava o evento de aprovação/rejeição vindo do webhook `message_template_status_update` da Meta —
 *  a lista de templates em si sempre vem ao vivo da Meta (listMetaTemplates), isso aqui é só o
 *  histórico/feed pra avisar que algo mudou, sem precisar o usuário ficar clicando "Atualizar". */
export async function applyMetaTemplateStatusUpdate(event: {
  templateId?: string | undefined;
  name: string;
  language?: string | undefined;
  category?: string | undefined;
  event: string;
  reason?: string | null | undefined;
}): Promise<void> {
  const supabaseAdmin = await admin();
  await supabaseAdmin.from("whatsapp_template_events").insert({
    template_id: event.templateId ?? null,
    template_name: event.name,
    template_language: event.language ?? null,
    category: event.category ?? null,
    event: event.event,
    reason: event.reason ?? null,
  } as never);
}

/** Últimos eventos de aprovação/rejeição — feed que a aba Templates mostra pro usuário. */
export async function getRecentTemplateEvents(limit = 20) {
  const supabaseAdmin = await admin();
  const { data } = await supabaseAdmin
    .from("whatsapp_template_events")
    .select("id, template_name, template_language, event, reason, received_at")
    .order("received_at", { ascending: false })
    .limit(limit);
  return (data ?? []) as { id: string; template_name: string; template_language: string | null; event: string; reason: string | null; received_at: string }[];
}

/** Registra (ou reforça) a inscrição do App no campo `message_template_status_update` do webhook,
 *  sem derrubar os campos já inscritos (ex: `messages`, usado por status de entrega/leitura) —
 *  a Meta substitui a lista inteira de campos a cada POST, então primeiro lê o que já tem. */
export async function ensureTemplateStatusWebhookSubscribed() {
  const settings = await loadSettings();
  if (!settings.appId || !settings.appSecret) {
    return { success: false as const, error: "Configure o App ID e o App Secret da Meta em Configurações." };
  }
  const appToken = `${settings.appId}|${settings.appSecret}`;
  const callbackUrl = `${process.env["PUBLIC_APP_URL"] || "https://clever-ship-analyzer.lovable.app"}/api/whatsapp-webhook`;
  const verifyToken = settings.verifyToken;
  if (!verifyToken) return { success: false as const, error: "Configure o Verify Token em Configurações." };

  const currentRes = await fetch(
    `${META_GRAPH_BASE}/${settings.appId}/subscriptions?access_token=${encodeURIComponent(appToken)}`,
  );
  const currentJson: any = await currentRes.json().catch(() => ({}));
  const wabaSub = (currentJson.data ?? []).find((s: any) => s.object === "whatsapp_business_account");
  const existingFields: string[] = (wabaSub?.fields ?? []).map((f: any) => f.name);
  const fields = Array.from(new Set([...existingFields, "messages", "message_template_status_update"]));

  const params = new URLSearchParams({
    object: "whatsapp_business_account",
    callback_url: callbackUrl,
    verify_token: verifyToken,
    fields: fields.join(","),
    access_token: appToken,
  });
  const res = await fetch(`${META_GRAPH_BASE}/${settings.appId}/subscriptions`, {
    method: "POST",
    body: params,
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json?.success) {
    return { success: false as const, error: json?.error?.message ?? `Meta respondeu ${res.status}` };
  }
  return { success: true as const, fields };
}

/** Campanhas com métricas reais: envios/entregues/lidas, vendas/receita por atribuição e custo. */
export async function listCampaignsWithMetrics() {
  const supabaseAdmin = await admin();

  const [{ data: campaigns }, settings] = await Promise.all([
    supabaseAdmin.from("whatsapp_campaigns").select("*").order("created_at", { ascending: false }),
    loadSettings(),
  ]);

  const campaignList = (campaigns ?? []) as unknown as {
    id: string;
    nome: string;
    status: string;
    segment_type: string;
    template_name: string;
    template_language: string | null;
    message_type: string;
    coupon_code: string | null;
    body_params: unknown;
    origem: string | null;
    enviadas: number;
    falhas: number;
    total_destinatarios: number | null;
    created_at: string;
    sent_at: string | null;
    approved_at: string | null;
    rejected_at: string | null;
    reject_reason: string | null;
    automation_id: string | null;
    automation_step_id: string | null;
    conversation_flow_id: string | null;
    conversation_flow_step_id: string | null;
    last_error: string | null;
  }[];

  if (campaignList.length === 0) return [];

  // Runs de automação ainda não revisados — é isso, e não o status agregado da campanha (que pode
  // já refletir um lote anterior aprovado/enviado), que decide se ela precisa aparecer em Aprovações.
  const { data: pendingRunRows } = await supabaseAdmin
    .from("whatsapp_automation_runs")
    .select("campaign_id")
    .eq("status", "pending_approval")
    .in(
      "campaign_id",
      campaignList.map((c) => c.id),
    );
  const pendingApprovalByCampaign = new Map<string, number>();
  for (const row of (pendingRunRows ?? []) as { campaign_id: string }[]) {
    pendingApprovalByCampaign.set(row.campaign_id, (pendingApprovalByCampaign.get(row.campaign_id) ?? 0) + 1);
  }

  // O PostgREST tem um teto de linhas por request (db-max-rows, tipicamente 1000)
  // que .limit() sozinho não consegue ultrapassar — por isso pagina explicitamente
  // com .range(). Busca o total primeiro e dispara as páginas em paralelo (em vez de
  // sequencial) para não deixar o dashboard lento com milhares de recipients.
  let recipients: { campaign_id: string; phone: string; status: string; sent_at: string | null }[] = [];
  {
    const pageSize = 1000;
    const recipientIds = campaignList.map((c) => c.id);
    const { count } = await supabaseAdmin
      .from("whatsapp_campaign_recipients")
      .select("id", { count: "exact", head: true })
      .in("campaign_id", recipientIds);

    const pageCount = Math.max(1, Math.ceil((count ?? 0) / pageSize));
    const pages = await Promise.all(
      Array.from({ length: pageCount }, (_, i) =>
        supabaseAdmin
          .from("whatsapp_campaign_recipients")
          .select("campaign_id, phone, status, sent_at")
          .in("campaign_id", recipientIds)
          .order("id", { ascending: true })
          .range(i * pageSize, i * pageSize + pageSize - 1),
      ),
    );
    recipients = pages.flatMap((p) => (p.data ?? []) as typeof recipients);
  }

  const recipientsByCampaign = new Map<string, { phone: string; status: string; sent_at: string | null }[]>();
  for (const r of recipients ?? []) {
    const list = recipientsByCampaign.get(r.campaign_id) ?? [];
    list.push({ phone: r.phone, status: r.status, sent_at: r.sent_at });
    recipientsByCampaign.set(r.campaign_id, list);
  }
  const deliveriesByPhone = new Map<string, { campaignId: string; phone: string; status: string; sentAt: string | null }[]>();
  for (const recipient of recipients ?? []) {
    const phone = toE164(recipient.phone);
    if (!phone) continue;
    const list = deliveriesByPhone.get(phone) ?? [];
    list.push({
      campaignId: recipient.campaign_id,
      phone,
      status: recipient.status,
      sentAt: recipient.sent_at,
    });
    deliveriesByPhone.set(phone, list);
  }

  // ---------- Janela de 24h: mensagens de Utilidade enviadas com a janela de atendimento já
  // aberta (o cliente mandou mensagem nas 24h anteriores ao envio) são gratuitas na Meta — só
  // mensagens de Marketing são sempre cobradas, mesmo dentro da janela.
  // https://business.whatsapp.com/products/platform-pricing
  const inboundByPhone = new Map<string, number[]>();
  {
    const uniquePhones = Array.from(
      new Set((recipients ?? []).map((r) => toE164(r.phone)).filter((p): p is string => Boolean(p))),
    );
    if (uniquePhones.length > 0) {
      const { data: threadRows } = await supabaseAdmin
        .from("whatsapp_inbox_threads")
        .select("id, phone")
        .in("phone", uniquePhones);
      const phoneByThread = new Map<string, string>();
      for (const t of (threadRows ?? []) as { id: string; phone: string }[]) phoneByThread.set(t.id, t.phone);
      const threadIds = Array.from(phoneByThread.keys());
      if (threadIds.length > 0) {
        const { data: inboundRows } = await (supabaseAdmin.from("whatsapp_inbox_messages") as any)
          .select("thread_id, sent_at")
          .eq("direction", "inbound")
          .in("thread_id", threadIds);
        for (const m of (inboundRows ?? []) as { thread_id: string; sent_at: string | null }[]) {
          const phone = phoneByThread.get(m.thread_id);
          if (!phone || !m.sent_at) continue;
          const list = inboundByPhone.get(phone) ?? [];
          list.push(new Date(m.sent_at).getTime());
          inboundByPhone.set(phone, list);
        }
        for (const list of inboundByPhone.values()) list.sort((a, b) => a - b);
      }
    }
  }
  /** Havia uma mensagem do cliente nas 24h antes de `atIso`? (janela de atendimento já aberta) */
  const hasOpenServiceWindow = (phone: string, atIso: string): boolean => {
    const list = inboundByPhone.get(phone);
    if (!list || list.length === 0) return false;
    const at = new Date(atIso).getTime();
    const windowStart = at - DAY_MS;
    let lo = 0;
    let hi = list.length - 1;
    let mostRecentBeforeOrAt = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid]! <= at) {
        mostRecentBeforeOrAt = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return mostRecentBeforeOrAt >= 0 && list[mostRecentBeforeOrAt]! > windowStart;
  };

  // ---------- Atribuição de vendas: primeiro contato por telefone em 72h; cupom confirma a conversão ----------
  // Código atual + aliases históricos: trocar GANHE5 por POP5 não apaga a medição anterior.
  const couponCampaigns = new Map<string, Set<string>>();
  const trackedCodesByCampaign = new Map<string, Set<string>>();
  const linkCouponToCampaign = (campaignId: string, code: string) => {
    const campaigns = couponCampaigns.get(code) ?? new Set<string>();
    campaigns.add(campaignId);
    couponCampaigns.set(code, campaigns);
  };
  const addTrackedCode = (campaignId: string, rawCode: unknown) => {
    const code = normalizeCouponCode(rawCode);
    if (!code) return;
    linkCouponToCampaign(campaignId, code);
    const codes = trackedCodesByCampaign.get(campaignId) ?? new Set<string>();
    codes.add(code);
    trackedCodesByCampaign.set(campaignId, codes);
  };
  for (const c of campaignList) addTrackedCode(c.id, c.coupon_code);

  const { data: couponAliasRows } = await (supabaseAdmin.from("whatsapp_campaign_coupon_codes" as never) as any)
    .select("campaign_id, code")
    .in("campaign_id", campaignList.map((c) => c.id));
  for (const row of (couponAliasRows ?? []) as { campaign_id: string; code: string }[]) {
    addTrackedCode(row.campaign_id, row.code);
  }

  // Cupons dinâmicos (cashback: 1 código único por pedido, não dá pra configurar 1 código fixo na
  // campanha) — o código exato já fica congelado no contexto do run que mandou aquela mensagem,
  // então liga o código diretamente à campanha que o enviou, sem depender de janela de dias (o
  // cashback só libera pra uso 3 dias depois da compra e vale por até 30, bem além da janela
  // usada no fallback por telefone abaixo). O contexto congelado inclui o cashback do pedido em
  // QUALQUER automação disparada por aquele pedido (é um dado geral do evento, não específico da
  // automação) — então só conta quando a campanha realmente usa {{CUPOM_CASHBACK}} na mensagem,
  // senão uma automação que nem menciona cashback (ex.: confirmação de compra) roubaria o crédito.
  const cashbackCampaignIds = new Set(
    campaignList.filter((c) => Array.isArray(c.body_params) && c.body_params.includes("{{CUPOM_CASHBACK}}")).map((c) => c.id),
  );
  const { data: cashbackRunRows } = await supabaseAdmin
    .from("whatsapp_automation_runs")
    .select("campaign_id, event_context")
    .not("campaign_id", "is", null)
    .not("event_context->cashback->>code", "is", null);
  for (const row of (cashbackRunRows ?? []) as { campaign_id: string; event_context: any }[]) {
    if (!cashbackCampaignIds.has(row.campaign_id)) continue;
    const code = String(row.event_context?.cashback?.code ?? "").trim();
    if (code) linkCouponToCampaign(row.campaign_id, code.toUpperCase());
  }

  const { data: orders } = await (supabaseAdmin.from("shopify_orders") as any)
    .select("id, customer_id, phone, total_price, processed_at, financial_status, cancelled_at, raw_data")
    .is("cancelled_at", null)
    .in("financial_status", ["PAID", "PARTIALLY_PAID"]);

  type SalesAggregate = {
    vendas: number;
    receita: number;
    couponOrders: number;
    couponRevenue: number;
    couponCustomers: Set<string>;
    assistedOrders: number;
    assistedRevenue: number;
  };
  const vendasPorCampanha = new Map<string, SalesAggregate>();
  const addVenda = (campaignId: string, total: number, kind: "coupon" | "assisted", customerId?: string | null) => {
    const agg = vendasPorCampanha.get(campaignId) ?? {
      vendas: 0,
      receita: 0,
      couponOrders: 0,
      couponRevenue: 0,
      couponCustomers: new Set<string>(),
      assistedOrders: 0,
      assistedRevenue: 0,
    };
    agg.vendas += 1;
    agg.receita += total;
    if (kind === "coupon") {
      agg.couponOrders += 1;
      agg.couponRevenue += total;
      if (customerId) agg.couponCustomers.add(customerId);
    } else {
      agg.assistedOrders += 1;
      agg.assistedRevenue += total;
    }
    vendasPorCampanha.set(campaignId, agg);
  };

  for (const o of orders ?? []) {
    if (!o.processed_at) continue;
    const total = Number(o.total_price ?? 0);
    const orderCoupons = extractOrderDiscountCodes(o.raw_data);
    const couponCampaignIds = new Set(
      orderCoupons.flatMap((code) => Array.from(couponCampaigns.get(code) ?? [])),
    );
    const orderPhones = extractShopifyOrderPhones(o.raw_data, o.phone);
    const orderDeliveries = orderPhones.flatMap((phone) => deliveriesByPhone.get(phone) ?? []);
    const firstTouchCampaignId = findFirstTouchCampaign({
      orderPhones,
      orderAt: o.processed_at,
      deliveries: orderDeliveries,
    });
    if (firstTouchCampaignId) {
      addVenda(
        firstTouchCampaignId,
        total,
        couponCampaignIds.has(firstTouchCampaignId) ? "coupon" : "assisted",
        o.customer_id,
      );
      continue;
    }

    // Sem contato elegível por telefone, um cupom só atribui a venda quando aponta
    // inequivocamente para uma única campanha. Códigos compartilhados não podem escolher
    // uma campanha arbitrariamente.
    if (couponCampaignIds.size === 1) {
      addVenda(Array.from(couponCampaignIds)[0]!, total, "coupon", o.customer_id);
    }
  }

  const costMarketing = settings.costMarketing ?? 0;
  const costUtility = settings.costUtility ?? 0;

  return campaignList.map((c) => {
    const recips = recipientsByCampaign.get(c.id) ?? [];
    const entregues = recips.filter((r) => r.status === "delivered" || r.status === "read").length;
    const lidas = recips.filter((r) => r.status === "read").length;
    const aggregate = vendasPorCampanha.get(c.id);
    const vendas = aggregate?.vendas ?? 0;
    const receita = aggregate?.receita ?? 0;

    let custo: number;
    if (c.message_type === "utility") {
      const sentRecips = recips.filter(
        (r) => r.sent_at && (r.status === "sent" || r.status === "delivered" || r.status === "read"),
      );
      if (sentRecips.length > 0) {
        const cobradas = sentRecips.filter((r) => {
          const phone = toE164(r.phone);
          return !phone || !hasOpenServiceWindow(phone, r.sent_at!);
        }).length;
        custo = cobradas * costUtility;
      } else {
        // Sem linhas de destinatário (dado legado) — não dá pra saber se a janela já estava
        // aberta em cada envio, então mantém a estimativa simples de antes.
        custo = c.enviadas * costUtility;
      }
    } else if (recips.length > 0) {
      // Baseado nos recipients (não em c.enviadas) porque o status pode chegar tarde via webhook:
      // a Meta às vezes aceita o envio na hora (fila marca "sent") e só depois informa, de forma
      // assíncrona, que a entrega falhou de verdade (ex.: `131047 Re-engagement message`) — sem
      // isso, mensagens que nunca chegaram ainda seriam contadas no custo.
      const cobradas = recips.filter((r) => r.status === "sent" || r.status === "delivered" || r.status === "read").length;
      custo = cobradas * costMarketing;
    } else {
      // Sem linhas de destinatário (dado legado) — não dá pra separar sucesso de falha tardia.
      custo = c.enviadas * costMarketing;
    }

    return {
      id: c.id,
      nome: c.nome,
      status: c.status,
      lastError: c.last_error,
      segmentType: c.segment_type,
      messageType: c.message_type,
      templateName: c.template_name,
      templateLanguage: c.template_language ?? "pt_BR",
      bodyParams: Array.isArray(c.body_params) ? (c.body_params as string[]) : [],
      couponCode: c.coupon_code,
      origem: c.origem ?? "crm",
      automationId: c.automation_id,
      automationStepId: c.automation_step_id,
      conversationFlowId: c.conversation_flow_id,
      conversationFlowStepId: c.conversation_flow_step_id,
      enviadas: c.enviadas,
      falhas: c.falhas,
      totalDestinatarios: c.total_destinatarios ?? 0,
      pendingApprovalRuns: pendingApprovalByCampaign.get(c.id) ?? 0,
      entregues,
      lidas,
      vendas,
      receita,
      couponOrders: aggregate?.couponOrders ?? 0,
      couponCustomers: aggregate?.couponCustomers.size ?? 0,
      couponRevenue: aggregate?.couponRevenue ?? 0,
      assistedOrders: aggregate?.assistedOrders ?? 0,
      assistedRevenue: aggregate?.assistedRevenue ?? 0,
      trackedCouponCodes: Array.from(trackedCodesByCampaign.get(c.id) ?? []),
      custo: Number(custo.toFixed(2)),
      createdAt: c.created_at,
      sentAt: c.sent_at,
      approvedAt: c.approved_at,
      rejectedAt: c.rejected_at,
      rejectReason: c.reject_reason,
    };
  });
}

export type AutomationDecisionCondition =
  | { kind: "novo_pedido"; windowDays?: number | null | undefined }
  | { kind: "pedido_status"; field: "financial_status" | "fulfillment_status"; value: string }
  | { kind: "segmento"; segmentType: string; segmentId?: string | undefined }
  | { kind: "valor_pedido"; operator: "gt" | "gte" | "lt" | "lte"; value: number }
  | { kind: "localizacao"; field: "city" | "province"; value: string }
  | { kind: "tag"; value: string };

export type AutomationStepInput =
  | {
      id: string;
      type: "send";
      waitMinutes: number;
      waitValue?: number | undefined;
      waitUnit?: ("minutes" | "days") | undefined;
      templateName: string;
      templateLanguage?: string | undefined;
      messageType: MessageType;
      bodyParams: string[];
      bodyParamTokens?: string[] | undefined;
      couponCode?: string | undefined;
      sendTime?: string | undefined;
      audience?: { segmentType: string; segmentId?: string | undefined } | undefined;
      campaignTag?: string | undefined;
      requireApproval?: boolean | undefined;
      nextStepId: string | null;
    }
  | {
      id: string;
      type: "decision";
      condition: AutomationDecisionCondition;
      yesStepId: string | null;
      noStepId: string | null;
    };

export type AutomationInput = {
  id?: string | undefined;
  nome: string;
  descricao?: string | undefined;
  segmentType: string;
  segmentId?: string | undefined;
  steps: AutomationStepInput[];
  requerAprovacao: boolean;
  ativo: boolean;
  origem?: string | undefined;
  revalidateSegmentBeforeSend?: boolean | undefined;
  recoveryLandingPageId?: string | undefined;
  apenasContatosNovos?: boolean | undefined;
  eventTrigger?: { event: string; lookbackHours: number; afterHours?: number | undefined; filters: Array<{ id: string; field: string; operator: string; value: string }> } | null | undefined;
};

export async function upsertAutomation(input: AutomationInput) {
  const supabaseAdmin = await admin();
  const settings = await loadSettings();

  let existingTriggerConfig: Record<string, unknown> = {};
  if (input.id && (input.revalidateSegmentBeforeSend !== undefined || input.recoveryLandingPageId !== undefined || input.eventTrigger !== undefined)) {
    const { data: existing } = await (supabaseAdmin.from("whatsapp_automations") as any)
      .select("trigger_config")
      .eq("id", input.id)
      .maybeSingle();
    if (existing?.trigger_config && typeof existing.trigger_config === "object") {
      existingTriggerConfig = existing.trigger_config as Record<string, unknown>;
    }
  }

  const firstStep = input.steps[0];
  if (!firstStep) {
    return { success: false as const, error: "A automação precisa de pelo menos uma etapa." };
  }
  if (firstStep.type !== "send") {
    return { success: false as const, error: "A primeira etapa precisa ser um envio (não pode começar direto numa decisão)." };
  }

  const stepIds = new Set(input.steps.map((s) => s.id));
  const badRef = input.steps.find((s) => {
    if (s.type === "send") return s.nextStepId !== null && !stepIds.has(s.nextStepId);
    return (s.yesStepId !== null && !stepIds.has(s.yesStepId)) || (s.noStepId !== null && !stepIds.has(s.noStepId));
  });
  if (badRef) {
    return { success: false as const, error: `A etapa "${badRef.id}" aponta pra uma etapa que não existe mais.` };
  }

  const steps = input.steps.map((s) =>
    s.type === "send"
      ? {
          id: s.id,
          type: "send" as const,
          waitMinutes: s.waitMinutes,
          ...(s.waitValue !== undefined ? { waitValue: s.waitValue } : {}),
          ...(s.waitUnit ? { waitUnit: s.waitUnit } : {}),
          templateName: s.templateName.trim(),
          templateLanguage: s.templateLanguage?.trim() || settings.templateLanguage,
          messageType: s.messageType,
          bodyParams: s.bodyParams,
          bodyParamTokens: s.bodyParamTokens ?? [],
          couponCode: s.couponCode?.trim() || null,
          ...(s.sendTime ? { sendTime: s.sendTime } : {}),
          ...(s.audience ? { audience: s.audience } : {}),
          ...(s.campaignTag?.trim() ? { campaignTag: s.campaignTag.trim() } : {}),
          ...(s.requireApproval ? { requireApproval: true } : {}),
          nextStepId: s.nextStepId,
        }
      : {
          id: s.id,
          type: "decision" as const,
          condition: s.condition,
          yesStepId: s.yesStepId,
          noStepId: s.noStepId,
        },
  );

  const { AUTOMATION_EVENT_BY_ID, eventTriggerToConfig, parseEventTrigger } = await import("./automation-events");
  // Valida/normaliza o gatilho por evento antes de gravar (descarta filtros incompletos ou inválidos).
  const eventTrigger = input.eventTrigger ? parseEventTrigger({
    event: input.eventTrigger.event,
    lookbackHours: input.eventTrigger.lookbackHours,
    afterHours: input.eventTrigger.afterHours,
    quickFilters: input.eventTrigger.filters,
  }) : null;
  const eventDef = eventTrigger ? AUTOMATION_EVENT_BY_ID.get(eventTrigger.event) : undefined;

  const row = {
    nome: input.nome,
    descricao: input.descricao?.trim() || null,
    segment_type: eventTrigger ? `evento:${eventTrigger.event}` : input.segmentType,
    segment_id: input.segmentId || null,
    steps,
    requer_aprovacao: input.requerAprovacao,
    ativo: input.ativo,
    // Ativar uma régua pelo editor tira ela de "inativa".
    ...(input.ativo ? { inativa: false } : {}),
    apenas_contatos_novos: input.apenasContatosNovos ?? false,
    ...(!input.id || input.origem !== undefined ? { origem: input.origem ?? "crm" } : {}),
    // Um disparo por pedido/carrinho: sem isso o motor só deixaria cada cliente entrar uma única vez.
    ...(eventDef ? { reentry_mode: eventDef.reentryMode } : {}),
    ...(input.revalidateSegmentBeforeSend !== undefined || input.recoveryLandingPageId !== undefined || input.eventTrigger !== undefined
      ? {
          trigger_config: {
            ...existingTriggerConfig,
            ...(input.eventTrigger !== undefined ? eventTriggerToConfig(eventTrigger) : {}),
            ...(input.revalidateSegmentBeforeSend !== undefined
              ? { revalidateSegmentBeforeSend: input.revalidateSegmentBeforeSend }
              : {}),
            ...(input.recoveryLandingPageId !== undefined
              ? { landingPageId: input.recoveryLandingPageId }
              : {}),
          },
        }
      : {}),
    updated_at: new Date().toISOString(),
  };

  if (input.id) {
    const { error } = await supabaseAdmin.from("whatsapp_automations").update(row as never).eq("id", input.id);
    if (error) return { success: false as const, error: error.message };
    return { success: true as const, id: input.id };
  }

  const { data, error } = await supabaseAdmin
    .from("whatsapp_automations")
    .insert(row as never)
    .select("id")
    .single();
  if (error || !data) return { success: false as const, error: error?.message ?? "Falha ao salvar a automação." };
  return { success: true as const, id: (data as { id: string }).id };
}

export async function listAutomationsRows() {
  const supabaseAdmin = await admin();
  const { data } = await supabaseAdmin
    .from("whatsapp_automations")
    .select("*")
    .order("created_at", { ascending: false });

  return ((data ?? []) as any[]).map((a) => ({
    id: a.id as string,
    nome: a.nome as string,
    descricao: (a.descricao ?? null) as string | null,
    segmentType: a.segment_type as string,
    segmentId: (a.segment_id ?? null) as string | null,
    steps: (Array.isArray(a.steps) ? a.steps : []) as AutomationStepInput[],
    requerAprovacao: a.requer_aprovacao as boolean,
    ativo: a.ativo as boolean,
    /** Fora de uso (não roda): separada das pausadas na tela. */
    inativa: Boolean(a.inativa),
    apenasContatosNovos: Boolean(a.apenas_contatos_novos),
    origem: (a.origem ?? "crm") as string,
    automationKind: (a.automation_kind ?? "segment") as "segment" | "rfm" | "cashback" | "purchase_recovery",
    triggerConfig: (a.trigger_config ?? {}) as Record<string, string | number | boolean | null>,
    lastRunAt: (a.last_run_at ?? null) as string | null,
    totalExecucoes: (a.total_execucoes ?? 0) as number,
    createdAt: a.created_at as string,
  }));
}

/** Detalhe de 1 campanha: envios e compras comprovadas pelos códigos acompanhados. */
export async function getCampaignDetailRow(campaignId: string) {
  const supabaseAdmin = await admin();
  const { data: campaign } = await supabaseAdmin
    .from("whatsapp_campaigns")
    .select("*")
    .eq("id", campaignId)
    .maybeSingle();
  if (!campaign) return null;

  const [{ data: recipients }, { data: aliasRows }] = await Promise.all([
    supabaseAdmin
      .from("whatsapp_campaign_recipients")
      .select("phone, status, sent_at, delivered_at, read_at, error")
      .eq("campaign_id", campaignId)
      .order("sent_at", { ascending: false }),
    (supabaseAdmin.from("whatsapp_campaign_coupon_codes" as never) as any)
      .select("code, is_current, backfilled_at")
      .eq("campaign_id", campaignId)
      .order("is_current", { ascending: false }),
  ]);

  const couponCodes = Array.from(
    new Set([
      ...((aliasRows ?? []) as { code: string }[]).map((row) => normalizeCouponCode(row.code)),
      normalizeCouponCode((campaign as any).coupon_code),
    ].filter(Boolean)),
  );
  const codeSet = new Set(couponCodes);

  let matchedOrders: any[] = [];
  if (codeSet.size > 0) {
    const { data: orderRows } = await (supabaseAdmin.from("shopify_orders") as any)
      .select("id, order_number, customer_id, total_price, total_discounts, processed_at, financial_status, cancelled_at, raw_data")
      .is("cancelled_at", null)
      .neq("financial_status", "VOIDED")
      .neq("financial_status", "REFUNDED")
      .order("processed_at", { ascending: false });
    matchedOrders = (orderRows ?? [])
      .map((order: any) => {
        const couponCode = extractOrderDiscountCodes(order.raw_data).find((code) => codeSet.has(code));
        return couponCode ? { ...order, couponCode } : null;
      })
      .filter(Boolean);
  }

  const customerIds = Array.from(new Set(matchedOrders.map((order) => order.customer_id).filter(Boolean))) as string[];
  const customerById = new Map<string, string>();
  if (customerIds.length > 0) {
    const { data: customers } = await supabaseAdmin
      .from("shopify_customers")
      .select("id, first_name, last_name, email")
      .in("id", customerIds);
    for (const customer of customers ?? []) {
      const name = [customer.first_name, customer.last_name].filter(Boolean).join(" ").trim();
      customerById.set(customer.id, name || customer.email || "Cliente");
    }
  }

  const couponConversions = matchedOrders.map((order) => ({
    orderId: order.id as string,
    orderNumber: (order.order_number ?? order.id) as string,
    customerId: (order.customer_id ?? null) as string | null,
    customerName: order.customer_id ? customerById.get(order.customer_id) ?? "Cliente" : "Cliente",
    couponCode: order.couponCode as string,
    processedAt: order.processed_at as string | null,
    totalPrice: Number(order.total_price ?? 0),
    totalDiscounts: Number(order.total_discounts ?? 0),
  }));
  const uniqueCustomers = new Set(couponConversions.map((order) => order.customerId).filter(Boolean)).size;

  return {
    campaign,
    recipients: recipients ?? [],
    couponCodes,
    couponBackfillComplete:
      couponCodes.length === 0 ||
      ((aliasRows ?? []) as { backfilled_at: string | null }[]).every((row) => Boolean(row.backfilled_at)),
    couponSummary: {
      orders: couponConversions.length,
      customers: uniqueCustomers,
      revenue: couponConversions.reduce((sum, order) => sum + order.totalPrice, 0),
      discounts: couponConversions.reduce((sum, order) => sum + order.totalDiscounts, 0),
    },
    couponConversions,
  };
}

/** Agrupa os erros reais de envio (retornados pela Meta) por motivo — usado na aba Relatórios. */
export async function getFailureBreakdown() {
  const supabaseAdmin = await admin();
  const { data } = await supabaseAdmin.from("whatsapp_campaign_recipients").select("error").eq("status", "failed");

  const counts = new Map<string, number>();
  for (const r of data ?? []) {
    const motivo = r.error?.trim() || "Falha não categorizada";
    counts.set(motivo, (counts.get(motivo) ?? 0) + 1);
  }
  const total = Array.from(counts.values()).reduce((a, n) => a + n, 0);
  return Array.from(counts.entries())
    .map(([motivo, count]) => ({ motivo, count, pct: total > 0 ? Number(((count / total) * 100).toFixed(1)) : 0 }))
    .sort((a, b) => b.count - a.count);
}

/** Estatísticas de um template a partir do nosso próprio log de envios (soma de todas as campanhas que o usaram). */
export async function getTemplateStatsRows(templateName: string) {
  const supabaseAdmin = await admin();
  const { data: campaigns } = await supabaseAdmin.from("whatsapp_campaigns").select("id").eq("template_name", templateName);
  const campaignIds = (campaigns ?? []).map((c) => (c as { id: string }).id);
  if (campaignIds.length === 0) {
    return { enviados: 0, entregues: 0, lidos: 0, porDia: [] as { data: string; env: number; ent: number; lid: number }[] };
  }

  const { data: recipients } = await supabaseAdmin
    .from("whatsapp_campaign_recipients")
    .select("status, sent_at, delivered_at, read_at")
    .in("campaign_id", campaignIds);

  const list = recipients ?? [];
  const porDiaMap = new Map<string, { env: number; ent: number; lid: number }>();
  const bump = (date: string | null, key: "env" | "ent" | "lid") => {
    if (!date) return;
    const day = date.slice(0, 10);
    const agg = porDiaMap.get(day) ?? { env: 0, ent: 0, lid: 0 };
    agg[key]++;
    porDiaMap.set(day, agg);
  };
  for (const r of list) {
    if (r.status !== "failed") bump(r.sent_at, "env");
    bump(r.delivered_at, "ent");
    bump(r.read_at, "lid");
  }

  const porDia = Array.from(porDiaMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([data, v]) => ({ data, ...v }));

  return {
    enviados: list.filter((r) => r.status !== "failed").length,
    entregues: list.filter((r) => r.status === "delivered" || r.status === "read").length,
    lidos: list.filter((r) => r.status === "read").length,
    porDia,
  };
}

/** Duplica um template aprovado como novo rascunho (nome_copy_xxx) — Meta não deixa clonar direto. */
export async function duplicateTemplate(sourceName: string, components: unknown[], category: string, language: string) {
  const settings = await loadSettings();
  if (!settings.accessToken || !settings.wabaId) {
    return { success: false as const, error: "Configure o token de acesso e o WABA ID em Configurações." };
  }

  const newName = `${sourceName}_copy_${Date.now().toString(36)}`;
  const res = await fetch(`${META_GRAPH_BASE}/${settings.wabaId}/message_templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.accessToken}` },
    body: JSON.stringify({ name: newName, category, language, components }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) return { success: false as const, error: json?.error?.message ?? `Meta respondeu ${res.status}` };
  return { success: true as const, name: newName };
}

/** Edita o corpo de um template — se já estava aprovado, a Meta reenvia pra revisão automaticamente. */
export async function updateTemplateComponents(templateId: string, components: unknown[]) {
  const settings = await loadSettings();
  if (!settings.accessToken) return { success: false as const, error: "Configure o token de acesso em Configurações." };

  const res = await fetch(`${META_GRAPH_BASE}/${templateId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.accessToken}` },
    body: JSON.stringify({ components }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) return { success: false as const, error: json?.error?.message ?? `Meta respondeu ${res.status}` };
  return { success: true as const };
}

/** Apaga um template (todas as línguas com esse nome). */
export async function deleteTemplateByName(name: string) {
  const settings = await loadSettings();
  if (!settings.accessToken || !settings.wabaId) {
    return { success: false as const, error: "Configure o token de acesso e o WABA ID em Configurações." };
  }

  const res = await fetch(
    `${META_GRAPH_BASE}/${settings.wabaId}/message_templates?name=${encodeURIComponent(name)}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${settings.accessToken}` } },
  );
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) return { success: false as const, error: json?.error?.message ?? `Meta respondeu ${res.status}` };
  return { success: true as const };
}
