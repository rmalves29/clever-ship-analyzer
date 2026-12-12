// Regras do carrossel de produtos e da mensagem com botão do Fluxo de Envio (só UazAPI).
// Mesmo formato do Cartzy: fica salvo em fe_messages.carousel_cards e é enviado pela função fe-send-message de lá.
// Qualquer mudança de limite aqui precisa bater com o Cartzy (src/lib/fe-carousel.ts e fe-send-message).

/** A loja pode mandar 1 produto só; o carrossel de verdade do WhatsApp começa em 2 cartões (ver singleProductMessage). */
export const CAROUSEL_MIN_CARDS = 1;
export const CAROUSEL_SIDE_BY_SIDE_MIN = 2;
export const CAROUSEL_MAX_CARDS = 10;
export const CAROUSEL_LIMITS = { title: 60, description: 100, button_text: 20 } as const;
export const CAROUSEL_DEFAULT_BUTTON = "Comprar";

export interface CarouselCard {
  title: string;
  description: string;
  button_text: string;
  image_url: string;
  product_url: string;
  /** Preenchido quando o cartão veio do catálogo do site (Shopify); cartão manual fica sem. */
  shopify_product_id?: string | null | undefined;
}

/** Produto do site como chega da busca: já com foto, preço e link da página. */
export interface CarouselProduct {
  id: string;
  title: string;
  price: number | null;
  imageUrl: string | null;
  productUrl: string | null;
  /** Soma do estoque das variações; null quando a Shopify não informa. */
  totalInventory: number | null;
}

export const emptyCarouselCard = (): CarouselCard => ({
  title: "",
  description: "",
  button_text: CAROUSEL_DEFAULT_BUTTON,
  image_url: "",
  product_url: "",
  shopify_product_id: null,
});

export const formatCarouselPrice = (n: number) => `R$ ${n.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;

/** Cartão já preenchido a partir de um produto do site. */
export function cardFromProduct(p: CarouselProduct): CarouselCard {
  return {
    title: (p.title || "").trim().slice(0, CAROUSEL_LIMITS.title),
    description: p.price != null && p.price > 0 ? formatCarouselPrice(p.price).slice(0, CAROUSEL_LIMITS.description) : "",
    button_text: CAROUSEL_DEFAULT_BUTTON,
    image_url: (p.imageUrl || "").trim(),
    product_url: (p.productUrl || "").trim(),
    shopify_product_id: p.id,
  };
}

export function isHttpsUrl(value: string | null | undefined): boolean {
  const v = (value || "").trim();
  if (!/^https:\/\//i.test(v) || /\s/.test(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && u.hostname.includes(".");
  } catch {
    return false;
  }
}

/** Remove espaços sobrando; é o que vai para o banco e para o envio. */
export function cleanCarouselCards(cards: CarouselCard[]): CarouselCard[] {
  return cards.map((c) => ({
    title: (c.title || "").trim(),
    description: (c.description || "").trim(),
    button_text: (c.button_text || "").trim(),
    image_url: (c.image_url || "").trim(),
    product_url: (c.product_url || "").trim(),
    shopify_product_id: c.shopify_product_id ?? null,
  }));
}

/** Lê o que está salvo no banco, tolerando valores antigos ou incompletos. */
export function parseCarouselCards(raw: unknown): CarouselCard[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c) => c && typeof c === "object")
    .map((c: any) => ({
      title: String(c.title ?? ""),
      description: String(c.description ?? ""),
      button_text: String(c.button_text ?? ""),
      image_url: String(c.image_url ?? ""),
      product_url: String(c.product_url ?? ""),
      shopify_product_id: typeof c.shopify_product_id === "string" ? c.shopify_product_id : null,
    }));
}

/** Retorna a mensagem de erro (ou null se o carrossel pode ser enviado). */
export function validateCarousel(cards: CarouselCard[]): string | null {
  if (cards.length < CAROUSEL_MIN_CARDS) return "Adicione pelo menos 1 produto";
  if (cards.length > CAROUSEL_MAX_CARDS) return `O carrossel aceita no máximo ${CAROUSEL_MAX_CARDS} cartões`;
  const clean = cleanCarouselCards(cards);
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]!;
    const label = `Cartão ${i + 1}`;
    if (!c.title) return `${label}: escreva o título`;
    if (c.title.length > CAROUSEL_LIMITS.title) return `${label}: o título passa de ${CAROUSEL_LIMITS.title} caracteres`;
    if (!c.description) return `${label}: escreva a descrição`;
    if (c.description.length > CAROUSEL_LIMITS.description) return `${label}: a descrição passa de ${CAROUSEL_LIMITS.description} caracteres`;
    if (!c.button_text) return `${label}: escreva o texto do botão`;
    if (c.button_text.length > CAROUSEL_LIMITS.button_text) return `${label}: o texto do botão passa de ${CAROUSEL_LIMITS.button_text} caracteres`;
    if (c.button_text.includes("|")) return `${label}: o texto do botão não pode ter o caractere |`;
    if (!c.image_url) return `${label}: informe o link da imagem`;
    if (!isHttpsUrl(c.image_url)) return `${label}: o link da imagem precisa começar com https://`;
    if (!c.product_url) return `${label}: informe o link do produto`;
    if (!isHttpsUrl(c.product_url)) return `${label}: o link do produto precisa começar com https://`;
  }
  return null;
}

