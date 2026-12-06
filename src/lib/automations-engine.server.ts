/** Motor real das automações de WhatsApp: enrollment por segmento, sequência de etapas
 *  (esperar + enviar) e estado por cliente. */

import {
  STUCK_RUN_MIN_MINUTES,
  STUCK_RUN_REASON,
  automationDeliveryAction,
  automationRunEventKey,
  decideStuckRun,
  pickWaitingRun,
} from "./whatsapp-automation-delivery-state";
import { decideAutomationReentry } from "./whatsapp-automation-reentry";
import { resolveWaitInput } from "./automation-wait";
import { startOfBrazilDay } from "./brazil-day";
import { alignToSendTime, parseCampaignTag, parseSendTime, parseStepAudience, type StepAudience, isWithinSendWindow } from "./automation-step-options";
import { parseEventTrigger, type EventTrigger } from "./automation-events";
import type { EventTarget } from "./automation-events.server";
import {
  CASHBACK_REMINDER_MIN_AMOUNT,
  parseCashbackSendSchedule,
  pickInitialCashbackStep,
  pickNextCashbackStep,
  type CashbackSendSchedule,
} from "./cashback-automation-schedule";

export type SendStep = {
  id: string;
  type: "send";
  waitMinutes: number;
  waitValue?: number;
  waitUnit?: "minutes" | "days";
  templateName: string;
  templateLanguage: string;
  messageType: "marketing" | "utility";
  bodyParams: string[];
  bodyParamTokens: string[];
  couponCode: string | null;
  schedule?: CashbackSendSchedule;
  /** Horário do dia (Brasília, "HH:MM") em que a etapa envia, depois da espera. */
  sendTime?: string;
  /** Filtro de público desta etapa: só recebe quem também está neste segmento/lista. */
  audience?: StepAudience;
  /** Tag da campanha criada por esta etapa (rastreio nos relatórios). */
  campaignTag?: string;
  /** Esta etapa só envia depois de alguém aprovar o lote. */
  requireApproval?: boolean;
  nextStepId: string | null;
};

/** windowDays: undefined = regra antiga (pedido feito depois que o cliente entrou na automação);
 *  null/0 = pedido pago hoje; N = pedido pago de N dias atrás até hoje (dias de calendário, horário de Brasília). */
export type DecisionCondition =
  | { kind: "novo_pedido"; windowDays?: number | null }
  | { kind: "pedido_status"; field: "financial_status" | "fulfillment_status"; value: string }
  | { kind: "segmento"; segmentType: string; segmentId?: string }
  | { kind: "valor_pedido"; operator: "gt" | "gte" | "lt" | "lte"; value: number }
  | { kind: "localizacao"; field: "city" | "province"; value: string }
  | { kind: "tag"; value: string };

export type DecisionStep = {
  id: string;
  type: "decision";
  condition: DecisionCondition;
  yesStepId: string | null;
  noStepId: string | null;
};

export type AutomationStep = SendStep | DecisionStep;

async function admin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

export async function getAutomationTickSecret(): Promise<string | null> {
  const supabaseAdmin = await admin();
  const { data } = await supabaseAdmin.from("store_settings").select("automation_tick_secret").limit(1).maybeSingle();
  return ((data as { automation_tick_secret: string | null } | null)?.automation_tick_secret) ?? null;
}

type RawStep = {
  id?: unknown;
  type?: unknown;
  waitMinutes?: unknown;
  waitValue?: unknown;
  waitUnit?: unknown;
  templateName?: unknown;
  templateLanguage?: unknown;
  messageType?: unknown;
  bodyParams?: unknown;
  bodyParamTokens?: unknown;
  couponCode?: unknown;
  schedule?: unknown;
  sendTime?: unknown;
  audience?: unknown;
  campaignTag?: unknown;
  requireApproval?: unknown;
  nextStepId?: unknown;
  condition?: unknown;
  yesStepId?: unknown;
  noStepId?: unknown;
};

function parseCondition(raw: unknown): DecisionCondition {
  const c = (raw ?? {}) as Record<string, unknown>;
  if (c["kind"] === "pedido_status") {
    return {
      kind: "pedido_status",
      field: c["field"] === "fulfillment_status" ? "fulfillment_status" : "financial_status",
      value: String(c["value"] ?? ""),
    };
  }
  if (c["kind"] === "segmento") {
    const segmentId = c["segmentId"] ? String(c["segmentId"]) : undefined;
    return {
      kind: "segmento",
      segmentType: String(c["segmentType"] ?? ""),
      ...(segmentId ? { segmentId } : {}),
    };
  }
  if (c["kind"] === "valor_pedido") {
    const op = c["operator"];
    return {
      kind: "valor_pedido",
      operator: op === "gte" || op === "lt" || op === "lte" ? op : "gt",
      value: Number(c["value"] ?? 0),
    };
  }
  if (c["kind"] === "localizacao") {
    return {
      kind: "localizacao",
      field: c["field"] === "province" ? "province" : "city",
      value: String(c["value"] ?? ""),
    };
  }
  if (c["kind"] === "tag") return { kind: "tag", value: String(c["value"] ?? "") };
  const rawWindow = c["windowDays"];
  if (rawWindow === undefined) return { kind: "novo_pedido" };
  if (rawWindow === null || rawWindow === "" || !Number.isFinite(Number(rawWindow))) return { kind: "novo_pedido", windowDays: null };
  return { kind: "novo_pedido", windowDays: Math.min(Math.max(Math.trunc(Number(rawWindow)), 0), 365) };
}

export function parseSteps(raw: unknown): AutomationStep[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is RawStep => typeof s === "object" && s !== null)
    .map((s): AutomationStep | null => {
      const id = String(s.id ?? "");
      if (!id) return null;
      if (s.type === "decision") {
        return {
          id,
          type: "decision",
          condition: parseCondition(s.condition),
          yesStepId: s.yesStepId ? String(s.yesStepId) : null,
          noStepId: s.noStepId ? String(s.noStepId) : null,
        };
      }
      const templateName = String(s.templateName ?? "");
      if (!templateName) return null;
      const resolved = resolveWaitInput(s);
      const schedule = parseCashbackSendSchedule(s.schedule);
      return {
        id,
        type: "send",
        waitMinutes: resolved.waitMinutes,
        waitValue: resolved.waitValue,
        waitUnit: resolved.waitUnit,
        templateName,
        templateLanguage: String(s.templateLanguage ?? "pt_BR"),
        messageType: s.messageType === "utility" ? "utility" : "marketing",
        bodyParams: Array.isArray(s.bodyParams) ? (s.bodyParams as string[]) : [],
        bodyParamTokens: Array.isArray(s.bodyParamTokens) ? (s.bodyParamTokens as string[]) : [],
        couponCode: (s.couponCode ?? null) as string | null,
        ...(schedule ? { schedule } : {}),
        ...(parseSendTime(s.sendTime) ? { sendTime: parseSendTime(s.sendTime) as string } : {}),
        ...(parseStepAudience(s.audience) ? { audience: parseStepAudience(s.audience) as StepAudience } : {}),
        ...(parseCampaignTag(s.campaignTag) ? { campaignTag: parseCampaignTag(s.campaignTag) as string } : {}),
        ...(s.requireApproval === true ? { requireApproval: true } : {}),
        nextStepId: s.nextStepId ? String(s.nextStepId) : null,
      };
    })
    .filter((s): s is AutomationStep => s !== null);
}

