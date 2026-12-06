/**
 * Carrinho abandonado — parte PURA (sem banco): classifica cada carrinho e monta o resumo do período.
 * Os dados vêm de crm.cart_recovery_carts (uma linha por carrinho, já cruzada com mensagens e pedidos).
 *
 * Regras:
 *  - "Recuperado" = pedido pago do mesmo cliente DEPOIS da 1ª mensagem (até 7 dias após o carrinho).
 *    É compra depois da mensagem, não prova de que a mensagem causou a compra (isso exige grupo de controle).
 *  - "Comprou sem mensagem" = pedido pago sem mensagem antes dele.
 *  - "Em andamento" = carrinho recente ainda dentro da régua.
 *  - "Não comprou" = recebeu mensagem e não comprou.
 *  - "Sem contato" = não comprou e nenhuma mensagem saiu, com o motivo.
 */

export const IN_PROGRESS_MAX_AGE_HOURS = 72;
/** Carrinho novo sem execução ainda: a régua espera antes da 1ª mensagem e só envia em horário comercial. */
export const ENROLL_GRACE_HOURS = 24;

export type CartItem = { title: string | null; quantity?: unknown; price?: unknown };
export type CartStep = {
  step: string | null;
  status: string;
  sentAt: string | null;
  error: string | null;
};

export type CartRow = {
  id: string;
  createdAt: string;
  total: number;
  customerId: string | null;
  firstName: string | null;
  phone: string | null;
  email: string | null;
  checkoutUrl: string | null;
  completedAt: string | null;
  items: CartItem[];
  blockedTag: boolean;
  runStatus: string | null;
  runReason: string | null;
  runStep: string | null;
  runEnrolledAt: string | null;
  messagesSent: number;
  messagesRead: number;
  messagesFailed: number;
  messagesQueued: number;
  firstSentAt: string | null;
  steps: CartStep[];
  legacyStatus: string | null;
  legacyReason: string | null;
  legacyInitialSentAt: string | null;
  legacyReminderSentAt: string | null;
  orderId: string | null;
  orderNumber: string | number | null;
  orderAt: string | null;
  orderTotal: number | null;
};

export type CartOutcome =
  "recovered" | "bought_alone" | "in_progress" | "no_purchase" | "not_contacted";

export const OUTCOME_LABEL: Record<CartOutcome, string> = {
  recovered: "Comprou depois da mensagem",
  bought_alone: "Comprou sem mensagem",
  in_progress: "Em andamento",
  no_purchase: "Recebeu e não comprou",
  not_contacted: "Sem contato",
};

export type NotContactedReason =
  "no_phone" | "blocked_tag" | "unpaid_order" | "send_failed" | "stuck" | "not_enrolled" | "other";

export const REASON_LABEL: Record<NotContactedReason, string> = {
  no_phone: "Sem telefone válido",
  blocked_tag: "Contato marcado como sem automação",
  unpaid_order: "Gerou pedido que não foi pago (Pix)",
  send_failed: "Falha no envio",
  stuck: "Ficou parado na fila",
  not_enrolled: "Não entrou na régua",
  other: "Saiu da régua por outro motivo",
};

const SENT_STATES = new Set(["sent", "delivered", "read"]);
const OPEN_RUN_STATES = new Set(["pending_approval", "active", "waiting_send"]);
const HOUR = 3_600_000;

const time = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

export function hasValidPhone(phone: string | null | undefined): boolean {
  const digits = String(phone ?? "").replace(/\D/g, "");
  return digits.length >= 10 && digits.length <= 15;
}

/** Primeira mensagem que saiu de fato (régua atual ou fluxo antigo de recuperação). */
export function firstContactAt(cart: CartRow): string | null {
  const candidates = [cart.messagesSent > 0 ? cart.firstSentAt : null, cart.legacyInitialSentAt]
    .map((iso) => ({ iso, t: time(iso) }))
    .filter((c): c is { iso: string; t: number } => c.t !== null)
    .sort((a, b) => a.t - b.t);
  return candidates[0]?.iso ?? null;
}

export type CartClassification = {
  outcome: CartOutcome;
  contacted: boolean;
  firstContactAt: string | null;
  reason: NotContactedReason | null;
  /** Última etapa enviada antes da compra (só em "recovered"). */
  creditedStep: string | null;
};

function notContactedReason(cart: CartRow): NotContactedReason {
  if (!hasValidPhone(cart.phone)) return "no_phone";
  const reason = `${cart.runReason ?? ""} ${cart.legacyReason ?? ""}`.toLowerCase();
  if (cart.blockedTag || /sem[ -]automa/.test(reason)) return "blocked_tag";
  if (/fez um pedido|pix pendente|pedido posterior|pedido original/.test(reason))
    return "unpaid_order";
  if (cart.messagesFailed > 0 || cart.runStatus === "failed" || cart.legacyStatus === "failed")
    return "send_failed";
  if (cart.runStatus && OPEN_RUN_STATES.has(cart.runStatus)) return "stuck";
  if (cart.messagesQueued > 0) return "stuck";
  if (!cart.runStatus && !cart.legacyStatus) return "not_enrolled";
  return "other";
}

