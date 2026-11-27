import { describe, expect, it } from "vitest";
import { campaignDraftFormSchema, duplicatedDraft, saveDraftInputSchema } from "./wa-campaign-drafts-shared";

describe("rascunho de campanha", () => {
  it("completa os campos que faltam com valores padrão", () => {
    const f = campaignDraftFormSchema.parse({ templateName: "evento_2" });
    expect(f).toMatchObject({ audience: "sem_recompra", params: [], requireApproval: false, scheduleOn: false, scheduledAt: "" });
  });

  it("aceita rascunho sem nome de modelo e rejeita id inválido", () => {
    expect(saveDraftInputSchema.safeParse({ name: "niver", form: {} }).success).toBe(true);
    expect(saveDraftInputSchema.safeParse({ id: "x", name: "niver", form: {} }).success).toBe(false);
  });

  it("duplica como rascunho novo, sem agendamento e com o nome dentro do limite", () => {
    const form = campaignDraftFormSchema.parse({ templateName: "evento_2", scheduleOn: true, scheduledAt: "2026-11-27T12:00" });
    const copia = duplicatedDraft({ name: "n".repeat(200), form });
    expect(copia).not.toHaveProperty("id");
    expect(copia.form).toMatchObject({ templateName: "evento_2", scheduleOn: false, scheduledAt: "" });
    expect(copia.name.endsWith(" (cópia)")).toBe(true);
    expect(saveDraftInputSchema.safeParse(copia).success).toBe(true);
  });
});
