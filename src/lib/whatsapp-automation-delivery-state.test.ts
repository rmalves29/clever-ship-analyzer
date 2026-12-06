import { describe, expect, it } from "vitest";
import {
  automationDeliveryAction,
  automationRunEventKey,
  decideStuckRun,
  pickWaitingRun,
} from "./whatsapp-automation-delivery-state";

describe("whatsapp automation delivery state", () => {
  it("avança somente depois de envio confirmado", () => {
    expect(automationDeliveryAction("sent")).toBe("advance");
  });

  it("mantém a etapa aguardando enquanto houver retry", () => {
    expect(automationDeliveryAction("retry")).toBe("wait");
  });

  it("encerra a execução como falha após erro definitivo", () => {
    expect(automationDeliveryAction("failed")).toBe("fail");
  });
});

describe("decideStuckRun", () => {
  const base = { automationActive: true, isLastStep: false };
  const HOUR = 60;

  it("não mexe enquanto a fila ainda pode avisar sozinha", () => {
    expect(decideStuckRun({ ...base, waitingMinutes: 5, recipientStatus: "sent" })).toBe("wait");
    expect(decideStuckRun({ ...base, waitingMinutes: 5, recipientStatus: null })).toBe("wait");
    expect(decideStuckRun({ ...base, waitingMinutes: Number.NaN, recipientStatus: "sent" })).toBe(
      "wait",
    );
  });

  it("segue a sequência quando a mensagem saiu há menos de 24 horas", () => {
    for (const status of ["sent", "delivered", "read"]) {
      expect(decideStuckRun({ ...base, waitingMinutes: 40, recipientStatus: status })).toBe(
        "advance",
      );
    }
    expect(decideStuckRun({ ...base, waitingMinutes: 24 * HOUR, recipientStatus: "read" })).toBe(
      "advance",
    );
  });

  it("nunca retoma sequência antiga: encerra sem novos envios", () => {
    expect(
      decideStuckRun({ ...base, waitingMinutes: 24 * HOUR + 1, recipientStatus: "read" }),
    ).toBe("close_sent");
    expect(
      decideStuckRun({ ...base, waitingMinutes: 20 * 24 * HOUR, recipientStatus: "sent" }),
    ).toBe("close_sent");
  });

  it("não avança execução de automação desligada", () => {
    expect(
      decideStuckRun({
        automationActive: false,
        isLastStep: false,
        waitingMinutes: 40,
        recipientStatus: "sent",
      }),
    ).toBe("close_sent");
  });

  it("conclui quando a mensagem enviada era a última etapa, não importa a idade", () => {
    expect(
      decideStuckRun({
        ...base,
        isLastStep: true,
        waitingMinutes: 40,
        recipientStatus: "delivered",
      }),
    ).toBe("finish");
    expect(
      decideStuckRun({
        automationActive: false,
        isLastStep: true,
        waitingMinutes: 90 * 24 * HOUR,
        recipientStatus: "read",
      }),
    ).toBe("finish");
  });

  it("marca falha quando o envio falhou ou foi cancelado", () => {
    expect(decideStuckRun({ ...base, waitingMinutes: 20, recipientStatus: "failed" })).toBe(
      "fail_send",
    );
    expect(decideStuckRun({ ...base, waitingMinutes: 20, recipientStatus: "cancelled" })).toBe(
      "fail_send",
    );
  });

  it("espera a fila por até 24 horas e depois cancela o envio", () => {
    expect(decideStuckRun({ ...base, waitingMinutes: 3 * HOUR, recipientStatus: "queued" })).toBe(
      "wait",
    );
    expect(decideStuckRun({ ...base, waitingMinutes: 25 * HOUR, recipientStatus: "queued" })).toBe(
      "cancel_queued",
    );
    expect(decideStuckRun({ ...base, waitingMinutes: 25 * HOUR, recipientStatus: "sending" })).toBe(
      "cancel_queued",
    );
  });

  it("dá 1 hora para a mensagem entrar na fila antes de marcar falha", () => {
    expect(decideStuckRun({ ...base, waitingMinutes: 30, recipientStatus: null })).toBe("wait");
    expect(decideStuckRun({ ...base, waitingMinutes: 60, recipientStatus: null })).toBe(
      "fail_no_recipient",
    );
    expect(
      decideStuckRun({
        ...base,
        isLastStep: true,
        waitingMinutes: 5 * 24 * HOUR,
        recipientStatus: null,
      }),
    ).toBe("fail_no_recipient");
  });
});

describe("automationRunEventKey", () => {
  it("usa a mesma prioridade do destinatário da fila", () => {
    expect(
      automationRunEventKey({ automationEnrollmentKey: "cashback:9", order: { id: "o1" } }),
    ).toBe("cashback:9");
    expect(automationRunEventKey({ order: { id: "o1" }, checkout: { id: "c1" } })).toBe("o1");
    expect(automationRunEventKey({ checkout: { id: "c1" } })).toBe("c1");
    expect(automationRunEventKey({})).toBe("");
    expect(automationRunEventKey(null)).toBe("");
  });
});

describe("pickWaitingRun", () => {
  const older = {
    id: "a",
    updated_at: "2026-11-20T10:00:00Z",
    event_context: { checkout: { id: "c1" } },
  };
  const newer = {
    id: "b",
    updated_at: "2026-11-21T10:00:00Z",
    event_context: { checkout: { id: "c2" } },
  };

  it("devolve nada sem execuções aguardando", () => {
    expect(pickWaitingRun([], "c1")).toBeNull();
  });

  it("escolhe a execução do mesmo evento quando a cliente tem duas aguardando", () => {
    expect(pickWaitingRun([older, newer], "c2")?.id).toBe("b");
    expect(pickWaitingRun([newer, older], "c1")?.id).toBe("a");
  });

  it("sem evento correspondente, fica com a mais antiga", () => {
    expect(pickWaitingRun([newer, older], "")?.id).toBe("a");
    expect(pickWaitingRun([newer, older], "outro")?.id).toBe("a");
    expect(pickWaitingRun([newer])?.id).toBe("b");
  });
});
