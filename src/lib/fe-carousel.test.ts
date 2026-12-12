import { describe, expect, it } from "vitest";
import {
  buildButtonCard,
  cardFromProduct,
  cleanCarouselCards,
  emptyCarouselCard,
  isHttpsUrl,
  parseCarouselCards,
  sanitizeProductSearchTerm,
  singleProductMessage,
  validateButtonMessage,
  validateCarousel,
  type CarouselCard,
} from "./fe-carousel";

const card = (over: Partial<CarouselCard> = {}): CarouselCard => ({
  title: "Colar Gota",
  description: "R$ 49,90",
  button_text: "Comprar",
  image_url: "https://cdn.loja.com/colar.jpg",
  product_url: "https://loja.com/products/colar-gota",
  shopify_product_id: null,
  ...over,
});

describe("carrossel de produtos", () => {
  it("aceita de 1 a 10 cartões completos", () => {
    expect(validateCarousel([card()])).toBeNull();
    expect(validateCarousel([card(), card()])).toBeNull();
    expect(validateCarousel(Array.from({ length: 10 }, () => card()))).toBeNull();
  });

  it("recusa sem nenhum produto e com mais de 10 cartões", () => {
    expect(validateCarousel([])).toMatch(/pelo menos 1 produto/);
    expect(validateCarousel(Array.from({ length: 11 }, () => card()))).toMatch(/no máximo 10/);
  });

  it("aponta o cartão e o campo com problema", () => {
    expect(validateCarousel([card(), card({ title: " " })])).toBe("Cartão 2: escreva o título");
    expect(validateCarousel([card({ description: "" }), card()])).toBe("Cartão 1: escreva a descrição");
    expect(validateCarousel([card(), card({ button_text: "x".repeat(21) })])).toMatch(/Cartão 2: o texto do botão passa de 20/);
    expect(validateCarousel([card(), card({ button_text: "A|B" })])).toMatch(/\|/);
    expect(validateCarousel([card({ image_url: "http://cdn.loja.com/a.jpg" }), card()])).toMatch(/Cartão 1: o link da imagem precisa começar com https/);
    expect(validateCarousel([card(), card({ product_url: "" })])).toBe("Cartão 2: informe o link do produto");
  });

  it("monta o cartão a partir do produto do site, já com preço, foto e link", () => {
    const c = cardFromProduct({ id: "gid://shopify/Product/1", title: "  Kit Mini Gota  ", price: 1234.5, imageUrl: "https://cdn/x.jpg", productUrl: "https://loja.com/products/kit", totalInventory: 3 });
    expect(c).toEqual({ title: "Kit Mini Gota", description: "R$ 1.234,50", button_text: "Comprar", image_url: "https://cdn/x.jpg", product_url: "https://loja.com/products/kit", shopify_product_id: "gid://shopify/Product/1" });
  });

  it("corta título longo e deixa a descrição vazia quando o produto vem sem preço", () => {
    const c = cardFromProduct({ id: "1", title: "x".repeat(80), price: null, imageUrl: null, productUrl: null, totalInventory: null });
    expect(c.title).toHaveLength(60);
    expect(c.description).toBe("");
    expect(c.image_url).toBe("");
  });

  it("limpa espaços e lê o que está salvo, mesmo incompleto", () => {
    expect(cleanCarouselCards([card({ title: "  A  ", product_url: " https://a.com/x " })])[0]).toMatchObject({ title: "A", product_url: "https://a.com/x" });
    expect(parseCarouselCards(null)).toEqual([]);
    expect(parseCarouselCards([{ title: "A", product_id: 7 }, null, "x"])).toEqual([{ title: "A", description: "", button_text: "", image_url: "", product_url: "", shopify_product_id: null }]);
  });

  it("com 1 produto só, vira mensagem de foto + texto + botão", () => {
    const one = singleProductMessage("  Novidade de hoje  ", card({ title: " Colar Gota ", button_text: " Quero o meu " }));
    expect(one.text).toBe("Novidade de hoje\n\n*Colar Gota*\nR$ 49,90");
    expect(one.mediaUrl).toBe("https://cdn.loja.com/colar.jpg");
    expect(one.card).toMatchObject({ button_text: "Quero o meu", product_url: "https://loja.com/products/colar-gota", image_url: "https://cdn.loja.com/colar.jpg", title: "" });
    expect(singleProductMessage("", card()).text).toBe("*Colar Gota*\nR$ 49,90");
  });

  it("cartão manual novo já vem com o botão Comprar", () => {
    expect(emptyCarouselCard().button_text).toBe("Comprar");
  });
});

describe("mensagem com botão", () => {
  it("aceita texto do botão escrito na hora", () => {
    expect(validateButtonMessage("Chegou novidade", "Quero o meu", "https://loja.com/p/1")).toBeNull();
  });

  it("recusa botão vazio, longo, com | ou link sem https", () => {
    expect(validateButtonMessage("Oi", "", "https://loja.com")).toMatch(/texto do botão/);
    expect(validateButtonMessage("Oi", "x".repeat(21), "https://loja.com")).toMatch(/passa de 20/);
    expect(validateButtonMessage("Oi", "A|B", "https://loja.com")).toMatch(/\|/);
    expect(validateButtonMessage("Oi", "Comprar", "http://loja.com")).toMatch(/https/);
    expect(validateButtonMessage("Oi", "Comprar", "")).toMatch(/link do botão/);
    expect(validateButtonMessage("", "Comprar", "https://loja.com")).toMatch(/mensagem/);
  });

  it("monta o cartão com texto e link limpos", () => {
    expect(buildButtonCard(" Garantir ", " https://a.com/x ", "")).toMatchObject({ button_text: "Garantir", product_url: "https://a.com/x", image_url: "" });
  });
});

describe("links e busca", () => {
  it("só aceita endereço https com domínio", () => {
    expect(isHttpsUrl("https://loja.com/p")).toBe(true);
    expect(isHttpsUrl("http://loja.com")).toBe(false);
    expect(isHttpsUrl("https://loja")).toBe(false);
    expect(isHttpsUrl("https://loja.com/a b")).toBe(false);
    expect(isHttpsUrl("")).toBe(false);
  });

  it("tira da busca os sinais que mudariam a consulta na Shopify", () => {
    expect(sanitizeProductSearchTerm('  colar "gota" status:draft (x)  ')).toBe("colar gota status draft x");
    expect(sanitizeProductSearchTerm("brinco-argola ção")).toBe("brinco-argola ção");
    expect(sanitizeProductSearchTerm(null)).toBe("");
  });
});
