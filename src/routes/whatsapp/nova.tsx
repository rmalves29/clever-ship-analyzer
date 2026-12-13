import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, createLink, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { ChevronLeft, Send, Users, AlertTriangle, Clock, Save, ImagePlus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { previewWhatsappAudience } from "@/lib/whatsapp-audience-preview.functions";
import { createAndSendCampaign, getWhatsappMetaStatus, listMetaTemplates } from "@/lib/whatsapp-meta.functions";
import { estimateSendCost, formatBRL } from "@/lib/whatsapp-cost-estimate";
import { deleteCampaignDraft, getCampaignDraft, saveCampaignDraft } from "@/lib/wa-campaign-drafts.functions";
import { getSegmentOptions } from "@/lib/crm-segmentation.functions";
import { getStaticLists } from "@/lib/crm-static-lists.functions";
import { extractTemplateBodyTokens } from "@/lib/whatsapp-template-body-tokens";
import { DYNAMIC_VARS } from "@/lib/whatsapp-dynamic-vars";
import { normalizeWhatsappAudienceSelection } from "@/lib/whatsapp-audience-selection";
import { createConversationMediaUpload } from "@/lib/conversational-flows.functions";
import { SESSION_CAPTION_MAX_LENGTH, SESSION_TEXT_MAX_LENGTH, sessionTextError } from "@/lib/whatsapp-session";

export const Route = createFileRoute("/whatsapp/nova")({
  head: () => ({
    meta: [
      { title: "Nova campanha de WhatsApp | CRM Insights" },
      { name: "description", content: "Monte a campanha e veja a mensagem final enquanto digita, com o público contado ao vivo." },
      { property: "og:title", content: "Nova campanha de WhatsApp | CRM Insights" },
      { property: "og:description", content: "Criação de campanha em tela única, com prévia da mensagem." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  validateSearch: (search: Record<string, unknown>): { rascunho?: string | undefined } => ({
    rascunho: typeof search["rascunho"] === "string" && search["rascunho"] ? search["rascunho"] : undefined,
  }),
  component: NovaCampanha,
});

const LinkIconButton = createLink(IconButton);

type TemplateOption = {
  name: string;
  language: string;
  status: string;
  category: string;
  components: { type: string; text?: string; format?: string }[];
};

const BASE_SEGMENTS = [
  { value: "sem_recompra", label: "Sem recompra" },
  { value: "compraram_hoje", label: "Compraram hoje" },
  { value: "checkout_abandonado", label: "Checkout abandonado" },
  { value: "primeira_compra", label: "Primeira compra" },
];

function bodyText(t: TemplateOption | undefined): string {
  return t?.components.find((c) => c.type === "BODY")?.text ?? "";
}

function NovaCampanha() {
  const navigate = useNavigate();
  const runCreate = useServerFn(createAndSendCampaign);
  const runPreview = useServerFn(previewWhatsappAudience);
  const runSaveDraft = useServerFn(saveCampaignDraft);
  const runDeleteDraft = useServerFn(deleteCampaignDraft);
  const { rascunho: rascunhoParam } = Route.useSearch();
  const [draftId, setDraftId] = useState<string | null>(rascunhoParam ?? null);
  const [savingDraft, setSavingDraft] = useState(false);

  const [nome, setNome] = useState("");
  const [audience, setAudience] = useState("sem_recompra");
  const [deliveryMode, setDeliveryMode] = useState<"template" | "session">("template");
  const [freeText, setFreeText] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [uploadingImage, setUploadingImage] = useState(false);
  const imageInput = useRef<HTMLInputElement>(null);
  const runCreateUpload = useServerFn(createConversationMediaUpload);
  const session = deliveryMode === "session";
  const textLimit = imageUrl ? SESSION_CAPTION_MAX_LENGTH : SESSION_TEXT_MAX_LENGTH;
  const sessionError = session ? sessionTextError(freeText, imageUrl) : null;
  const [templateName, setTemplateName] = useState("");
  const [params, setParams] = useState<string[]>([]);
  const [activeVar, setActiveVar] = useState(0);
  const [coupon, setCoupon] = useState("");
  const [tag, setTag] = useState("");
  const [requireApproval, setRequireApproval] = useState(false);
  const [scheduleOn, setScheduleOn] = useState(false);
  const [scheduledAt, setScheduledAt] = useState("");
  const [busy, setBusy] = useState(false);

  const { data: segments } = useQuery({ queryKey: ["crm-segments"], queryFn: () => getSegmentOptions() });
  const { data: staticLists } = useQuery({ queryKey: ["crm-static-lists"], queryFn: () => getStaticLists() });
  const { data: templatesResult } = useQuery({ queryKey: ["whatsapp-templates"], queryFn: () => listMetaTemplates() });

  const { data: loadedDraft, isFetching: loadingDraft } = useQuery({
    queryKey: ["wa-campaign-draft", rascunhoParam],
    queryFn: () => getCampaignDraft({ data: { id: rascunhoParam! } }),
    enabled: Boolean(rascunhoParam),
    staleTime: Infinity,
  });
  const [draftApplied, setDraftApplied] = useState(false);
  useEffect(() => {
    if (!loadedDraft || draftApplied) return;
    const f = loadedDraft.form;
    setNome(loadedDraft.name === "Rascunho sem nome" ? "" : loadedDraft.name);
    setAudience(f.audience);
    setDeliveryMode(f.deliveryMode);
    setFreeText(f.freeText);
    setImageUrl(f.imageUrl ?? "");
    setTemplateName(f.templateName);
    setParams(f.params);
    setCoupon(f.coupon);
    setTag(f.tag);
    setRequireApproval(f.requireApproval);
    setScheduleOn(f.scheduleOn);
    setScheduledAt(f.scheduledAt);
    setDraftId(loadedDraft.id);
    setDraftApplied(true);
  }, [loadedDraft, draftApplied]);

  const { data: metaStatus } = useQuery({ queryKey: ["whatsapp-meta-status"], queryFn: () => getWhatsappMetaStatus() });

  const approved: TemplateOption[] = ((templatesResult?.success ? templatesResult.templates : []) as TemplateOption[]).filter(
    (t) => t.status === "APPROVED",
  );
  const template = approved.find((t) => t.name === templateName);
  const tokens = useMemo(() => extractTemplateBodyTokens(bodyText(template)), [template]);

  useEffect(() => {
    setParams((prev) => tokens.map((_, i) => prev[i] ?? ""));
  }, [tokens.length]);

  const selection = useMemo(() => {
    try {
      const isCustom = (segments ?? []).some((s: any) => s.id === audience) || (staticLists ?? []).some((l) => l.id === audience);
      return normalizeWhatsappAudienceSelection(isCustom ? "custom" : audience, isCustom ? audience : undefined);
    } catch {
      return null;
    }
  }, [audience, segments, staticLists]);

  const { data: preview, isFetching: loadingPreview } = useQuery({
    queryKey: ["wa-audience", selection?.segmentType, selection?.segmentId, deliveryMode],
    queryFn: () => runPreview({ data: { segmentType: selection!.segmentType, segmentId: selection!.segmentId, deliveryMode } }),
    enabled: Boolean(selection),
  });

  const sample = (preview?.recipientSamples ?? [])[0] as { name?: string } | undefined;
  const destinatarios = preview?.destinatarios ?? 0;
  const sendCost = template
    ? estimateSendCost(template.category, destinatarios, { marketing: metaStatus?.costMarketing, utility: metaStatus?.costUtility })
    : null;
  const semTelefone = Math.max(0, (preview?.clientes ?? 0) - (preview?.comTelefone ?? 0));

  const renderedBody = useMemo(() => {
    if (session) return freeText;
    let text = bodyText(template);
    tokens.forEach((token, i) => {
      const firstName = (sample?.name ?? "Cliente").split(" ")[0] ?? "Cliente";
      const typed = params[i]?.trim().replace(/\{\{\s*NOME_CLIENTE\s*\}\}/g, firstName);
      const value = typed || (i === 0 ? (sample?.name ?? "Cliente") : `«${token}»`);
      text = text.replace(new RegExp(`\\{\\{\\s*${token}\\s*\\}\\}`, "g"), value);
    });
    return text;
  }, [template, tokens, params, sample, session, freeText]);

  const blocker = loadingPreview
    ? "Atualizando o público…"
    : !nome.trim()
    ? "Dê um nome à campanha."
    : uploadingImage
      ? "Enviando a imagem…"
    : sessionError
      ? sessionError
      : !session && !template
      ? "Escolha um modelo aprovado."
      : destinatarios === 0
        ? "Esse público está com 0 destinatários válidos."
        : scheduleOn && (!scheduledAt || new Date(scheduledAt).getTime() <= Date.now())
          ? "Escolha uma data e hora futura."
          : null;

  const saveDraft = async () => {
    setSavingDraft(true);
    try {
      const res = await runSaveDraft({
        data: { id: draftId ?? undefined, name: nome.trim(), form: { deliveryMode, freeText, imageUrl, audience, templateName, params, coupon, tag, requireApproval, scheduleOn, scheduledAt } },
      });
      if (!res.success) {
        toast.error(res.error);
        return;
      }
      setDraftId(res.id);
      toast.success("Rascunho salvo. Você pode editar e enviar depois em Campanhas.");
    } catch (e: any) {
      toast.error(e?.message ?? "Não foi possível salvar o rascunho.");
    } finally {
      setSavingDraft(false);
    }
  };

  /** A imagem vai direto do navegador para o armazenamento; a campanha guarda só o link público. */
  const uploadImage = async (file: File) => {
    setUploadingImage(true);
    try {
      const prepared = await runCreateUpload({ data: { mediaType: "image", fileName: file.name, contentType: file.type, size: file.size } });
      if (!prepared.success) {
        toast.error(prepared.error);
        return;
      }
      const form = new FormData();
      form.append("cacheControl", "3600");
      form.append("", new File([file], file.name, { type: prepared.contentType }));
      const res = await fetch(prepared.signedUrl, { method: "PUT", body: form });
      if (!res.ok) {
        toast.error("Não consegui enviar a imagem. Tente de novo.");
        return;
      }
      setImageUrl(prepared.publicUrl);
    } catch (e: any) {
      toast.error("Erro ao enviar a imagem: " + (e?.message ?? "falha desconhecida"));
    } finally {
      setUploadingImage(false);
    }
  };

  const submit = async () => {
    if (blocker || !selection || (!session && !template)) return;
    setBusy(true);
    try {
      const res: any = await runCreate({
        data: {
          nome: nome.trim(),
          segmentType: selection.segmentType,
          segmentId: selection.segmentId,
          deliveryMode,
          freeText: session ? freeText.trim() : undefined,
          imageUrl: session && imageUrl ? imageUrl : undefined,
          messageType: !session && String(template?.category).toUpperCase() === "UTILITY" ? "utility" : "marketing",
          templateName: session ? undefined : template?.name,
          templateLanguage: session ? undefined : template?.language,
          couponCode: coupon.trim() || undefined,
          bodyParams: params.map((p) => p.trim()),
          bodyParamTokens: tokens,
          requireApproval,
          sendAt: scheduleOn ? new Date(scheduledAt).toISOString() : undefined,
          campaignTag: tag.trim() || undefined,
        },
      });
      if (res?.success === false) {
        toast.error(res.error ?? "Não foi possível criar a campanha.");
        return;
      }
      // o rascunho serviu de base: some da lista de rascunhos assim que a campanha é criada
      if (draftId) await runDeleteDraft({ data: { id: draftId } }).catch(() => undefined);
      toast.success(requireApproval ? "Campanha criada e aguardando aprovação." : "Campanha criada e enfileirada.");
      if (res?.campaignId) navigate({ to: "/whatsapp/$campaignId", params: { campaignId: res.campaignId } });
      else navigate({ to: "/whatsapp" });
    } catch (e: any) {
      toast.error(e?.message ?? "Falha ao criar a campanha.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack spacing={2.5} sx={{ pb: 12 }}>
      <Stack direction="row" spacing={1.5} sx={{ alignItems: "center" }}>
        <LinkIconButton to="/whatsapp">
          <ChevronLeft size={20} />
        </LinkIconButton>
        {draftId && (
          <Chip size="small" color="warning" variant="outlined" label={loadingDraft && !draftApplied ? "Abrindo rascunho…" : "Editando rascunho"} />
        )}
      </Stack>

      <Box sx={{ display: "grid", gap: 2.5, gridTemplateColumns: { xs: "1fr", lg: "1.2fr 1fr" } }}>
        <Stack spacing={2}>
          <Stack spacing={2} sx={{ border: "1px solid", borderColor: "divider", borderRadius: 3, p: 2.5 }}>
            <TextField
              label="Nome da campanha"
              value={nome}
              onChange={(e) => setNome(e.target.value)}
              placeholder="Ex.: Volta às compras 12% PIX"
              fullWidth
            />
            <Box>
              <TextField select label="Público" value={audience} onChange={(e) => setAudience(e.target.value)} fullWidth>
                {BASE_SEGMENTS.map((s) => (
                  <MenuItem key={s.value} value={s.value}>{s.label}</MenuItem>
                ))}
                {(segments ?? []).map((s: any) => (
                  <MenuItem key={s.id} value={s.id}>{s.nome}</MenuItem>
                ))}
                {(staticLists ?? []).map((l) => (
                  <MenuItem key={l.id} value={l.id}>📋 {l.nome}</MenuItem>
                ))}
              </TextField>
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap", mt: 1 }}>
                <Users size={14} />
                <Typography variant="caption" color="text.secondary">
                  {loadingPreview ? "Contando…" : `${destinatarios.toLocaleString("pt-BR")} destinatários válidos`}
                </Typography>
                {semTelefone > 0 && (
                  <Stack direction="row" spacing={0.5} sx={{ alignItems: "center", color: "warning.main" }}>
                    <AlertTriangle size={14} />
                    <Typography variant="caption" color="warning.main">{semTelefone} sem telefone válido</Typography>
                  </Stack>
                )}
              </Stack>
            </Box>
          </Stack>

          <Stack spacing={2} sx={{ border: "1px solid", borderColor: "divider", borderRadius: 3, p: 2.5 }}>
            <TextField select label="Tipo de envio" value={deliveryMode} onChange={(e) => setDeliveryMode(e.target.value as "template" | "session")} fullWidth>
              <MenuItem value="template">Modelo aprovado</MenuItem>
              <MenuItem value="session">Mensagem livre · janela de 24h</MenuItem>
            </TextField>
            {session ? <>
              <Typography variant="body2" color="text.secondary">Somente contatos que mandaram mensagem nas últimas 24 horas receberão o texto. A janela será verificada antes de cada envio; contatos com janela encerrada serão descartados. Opt-outs de marketing continuam excluídos.</Typography>
              <TextField
                label={imageUrl ? "Legenda da imagem (opcional)" : "Mensagem livre"}
                value={freeText}
                onChange={(e) => setFreeText(e.target.value)}
                multiline
                minRows={6}
                fullWidth
                error={freeText.trim().length > textLimit}
                slotProps={{ htmlInput: { maxLength: SESSION_TEXT_MAX_LENGTH } }}
                helperText={`${freeText.trim().length}/${textLimit.toLocaleString("pt-BR")} caracteres · links são permitidos${imageUrl ? " · com imagem o texto vai como legenda" : ""}`}
              />
              <Box>
                <Typography variant="caption" sx={{ display: "block", fontWeight: 600, mb: 0.75 }}>Imagem (opcional)</Typography>
                <input
                  ref={imageInput}
                  type="file"
                  accept="image/jpeg,image/png"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void uploadImage(file);
                  }}
                />
                {imageUrl ? (
                  <Stack direction="row" spacing={1.5} sx={{ alignItems: "center", border: "1px solid", borderColor: "divider", borderRadius: 2, p: 1 }}>
                    <Box component="img" src={imageUrl} alt="Imagem da mensagem" sx={{ width: 72, height: 72, borderRadius: 1.5, objectFit: "cover", flexShrink: 0 }} />
                    <Typography variant="body2" color="text.secondary" sx={{ mr: "auto" }}>Imagem anexada. Ela chega junto com o texto, na mesma mensagem.</Typography>
                    <Button size="small" variant="text" disabled={uploadingImage} onClick={() => imageInput.current?.click()}>Trocar</Button>
                    <Button size="small" color="error" variant="text" startIcon={<Trash2 size={14} />} disabled={uploadingImage} onClick={() => setImageUrl("")}>Remover</Button>
                  </Stack>
                ) : (
                  <Button variant="outlined" startIcon={<ImagePlus size={16} />} disabled={uploadingImage} onClick={() => imageInput.current?.click()}>
                    {uploadingImage ? "Enviando imagem…" : "Adicionar imagem"}
                  </Button>
                )}
                <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.75 }}>
                  JPG ou PNG, até 5 MB. Com imagem, o texto pode ter até 1.024 caracteres.
                </Typography>
              </Box>
            </> : <>
            <TextField select label="Modelo aprovado" value={templateName} onChange={(e) => setTemplateName(e.target.value)} fullWidth
              slotProps={{ select: { displayEmpty: true } }}
            >
              {approved.map((t) => (
                <MenuItem key={`${t.name}-${t.language}`} value={t.name}>{t.name} · {t.language}</MenuItem>
              ))}
            </TextField>
            {tokens.map((token, i) => (
              <TextField
                key={token + i}
                label={`Variável {{${token}}}`}
                value={params[i] ?? ""}
                onChange={(e) => setParams((prev) => prev.map((v, idx) => (idx === i ? e.target.value : v)))}
                onFocus={() => setActiveVar(i)}
                placeholder={i === 0 ? "{{NOME_CLIENTE}}" : "Texto ou token"}
                fullWidth
              />
            ))}
            <Box sx={{ border: "1px dashed", borderColor: "divider", borderRadius: 2, p: 1.5 }}>
              <Typography variant="caption" sx={{ display: "block", fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5, color: "text.secondary", mb: 1 }}>
                Variáveis do cliente (viram o dado real de cada um no envio)
              </Typography>
              <Stack direction="row" sx={{ flexWrap: "wrap", gap: 0.75 }}>
                {DYNAMIC_VARS.map((v) => (
                  <Tooltip key={v.token} title={v.label}>
                    <span>
                      <Chip
                        size="small"
                        variant="outlined"
                        label={v.token}
                        disabled={tokens.length === 0}
                        onClick={() =>
                          setParams((prev) => prev.map((value, idx) => (idx === Math.min(activeVar, tokens.length - 1) ? `${value}${v.token}` : value)))
                        }
                        sx={{ fontFamily: "monospace", fontSize: 11 }}
                      />
                    </span>
                  </Tooltip>
                ))}
              </Stack>
              <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 1 }}>
                {tokens.length === 0
                  ? "Escolha um modelo aprovado com variáveis para usar estes dados. Ex.: {{1}} = {{NOME_CLIENTE}}, {{2}} = {{NUMERO_PEDIDO}}."
                  : `Clique numa variável para inserir no campo selecionado (agora: {{${tokens[Math.min(activeVar, tokens.length - 1)]}}}). Ex.: "Oi {{NOME_CLIENTE}}, seu pedido {{NUMERO_PEDIDO}}…"`}
              </Typography>
            </Box>
            </>}
            <Box sx={{ display: "grid", gap: 1.5, gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" } }}>
              <TextField label="Cupom (opcional)" value={coupon} onChange={(e) => setCoupon(e.target.value)} fullWidth />
              <TextField label="Etiqueta (opcional)" value={tag} onChange={(e) => setTag(e.target.value)} fullWidth />
            </Box>
          </Stack>

          <Stack spacing={1.5} sx={{ border: "1px solid", borderColor: "divider", borderRadius: 3, p: 2.5 }}>
            <FormControlLabel
              sx={{ justifyContent: "space-between", ml: 0 }}
              labelPlacement="start"
              control={<Switch checked={requireApproval} onChange={(e) => setRequireApproval(e.target.checked)} />}
              label="Pedir aprovação antes de enviar"
            />
            <FormControlLabel
              sx={{ justifyContent: "space-between", ml: 0 }}
              labelPlacement="start"
              control={<Switch checked={scheduleOn} onChange={(e) => setScheduleOn(e.target.checked)} />}
              label="Agendar envio"
            />
            {scheduleOn && (
              <TextField
                type="datetime-local"
                label={
                  <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                    <Clock size={14} /> <span>Data e hora</span>
                  </Stack>
                }
                value={scheduledAt}
                onChange={(e) => setScheduledAt(e.target.value)}
                slotProps={{ inputLabel: { shrink: true } }}
                fullWidth
              />
            )}
          </Stack>
        </Stack>

        <Box sx={{ position: { lg: "sticky" }, top: { lg: 96 }, alignSelf: { lg: "flex-start" } }}>
          <Box sx={{ border: "1px solid", borderColor: "divider", borderRadius: 3, p: 2.5 }}>
            <Typography variant="caption" sx={{ textTransform: "uppercase", letterSpacing: 0.5, color: "text.secondary" }}>Prévia da mensagem</Typography>
            <Box sx={{ mt: 1.5, borderRadius: 4, bgcolor: "#0b141a", p: 2 }}>
              <Box sx={{ maxWidth: "85%", borderRadius: 3, borderTopLeftRadius: 4, bgcolor: "#005c4b", px: 1.5, py: 1, fontSize: 14, lineHeight: 1.6, color: "#fff", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {session && imageUrl && (
                  <Box component="img" src={imageUrl} alt="Imagem da mensagem" sx={{ display: "block", width: "100%", maxHeight: 320, objectFit: "cover", borderRadius: 2, mb: renderedBody ? 1 : 0 }} />
                )}
                {renderedBody || (session ? (imageUrl ? "" : "Escreva a mensagem para ver a prévia.") : "Escolha um modelo para ver a mensagem.")}
              </Box>
            </Box>
            {!session && template && (
              <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", mt: 1.5 }}>
                <Chip size="small" variant="outlined" label={template.category} />
                <Chip size="small" variant="outlined" label={template.language} />
                {sample?.name && <Chip size="small" variant="outlined" label={`Exemplo: ${sample.name}`} />}
              </Stack>
            )}
          </Box>
        </Box>
      </Box>

      <Box sx={{ position: "fixed", insetInline: 0, bottom: 0, zIndex: 20, borderTop: "1px solid", borderColor: "divider", bgcolor: "background.default", backdropFilter: "blur(8px)" }}>
        <Stack direction="row" spacing={2} sx={{ maxWidth: 1400, mx: "auto", alignItems: "center", flexWrap: "wrap", px: { xs: 2, md: 4 }, py: 1.5 }}>
          <Typography variant="body2">
            <Box component="span" sx={{ fontWeight: 700 }}>{destinatarios.toLocaleString("pt-BR")}</Box> destinatários
          </Typography>
          {!session && template && (
            <Tooltip
              title={
                sendCost
                  ? `${destinatarios.toLocaleString("pt-BR")} × ${formatBRL(sendCost.perMessage, 4)} (${sendCost.type === "utility" ? "utilidade" : "marketing"}). Estimativa: a Meta cobra só o que é entregue.`
                  : "Cadastre o custo por mensagem em Configurações → WhatsApp para ver a estimativa."
              }
            >
              <Typography variant="body2" sx={{ color: sendCost ? "text.primary" : "text.secondary" }}>
                Custo estimado{" "}
                <Box component="span" sx={{ fontWeight: 700 }}>
                  {sendCost ? formatBRL(sendCost.total) : "—"}
                </Box>
              </Typography>
            </Tooltip>
          )}
          {session && <Typography variant="body2">Mensagem de sessão · sem cobrança de template</Typography>}
          <Typography variant="caption" sx={{ mr: "auto", color: blocker ? "warning.main" : "text.secondary" }}>
            {blocker ?? (scheduleOn ? "Pronto para agendar." : "Pronto para enviar.")}
          </Typography>
          <Button variant="outlined" startIcon={<Save size={16} />} disabled={busy || savingDraft} onClick={saveDraft}>
            {savingDraft ? "Salvando…" : draftId ? "Atualizar rascunho" : "Salvar rascunho"}
          </Button>
          <Button variant="contained" startIcon={<Send size={16} />} disabled={Boolean(blocker) || busy || savingDraft} onClick={submit}>
            {requireApproval ? "Enviar para aprovação" : scheduleOn ? "Agendar" : "Enviar agora"}
          </Button>
        </Stack>
      </Box>
    </Stack>
  );
}
