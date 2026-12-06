import { describe, expect, it } from "vitest";
import {
  classifyCart,
  classifyCarts,
  itemsLabel,
  summarizeCarts,
  type CartRow,
} from "./cart-recovery";

const NOW = new Date("2026-11-20T15:00:00Z");

function cart(overrides: Partial<CartRow> = {}): CartRow {
  return {
    id: "gid://shopify/AbandonedCheckout/1",
    createdAt: "2026-11-10T15:00:00Z",
    total: 150,
    customerId: "c1",
    firstName: "Ana",
    phone: "5531999990000",
    email: "ana@example.com",
    checkoutUrl: "https://loja.example/checkout/1",
    completedAt: null,
    items: [{ title: "Brinco Dourado", quantity: 1, price: 150 }],
    blockedTag: false,
    runStatus: null,
    runReason: null,
    runStep: null,
    runEnrolledAt: null,
    messagesSent: 0,
    messagesRead: 0,
    messagesFailed: 0,
    messagesQueued: 0,
    firstSentAt: null,
    steps: [],
    legacyStatus: null,
    legacyReason: null,
    legacyInitialSentAt: null,
    legacyReminderSentAt: null,
    orderId: null,
    orderNumber: null,
    orderAt: null,
    orderTotal: null,
    ...overrides,
  };
}

const contacted = (overrides: Partial<CartRow> = {}): CartRow =>
  cart({
    runStatus: "completed",
    messagesSent: 2,
    messagesRead: 1,
    firstSentAt: "2026-11-10T16:00:00Z",
    steps: [
      { step: "s1", status: "read", sentAt: "2026-11-10T16:00:00Z", error: null },
      { step: "s2", status: "delivered", sentAt: "2026-11-10T21:00:00Z", error: null },
    ],
    ...overrides,
  });

describe("classifyCart", () => {
  it("conta como recuperado o pedido pago depois da 1ª mensagem e credita a última etapa enviada antes dele", () => {
    const result = classifyCart(
      contacted({ orderId: "o1", orderAt: "2026-11-10T18:00:00Z", orderTotal: 140 }),
      NOW,
    );
    expect(result.outcome).toBe("recovered");
    expect(result.creditedStep).toBe("s1");
    expect(result.contacted).toBe(true);
  });

  it("credita a 2ª etapa quando o pedido vem depois dela", () => {
    const result = classifyCart(
      contacted({ orderId: "o1", orderAt: "2026-11-11T10:00:00Z", orderTotal: 140 }),
      NOW,
    );
    expect(result.creditedStep).toBe("s2");
  });

  it("não credita a mensagem quando o pedido veio antes dela", () => {
    const result = classifyCart(
      contacted({ orderId: "o1", orderAt: "2026-11-10T15:30:00Z", orderTotal: 140 }),
      NOW,
    );
    expect(result.outcome).toBe("bought_alone");
    expect(result.creditedStep).toBeNull();
  });

  it("trata checkout concluído sem pedido cruzado como compra sem mensagem", () => {
    expect(classifyCart(cart({ completedAt: "2026-11-10T15:20:00Z" }), NOW).outcome).toBe(
      "bought_alone",
    );
  });

  it("marca quem recebeu e não comprou", () => {
    expect(classifyCart(contacted(), NOW).outcome).toBe("no_purchase");
  });

  it("mantém em andamento o carrinho recente com execução aberta", () => {
    const recent = cart({ createdAt: "2026-11-20T10:00:00Z", runStatus: "active" });
    expect(classifyCart(recent, NOW).outcome).toBe("in_progress");
  });

  it("mantém em andamento o carrinho novo que ainda não entrou na régua", () => {
    expect(classifyCart(cart({ createdAt: "2026-11-20T13:00:00Z" }), NOW).outcome).toBe(
      "in_progress",
    );
  });

  it("aponta como parada a execução aberta há mais de 72 horas", () => {
    const result = classifyCart(cart({ runStatus: "waiting_send" }), NOW);
    expect(result.outcome).toBe("not_contacted");
    expect(result.reason).toBe("stuck");
  });

  it("explica o motivo de quem ficou sem contato", () => {
    expect(classifyCart(cart({ phone: null }), NOW).reason).toBe("no_phone");
    expect(classifyCart(cart({ blockedTag: true }), NOW).reason).toBe("blocked_tag");
    expect(
      classifyCart(
        cart({ runStatus: "exited", runReason: "Contato marcado como sem automação" }),
        NOW,
      ).reason,
    ).toBe("blocked_tag");
    expect(
      classifyCart(
        cart({
          runStatus: "exited",
          runReason: "Cliente fez um pedido (pago ou Pix pendente) depois de abrir o carrinho",
        }),
        NOW,
      ).reason,
    ).toBe("unpaid_order");
    expect(classifyCart(cart({ runStatus: "failed", messagesFailed: 1 }), NOW).reason).toBe(
      "send_failed",
    );
    expect(classifyCart(cart(), NOW).reason).toBe("not_enrolled");
    expect(
      classifyCart(cart({ runStatus: "exited", runReason: "Automação desligada" }), NOW).reason,
    ).toBe("other");
  });

  it("não conta mensagem que falhou como contato", () => {
    const failed = cart({
      runStatus: "failed",
      messagesFailed: 1,
      firstSentAt: null,
      steps: [{ step: "s1", status: "failed", sentAt: null, error: "131049" }],
    });
    const result = classifyCart(failed, NOW);
    expect(result.contacted).toBe(false);
    expect(result.outcome).toBe("not_contacted");
  });

  it("considera o fluxo antigo de recuperação como contato", () => {
    const legacy = cart({
      legacyStatus: "completed",
      legacyInitialSentAt: "2026-11-10T16:00:00Z",
      orderId: "o1",
      orderAt: "2026-11-10T17:00:00Z",
      orderTotal: 99,
    });
    const result = classifyCart(legacy, NOW);
    expect(result.outcome).toBe("recovered");
    expect(result.creditedStep).toBe("recovery_initial");
  });
});

