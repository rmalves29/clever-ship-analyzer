export type AutomationDeliveryOutcome = "sent" | "retry" | "failed";
export type AutomationDeliveryAction = "advance" | "wait" | "fail";

/**
 * Regra central para o motor: enfileirar não conclui a etapa.
 * Só um envio confirmado pelo provider autoriza avançar a automação.
 */
export function automationDeliveryAction(
  outcome: AutomationDeliveryOutcome,
): AutomationDeliveryAction {
  if (outcome === "sent") return "advance";
  if (outcome === "failed") return "fail";
  return "wait";
}

// ---------------------------------------------------------------------------
// Execuções paradas em "aguardando envio"
// ---------------------------------------------------------------------------
// A fila avisa o motor quando a mensagem sai. Se esse aviso se perde (banco lento, queda no meio do
// lote) ou a mensagem nem chega a entrar na fila, a execução ficaria aguardando para sempre — e, com
// ela aberta, a cliente não entra de novo na automação. O tick confere essas execuções por conta própria.

/** Tempo que a fila tem para avisar sozinha antes de o tick conferir. */
export const STUCK_RUN_MIN_MINUTES = 15;
/** Sem destinatário na fila depois disso = a mensagem não vai sair. */
export const STUCK_RUN_NO_RECIPIENT_MINUTES = 60;
/** Até aqui a sequência continua normalmente; depois disso encerra, para ninguém receber lembrete atrasado. */
export const STUCK_RUN_FRESH_HOURS = 24;

export type StuckRunAction =
  /** Ainda dentro do prazo normal: não mexe. */
  | "wait"
  /** Mensagem saiu há pouco: segue para a próxima etapa, como a fila teria feito. */
  | "advance"
  /** Mensagem saiu e era a última etapa: conclui. */
  | "finish"
  /** Mensagem saiu, mas o aviso se perdeu há tempo demais (ou a automação está desligada): encerra sem novos envios. */
  | "close_sent"
  /** O envio falhou ou foi cancelado. */
  | "fail_send"
  /** Mensagem parada na fila há tempo demais: cancela o envio e encerra. */
  | "cancel_queued"
  /** A mensagem nunca entrou na fila. */
  | "fail_no_recipient";

export const STUCK_RUN_REASON: Record<
  Exclude<StuckRunAction, "wait" | "advance" | "finish">,
  string
> = {
  close_sent:
    "Mensagem enviada, mas a confirmação do envio se perdeu: sequência encerrada sem novos envios.",
  fail_send: "Envio encerrado sem confirmação de sucesso.",
  cancel_queued: "Mensagem parada na fila de envio há mais de 24 horas: envio cancelado.",
  fail_no_recipient:
    "Mensagem não entrou na fila de envio (contato sem telefone válido, descadastrado ou repetido no mesmo lote).",
};

const SENT_RECIPIENT_STATUSES = new Set(["sent", "delivered", "read"]);
const FAILED_RECIPIENT_STATUSES = new Set(["failed", "cancelled"]);

export function decideStuckRun(input: {
  /** Minutos desde que a execução passou a aguardar o envio. */
  waitingMinutes: number;
  /** Situação do destinatário na fila; null = não existe destinatário para esta execução. */
  recipientStatus: string | null;
  automationActive: boolean;
  /** A etapa atual é a última mensagem da sequência. */
  isLastStep: boolean;
}): StuckRunAction {
  const { waitingMinutes, recipientStatus } = input;
  if (!Number.isFinite(waitingMinutes) || waitingMinutes < STUCK_RUN_MIN_MINUTES) return "wait";
  const fresh = waitingMinutes <= STUCK_RUN_FRESH_HOURS * 60;

  if (recipientStatus === null)
    return waitingMinutes < STUCK_RUN_NO_RECIPIENT_MINUTES ? "wait" : "fail_no_recipient";
  if (SENT_RECIPIENT_STATUSES.has(recipientStatus)) {
    if (input.isLastStep) return "finish";
    return fresh && input.automationActive ? "advance" : "close_sent";
  }
  if (FAILED_RECIPIENT_STATUSES.has(recipientStatus)) return "fail_send";
  return fresh ? "wait" : "cancel_queued";
}

/** Chave do evento (cupom de cashback, pedido ou carrinho) de uma execução — a mesma gravada no destinatário da fila. */
export function automationRunEventKey(eventContext: unknown): string {
  const context = (eventContext && typeof eventContext === "object" ? eventContext : {}) as {
    automationEnrollmentKey?: unknown;
    order?: { id?: unknown } | null;
    checkout?: { id?: unknown } | null;
  };
  return String(context.automationEnrollmentKey ?? context.order?.id ?? context.checkout?.id ?? "");
}

/**
 * Escolhe a execução à qual um resultado da fila pertence. A mesma cliente pode ter duas execuções
 * aguardando na mesma campanha (dois pedidos, dois carrinhos): vale a do mesmo evento; sem evento
 * correspondente, a mais antiga.
 */
export function pickWaitingRun<T extends { event_context?: unknown; updated_at?: string | null }>(
  runs: T[],
  eventKey?: string | null,
): T | null {
  if (runs.length === 0) return null;
  if (eventKey) {
    const match = runs.find((run) => automationRunEventKey(run.event_context) === eventKey);
    if (match) return match;
  }
  return (
    [...runs].sort((a, b) =>
      String(a.updated_at ?? "").localeCompare(String(b.updated_at ?? "")),
    )[0] ?? null
  );
}