/** Com 1 produto só não existe carrossel no WhatsApp (ele precisa de 2 cartões): a mensagem sai como foto do
 *  produto + texto + botão de link. Devolve o texto, a foto e o cartão do botão dessa mensagem. */
export function singleProductMessage(introText: string | null | undefined, card: CarouselCard): { text: string; mediaUrl: string; card: CarouselCard } {
  const c = cleanCarouselCards([card])[0]!;
  const product = [c.title ? `*${c.title}*` : "", c.description].filter(Boolean).join("\n");
  return {
    text: [(introText || "").trim(), product].filter(Boolean).join("\n\n"),
    mediaUrl: c.image_url,
    card: buildButtonCard(c.button_text, c.product_url, c.image_url),
  };
}

// ─── Mensagem com botão ──────────────────────────────────────────────────────
// Um botão de link com o texto que a loja escreve na hora. Fica em carousel_cards como lista de 1 cartão
// (content_type = "button"); a foto é opcional e vai em media_url.
export const BUTTON_TEXT_MAX = CAROUSEL_LIMITS.button_text;
export const BUTTON_DEFAULT_TEXT = CAROUSEL_DEFAULT_BUTTON;
export const BUTTON_TEXT_SUGGESTIONS = ["Comprar", "Quero o meu", "Garantir agora", "Ver produto", "Comprar com desconto"] as const;

export function buildButtonCard(buttonText: string, url: string, imageUrl?: string | null): CarouselCard {
  return { title: "", description: "", button_text: (buttonText || "").trim(), image_url: (imageUrl || "").trim(), product_url: (url || "").trim(), shopify_product_id: null };
}

/** Retorna a mensagem de erro (ou null se a mensagem com botão pode ser enviada). */
export function validateButtonMessage(text: string | null | undefined, buttonText: string | null | undefined, url: string | null | undefined): string | null {
  if (!(text || "").trim()) return "Escreva a mensagem que vai junto com o botão";
  const b = (buttonText || "").trim();
  if (!b) return "Escreva o texto do botão";
  if (b.length > BUTTON_TEXT_MAX) return `O texto do botão passa de ${BUTTON_TEXT_MAX} caracteres`;
  if (b.includes("|")) return "O texto do botão não pode ter o caractere |";
  const u = (url || "").trim();
  if (!u) return "Informe o link do botão";
  if (!isHttpsUrl(u)) return "O link do botão precisa começar com https://";
  return null;
}

/** Limpa o que a pessoa digitou na busca antes de montar a consulta da Shopify (tira os sinais da sintaxe de busca). */
export function sanitizeProductSearchTerm(term: string | null | undefined): string {
  return (term || "")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}
