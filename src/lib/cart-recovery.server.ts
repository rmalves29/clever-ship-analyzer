/** Carrinho abandonado — leitura do banco para o menu /carrinho-abandonado. Somente leitura. */
import {
  classifyCarts,
  itemsLabel,
  summarizeCarts,
  type CartRow,
  type ClassifiedCart,
} from "./cart-recovery";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = any;

export const CART_REPORT_MAX_DAYS = 93;
const CART_EVENT_SEGMENT = "evento:carrinho_abandonado";

export type CartFlowStep = {
  id: string;
  templateName: string | null;
  waitMinutes: number;
  afterMinutes: number;
};
export type CartFlow = {
  id: string;
  name: string;
  active: boolean;
  kind: "regua" | "recuperacao";
  steps: CartFlowStep[];
};

function parseSteps(raw: unknown): CartFlowStep[] {
  const list = Array.isArray(raw) ? (raw as Rec[]) : [];
  let after = 0;
  return list
    .filter((s) => s && s["type"] === "send")
    .map((s) => {
      const wait = Number(s["waitMinutes"]) || 0;
      after += wait;
      return {
        id: String(s["id"]),
        templateName: (s["templateName"] ?? null) as string | null,
        waitMinutes: wait,
        afterMinutes: after,
      };
    });
}

async function loadFlows(): Promise<CartFlow[]> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await supabaseAdmin
    .from("whatsapp_automations")
    .select("id, nome, ativo, inativa, steps, segment_type, automation_kind, trigger_config")
    .or(`segment_type.eq.${CART_EVENT_SEGMENT},automation_kind.eq.purchase_recovery`);
  if (error) throw new Error(`Erro ao ler as automações de carrinho: ${error.message}`);
  return ((data ?? []) as Rec[]).map((a) => {
    const recovery = a["automation_kind"] === "purchase_recovery";
    return {
      id: String(a["id"]),
      name: String(a["nome"] ?? ""),
      active: recovery
        ? Boolean(a["ativo"]) && (a["trigger_config"] ?? {})["recoveryArmed"] === true
        : Boolean(a["ativo"]) && !a["inativa"],
      kind: recovery ? ("recuperacao" as const) : ("regua" as const),
      steps: recovery ? [] : parseSteps(a["steps"]),
    };
  });
}

export type CartListItem = Pick<
  ClassifiedCart,
  | "id"
  | "createdAt"
  | "total"
  | "firstName"
  | "phone"
  | "email"
  | "checkoutUrl"
  | "outcome"
  | "reason"
  | "contacted"
  | "firstContactAt"
  | "messagesSent"
  | "messagesRead"
  | "messagesFailed"
  | "runStatus"
  | "runStep"
  | "orderNumber"
  | "orderAt"
  | "orderTotal"
> & { itemsLabel: string; itemsCount: number };

export async function getCartRecoveryReport(
  input: { since: string; before: string },
  now = new Date(),
) {
  const since = new Date(input.since);
  const before = new Date(input.before);
  if (!Number.isFinite(since.getTime()) || !Number.isFinite(before.getTime()) || before <= since)
    throw new Error("Período inválido.");
  if (before.getTime() - since.getTime() > CART_REPORT_MAX_DAYS * 86_400_000)
    throw new Error(`Escolha um período de até ${CART_REPORT_MAX_DAYS} dias.`);

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const [{ data, error }, flows] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabaseAdmin as any).rpc("cart_recovery_carts", {
      p_since: since.toISOString(),
      p_before: before.toISOString(),
      p_window_days: 7,
    }),
    loadFlows(),
  ]);
  if (error) throw new Error(`Erro ao ler os carrinhos: ${error.message}`);

  const rows = (Array.isArray(data) ? data : []) as CartRow[];
  const classified = classifyCarts(rows, now);
  const carts: CartListItem[] = classified.map((c) => ({
    id: c.id,
    createdAt: c.createdAt,
    total: Number(c.total) || 0,
    firstName: c.firstName,
    phone: c.phone,
    email: c.email,
    checkoutUrl: c.checkoutUrl,
    outcome: c.outcome,
    reason: c.reason,
    contacted: c.contacted,
    firstContactAt: c.firstContactAt,
    messagesSent:
      c.messagesSent + (c.legacyInitialSentAt ? 1 : 0) + (c.legacyReminderSentAt ? 1 : 0),
    messagesRead: c.messagesRead,
    messagesFailed: c.messagesFailed,
    runStatus: c.runStatus,
    runStep: c.runStep,
    orderNumber: c.orderNumber,
    orderAt: c.orderAt,
    orderTotal: c.orderTotal === null ? null : Number(c.orderTotal) || 0,
    itemsLabel: itemsLabel(c.items),
    itemsCount: c.items.length,
  }));

  return {
    since: since.toISOString(),
    before: before.toISOString(),
    generatedAt: now.toISOString(),
    windowDays: 7,
    summary: summarizeCarts(classified),
    flows,
    carts,
  };
}

export type CartRecoveryReport = Awaited<ReturnType<typeof getCartRecoveryReport>>;