describe("summarizeCarts", () => {
  const rows = [
    contacted({
      id: "1",
      total: 150,
      orderId: "o1",
      orderAt: "2026-11-10T18:00:00Z",
      orderTotal: 140,
    }),
    contacted({ id: "2", total: 250 }),
    cart({ id: "3", total: 80, orderId: "o3", orderAt: "2026-11-10T15:10:00Z", orderTotal: 80 }),
    cart({
      id: "4",
      total: 500,
      phone: null,
      createdAt: "2026-11-11T02:00:00Z",
      items: [{ title: "Colar", quantity: 2, price: 250 }],
    }),
    cart({ id: "5", total: 60, blockedTag: true }),
  ];
  const summary = summarizeCarts(classifyCarts(rows, NOW));

  it("separa os resultados sem contar o mesmo carrinho duas vezes", () => {
    expect(summary.carts).toEqual({ count: 5, value: 1040 });
    expect(summary.contacted.count).toBe(2);
    expect(summary.recovered).toEqual({ count: 1, value: 140 });
    expect(summary.boughtAlone).toEqual({ count: 1, value: 80 });
    expect(summary.noPurchase).toEqual({ count: 1, value: 250 });
    expect(summary.notContacted).toEqual({ count: 2, value: 560 });
    expect(summary.lost).toEqual({ count: 3, value: 810 });
    const parts =
      summary.recovered.count +
      summary.boughtAlone.count +
      summary.inProgress.count +
      summary.noPurchase.count +
      summary.notContacted.count;
    expect(parts).toBe(summary.carts.count);
  });

  it("monta o funil", () => {
    expect(summary.withPhone).toBe(4);
    expect(summary.enrolled).toBe(2);
    expect(summary.read).toBe(2);
  });

  it("lista os motivos de falta de contato pelo valor", () => {
    expect(summary.reasons.map((r) => [r.reason, r.count, r.value])).toEqual([
      ["no_phone", 1, 500],
      ["blocked_tag", 1, 60],
    ]);
  });

  it("mede cada mensagem e credita a compra à etapa certa", () => {
    expect(summary.steps).toEqual([
      { step: "s1", sent: 2, read: 2, failed: 0, purchases: 1, revenue: 140 },
      { step: "s2", sent: 2, read: 0, failed: 0, purchases: 0, revenue: 0 },
    ]);
  });

  it("agrupa por dia de Brasília e conta abandonos fora do horário", () => {
    expect(summary.byDay.map((d) => [d.day, d.carts])).toEqual([["2026-11-10", 5]]);
    expect(summary.offHours).toBe(1);
  });

  it("conta produtos e faixas só com o que foi perdido", () => {
    expect(summary.topProducts[0]).toEqual({ title: "Brinco Dourado", carts: 2, value: 300 });
    expect(summary.topProducts[1]).toEqual({ title: "Colar", carts: 1, value: 500 });
    expect(summary.bands).toEqual([
      { label: "Até R$ 100", carts: 2, bought: 1, lostValue: 60 },
      { label: "R$ 100 a 200", carts: 1, bought: 1, lostValue: 0 },
      { label: "R$ 200 a 400", carts: 1, bought: 0, lostValue: 250 },
      { label: "Acima de R$ 400", carts: 1, bought: 0, lostValue: 500 },
    ]);
  });
});

describe("itemsLabel", () => {
  it("resume os itens", () => {
    expect(itemsLabel([])).toBe("—");
    expect(itemsLabel([{ title: "A" }, { title: "B" }, { title: "C" }])).toBe("A, B +1");
  });
});