export async function evaluateDecision(
  condition: DecisionCondition,
  run: { customer_id: string; enrolled_at: string },
): Promise<boolean> {
  const supabaseAdmin = await admin();

  if (condition.kind === "novo_pedido") {
    // Só conta pedido PAGO e não cancelado (antes qualquer pedido novo — PIX pendente, rascunho,
    // cancelado — virava "Sim").
    let query = supabaseAdmin
      .from("shopify_orders")
      .select("id")
      .eq("customer_id", run.customer_id)
      .in("financial_status", ["PAID", "PARTIALLY_PAID"])
      .is("cancelled_at", null);
    if (condition.windowDays === undefined) {
      // Automações antigas: mantém "depois que entrou na automação".
      query = query.gt("created_at", run.enrolled_at);
    } else {
      // Prazo em dias de calendário: vazio/0 = hoje, 1 = ontem e hoje, 2 = anteontem até hoje...
      const since = startOfBrazilDay(condition.windowDays ?? 0).toISOString();
      query = query.or(`created_at.gte.${since},processed_at.gte.${since}`);
    }
    const { data } = await query.limit(1);
    return (data ?? []).length > 0;
  }

  if (condition.kind === "pedido_status") {
    const { data } = await supabaseAdmin
      .from("shopify_orders")
      .select("financial_status, fulfillment_status")
      .eq("customer_id", run.customer_id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const order = data as { financial_status: string | null; fulfillment_status: string | null } | null;
    if (!order) return false;
    return (condition.field === "fulfillment_status" ? order.fulfillment_status : order.financial_status) === condition.value;
  }

  if (condition.kind === "valor_pedido") {
    const { data } = await supabaseAdmin
      .from("shopify_orders")
      .select("total_price")
      .eq("customer_id", run.customer_id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const total = Number((data as { total_price: number | null } | null)?.total_price ?? 0);
    if (condition.operator === "gt") return total > condition.value;
    if (condition.operator === "gte") return total >= condition.value;
    if (condition.operator === "lt") return total < condition.value;
    return total <= condition.value;
  }

  if (condition.kind === "localizacao") {
    const { data } = await supabaseAdmin
      .from("shopify_customers")
      .select("city, province")
      .eq("id", run.customer_id)
      .maybeSingle();
    const val = String((data as { city: string | null; province: string | null } | null)?.[condition.field] ?? "").toLowerCase();
    return val === condition.value.trim().toLowerCase();
  }

  if (condition.kind === "tag") {
    const { data } = await supabaseAdmin.from("shopify_customers").select("tags, tags_custom").eq("id", run.customer_id).maybeSingle();
    const row = data as { tags: string[] | null; tags_custom: string[] | null } | null;
    const tags = [...(row?.tags ?? []), ...(row?.tags_custom ?? [])].map((t) => t.toLowerCase());
    return tags.includes(condition.value.trim().toLowerCase());
  }

  const { resolveWhatsappSegmentCustomerIds } = await import("./whatsapp-segment-resolver.server");
  const ids = await resolveWhatsappSegmentCustomerIds(condition.segmentType, condition.segmentId);
  return ids.includes(run.customer_id);
}

export async function resolveNextActiveStep(
  steps: AutomationStep[],
  startStepId: string | null,
  run: { customer_id: string; enrolled_at: string },
): Promise<SendStep | null> {
  let currentId = startStepId;
  let guard = 0;
  while (currentId && guard < 50) {
    guard++;
    const step = steps.find((s) => s.id === currentId);
    if (!step) return null;
    if (step.type === "send") return step;
    const isYes = await evaluateDecision(step.condition, run);
    currentId = isYes ? step.yesStepId : step.noStepId;
  }
  return null;
}

const OPEN_RUN_STATUSES = ["pending_approval", "active", "waiting_send"] as const;
const SPECIAL_QUERY_PAGE_SIZE = 500;

function getAutomationKind(automation: any): "segment" | "rfm" | "cashback" {
  if (automation?.automation_kind === "rfm" || automation?.automation_kind === "cashback") {
    return automation.automation_kind;
  }
  return "segment";
}

async function exitOtherRFMRuns(customerIds: string[]): Promise<void> {
  if (customerIds.length === 0) return;
  const supabaseAdmin = await admin();
  const { data: automationRows } = await (supabaseAdmin.from("whatsapp_automations") as any)
    .select("id")
    .eq("automation_kind", "rfm");
  const automationIds = (automationRows ?? []).map((row: any) => String(row.id));
  if (automationIds.length === 0) return;

  for (let start = 0; start < customerIds.length; start += 200) {
    const batch = customerIds.slice(start, start + 200);
    const { data: runs } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
      .select("id")
      .in("automation_id", automationIds)
      .in("customer_id", batch)
      .in("status", [...OPEN_RUN_STATUSES]);
    await markRunsExited(
      (runs ?? []).map((run: any) => String(run.id)),
      "Cliente entrou em outro segmento RFM.",
    );
  }
}

async function enrollRFMCustomers(automation: any, steps: AutomationStep[]): Promise<number> {
  const segment = String(automation?.trigger_config?.rfmSegment ?? "").trim();
  const firstStep = steps[0];
  if (!segment || !firstStep || firstStep.type !== "send") return 0;

  const supabaseAdmin = await admin();
  const rows: Array<{ id: string; phone: string; rfm_segment_changed_at: string | null }> = [];
  for (let page = 0; ; page++) {
    const { data, error } = await (supabaseAdmin.from("shopify_customers") as any)
      .select("id, phone, rfm_segment_changed_at")
      .eq("rfm_segment", segment)
      .not("phone", "is", null)
      .order("id", { ascending: true })
      .range(page * SPECIAL_QUERY_PAGE_SIZE, page * SPECIAL_QUERY_PAGE_SIZE + SPECIAL_QUERY_PAGE_SIZE - 1);
    if (error) throw new Error(`Erro ao carregar clientes RFM (${segment}): ${error.message}`);
    if (!data?.length) break;
    rows.push(...data);
    if (data.length < SPECIAL_QUERY_PAGE_SIZE) break;
  }
  if (rows.length === 0) return 0;

  const { toE164 } = await import("./whatsapp-meta.server");
  const valid = rows
    .map((row) => ({ ...row, phone: toE164(row.phone) }))
    .filter((row) => row.phone && row.phone.length >= 12);
  if (valid.length === 0) return 0;

  const { data: existingRows, error: existingError } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
    .select("customer_id, enrollment_key")
    .eq("automation_id", automation.id);
  if (existingError) throw new Error(`Erro ao consultar entradas RFM: ${existingError.message}`);
  const existingKeys = new Set(
    (existingRows ?? []).map((row: any) => `${String(row.customer_id)}|${String(row.enrollment_key)}`),
  );

  const candidates = valid.flatMap((row) => {
    const entryAt = row.rfm_segment_changed_at || "legacy";
    const enrollmentKey = `rfm-entry:${entryAt}`;
    return existingKeys.has(`${row.id}|${enrollmentKey}`) ? [] : [{ ...row, enrollmentKey }];
  });
  if (candidates.length === 0) return 0;

  await exitOtherRFMRuns(candidates.map((row) => row.id));
  const { captureAutomationEventContext } = await import("./whatsapp-automation-context.server");
  const inserts = await Promise.all(
    candidates.map(async (row) => {
      const captured = await captureAutomationEventContext(row.id);
      const entryTime = new Date(row.rfm_segment_changed_at ?? Date.now()).getTime();
      const dueTime = Number.isFinite(entryTime)
        ? Math.max(Date.now(), entryTime + firstStep.waitMinutes * 60_000)
        : Date.now() + firstStep.waitMinutes * 60_000;
      return {
        automation_id: automation.id,
        customer_id: row.id,
        phone: row.phone,
        status: "active",
        current_step_id: firstStep.id,
        next_run_at: new Date(dueTime).toISOString(),
        event_context: { ...captured.context, automationEnrollmentKey: row.enrollmentKey },
        context_key: captured.contextKey,
        enrollment_key: row.enrollmentKey,
      };
    }),
  );
  const { error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any).upsert(inserts, {
    onConflict: "automation_id,customer_id,enrollment_key",
    ignoreDuplicates: true,
  });
  if (error) throw new Error(`Erro ao matricular clientes RFM: ${error.message}`);
  return inserts.length;
}

async function enrollCashbackCustomers(automation: any, steps: AutomationStep[]): Promise<number> {
  const sendSteps = steps.filter((step): step is SendStep => step.type === "send");
  const firstStep = sendSteps[0];
  if (!firstStep || !firstStep.schedule) return 0;

  const supabaseAdmin = await admin();
  const now = new Date();
  const coupons: Array<{
    id: number;
    shopify_order_id: string;
    customer_row_id: string;
    starts_at: string;
    ends_at: string;
  }> = [];
  for (let page = 0; ; page++) {
    const { data, error } = await (supabaseAdmin.from("cashback_coupons") as any)
      .select("id, shopify_order_id, customer_row_id, starts_at, ends_at")
      .in("status", ["pending", "active"])
      .not("customer_row_id", "is", null)
      .gt("ends_at", now.toISOString())
      .gte("cashback_amount", CASHBACK_REMINDER_MIN_AMOUNT)
      .order("id", { ascending: true })
      .range(page * SPECIAL_QUERY_PAGE_SIZE, page * SPECIAL_QUERY_PAGE_SIZE + SPECIAL_QUERY_PAGE_SIZE - 1);
    if (error) throw new Error(`Erro ao carregar cashbacks para lembrete: ${error.message}`);
    if (!data?.length) break;
    coupons.push(...data);
    if (data.length < SPECIAL_QUERY_PAGE_SIZE) break;
  }
  if (coupons.length === 0) return 0;

  const { data: existingRows, error: existingError } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
    .select("customer_id, enrollment_key, status")
    .eq("automation_id", automation.id);
  if (existingError) throw new Error(`Erro ao consultar lembretes de cashback: ${existingError.message}`);
  const existingKeys = new Set((existingRows ?? []).map((row: any) => String(row.enrollment_key)));
  const customersWithOpenRun = new Set(
    (existingRows ?? [])
      .filter((row: any) => OPEN_RUN_STATUSES.includes(row.status))
      .map((row: any) => String(row.customer_id)),
  );
  const reservedCustomers = new Set(customersWithOpenRun);
  const pendingCoupons = coupons
    .sort((a, b) => new Date(a.ends_at).getTime() - new Date(b.ends_at).getTime())
    .filter((coupon) => {
      if (existingKeys.has(`cashback:${coupon.id}`) || reservedCustomers.has(coupon.customer_row_id)) return false;
      reservedCustomers.add(coupon.customer_row_id);
      return true;
    });
  if (pendingCoupons.length === 0) return 0;

  const customerIds = [...new Set(pendingCoupons.map((coupon) => coupon.customer_row_id))];
  const phones = new Map<string, string>();
  const { toE164 } = await import("./whatsapp-meta.server");
  for (let start = 0; start < customerIds.length; start += 200) {
    const { data } = await (supabaseAdmin.from("shopify_customers") as any)
      .select("id, phone")
      .in("id", customerIds.slice(start, start + 200));
    for (const customer of data ?? []) {
      const phone = toE164(customer.phone);
      if (phone && phone.length >= 12) phones.set(String(customer.id), phone);
    }
  }

  const { captureAutomationEventContext } = await import("./whatsapp-automation-context.server");
  const inserts = (
    await Promise.all(
      pendingCoupons.map(async (coupon) => {
        const phone = phones.get(coupon.customer_row_id);
        if (!phone) return null;
        const captured = await captureAutomationEventContext(coupon.customer_row_id, {
          orderId: coupon.shopify_order_id,
        });
        if (!captured.context.cashback) return null;
        const picked = pickInitialCashbackStep(sendSteps, firstStep.id, captured.context, now);
        if (!picked) return null;
        return {
          automation_id: automation.id,
          customer_id: coupon.customer_row_id,
          phone,
          status: "active",
          current_step_id: picked.step.id,
          next_run_at: picked.dueAt.toISOString(),
          event_context: {
            ...captured.context,
            automationEnrollmentKey: `cashback:${coupon.id}`,
          },
          context_key: captured.contextKey,
          enrollment_key: `cashback:${coupon.id}`,
        };
      }),
    )
  ).filter((row): row is NonNullable<typeof row> => Boolean(row));
  if (inserts.length === 0) return 0;

  const { error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any).upsert(inserts, {
    onConflict: "automation_id,customer_id,enrollment_key",
    ignoreDuplicates: true,
  });
  if (error) throw new Error(`Erro ao matricular lembretes de cashback: ${error.message}`);
  return inserts.length;
}

async function markRunsExited(runIds: string[], reason: string): Promise<number> {
  if (runIds.length === 0) return 0;
  const supabaseAdmin = await admin();
  let updated = 0;
  for (let start = 0; start < runIds.length; start += 200) {
    const ids = runIds.slice(start, start + 200);
    const { data: openRuns } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
      .select("id, campaign_id, customer_id, event_context")
      .in("id", ids)
      .in("status", [...OPEN_RUN_STATUSES]);
    const { data, error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
      .update({
        status: "exited",
        next_run_at: null,
        completed_at: new Date().toISOString(),
        last_error: reason,
        updated_at: new Date().toISOString(),
      })
      .in("id", ids)
      .in("status", [...OPEN_RUN_STATUSES])
      .select("id");
    if (error) throw new Error(`Erro ao encerrar execucao de automacao: ${error.message}`);
    updated += data?.length ?? 0;

    // Se a mensagem ainda não saiu do worker, cancela o job correspondente. Um job já
    // marcado como "sending" pode estar em trânsito e não é alterado para evitar corrida.
    for (const run of openRuns ?? []) {
      if (!run.campaign_id) continue;
      const eventKey = String(
        run.event_context?.automationEnrollmentKey ??
          run.event_context?.order?.id ??
          run.event_context?.checkout?.id ??
          "",
      );
      let recipientQuery = (supabaseAdmin.from("wa_campaign_recipients") as any)
        .select("id")
        .eq("campaign_id", run.campaign_id)
        .eq("customer_id", run.customer_id);
      recipientQuery = eventKey ? recipientQuery.eq("event_key", eventKey) : recipientQuery.eq("event_key", "");
      const { data: recipients } = await recipientQuery;
      const recipientIds = (recipients ?? []).map((recipient: any) => String(recipient.id));
      if (recipientIds.length === 0) continue;
      const { data: cancelledJobs } = await (supabaseAdmin.from("wa_jobs") as any)
        .update({ status: "cancelled", error: reason, locked_by: null, locked_at: null })
        .in("recipient_id", recipientIds)
        .in("status", ["queued", "retry_wait"])
        .select("recipient_id");
      const cancelledRecipientIds = (cancelledJobs ?? []).map((job: any) => String(job.recipient_id));
      if (cancelledRecipientIds.length > 0) {
        await (supabaseAdmin.from("wa_campaign_recipients") as any)
          .update({ status: "cancelled", error_message: reason })
          .in("id", cancelledRecipientIds);
      }
    }
  }
  return updated;
}

async function cleanupRFMRunMembership(automation: any): Promise<number> {
  const segment = String(automation?.trigger_config?.rfmSegment ?? "").trim();
  if (!segment) return 0;
  const supabaseAdmin = await admin();
  const { data: runs, error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
    .select("id, customer_id")
    .eq("automation_id", automation.id)
    .in("status", [...OPEN_RUN_STATUSES]);
  if (error) throw new Error(`Erro ao conferir saidas RFM: ${error.message}`);
  if (!runs?.length) return 0;

  const customerIds = [...new Set(runs.map((run: any) => String(run.customer_id)))];
  const currentSegment = new Map<string, string | null>();
  for (let start = 0; start < customerIds.length; start += 200) {
    const { data } = await (supabaseAdmin.from("shopify_customers") as any)
      .select("id, rfm_segment")
      .in("id", customerIds.slice(start, start + 200));
    for (const customer of data ?? []) currentSegment.set(String(customer.id), customer.rfm_segment ?? null);
  }
  const staleIds = runs
    .filter((run: any) => currentSegment.get(String(run.customer_id)) !== segment)
    .map((run: any) => String(run.id));
  return markRunsExited(staleIds, `Cliente saiu do segmento RFM ${segment}.`);
}

function cashbackCouponIdFromRun(run: any): number | null {
  const contextId = Number(run?.event_context?.cashback?.id);
  if (Number.isFinite(contextId) && contextId > 0) return contextId;
  const match = /^cashback:(\d+)$/.exec(String(run?.enrollment_key ?? ""));
  return match ? Number(match[1]) : null;
}

async function cleanupCashbackRuns(automation: any): Promise<number> {
  const supabaseAdmin = await admin();
  const { data: runs, error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
    .select("id, enrollment_key, event_context")
    .eq("automation_id", automation.id)
    .in("status", [...OPEN_RUN_STATUSES]);
  if (error) throw new Error(`Erro ao conferir lembretes de cashback: ${error.message}`);
  if (!runs?.length) return 0;

  const couponIds = [...new Set(runs.map(cashbackCouponIdFromRun).filter((id: number | null): id is number => id !== null))];
  const openIds = new Set<number>();
  if (couponIds.length > 0) {
    for (let start = 0; start < couponIds.length; start += 200) {
      const { data } = await (supabaseAdmin.from("cashback_coupons") as any)
        .select("id, status, ends_at")
        .in("id", couponIds.slice(start, start + 200))
        .in("status", ["pending", "active"])
        .gte("cashback_amount", CASHBACK_REMINDER_MIN_AMOUNT)
        .gt("ends_at", new Date().toISOString());
      for (const coupon of data ?? []) openIds.add(Number(coupon.id));
    }
  }
  const staleIds = runs
    .filter((run: any) => {
      const couponId = cashbackCouponIdFromRun(run);
      return couponId === null || !openIds.has(couponId);
    })
    .map((run: any) => String(run.id));
  return markRunsExited(staleIds, "Cashback utilizado, cancelado, expirado ou abaixo do valor mínimo para lembrete.");
}

async function cleanupLifecycleRuns(automation: any): Promise<number> {
  const kind = getAutomationKind(automation);
  if (kind === "rfm") return cleanupRFMRunMembership(automation);
  if (kind === "cashback") return cleanupCashbackRuns(automation);
  return 0;
}

/** Tira dos alvos o pedido/carrinho (ou contato, no evento "novo contato") que já tem execução nesta automação. */
async function dropAlreadyEnrolledTargets(automation: any, trigger: EventTrigger, targets: EventTarget[]): Promise<EventTarget[]> {
  if (targets.length === 0) return targets;
  const supabaseAdmin = await admin();
  const byCustomer = trigger.event === "cliente_cadastrado";
  const keyOf = (t: EventTarget) => (t.orderId ? `order:${t.orderId}` : t.checkoutId ? `checkout:${t.checkoutId}` : null);
  const seen = new Set<string>();
  const column = byCustomer ? "customer_id" : "context_key";
  const values = [...new Set(targets.map((t) => (byCustomer ? t.customerId : keyOf(t))).filter((v): v is string => Boolean(v)))];
  for (let start = 0; start < values.length; start += 200) {
    const { data, error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
      .select(column)
      .eq("automation_id", automation.id)
      .in(column, values.slice(start, start + 200));
    if (error) throw new Error(`Erro ao consultar execuções já matriculadas: ${error.message}`);
    for (const row of data ?? []) seen.add(String(row[column]));
  }
  return targets.filter((t) => {
    const value = byCustomer ? t.customerId : keyOf(t);
    return !value || !seen.has(value);
  });
}

/**
 * Gatilho por evento (pedido feito/enviado/entregue, carrinho abandonado…): acha os eventos recentes,
 * aplica os filtros de cliente do gatilho (e o segmento salvo, se houver) e devolve quem tem telefone válido.
 * Um cliente pode aparecer mais de uma vez (um item por pedido/carrinho).
 */
async function resolveEventRecipients(
  automation: any,
  trigger: EventTrigger,
  resolveSegmentRecipients: (segmentType: string, ids: string[]) => Promise<unknown>,
): Promise<Array<{ id: string; phone: string; eventTarget: EventTarget }>> {
  const { findEventTargets, applyEventAudienceFilters } = await import("./automation-events.server");
  const found = await findEventTargets(trigger.event, trigger.lookbackHours, trigger.afterHours);
  // Descarta antes dos filtros (que carregam a base inteira) o que já foi matriculado em ciclos anteriores.
  const targets = await dropAlreadyEnrolledTargets(automation, trigger, found);
  if (targets.length === 0) return [];
  const segment = automation.segment_id ? { segmentType: "custom", segmentId: String(automation.segment_id) } : null;
  const kept = await applyEventAudienceFilters(targets, trigger, segment);
  if (kept.length === 0) return [];
  const customerIds = [...new Set(kept.map((t) => t.customerId))];
  const withPhone = (await resolveSegmentRecipients("custom", customerIds)) as Array<{ id: string; phone: string }>;
  const phoneByCustomer = new Map(withPhone.map((r) => [String(r.id), r.phone]));
  return kept.flatMap((target) => {
    const phone = phoneByCustomer.get(target.customerId);
    return phone ? [{ id: target.customerId, phone, eventTarget: target }] : [];
  });
}

export async function enrollNewCustomers(automation: any, steps: AutomationStep[]): Promise<number> {
  const kind = getAutomationKind(automation);
  if (kind === "rfm") return enrollRFMCustomers(automation, steps);
  if (kind === "cashback") return enrollCashbackCustomers(automation, steps);

  const supabaseAdmin = await admin();
  const [
    { resolveSegmentRecipients, createCampaignRow, findPendingApprovalCampaignId, syncCampaignMessageConfig },
    { resolveWhatsappSegmentCustomerIds },
    { captureAutomationEventContext },
  ] =
    await Promise.all([
      import("./whatsapp-meta.server"),
      import("./whatsapp-segment-resolver.server"),
      import("./whatsapp-automation-context.server"),
    ]);

  type EnrollRecipient = { id: string; phone: string; eventTarget?: EventTarget };
  const eventTrigger = parseEventTrigger(automation.trigger_config);
  let recipients: EnrollRecipient[];
  if (eventTrigger) {
    recipients = await resolveEventRecipients(automation, eventTrigger, resolveSegmentRecipients);
    if (recipients.length === 0) return 0;
  } else {
    const ids: string[] = await resolveWhatsappSegmentCustomerIds(automation.segment_type, automation.segment_id || undefined);
    if (ids.length === 0) return 0;

    recipients = (await resolveSegmentRecipients(automation.segment_type, ids)) as Array<{ id: string; phone: string }>;
    if (recipients.length === 0) return 0;
  }

  // "Só contatos novos": a régua ignora quem já era cliente antes dela existir — sem isso, ativar
  // uma automação nova varre o histórico inteiro do segmento de uma vez (ex.: toda a base "sem
  // compra" acumulada em meses) e cria um lote gigante de primeira leva, em vez de pegar só quem
  // passar a se qualificar dali pra frente.
  if (automation.apenas_contatos_novos && !eventTrigger) {
    const recipientIds = recipients.map((r) => r.id);
    const createdAtByCustomer = new Map<string, string>();
    for (let start = 0; start < recipientIds.length; start += 200) {
      const batch = recipientIds.slice(start, start + 200);
      const { data, error: customersError } = await supabaseAdmin
        .from("shopify_customers")
        .select("id, created_at")
        .in("id", batch);
      if (customersError) throw new Error(`Erro ao consultar data de cadastro dos clientes: ${customersError.message}`);
      for (const row of (data ?? []) as any[]) createdAtByCustomer.set(String(row.id), row.created_at as string);
    }
    recipients = recipients.filter((r) => {
      const createdAt = createdAtByCustomer.get(r.id);
      return createdAt ? createdAt >= automation.created_at : false;
    });
    if (recipients.length === 0) return 0;
  }

  const firstStep = steps[0];
  if (!firstStep || firstStep.type !== "send") return 0;

  // Consulta barata (sem capturar contexto de evento) primeiro: descarta quem já tem qualquer
  // histórico nessa automação antes de pagar o custo pesado de captureAutomationEventContext
  // (pedido + itens + entrega + checkout + cashback, vários round-trips por cliente). Essencial
  // pra segmentos grandes e estáveis (ex. tag de pop-up com >1000 clientes): sem isso, todo tick
  // reprocessa o contexto completo de todo mundo — inclusive quem já está enrollado há meses —
  // e o volume de chamadas em paralelo trava a automação inteira num timeout, não só um "Bad
  // Request" de URL grande demais (o mesmo motivo pelo qual essa consulta é paginada em lotes
  // de 200, como `enrollRFMCustomers`/`enrollCashbackCustomers` já fazem).
  const recipientIds = [...new Set(recipients.map((recipient) => recipient.id))];
  const existingRuns: any[] = [];
  for (let start = 0; start < recipientIds.length; start += 200) {
    const batch = recipientIds.slice(start, start + 200);
    const { data, error: existingRunsError } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
      .select("customer_id, enrollment_key, context_key, enrolled_at, status")
      .eq("automation_id", automation.id)
      .in("customer_id", batch);
    if (existingRunsError) throw new Error(`Erro ao consultar histórico de reentrada: ${existingRunsError.message}`);
    existingRuns.push(...(data ?? []));
  }

  const runsByCustomer = new Map<string, any[]>();
  for (const run of existingRuns) {
    const customerId = String(run.customer_id);
    const list = runsByCustomer.get(customerId) ?? [];
    list.push(run);
    runsByCustomer.set(customerId, list);
  }

  const reentryMode = automation.reentry_mode ?? "once";
  const ACTIVE_RUN_STATUSES = ["pending_approval", "active", "waiting_send"];
  // Pré-filtro sem custo de contexto: vale pra qualquer modo (execução em aberto sempre bloqueia
  // reentrada) e, no modo "once" — o único que não olha pro contextKey pra decidir — qualquer
  // histórico anterior já é suficiente pra excluir, então nem precisa capturar contexto.
  const candidates = recipients.filter((recipient) => {
    const previousRuns = runsByCustomer.get(recipient.id) ?? [];
    if (previousRuns.some((run) => ACTIVE_RUN_STATUSES.includes(String(run.status ?? "")))) return false;
    if (reentryMode === "once" && previousRuns.length > 0) return false;
    // Evento já matriculado (mesmo pedido/carrinho): não paga o custo de capturar o contexto de novo a cada ciclo.
    const target = recipient.eventTarget;
    const eventKey = target?.orderId ? `order:${target.orderId}` : target?.checkoutId ? `checkout:${target.checkoutId}` : null;
    if (eventKey && (reentryMode === "per_order" || reentryMode === "per_checkout")) {
      if (previousRuns.some((run) => run.enrollment_key === eventKey || run.context_key === eventKey)) return false;
    }
    return true;
  });
  if (candidates.length === 0) return 0;

  // Concorrência limitada: mesmo pra uma automação nova com um segmento grande (primeira leva
  // real, sem histórico pra filtrar), capturar contexto de centenas/milhares de clientes de uma
  // vez estoura o limite de subrequests simultâneos do Worker e trava em vez de falhar rápido.
  const CONTEXT_CAPTURE_CONCURRENCY = 25;
  const candidatesWithContext: Array<{ id: string; phone: string; context: unknown; contextKey: string }> = [];
  for (let start = 0; start < candidates.length; start += CONTEXT_CAPTURE_CONCURRENCY) {
    const batch = candidates.slice(start, start + CONTEXT_CAPTURE_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (recipient) => ({
        ...recipient,
        ...(await captureAutomationEventContext(recipient.id, {
          landingPageId:
            typeof automation.trigger_config?.landingPageId === "string"
              ? automation.trigger_config.landingPageId
              : undefined,
          ...(recipient.eventTarget?.orderId ? { orderId: recipient.eventTarget.orderId } : {}),
          ...(recipient.eventTarget?.checkoutId ? { checkoutId: recipient.eventTarget.checkoutId } : {}),
          ...(recipient.eventTarget && !recipient.eventTarget.orderId && !recipient.eventTarget.checkoutId ? { customerOnly: true } : {}),
        })),
      })),
    );
    candidatesWithContext.push(...(batchResults as typeof candidatesWithContext));
  }

  const eligibleRecipients = candidatesWithContext.flatMap((recipient) => {
    const decision = decideAutomationReentry({
      mode: reentryMode,
      contextKey: recipient.contextKey,
      previousRuns: runsByCustomer.get(recipient.id) ?? [],
      reentryAfterDays: automation.reentry_after_days ?? null,
    });
    return decision.eligible ? [{ ...recipient, enrollmentKey: decision.enrollmentKey }] : [];
  });
  if (eligibleRecipients.length === 0) return 0;

  if (automation.requer_aprovacao) {
    // Unifica SEMPRE com a mesma campanha dessa etapa, existindo ela em qualquer status — igual
    // ao envio direto, que soma tudo numa campanha só. A visibilidade de "precisa de aprovação"
    // não depende desse status agregado (aprovarCampaign/rejeitarCampaign checam runs
    // "pending_approval" diretamente) — só reescrevemos o status aqui quando a campanha ainda não
    // teve nenhum envio real, pra manter a UI simples no caso comum sem arriscar sobrescrever um
    // status que reflete envio de verdade (refreshCampaignStatus é quem manda a partir daí).
    const existing = await findPendingApprovalCampaignId(automation.id, firstStep.id);
    let campaignId: string;
    if (existing) {
      campaignId = existing.id;
      const updates: Record<string, unknown> = { total_destinatarios: existing.totalDestinatarios + eligibleRecipients.length };
      if (existing.enviadas === 0) updates["status"] = "aguardando_aprovacao";
      const { error: bumpError } = await (supabaseAdmin.from("whatsapp_campaigns") as any)
        .update(updates)
        .eq("id", campaignId);
      if (bumpError) throw new Error(`Erro ao atualizar campanha de aprovação: ${bumpError.message}`);
      await syncCampaignMessageConfig(campaignId, firstStep);
    } else {
      const created = await createCampaignRow(
        {
          nome: automation.nome,
          segmentType: automation.segment_type,
          segmentId: automation.segment_id || undefined,
          messageType: firstStep.messageType,
          templateName: firstStep.templateName,
          templateLanguage: firstStep.templateLanguage,
          bodyParams: firstStep.bodyParams,
          bodyParamTokens: firstStep.bodyParamTokens,
          couponCode: firstStep.couponCode ?? undefined,
          origem: "automacao",
          automationId: automation.id,
          automationStepId: firstStep.id,
          totalDestinatariosOverride: eligibleRecipients.length,
        },
        "aguardando_aprovacao",
      );
      if (!created.success) return 0;
      campaignId = created.campaignId;
    }

    const rows = eligibleRecipients.map((r) => ({
      automation_id: automation.id,
      customer_id: r.id,
      phone: r.phone,
      status: "pending_approval",
      current_step_id: firstStep.id,
      next_run_at: null,
      campaign_id: campaignId,
      event_context: r.context,
      context_key: r.contextKey,
      enrollment_key: r.enrollmentKey,
    }));
    const { error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any).upsert(rows, {
      onConflict: "automation_id,customer_id,enrollment_key",
      ignoreDuplicates: true,
    });
    if (error) throw new Error(`Erro ao matricular automação: ${error.message}`);
    return eligibleRecipients.length;
  }

  const nextRunAt = alignToSendTime(new Date(Date.now() + firstStep.waitMinutes * 60_000), firstStep.sendTime).toISOString();
  const rows = eligibleRecipients.map((r) => ({
    automation_id: automation.id,
    customer_id: r.id,
    phone: r.phone,
    status: "active",
    current_step_id: firstStep.id,
    next_run_at: nextRunAt,
    event_context: r.context,
    context_key: r.contextKey,
    enrollment_key: r.enrollmentKey,
  }));
  const { error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any).upsert(rows, {
    onConflict: "automation_id,customer_id,enrollment_key",
    ignoreDuplicates: true,
  });
  if (error) throw new Error(`Erro ao matricular automação: ${error.message}`);
  return eligibleRecipients.length;
}

async function advanceRuns(runs: any[], steps: AutomationStep[], campaignId: string | null): Promise<number> {
  const supabaseAdmin = await admin();
  let count = 0;
  for (const r of runs) {
    const current = steps.find((s) => s.id === r.current_step_id);
    const startId = current?.type === "send" ? current.nextStepId : null;
    let next: SendStep | null;
    let scheduledAt: Date | null = null;
    if (current?.type === "send" && current.schedule) {
      const scheduled = pickNextCashbackStep(
        steps.filter((step): step is SendStep => step.type === "send"),
        startId,
        r.event_context ?? {},
      );
      next = scheduled?.step ?? null;
      scheduledAt = scheduled?.dueAt ?? null;
    } else {
      next = await resolveNextActiveStep(steps, startId, {
        customer_id: r.customer_id,
        enrolled_at: r.enrolled_at,
      });
    }
    const patch = next
      ? {
          current_step_id: next.id,
          next_run_at: (scheduledAt ?? alignToSendTime(new Date(Date.now() + next.waitMinutes * 60_000), next.sendTime)).toISOString(),
          status: "active",
          campaign_id: campaignId ?? r.campaign_id,
          last_error: null,
          updated_at: new Date().toISOString(),
        }
      : {
          status: "completed",
          completed_at: new Date().toISOString(),
          next_run_at: null,
          campaign_id: campaignId ?? r.campaign_id,
          last_error: null,
          updated_at: new Date().toISOString(),
        };
    await supabaseAdmin.from("whatsapp_automation_runs").update(patch as never).eq("id", r.id);
    count++;
  }
  return count;
}

async function markRunsWaitingSend(runIds: string[], campaignId: string): Promise<void> {
  if (runIds.length === 0) return;
  const supabaseAdmin = await admin();
  // Em lotes de 200 (mesmo padrão de markRunsExited acima): uma automação com atraso acumulado
  // grande pode ter milhares de runs vencidos de uma vez, e um `.in("id", ...)` desse tamanho
  // vira uma URL grande demais pro PostgREST, que responde só "Bad Request" sem detalhe nenhum —
  // travando a automação pra sempre, já que nada avança e o atraso só cresce a cada tentativa.
  for (let start = 0; start < runIds.length; start += 200) {
    const batch = runIds.slice(start, start + 200);
    const { error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
      .update({
        campaign_id: campaignId,
        status: "waiting_send",
        next_run_at: null,
        last_error: null,
        updated_at: new Date().toISOString(),
      })
      .in("id", batch);
    if (error) throw new Error(`Erro ao aguardar confirmação de envio: ${error.message}`);
  }
}

const STUCK_RUNS_PER_AUTOMATION = 25;
const STUCK_RUNS_PER_TICK = 40;

/** Automações que têm execução aguardando envio há mais tempo que o normal (1 consulta por tick). */
async function automationsWithStuckRuns(now: Date): Promise<Set<string>> {
  const supabaseAdmin = await admin();
  const cutoff = new Date(now.getTime() - STUCK_RUN_MIN_MINUTES * 60_000).toISOString();
  const { data, error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
    .select("automation_id")
    .eq("status", "waiting_send")
    .lte("updated_at", cutoff)
    .limit(1000);
  if (error) {
    console.error("[automations-engine] Erro ao procurar execuções paradas:", error.message);
    return new Set();
  }
  return new Set(((data ?? []) as Array<{ automation_id: string }>).map((row) => String(row.automation_id)));
}

/**
 * Confere as execuções que ficaram aguardando o aviso da fila (ver `decideStuckRun`). Nunca envia nada:
 * ou segue a sequência de uma mensagem que saiu há pouco, ou encerra a execução. Sequência antiga não é
 * retomada — a cliente não pode receber o lembrete seguinte semanas depois.
 */
async function recoverWaitingSendRuns(automation: any, steps: AutomationStep[], options: { active: boolean; limit: number; now?: Date }): Promise<number> {
  if (options.limit <= 0) return 0;
  const supabaseAdmin = await admin();
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - STUCK_RUN_MIN_MINUTES * 60_000).toISOString();
  const { data: runs, error } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
    .select("*")
    .eq("automation_id", automation.id)
    .eq("status", "waiting_send")
    .lte("updated_at", cutoff)
    .order("updated_at", { ascending: true })
    .limit(options.limit);
  if (error) throw new Error(`Erro ao recuperar envios pendentes de automação: ${error.message}`);
  if (!runs?.length) return 0;

  /** Só altera se a execução ainda estiver aguardando (a fila pode ter avisado nesse meio-tempo). */
  const closeRun = async (runId: string, patch: Record<string, unknown>) => {
    const { error: updateError } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
      .update({ ...patch, next_run_at: null, updated_at: new Date().toISOString() })
      .eq("id", runId)
      .eq("status", "waiting_send");
    if (updateError) throw new Error(`Erro ao encerrar execução parada: ${updateError.message}`);
  };

  let handled = 0;
  for (const run of runs as any[]) {
    let recipientStatus: string | null = null;
    if (run.campaign_id && run.customer_id) {
      const { data: recipients, error: recipientError } = await (supabaseAdmin.from("wa_campaign_recipients") as any)
        .select("id, status")
        .eq("campaign_id", run.campaign_id)
        .eq("customer_id", run.customer_id)
        .eq("event_key", automationRunEventKey(run.event_context))
        .limit(1);
      if (recipientError) throw new Error(`Erro ao conferir envio da automação: ${recipientError.message}`);
      recipientStatus = (recipients ?? [])[0]?.status ?? null;
    }
    const current = steps.find((step) => step.id === run.current_step_id);
    const action = decideStuckRun({
      waitingMinutes: (now.getTime() - new Date(run.updated_at).getTime()) / 60_000,
      recipientStatus,
      automationActive: options.active,
      isLastStep: current?.type === "send" && !current.nextStepId && !current.schedule,
    });
    if (action === "wait") continue;

    if (action === "advance") {
      await advanceRuns([run], steps, run.campaign_id ? String(run.campaign_id) : null);
    } else if (action === "finish") {
      await closeRun(String(run.id), { status: "completed", completed_at: new Date().toISOString(), last_error: null });
    } else if (action === "close_sent" || action === "cancel_queued") {
      // markRunsExited também cancela o item que ainda estiver na fila: nada sai atrasado.
      await markRunsExited([String(run.id)], STUCK_RUN_REASON[action]);
    } else {
      await closeRun(String(run.id), { status: "failed", last_error: STUCK_RUN_REASON[action] });
    }
    handled++;
  }
  return handled;
}

/** Contatos com esta tag (ex.: importados de outro sistema) nunca recebem disparo automático:
 *  as entradas deles nas automações são encerradas antes do envio. Tirar a tag libera o contato.
 *  Campanhas manuais continuam funcionando — só o piloto automático é bloqueado. */
const AUTOMATION_BLOCK_TAG = "sem-automacao";

async function excludeAutomationBlockedRuns(runs: any[], automation: any): Promise<any[]> {
  // Fluxos marcados com allowBlockedContacts (ex.: o disparo para "todos os leads") podem atingir
  // contatos bloqueados — é a forma de liberar só aquele fluxo, sem liberar as demais automações.
  if (automation?.trigger_config?.allowBlockedContacts === true) return runs;
  const supabaseAdmin = await admin();
  const customerIds = Array.from(new Set(runs.map((run) => String(run.customer_id ?? "")).filter(Boolean)));
  const blocked = new Set<string>();
  for (let start = 0; start < customerIds.length; start += 200) {
    const { data, error } = await (supabaseAdmin.from("shopify_customers") as any)
      .select("id")
      .in("id", customerIds.slice(start, start + 200))
      .contains("tags_custom", [AUTOMATION_BLOCK_TAG]);
    // Falha fechada: se não deu pra conferir a tag, não envia nada neste ciclo.
    if (error) throw new Error(`Erro ao conferir bloqueio de automação: ${error.message}`);
    for (const row of data ?? []) blocked.add(String(row.id));
  }
  if (blocked.size === 0) return runs;
  const blockedRuns = runs.filter((run) => blocked.has(String(run.customer_id)));
  await markRunsExited(
    blockedRuns.map((run) => String(run.id)),
    "Contato marcado como sem automação.",
  );
  return runs.filter((run) => !blocked.has(String(run.customer_id)));
}

/** Tira das execuções de carrinho abandonado quem já fez um pedido válido depois da abertura do carrinho. */
async function excludeRunsWithPurchaseAfterCheckout(runs: any[]): Promise<any[]> {
  const supabaseAdmin = await admin();
  // PENDING = pedido já criado e aguardando pagamento (Pix): a cliente saiu do carrinho e entrou na régua do Pix.
  const VALID = ["PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED", "PENDING"];
  const customerIds = [...new Set(runs.map((r) => String(r.customer_id)))];
  const since = runs.reduce((min: string, r) => {
    const at = String(r.event_context?.checkout?.createdAt ?? r.enrolled_at ?? "");
    return at && (!min || at < min) ? at : min;
  }, "");
  if (!since) return runs;
  const latest = new Map<string, number>();
  for (let start = 0; start < customerIds.length; start += 200) {
    const { data, error } = await (supabaseAdmin.from("shopify_orders") as any)
      .select("customer_id, created_at, financial_status, cancelled_at")
      .in("customer_id", customerIds.slice(start, start + 200))
      .gte("created_at", since);
    // Falha fechada: sem conseguir conferir, não cobra neste ciclo.
    if (error) throw new Error(`Erro ao conferir compras após o carrinho: ${error.message}`);
    for (const o of data ?? []) {
      if (o.cancelled_at || !VALID.includes(String(o.financial_status ?? "").toUpperCase())) continue;
      const at = new Date(o.created_at).getTime();
      if (at > (latest.get(String(o.customer_id)) ?? 0)) latest.set(String(o.customer_id), at);
    }
  }
  const bought = runs.filter((r) => {
    const cartAt = new Date(String(r.event_context?.checkout?.createdAt ?? r.enrolled_at ?? 0)).getTime();
    return (latest.get(String(r.customer_id)) ?? 0) > cartAt;
  });
  if (bought.length === 0) return runs;
  await markRunsExited(bought.map((r) => String(r.id)), "Cliente fez um pedido (pago ou Pix pendente) depois de abrir o carrinho.");
  const gone = new Set(bought.map((r) => String(r.id)));
  return runs.filter((r) => !gone.has(String(r.id)));
}

/** Pix pendente: tira das execuções quem já pagou (ou teve o pedido cancelado) — não cobra mais. */
async function excludeRunsWithResolvedOrder(runs: any[]): Promise<any[]> {
  const supabaseAdmin = await admin();
  const orderIdByRun = new Map<string, string>();
  for (const r of runs) {
    const key = String(r.enrollment_key ?? r.context_key ?? "");
    if (key.startsWith("order:")) orderIdByRun.set(String(r.id), key.slice("order:".length));
  }
  const orderIds = [...new Set(orderIdByRun.values())];
  if (orderIds.length === 0) return runs;
  const stillPending = new Set<string>();
  const known = new Set<string>();
  for (let start = 0; start < orderIds.length; start += 200) {
    const { data, error } = await (supabaseAdmin.from("shopify_orders") as any)
      .select("id, financial_status, cancelled_at")
      .in("id", orderIds.slice(start, start + 200));
    // Falha fechada: sem conseguir conferir o pagamento, não cobra neste ciclo.
    if (error) throw new Error(`Erro ao conferir pagamento do pedido: ${error.message}`);
    for (const o of data ?? []) {
      known.add(String(o.id));
      if (!o.cancelled_at && String(o.financial_status ?? "").toUpperCase() === "PENDING") stillPending.add(String(o.id));
    }
  }
  const resolved = runs.filter((r) => {
    const orderId = orderIdByRun.get(String(r.id));
    return orderId !== undefined && known.has(orderId) && !stillPending.has(orderId);
  });
  if (resolved.length === 0) return runs;
  await markRunsExited(resolved.map((r) => String(r.id)), "Pedido não está mais pendente (pago ou cancelado).");
  const gone = new Set(resolved.map((r) => String(r.id)));
  return runs.filter((r) => !gone.has(String(r.id)));
}

async function processDueRuns(automation: any, steps: AutomationStep[]): Promise<number> {
  // Janela de envio: fora de 08:00–20:30 (Brasília) nada sai; as execuções continuam vencidas e saem quando abrir.
  if (!isWithinSendWindow(new Date())) return 0;
  const supabaseAdmin = await admin();
  const { dispatchCampaign, createCampaignRow, findAutomationStepCampaignId, syncCampaignMessageConfig } = await import("./whatsapp-meta.server");

  const { data: dueRuns } = await supabaseAdmin
    .from("whatsapp_automation_runs")
    .select("*")
    .eq("automation_id", automation.id)
    .eq("status", "active")
    .lte("next_run_at", new Date().toISOString());

  let runs = (dueRuns ?? []) as any[];
  if (runs.length === 0) return 0;

  runs = await excludeAutomationBlockedRuns(runs, automation);
  if (runs.length === 0) return 0;

  // Carrinho abandonado: se a cliente comprou depois de abrir o carrinho, não cobra mais.
  if (parseEventTrigger(automation.trigger_config)?.event === "carrinho_abandonado") {
    runs = await excludeRunsWithPurchaseAfterCheckout(runs);
    if (runs.length === 0) return 0;
  }
  // Pix pendente: se o pedido foi pago ou cancelado entre uma mensagem e outra, não cobra mais.
  if (parseEventTrigger(automation.trigger_config)?.event === "pedido_pendente") {
    runs = await excludeRunsWithResolvedOrder(runs);
    if (runs.length === 0) return 0;
  }

  if (automation.trigger_config?.revalidateSegmentBeforeSend === true) {
    const { resolveWhatsappSegmentCustomerIds } = await import("./whatsapp-segment-resolver.server");
    const eventTriggerNow = parseEventTrigger(automation.trigger_config);
    let currentCustomerIds: Set<string>;
    if (eventTriggerNow) {
      // Gatilho por evento: o evento já aconteceu — revalida só os filtros de cliente do gatilho.
      const { applyEventAudienceFilters } = await import("./automation-events.server");
      const asTargets = runs.map((run) => ({ customerId: String(run.customer_id), eventAt: new Date().toISOString() }));
      const kept = await applyEventAudienceFilters(asTargets, eventTriggerNow, automation.segment_id ? { segmentType: "custom", segmentId: automation.segment_id } : null);
      currentCustomerIds = new Set(kept.map((t) => t.customerId));
    } else {
      currentCustomerIds = new Set<string>(
        await resolveWhatsappSegmentCustomerIds(
          automation.segment_type,
          automation.segment_id || undefined,
        ),
      );
    }
    const staleRuns = runs.filter((run) => !currentCustomerIds.has(String(run.customer_id)));
    if (staleRuns.length > 0) {
      await markRunsExited(
        staleRuns.map((run) => String(run.id)),
        "Contato saiu do segmento antes do envio.",
      );
      const staleIds = new Set(staleRuns.map((run) => String(run.id)));
      runs = runs.filter((run) => !staleIds.has(String(run.id)));
    }
  }
  if (runs.length === 0) return 0;

  const byStep = new Map<string, any[]>();
  for (const r of runs) {
    const arr = byStep.get(r.current_step_id) ?? [];
    arr.push(r);
    byStep.set(r.current_step_id, arr);
  }

  let processed = 0;
  for (const [stepId, stepRuns] of byStep) {
    const step = steps.find((s) => s.id === stepId);
    if (!step || step.type !== "send") {
      for (let start = 0; start < stepRuns.length; start += 200) {
        const batch = stepRuns.slice(start, start + 200).map((r) => r.id);
        await supabaseAdmin
          .from("whatsapp_automation_runs")
          .update({ status: "failed", last_error: "Etapa não encontrada (automação editada)" } as never)
          .in("id", batch);
      }
      continue;
    }

    let eligibleRuns = stepRuns;
    if (step.messageType === "marketing") {
      const { getSuppressedWhatsappPhones } = await import("./whatsapp-suppression.server");
      const suppressedPhones = await getSuppressedWhatsappPhones(stepRuns.map((run) => String(run.phone ?? "")));
      const suppressedRuns = stepRuns.filter((run) => suppressedPhones.has(String(run.phone ?? "")));
      if (suppressedRuns.length > 0) {
        for (let start = 0; start < suppressedRuns.length; start += 200) {
          const batch = suppressedRuns.slice(start, start + 200).map((run) => run.id);
          await (supabaseAdmin.from("whatsapp_automation_runs") as any)
            .update({
              status: "failed",
              next_run_at: null,
              last_error: "opt-out de marketing",
              updated_at: new Date().toISOString(),
            })
            .in("id", batch);
        }
        processed += suppressedRuns.length;
        const suppressedIds = new Set(suppressedRuns.map((run) => String(run.id)));
        eligibleRuns = stepRuns.filter((run) => !suppressedIds.has(String(run.id)));
      }
    }
    if (eligibleRuns.length === 0) continue;

    // Filtro de público da etapa: quem não está no segmento/lista escolhido sai da automação sem receber esta mensagem.
    if (step.audience) {
      const { resolveWhatsappSegmentCustomerIds } = await import("./whatsapp-segment-resolver.server");
      const allowed = new Set<string>(await resolveWhatsappSegmentCustomerIds(step.audience.segmentType, step.audience.segmentId));
      const outside = eligibleRuns.filter((run) => !allowed.has(String(run.customer_id)));
      if (outside.length > 0) {
        await markRunsExited(
          outside.map((run) => String(run.id)),
          "Cliente fora do filtro de público da etapa.",
        );
        const outsideIds = new Set(outside.map((run) => String(run.id)));
        eligibleRuns = eligibleRuns.filter((run) => !outsideIds.has(String(run.id)));
      }
      if (eligibleRuns.length === 0) continue;
    }

    // Aprovação da etapa: o lote espera alguém aprovar (mesmo caminho da aprovação da 1ª etapa).
    if (step.requireApproval) {
      const { findPendingApprovalCampaignId: findPending, createCampaignRow: createRow } = await import("./whatsapp-meta.server");
      for (let start = 0; start < eligibleRuns.length; start += 200) {
        const batch = eligibleRuns.slice(start, start + 200);
        const existing = await findPending(automation.id, stepId);
        let approvalCampaignId: string;
        if (existing) {
          approvalCampaignId = existing.id;
          await (supabaseAdmin.from("whatsapp_campaigns") as any)
            .update({ total_destinatarios: existing.totalDestinatarios + batch.length, ...(existing.enviadas === 0 ? { status: "aguardando_aprovacao" } : {}) })
            .eq("id", approvalCampaignId);
        } else {
          const created = await createRow(
            {
              nome: automation.nome,
              segmentType: automation.segment_type,
              segmentId: automation.segment_id || undefined,
              messageType: step.messageType,
              templateName: step.templateName,
              templateLanguage: step.templateLanguage,
              bodyParams: step.bodyParams,
              bodyParamTokens: step.bodyParamTokens,
              couponCode: step.couponCode ?? undefined,
              origem: "automacao",
              automationId: automation.id,
              automationStepId: stepId,
              ...(step.campaignTag ? { campaignTag: step.campaignTag } : {}),
              totalDestinatariosOverride: batch.length,
            },
            "aguardando_aprovacao",
          );
          if (!created.success) continue;
          approvalCampaignId = created.campaignId;
        }
        await (supabaseAdmin.from("whatsapp_automation_runs") as any)
          .update({ status: "pending_approval", next_run_at: null, campaign_id: approvalCampaignId, updated_at: new Date().toISOString() })
          .in("id", batch.map((run) => String(run.id)));
        processed += batch.length;
      }
      continue;
    }

    // Lotes de no máximo 200 destinatários por disparo — mesmo motivo do markRunsWaitingSend:
    // um atraso acumulado grande não pode virar uma única campanha/chamada com milhares de
    // clientes de uma vez.
    for (let start = 0; start < eligibleRuns.length; start += 200) {
      const runsBatch = eligibleRuns.slice(start, start + 200);
      const customerIds = runsBatch.map((r) => r.customer_id as string);

      // Reaproveita a campanha já existente pra essa etapa — disparos sucessivos do tick somam
      // no mesmo registro em vez de criar uma campanha nova a cada execução (refreshCampaignStatus
      // recalcula os totais reais a partir da fila, então não precisa somar totalDestinatarios aqui).
      let campaignId = await findAutomationStepCampaignId(automation.id, stepId);
      if (!campaignId) {
        const created = await createCampaignRow(
          {
            nome: automation.nome,
            segmentType: automation.segment_type,
            segmentId: automation.segment_id || undefined,
            messageType: step.messageType,
            templateName: step.templateName,
            templateLanguage: step.templateLanguage,
            bodyParams: step.bodyParams,
            bodyParamTokens: step.bodyParamTokens,
            couponCode: step.couponCode ?? undefined,
            origem: "automacao",
            automationId: automation.id,
            automationStepId: stepId,
            ...(step.campaignTag ? { campaignTag: step.campaignTag } : {}),
            totalDestinatariosOverride: customerIds.length,
          },
          "enviando",
        );
        if (!created.success) continue;
        campaignId = created.campaignId;
      } else {
        await syncCampaignMessageConfig(campaignId, step);
      }

      const runIds = runsBatch.map((r) => String(r.id));
      await markRunsWaitingSend(runIds, campaignId);
      const dispatchResult = await dispatchCampaign(campaignId, customerIds);
      if (!dispatchResult.success) {
        await (supabaseAdmin.from("whatsapp_automation_runs") as any)
          .update({ status: "failed", last_error: dispatchResult.error ?? "Falha ao enfileirar mensagem", updated_at: new Date().toISOString() })
          .in("id", runIds);
        continue;
      }
      processed += runsBatch.length;
    }
  }
  return processed;
}

export async function runAutomationsTick(options?: { automationId?: string; force?: boolean; requestHost?: string | null }) {
  const supabaseAdmin = await admin();
  let query = supabaseAdmin.from("whatsapp_automations").select("*");
  if (options?.automationId) query = query.eq("id", options.automationId);
  const { data } = await query;
  const automations = (data ?? []) as any[];

  let automationsProcessed = 0;
  let runsProcessed = 0;
  const failures: Array<{ automationId: string; nome: string; error: string }> = [];
  // Execuções que ficaram aguardando o aviso da fila: confere poucas por tick para não pesar no banco.
  const stuckAutomationIds = await automationsWithStuckRuns(new Date());
  let stuckBudget = STUCK_RUNS_PER_TICK;
  const recoverStuck = async (automation: any, steps: AutomationStep[], active: boolean): Promise<number> => {
    if (stuckBudget <= 0 || !stuckAutomationIds.has(String(automation.id))) return 0;
    const handled = await recoverWaitingSendRuns(automation, steps, { active, limit: Math.min(STUCK_RUNS_PER_AUTOMATION, stuckBudget) });
    stuckBudget -= handled;
    return handled;
  };
  for (const a of automations) {
    // Recuperação de compras: fluxo próprio (tentativas + gate Meta), independente de etapas e do "ativo"
    // — quem liga/desliga é o próprio gate. Só roda pelo tick agendado do site publicado (requestHost).
    if (a.automation_kind === "purchase_recovery") {
      try {
        const { runPurchaseRecoveryTick } = await import("./purchase-recovery.server");
        const result = await runPurchaseRecoveryTick(a, { requestHost: options?.requestHost ?? null });
        if (result.state !== "bloqueado") automationsProcessed++;
        runsProcessed += result.processed;
        if (options?.requestHost) {
          await supabaseAdmin
            .from("whatsapp_automations")
            .update({ last_run_at: new Date().toISOString(), last_error: null } as never)
            .eq("id", a.id);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push({ automationId: a.id, nome: a.nome, error: message });
        await supabaseAdmin
          .from("whatsapp_automations")
          .update({ last_run_at: new Date().toISOString(), last_error: message } as never)
          .eq("id", a.id);
      }
      continue;
    }
    const steps = parseSteps(a.steps);
    if (!a.ativo && !options?.force) {
      // Desligada: nada entra nem sai, mas o que ficou aguardando envio é encerrado (nunca avança).
      try {
        runsProcessed += await recoverStuck(a, steps, false);
      } catch (error) {
        console.error("[automations-engine] Erro ao encerrar execuções paradas de automação desligada:", a.nome, error);
      }
      continue;
    }
    if (steps.length === 0) continue;
    // Isolado por automação: uma falha aqui (ex. segmento grande demais pra uma consulta) não
    // pode travar o tick inteiro e impedir as automações seguintes de avançar etapa.
    try {
      automationsProcessed++;
      runsProcessed += await cleanupLifecycleRuns(a);
      runsProcessed += await recoverStuck(a, steps, true);
      runsProcessed += await enrollNewCustomers(a, steps);
      runsProcessed += await processDueRuns(a, steps);
      await supabaseAdmin
        .from("whatsapp_automations")
        .update({ last_run_at: new Date().toISOString(), total_execucoes: (a.total_execucoes ?? 0) + 1, last_error: null } as never)
        .eq("id", a.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ automationId: a.id, nome: a.nome, error: message });
      await supabaseAdmin
        .from("whatsapp_automations")
        .update({ last_run_at: new Date().toISOString(), last_error: message } as never)
        .eq("id", a.id);
    }
  }
  if (failures.length > 0) {
    console.error("[automations-engine] Falhas isoladas por automação neste tick:", failures);
  }
  return { automationsProcessed, runsProcessed, failures };
}

/** Aprovação libera o lote para a fila, mas não avança nenhuma etapa. */
export async function markRunsWaitingForApprovedCampaign(campaignId: string): Promise<number> {
  const supabaseAdmin = await admin();
  const { data: runs, error } = await supabaseAdmin
    .from("whatsapp_automation_runs")
    .select("id")
    .eq("campaign_id", campaignId)
    .eq("status", "pending_approval");
  if (error) throw new Error(`Erro ao preparar lote aprovado: ${error.message}`);
  const ids = ((runs ?? []) as Array<{ id: string }>).map((run) => run.id);
  await markRunsWaitingSend(ids, campaignId);
  return ids.length;
}

/** Chamado exclusivamente pelo worker da fila após o resultado real do provider. */
export async function handleAutomationQueueResult(params: {
  campaignId: string;
  customerId: string;
  outcome: "sent" | "retry" | "failed";
  error?: string | null;
  /** Evento do destinatário (pedido, carrinho, cupom): separa duas execuções da mesma cliente na mesma campanha. */
  eventKey?: string | null;
}): Promise<"advanced" | "waiting" | "failed" | "ignored"> {
  const supabaseAdmin = await admin();
  // Não usar maybeSingle aqui: com duas execuções da mesma cliente aguardando, ele devolve erro e o
  // resultado do envio era descartado — as duas ficavam paradas para sempre.
  const { data: waitingRuns } = await (supabaseAdmin.from("whatsapp_automation_runs") as any)
    .select("*")
    .eq("campaign_id", params.campaignId)
    .eq("customer_id", params.customerId)
    .eq("status", "waiting_send")
    .order("updated_at", { ascending: true })
    .limit(20);
  const run = pickWaitingRun((waitingRuns ?? []) as any[], params.eventKey);
  if (!run) return "ignored";

  const action = automationDeliveryAction(params.outcome);
  if (action === "wait") {
    if (params.error) {
      await (supabaseAdmin.from("whatsapp_automation_runs") as any)
        .update({ last_error: params.error, updated_at: new Date().toISOString() })
        .eq("id", run.id);
    }
    return "waiting";
  }

  if (action === "fail") {
    await (supabaseAdmin.from("whatsapp_automation_runs") as any)
      .update({
        status: "failed",
        last_error: params.error || "Falha definitiva no envio do WhatsApp",
        next_run_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", run.id);
    return "failed";
  }

  const { data: automation } = await supabaseAdmin
    .from("whatsapp_automations")
    .select("steps")
    .eq("id", run.automation_id)
    .maybeSingle();
  if (!automation) {
    await (supabaseAdmin.from("whatsapp_automation_runs") as any)
      .update({ status: "failed", last_error: "Automação não encontrada após envio", updated_at: new Date().toISOString() })
      .eq("id", run.id);
    return "failed";
  }

  const steps = parseSteps((automation as any).steps);
  await advanceRuns([run], steps, params.campaignId);
  return "advanced";
}

export async function failRunsForRejectedCampaign(campaignId: string, reason: string): Promise<void> {
  const supabaseAdmin = await admin();
  await supabaseAdmin
    .from("whatsapp_automation_runs")
    .update({ status: "failed", last_error: reason, updated_at: new Date().toISOString() } as never)
    .eq("campaign_id", campaignId)
    .eq("status", "pending_approval");
}

export async function getAutomationRunMetrics(automationId: string) {
  const supabaseAdmin = await admin();
  const { data } = await supabaseAdmin
    .from("whatsapp_automation_runs")
    .select("status, current_step_id")
    .eq("automation_id", automationId);
  const rows = (data ?? []) as { status: string; current_step_id: string }[];
  const byStatus: Record<string, number> = {};
  const byStepActive: Record<string, number> = {};
  for (const r of rows) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    if (r.status === "active" || r.status === "waiting_send") byStepActive[r.current_step_id] = (byStepActive[r.current_step_id] ?? 0) + 1;
  }
  return { total: rows.length, byStatus, byStepActive };
}

export async function getAllAutomationRunMetrics(): Promise<
  Record<string, { total: number; byStatus: Record<string, number>; byStepActive: Record<string, number> }>
> {
  const supabaseAdmin = await admin();
  const { data } = await supabaseAdmin.from("whatsapp_automation_runs").select("automation_id, status, current_step_id");
  const rows = (data ?? []) as { automation_id: string; status: string; current_step_id: string }[];
  const result: Record<string, { total: number; byStatus: Record<string, number>; byStepActive: Record<string, number> }> = {};
  for (const r of rows) {
    const entry = result[r.automation_id] ?? { total: 0, byStatus: {}, byStepActive: {} };
    entry.total++;
    entry.byStatus[r.status] = (entry.byStatus[r.status] ?? 0) + 1;
    if (r.status === "active" || r.status === "waiting_send") entry.byStepActive[r.current_step_id] = (entry.byStepActive[r.current_step_id] ?? 0) + 1;
    result[r.automation_id] = entry;
  }
  return result;
}

const TICK_LOCK_NAME = "automations_tick";
/** Lease de 5 min: se um tick travar/morrer, o próximo assume depois desse prazo. */
const TICK_LOCK_LEASE_MS = 5 * 60_000;

/** Trava atômica (UPDATE condicional) pra impedir dois ticks simultâneos no ciclo de 1 min. */
async function acquireTickLease(): Promise<string | null> {
  const supabaseAdmin = await admin();
  const holder = crypto.randomUUID();
  const now = new Date().toISOString();
  const { data } = await supabaseAdmin
    .from("automation_tick_locks" as never)
    .update({ locked_until: new Date(Date.now() + TICK_LOCK_LEASE_MS).toISOString(), holder, updated_at: now } as never)
    .eq("name", TICK_LOCK_NAME)
    .lt("locked_until", now)
    .select("holder");
  const rows = (data ?? []) as { holder: string }[];
  return rows.length > 0 ? holder : null;
}

async function releaseTickLease(holder: string) {
  const supabaseAdmin = await admin();
  await supabaseAdmin
    .from("automation_tick_locks" as never)
    .update({ locked_until: new Date().toISOString(), updated_at: new Date().toISOString() } as never)
    .eq("name", TICK_LOCK_NAME)
    .eq("holder", holder);
}

export async function runAutomationsTickWithLog(options?: { requestHost?: string | null }) {
  const supabaseAdmin = await admin();

  const holder = await acquireTickLease();
  if (!holder) {
    return { skipped: true as const, reason: "tick_already_running", automationsProcessed: 0, runsProcessed: 0 };
  }

  const { data: logRow } = await supabaseAdmin
    .from("automation_tick_runs")
    .insert({ started_at: new Date().toISOString() } as never)
    .select("id")
    .single();
  const logId = (logRow as { id: string } | null)?.id;

  try {
    const result = await runAutomationsTick({ requestHost: options?.requestHost ?? null });
    const { processDueConversationRuns, checkUnansweredThreads } = await import("./conversational-flows.server");
    await processDueConversationRuns();
    await checkUnansweredThreads();
    if (logId) {
      await supabaseAdmin
        .from("automation_tick_runs")
        .update({
          finished_at: new Date().toISOString(),
          automations_processed: result.automationsProcessed,
          runs_processed: result.runsProcessed,
          error: result.failures.length > 0
            ? result.failures.map((f) => `${f.nome} (${f.automationId}): ${f.error}`).join(" | ")
            : null,
        } as never)
        .eq("id", logId);
    }
    return result;
  } catch (error) {
    if (logId) {
      await supabaseAdmin
        .from("automation_tick_runs")
        .update({
          finished_at: new Date().toISOString(),
          error: error instanceof Error ? error.message : String(error),
        } as never)
        .eq("id", logId);
    }
    throw error;
  } finally {
    await releaseTickLease(holder);
  }
}
