// Pixel personalizado (Shopify > Configurações > Eventos do cliente > Adicionar pixel personalizado).
// Em "Privacidade do cliente" marque: Permissão exigida = Análises (Analytics) -> a Shopify só dispara para quem aceitou cookies.
// Envia navegação ao CRM (Perfil 360). Não envia nada a clientes.
const ENDPOINT = "https://crm.maniadmulher.com/api/site/track";

let identity = { email: null, phone: null };
const queue = [];
let timer = null;

function visitorToken(event) {
  return "sp:" + (event.clientId || "anon");
}

function flush(token) {
  timer = null;
  if (!queue.length) return;
  const events = queue.splice(0, 20);
  fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    keepalive: true,
    body: JSON.stringify({ visitorToken: token, email: identity.email, phone: identity.phone, events }),
  }).catch(() => {});
}

function push(event, e) {
  queue.push({ ...e, pageUrl: event.context?.document?.location?.href, at: event.timestamp });
  const token = visitorToken(event);
  if (queue.length >= 10) return flush(token);
  if (!timer) timer = setTimeout(() => flush(token), 1500);
}

function learnIdentity(obj) {
  if (!obj) return;
  if (obj.email) identity.email = obj.email;
  const phone = obj.phone || obj.shippingAddress?.phone || obj.billingAddress?.phone;
  if (phone) identity.phone = phone;
}

analytics.subscribe("product_viewed", (event) => {
  const v = event.data.productVariant;
  push(event, {
    type: "product_viewed",
    productId: v?.product?.id,
    productTitle: v?.product?.title,
    productType: v?.product?.type,
    price: v?.price?.amount,
  });
});

analytics.subscribe("collection_viewed", (event) => {
  push(event, { type: "collection_viewed", collectionHandle: event.data.collection?.title });
});

analytics.subscribe("search_submitted", (event) => {
  push(event, { type: "search", searchQuery: event.data.searchResult?.query });
});

analytics.subscribe("product_added_to_cart", (event) => {
  const v = event.data.cartLine?.merchandise;
  push(event, {
    type: "add_to_cart",
    productId: v?.product?.id,
    productTitle: v?.product?.title,
    productType: v?.product?.type,
    price: v?.price?.amount,
  });
});

analytics.subscribe("checkout_started", (event) => {
  learnIdentity(event.data.checkout);
  push(event, { type: "checkout_started", price: event.data.checkout?.totalPrice?.amount });
});

analytics.subscribe("checkout_completed", (event) => {
  learnIdentity(event.data.checkout);
  push(event, { type: "checkout_completed", price: event.data.checkout?.totalPrice?.amount });
});
