import { describe, expect, it } from "vitest";
import { isSessionWindowOpen, sessionImageError, sessionInboxBody, sessionTextError } from "./whatsapp-session";
import { campaignDraftFormSchema } from "./wa-campaign-drafts-shared";

describe("campanhas de texto na janela de atendimento", () => {
  const now = Date.parse("2026-11-14T22:00:00Z");
  it("fecha exatamente em 24h e rejeita datas ausentes, inválidas e futuras", () => {
    expect(isSessionWindowOpen(new Date(now - 86400000 + 1).toISOString(), now)).toBe(true);
    for (const at of [null, undefined, "", "invalid", new Date(now + 1).toISOString(), new Date(now - 86400000).toISOString()]) {
      expect(isSessionWindowOpen(at, now)).toBe(false);
    }
  });
  it("valida texto e preserva links e quebras de linha nos rascunhos", () => {
    const freeText = "Oi!\nhttps://maniadmulher.com/collections/36-joias";
    expect(sessionTextError(freeText)).toBeNull();
    expect(sessionTextError("  ")).not.toBeNull();
    expect(sessionTextError("a".repeat(4097))).not.toBeNull();
    expect(campaignDraftFormSchema.parse({ deliveryMode: "session", freeText }).freeText).toBe(freeText);
    expect(campaignDraftFormSchema.parse({}).deliveryMode).toBe("template");
  });
  it("com imagem o texto é opcional e limitado ao tamanho da legenda", () => {
    const image = "https://loja.supabase.co/storage/v1/object/public/flow-uploads/conversation/1-promo.png";
    expect(sessionTextError("", image)).toBeNull();
    expect(sessionTextError("a".repeat(1024), image)).toBeNull();
    expect(sessionTextError("a".repeat(1025), image)).toMatch(/1\.024/);
    expect(sessionTextError("a".repeat(1025), "  ")).toBeNull();
    expect(sessionTextError("Oi", "http://sem-seguranca.com/a.png")).toMatch(/imagem/);
    expect(sessionImageError("")).toBeNull();
    expect(sessionImageError("https://x.com/a b.png")).not.toBeNull();
  });
  it("registra na caixa de entrada que a mensagem levou imagem e guarda a imagem no rascunho", () => {
    expect(sessionInboxBody(" Oi ", null)).toBe("Oi");
    expect(sessionInboxBody("Oi", "https://x.com/a.png")).toBe("[Imagem]\nOi");
    expect(sessionInboxBody("", "https://x.com/a.png")).toBe("[Imagem]");
    expect(campaignDraftFormSchema.parse({}).imageUrl).toBe("");
    expect(campaignDraftFormSchema.parse({ imageUrl: "https://x.com/a.png" }).imageUrl).toBe("https://x.com/a.png");
  });
});
