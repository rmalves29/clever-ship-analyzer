/** Reserved storage marker: session text uses existing campaign/queue columns.
 * It must never be sent to Meta as a template name. */
export const SESSION_TEXT_TEMPLATE = "__session_text__";
export const SESSION_TEXT_MAX_LENGTH = 4096;
/** Com imagem, o texto vai como legenda da foto, e a Meta limita a legenda a 1.024 caracteres. */
export const SESSION_CAPTION_MAX_LENGTH = 1024;
export const SESSION_IMAGE_URL_MAX_LENGTH = 1000;

export function isSessionWindowOpen(lastInbound: string | null | undefined, now = Date.now()): boolean {
  if (!lastInbound) return false;
  const at = new Date(lastInbound).getTime();
  return Number.isFinite(at) && at <= now && now - at < 24 * 60 * 60 * 1000;
}

/** Link da imagem da mensagem livre (vazio = sem imagem). A Meta baixa a imagem por esse link. */
export function sessionImageUrl(value: string | null | undefined): string | null {
  const url = (value ?? "").trim();
  return url ? url : null;
}

export function sessionImageError(value: string | null | undefined): string | null {
  const url = sessionImageUrl(value);
  if (!url) return null;
  if (url.length > SESSION_IMAGE_URL_MAX_LENGTH || !/^https:\/\/\S+$/i.test(url)) return "O link da imagem é inválido. Envie a imagem de novo.";
  return null;
}

/** Sem imagem o texto é obrigatório (até 4.096). Com imagem ele é opcional e vira a legenda (até 1.024). */
export function sessionTextError(text: string, imageUrl?: string | null): string | null {
  const hasImage = Boolean(sessionImageUrl(imageUrl));
  const length = text.trim().length;
  if (!hasImage) {
    if (!length) return "Escreva a mensagem livre.";
    if (length > SESSION_TEXT_MAX_LENGTH) return "A mensagem livre deve ter no máximo 4096 caracteres.";
    return null;
  }
  if (length > SESSION_CAPTION_MAX_LENGTH) return "Com imagem, o texto vai como legenda e pode ter no máximo 1.024 caracteres.";
  return sessionImageError(imageUrl);
}

/** Texto que fica registrado na caixa de entrada para o envio de sessão. */
export function sessionInboxBody(text: string, imageUrl?: string | null): string {
  const body = text.trim();
  if (!sessionImageUrl(imageUrl)) return body;
  return body ? `[Imagem]\n${body}` : "[Imagem]";
}