export function classifyCart(cart: CartRow, now: Date): CartClassification {
  const contactIso = firstContactAt(cart);
  const contactT = time(contactIso);
  const orderT = time(cart.orderAt);
  const createdT = time(cart.createdAt) ?? now.getTime();
  const ageHours = (now.getTime() - createdT) / HOUR;
  const contacted = contactT !== null;
  const base = { contacted, firstContactAt: contactIso, reason: null, creditedStep: null };

  if (cart.orderId && orderT !== null) {
    if (contactT !== null && orderT >= contactT) {
      const sentBefore = cart.steps
        .filter((s) => SENT_STATES.has(s.status) && (time(s.sentAt) ?? Infinity) <= orderT)
        .sort((a, b) => (time(a.sentAt) ?? 0) - (time(b.sentAt) ?? 0));
      const credited =
        sentBefore[sentBefore.length - 1]?.step ??
        (cart.legacyInitialSentAt ? "recovery_initial" : null);
      return { ...base, outcome: "recovered", creditedStep: credited };
    }
    return { ...base, outcome: "bought_alone" };
  }
  if (cart.completedAt) return { ...base, outcome: "bought_alone" };

  const runOpen = Boolean(cart.runStatus && OPEN_RUN_STATES.has(cart.runStatus));
  const legacyOpen = Boolean(
    cart.legacyStatus &&
    ["pending", "queued_initial", "waiting_reminder", "queued_reminder"].includes(
      cart.legacyStatus,
    ),
  );
  if (ageHours < IN_PROGRESS_MAX_AGE_HOURS && (runOpen || legacyOpen || cart.messagesQueued > 0))
    return { ...base, outcome: "in_progress" };
  if (
    !contacted &&
    !cart.runStatus &&
    !cart.legacyStatus &&
    ageHours < ENROLL_GRACE_HOURS &&
    hasValidPhone(cart.phone) &&
    !cart.blockedTag
  ) {
    return { ...base, outcome: "in_progress" };
  }
  if (contacted) return { ...base, outcome: "no_purchase" };
  return { ...base, outcome: "not_contacted", reason: notContactedReason(cart) };
}

// ---------------------------------------------------------------------------
// Resumo do período
// ---------------------------------------------------------------------------

export type Bucket = { count: number; value: number };

export type StepStat = {
  step: string;
  sent: number;
  read: number;
  failed: number;
  purchases: number;
  revenue: number;
};
export type DayStat = {
  day: string;
  carts: number;
  value: number;
  contacted: number;
  recovered: number;
  boughtAlone: number;
};
export type ProductStat = { title: string; carts: number; value: number };
export type BandStat = { label: string; carts: number; bought: number; lostValue: number };
export type ReasonStat = {
  reason: NotContactedReason;
  label: string;
  count: number;
  value: number;
};

export type CartSummary = {
  carts: Bucket;
  withPhone: number;
  enrolled: number;
  contacted: Bucket;
  read: number;
  /** Pedido pago depois da 1ª mensagem. `value` = valor dos pedidos. */
  recovered: Bucket;
  /** Pedido pago sem mensagem antes. `value` = valor dos pedidos. */
  boughtAlone: Bucket;
  inProgress: Bucket;
  noPurchase: Bucket;
  notContacted: Bucket;
  /** Não comprou (com ou sem mensagem), fora os em andamento. `value` = valor dos carrinhos. */
  lost: Bucket;
  offHours: number;
  reasons: ReasonStat[];
  steps: StepStat[];
  byDay: DayStat[];
  topProducts: ProductStat[];
  bands: BandStat[];
};

const BANDS: Array<{ label: string; max: number }> = [
  { label: "Até R$ 100", max: 100 },
  { label: "R$ 100 a 200", max: 200 },
  { label: "R$ 200 a 400", max: 400 },
  { label: "Acima de R$ 400", max: Infinity },
];

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Dia (YYYY-MM-DD) e hora no relógio de Brasília, sem horário de verão. */
export function brtParts(iso: string): { day: string; hour: number } {
  const local = new Date((time(iso) ?? 0) - 3 * HOUR);
  return { day: local.toISOString().slice(0, 10), hour: local.getUTCHours() };
}

export type ClassifiedCart = CartRow & CartClassification;

export function classifyCarts(carts: CartRow[], now: Date): ClassifiedCart[] {
  return carts.map((c) => ({ ...c, ...classifyCart(c, now) }));
}

