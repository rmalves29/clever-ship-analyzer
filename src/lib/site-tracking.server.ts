/** Rastreador do site (Perfil 360, etapa 2). Recebe eventos do pixel da loja (só de quem aceitou cookies),
 *  grava em crm.site_events e liga o visitante à cliente quando ela se identifica (e-mail/telefone no checkout/login
 *  ou pop-up de captura). Nada aqui envia mensagem a cliente. */

async function admin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as any;
}

const EVENT_TYPES = new Set([
  "product_viewed",
  "collection_viewed",
  "add_to_cart",
  "checkout_started",
  "checkout_completed",
  "search",
]);

type TrackEvent = {
  type: string;
  productId?: number | string | null;
  productTitle?: string | null;
  productType?: string | null;
  collectionHandle?: string | null;
  price?: number | string | null;
  searchQuery?: string | null;
  pageUrl?: string | null;
  at?: string | null;
};

export type TrackPayload = {
  visitorToken: string;
  email?: string | null;
  phone?: string | null;
  events: TrackEvent[];
};

const str = (v: unknown, max = 300): string | null => {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

function phoneVariants(raw: string): string[] {
  const d = raw.replace(/\D/g, "");
  if (d.length < 10) return [];
  const local = d.startsWith("55") && d.length >= 12 ? d.slice(2) : d;
  return Array.from(new Set([d, local, `55${local}`, `+55${local}`]));
}

async function resolveCustomer(email: string | null, phone: string | null): Promise<string | null> {
  const db = await admin();
  if (email && /^[^@\s]+@[^@\s]+$/.test(email)) {
    const { data } = await db.from("shopify_customers").select("id").ilike("email", email.toLowerCase()).limit(1).maybeSingle();
    if (data?.id) return data.id as string;
  }
  if (phone) {
    const variants = phoneVariants(phone);
    if (variants.length) {
      const { data } = await db.from("shopify_customers").select("id").in("phone", variants).limit(1).maybeSingle();
      if (data?.id) return data.id as string;
    }
  }
  return null;
}

export async function recordTrackEvents(payload: TrackPayload): Promise<{ stored: number }> {
  const token = str(payload.visitorToken, 80);
  if (!token) return { stored: 0 };
  const db = await admin();
  const now = new Date().toISOString();

  const rows = (payload.events ?? [])
    .slice(0, 20)
    .filter((e) => e && EVENT_TYPES.has(String(e.type)))
    .map((e) => {
      const pid = Number(e.productId);
      const price = Number(e.price);
      const at = e.at ? new Date(e.at) : null;
      return {
        visitor_token: token,
        event_type: e.type,
        product_id: Number.isFinite(pid) && pid > 0 ? pid : null,
        product_title: str(e.productTitle),
        product_type: str(e.productType, 120),
        collection_handle: str(e.collectionHandle, 120),
        price: Number.isFinite(price) && price >= 0 ? price : null,
        search_query: str(e.searchQuery, 120),
        page_url: str(e.pageUrl, 500),
        occurred_at: at && !Number.isNaN(at.getTime()) && at.getTime() <= Date.now() + 60000 ? at.toISOString() : now,
      };
    });
  if (rows.length) await db.from("site_events").insert(rows);

  // Liga visitante -> cliente: por e-mail/telefone informados agora ou pelo pop-up de captura (visitor_token).
  const { data: visitor } = await db.from("site_visitors").select("customer_row_id").eq("visitor_token", token).maybeSingle();
  let customerId: string | null = visitor?.customer_row_id ?? null;
  if (!customerId) {
    customerId = await resolveCustomer(str(payload.email), str(payload.phone));
    if (!customerId) {
      const { data: lead } = await db.from("popup_leads").select("customer_row_id").eq("visitor_token", token).maybeSingle();
      customerId = lead?.customer_row_id ?? null;
    }
  }
  await db.from("site_visitors").upsert(
    {
      visitor_token: token,
      customer_row_id: customerId,
      last_seen_at: now,
      ...(customerId && !visitor?.customer_row_id ? { identified_at: now } : {}),
    },
    { onConflict: "visitor_token" },
  );
  return { stored: rows.length };
}
