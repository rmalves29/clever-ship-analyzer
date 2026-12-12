import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { ArrowDown, ArrowUp, ImageOff, Loader2, Package, Plus, Trash2 } from "lucide-react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import IconButton from "@mui/material/IconButton";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { searchEnvioCarouselProducts } from "@/lib/envio-fe-messages.functions";
import {
  CAROUSEL_LIMITS,
  CAROUSEL_MAX_CARDS,
  CAROUSEL_MIN_CARDS,
  CAROUSEL_SIDE_BY_SIDE_MIN,
  cardFromProduct,
  emptyCarouselCard,
  formatCarouselPrice,
  isHttpsUrl,
  type CarouselCard,
  type CarouselProduct,
} from "@/lib/fe-carousel";

function Thumb({ url }: { url: string | null | undefined }) {
  const ok = isHttpsUrl(url);
  return (
    <Box sx={{ width: 44, height: 44, flexShrink: 0, borderRadius: 1, border: "1px solid", borderColor: "divider", overflow: "hidden", display: "grid", placeItems: "center", color: "text.secondary" }}>
      {ok ? <img src={(url as string).trim()} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : <ImageOff size={16} />}
    </Box>
  );
}

/** Editor dos cartões do carrossel: escolhe produtos do site (já com foto, preço e link) ou cria cartões na mão. */
export function CarouselCardsEditor({ cards, onChange }: { cards: CarouselCard[]; onChange: (cards: CarouselCard[]) => void }) {
  const runSearch = useServerFn(searchEnvioCarouselProducts);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const full = cards.length >= CAROUSEL_MAX_CARDS;

  // Espera a pessoa parar de digitar antes de consultar a loja.
  useEffect(() => {
    const timer = setTimeout(() => setTerm(search.trim()), 350);
    return () => clearTimeout(timer);
  }, [search]);

  const { data: products = [], isFetching, isError, error } = useQuery({
    queryKey: ["envio-carousel-products", term],
    queryFn: () => runSearch({ data: { term } }),
    enabled: pickerOpen,
    staleTime: 60_000,
  });

  const update = (idx: number, patch: Partial<CarouselCard>) => onChange(cards.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  const remove = (idx: number) => onChange(cards.filter((_, i) => i !== idx));
  const move = (idx: number, dir: -1 | 1) => {
    const to = idx + dir;
    if (to < 0 || to >= cards.length) return;
    const next = [...cards];
    [next[idx], next[to]] = [next[to]!, next[idx]!];
    onChange(next);
  };
  const addProduct = (p: CarouselProduct) => {
    if (!full) onChange([...cards, cardFromProduct(p)]);
  };

  const counter = (value: string, max: number) => `${value.length}/${max}`;
  const urlError = (value: string) => Boolean(value.trim()) && !isHttpsUrl(value);
  const urlHelp = (value: string) => (urlError(value) ? "O link precisa começar com https://" : undefined);

  return (
    <Stack spacing={1.5}>
      <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center", gap: 1 }}>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          Produtos (de {CAROUSEL_MIN_CARDS} a {CAROUSEL_MAX_CARDS})
        </Typography>
        <Chip size="small" color={cards.length < CAROUSEL_MIN_CARDS ? "default" : "primary"} variant={cards.length < CAROUSEL_MIN_CARDS ? "outlined" : "filled"} label={`${cards.length} de ${CAROUSEL_MAX_CARDS}`} />
      </Stack>

      {cards.length === 0 && (
        <Typography variant="body2" color="text.secondary" sx={{ border: "1px dashed", borderColor: "divider", borderRadius: 2, p: 1.5 }}>
          Nenhum produto ainda. Escolha produtos do site ou crie um cartão manual.
        </Typography>
      )}
      {cards.length > 0 && cards.length < CAROUSEL_SIDE_BY_SIDE_MIN && (
        <Typography variant="caption" color="text.secondary">
          Com 1 produto só, a mensagem sai como foto + texto + botão. A partir de {CAROUSEL_SIDE_BY_SIDE_MIN} produtos eles saem lado a lado, em carrossel.
        </Typography>
      )}

      {cards.map((c, idx) => (
        <Box key={idx} data-testid={`carousel-card-${idx + 1}`} sx={{ border: "1px solid", borderColor: "divider", borderRadius: 2, p: 1.5, bgcolor: "action.hover" }}>
          <Stack spacing={1.25}>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
              <Thumb url={c.image_url} />
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                Cartão {idx + 1}
              </Typography>
              <Chip size="small" variant="outlined" label={c.shopify_product_id ? "Do site" : "Manual"} />
              <Box sx={{ flex: 1 }} />
              <IconButton size="small" disabled={idx === 0} onClick={() => move(idx, -1)} aria-label={`Mover cartão ${idx + 1} para cima`}>
                <ArrowUp size={15} />
              </IconButton>
              <IconButton size="small" disabled={idx === cards.length - 1} onClick={() => move(idx, 1)} aria-label={`Mover cartão ${idx + 1} para baixo`}>
                <ArrowDown size={15} />
              </IconButton>
              <IconButton size="small" onClick={() => remove(idx)} aria-label={`Remover cartão ${idx + 1}`}>
                <Trash2 size={15} />
              </IconButton>
            </Stack>

            <TextField
              fullWidth
              size="small"
              label="Título"
              placeholder="Nome do produto"
              value={c.title}
              helperText={counter(c.title, CAROUSEL_LIMITS.title)}
              slotProps={{ inputLabel: { shrink: true }, htmlInput: { maxLength: CAROUSEL_LIMITS.title }, formHelperText: { sx: { textAlign: "right", mr: 0 } } }}
              onChange={(e) => update(idx, { title: e.target.value })}
            />
            <TextField
              fullWidth
              size="small"
              label="Descrição"
              placeholder="Ex: R$ 49,90"
              value={c.description}
              helperText={counter(c.description, CAROUSEL_LIMITS.description)}
              slotProps={{ inputLabel: { shrink: true }, htmlInput: { maxLength: CAROUSEL_LIMITS.description }, formHelperText: { sx: { textAlign: "right", mr: 0 } } }}
              onChange={(e) => update(idx, { description: e.target.value })}
            />
            <Stack direction={{ xs: "column", sm: "row" }} spacing={1.25}>
              <TextField
                size="small"
                label="Texto do botão"
                placeholder="Comprar"
                value={c.button_text}
                helperText={counter(c.button_text, CAROUSEL_LIMITS.button_text)}
                sx={{ width: { xs: "100%", sm: 190 }, flexShrink: 0 }}
                slotProps={{ inputLabel: { shrink: true }, htmlInput: { maxLength: CAROUSEL_LIMITS.button_text }, formHelperText: { sx: { textAlign: "right", mr: 0 } } }}
                onChange={(e) => update(idx, { button_text: e.target.value })}
              />
              <TextField
                fullWidth
                size="small"
                label="Link do produto"
                placeholder="https://maniadmulher.com/products/..."
                value={c.product_url}
                error={urlError(c.product_url)}
                helperText={urlHelp(c.product_url)}
                slotProps={{ inputLabel: { shrink: true }, htmlInput: { inputMode: "url" } }}
                onChange={(e) => update(idx, { product_url: e.target.value })}
              />
            </Stack>
            <TextField
              fullWidth
              size="small"
              label="Link da imagem"
              placeholder="https://.../foto.jpg"
              value={c.image_url}
              error={urlError(c.image_url)}
              helperText={urlHelp(c.image_url)}
              slotProps={{ inputLabel: { shrink: true }, htmlInput: { inputMode: "url" } }}
              onChange={(e) => update(idx, { image_url: e.target.value })}
            />
          </Stack>
        </Box>
      ))}

      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
        <Button size="small" variant="outline" startIcon={<Package size={14} />} disabled={full} onClick={() => setPickerOpen(true)}>
          Escolher produto do site
        </Button>
        <Button size="small" variant="outline" startIcon={<Plus size={14} />} disabled={full} onClick={() => onChange([...cards, emptyCarouselCard()])}>
          Cartão manual
        </Button>
      </Stack>
      {full && (
        <Typography variant="caption" color="text.secondary">
          Limite de {CAROUSEL_MAX_CARDS} cartões por mensagem atingido.
        </Typography>
      )}

      <Dialog
        open={pickerOpen}
        onClose={() => {
          setPickerOpen(false);
          setSearch("");
        }}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>Escolher produto do site</DialogTitle>
        <DialogContent>
          <Stack spacing={1.25} sx={{ pt: 0.5 }}>
            <TextField autoFocus fullWidth size="small" placeholder="Buscar pelo nome do produto..." value={search} onChange={(e) => setSearch(e.target.value)} />
            <Typography variant="caption" color="text.secondary">
              {term ? "Produtos ativos do site que batem com a busca." : "Produtos ativos mais novos do site. Use a busca para achar os outros."} {cards.length} de {CAROUSEL_MAX_CARDS} cartões usados.
            </Typography>
            <Box sx={{ minHeight: 160, maxHeight: "52vh", overflowY: "auto" }}>
              {isError ? (
                <Typography variant="body2" color="error" sx={{ py: 3, textAlign: "center" }}>
                  Não consegui buscar os produtos do site: {(error as Error | null)?.message ?? "erro desconhecido"}
                </Typography>
              ) : isFetching && products.length === 0 ? (
                <Stack sx={{ alignItems: "center", py: 4 }}>
                  <Loader2 size={20} className="animate-spin" />
                </Stack>
              ) : products.length === 0 ? (
                <Typography variant="body2" color="text.secondary" sx={{ py: 3, textAlign: "center" }}>
                  Nenhum produto ativo encontrado.
                </Typography>
              ) : (
                <Stack spacing={0.75}>
                  {products.map((p) => {
                    const used = cards.some((c) => c.shopify_product_id === p.id);
                    return (
                      <Stack key={p.id} direction="row" spacing={1} sx={{ alignItems: "center", border: "1px solid", borderColor: "divider", borderRadius: 2, p: 0.75 }}>
                        <Thumb url={p.imageUrl} />
                        <Box sx={{ flex: 1, minWidth: 0 }}>
                          <Typography variant="body2" sx={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {p.title}
                          </Typography>
                          <Typography variant="caption" color="text.secondary">
                            {p.price != null ? formatCarouselPrice(p.price) : "Sem preço"}
                            {p.totalInventory != null && p.totalInventory <= 0 ? " · sem estoque" : ""}
                            {!p.imageUrl ? " · sem foto" : ""}
                          </Typography>
                        </Box>
                        {used && <Chip size="small" label="Adicionado" />}
                        <Button size="small" variant="outline" startIcon={<Plus size={14} />} disabled={full} onClick={() => addProduct(p)} aria-label={`Adicionar ${p.title}`} sx={{ flexShrink: 0 }}>
                          Adicionar
                        </Button>
                      </Stack>
                    );
                  })}
                </Stack>
              )}
            </Box>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button
            variant="contained"
            onClick={() => {
              setPickerOpen(false);
              setSearch("");
            }}
          >
            Concluir
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
}