export function summarizeCarts(carts: ClassifiedCart[]): CartSummary {
  const bucket = (): Bucket => ({ count: 0, value: 0 });
  const add = (b: Bucket, value: number) => {
    b.count += 1;
    b.value += value;
  };
  const s: CartSummary = {
    carts: bucket(),
    withPhone: 0,
    enrolled: 0,
    contacted: bucket(),
    read: 0,
    recovered: bucket(),
    boughtAlone: bucket(),
    inProgress: bucket(),
    noPurchase: bucket(),
    notContacted: bucket(),
    lost: bucket(),
    offHours: 0,
    reasons: [],
    steps: [],
    byDay: [],
    topProducts: [],
    bands: BANDS.map((b) => ({ label: b.label, carts: 0, bought: 0, lostValue: 0 })),
  };
  const reasons = new Map<NotContactedReason, Bucket>();
  const steps = new Map<string, StepStat>();
  const days = new Map<string, DayStat>();
  const products = new Map<string, ProductStat>();
  const stepStat = (step: string) => {
    let stat = steps.get(step);
    if (!stat) {
      stat = { step, sent: 0, read: 0, failed: 0, purchases: 0, revenue: 0 };
      steps.set(step, stat);
    }
    return stat;
  };

  for (const c of carts) {
    const total = Number(c.total) || 0;
    const orderTotal = Number(c.orderTotal) || 0;
    const { day, hour } = brtParts(c.createdAt);
    add(s.carts, total);
    if (hasValidPhone(c.phone)) s.withPhone += 1;
    if (c.runStatus || c.legacyStatus) s.enrolled += 1;
    if (c.contacted) add(s.contacted, total);
    if (c.messagesRead > 0) s.read += 1;
    if (hour < 9 || hour >= 19) s.offHours += 1;

    let dayStat = days.get(day);
    if (!dayStat) {
      dayStat = { day, carts: 0, value: 0, contacted: 0, recovered: 0, boughtAlone: 0 };
      days.set(day, dayStat);
    }
    dayStat.carts += 1;
    dayStat.value += total;
    if (c.contacted) dayStat.contacted += 1;

    const band = s.bands[BANDS.findIndex((b) => total < b.max)] ?? s.bands[s.bands.length - 1]!;
    band.carts += 1;

    for (const step of c.steps) {
      if (!step.step) continue;
      const stat = stepStat(step.step);
      if (SENT_STATES.has(step.status)) stat.sent += 1;
      if (step.status === "read") stat.read += 1;
      if (step.status === "failed") stat.failed += 1;
    }

    const bought = c.outcome === "recovered" || c.outcome === "bought_alone";
    if (c.outcome === "recovered") {
      add(s.recovered, orderTotal);
      dayStat.recovered += 1;
      if (c.creditedStep) {
        const stat = stepStat(c.creditedStep);
        stat.purchases += 1;
        stat.revenue += orderTotal;
      }
    } else if (c.outcome === "bought_alone") {
      add(s.boughtAlone, orderTotal);
      dayStat.boughtAlone += 1;
    } else if (c.outcome === "in_progress") {
      add(s.inProgress, total);
    } else if (c.outcome === "no_purchase") {
      add(s.noPurchase, total);
    } else {
      add(s.notContacted, total);
      const key = c.reason ?? "other";
      const b = reasons.get(key) ?? bucket();
      add(b, total);
      reasons.set(key, b);
    }
    if (bought) band.bought += 1;

    if (c.outcome === "no_purchase" || c.outcome === "not_contacted") {
      add(s.lost, total);
      band.lostValue += total;
      const seen = new Set<string>();
      for (const item of c.items) {
        const title = (item.title ?? "").trim();
        if (!title || seen.has(title)) continue;
        seen.add(title);
        const stat = products.get(title) ?? { title, carts: 0, value: 0 };
        stat.carts += 1;
        stat.value += (Number(item.price) || 0) * (Number(item.quantity) || 1);
        products.set(title, stat);
      }
    }
  }

  for (const b of [
    s.carts,
    s.contacted,
    s.recovered,
    s.boughtAlone,
    s.inProgress,
    s.noPurchase,
    s.notContacted,
    s.lost,
  ])
    b.value = round2(b.value);
  s.reasons = [...reasons.entries()]
    .map(([reason, b]) => ({
      reason,
      label: REASON_LABEL[reason],
      count: b.count,
      value: round2(b.value),
    }))
    .sort((a, b) => b.value - a.value);
  s.steps = [...steps.values()]
    .map((st) => ({ ...st, revenue: round2(st.revenue) }))
    .sort((a, b) => a.step.localeCompare(b.step));
  s.byDay = [...days.values()]
    .map((d) => ({ ...d, value: round2(d.value) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  s.topProducts = [...products.values()]
    .map((p) => ({ ...p, value: round2(p.value) }))
    .sort((a, b) => b.carts - a.carts || b.value - a.value)
    .slice(0, 10);
  s.bands = s.bands.map((b) => ({ ...b, lostValue: round2(b.lostValue) }));
  return s;
}

/** Texto curto dos itens para a lista ("Brinco X, Colar Y +2"). */
export function itemsLabel(items: CartItem[], max = 2): string {
  const titles = items.map((i) => (i.title ?? "").trim()).filter(Boolean);
  if (titles.length === 0) return "—";
  const shown = titles.slice(0, max).join(", ");
  return titles.length > max ? `${shown} +${titles.length - max}` : shown;
}
