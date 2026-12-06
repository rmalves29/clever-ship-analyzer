import { useMemo, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { LayoutDashboard, ShoppingCart } from "lucide-react";
import { CartListPanel } from "@/components/carrinho/CartListPanel";
import { CartOverviewPanel } from "@/components/carrinho/CartOverviewPanel";
import { dateTimeBr, dayStartIso, isoToDay } from "@/components/afiliadas/format";
import { getCartRecoveryReportFn } from "@/lib/cart-recovery.functions";

const VALID_TABS = ["visao-geral", "carrinhos"] as const;
const PRESETS = [
  { value: "7d", label: "Últimos 7 dias" },
  { value: "30d", label: "Últimos 30 dias" },
  { value: "month", label: "Este mês" },
  { value: "last-month", label: "Mês passado" },
  { value: "custom", label: "Outro período" },
] as const;
type Preset = (typeof PRESETS)[number]["value"];

export const Route = createFileRoute("/carrinho-abandonado")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: (VALID_TABS as readonly string[]).includes(search["tab"] as string)
      ? (search["tab"] as string)
      : "visao-geral",
  }),
  head: () => ({
    meta: [
      { title: "Carrinho abandonado | CRM Insights" },
      {
        name: "description",
        content:
          "Carrinhos abandonados: quem recebeu mensagem, quem comprou e quanto ficou sem contato.",
      },
    ],
  }),
  component: CarrinhoAbandonado,
});

const DAY_MS = 86_400_000;
const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T12:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Dias (YYYY-MM-DD, Brasília) do período: `from` incluso, `to` incluso. */
function presetRange(
  preset: Preset,
  today: string,
  custom: { from: string; to: string },
): { from: string; to: string } {
  if (preset === "7d") return { from: addDays(today, -6), to: today };
  if (preset === "30d") return { from: addDays(today, -29), to: today };
  if (preset === "month") return { from: `${today.slice(0, 7)}-01`, to: today };
  if (preset === "last-month") {
    const lastDayPrev = addDays(`${today.slice(0, 7)}-01`, -1);
    return { from: `${lastDayPrev.slice(0, 7)}-01`, to: lastDayPrev };
  }
  return custom;
}

function CarrinhoAbandonado() {
  const navigate = useNavigate();
  const { tab } = Route.useSearch();
  const setTab = (value: string) =>
    navigate({ to: "/carrinho-abandonado", search: { tab: value } });
  const report = useServerFn(getCartRecoveryReportFn);

  const today = isoToDay(new Date().toISOString());
  const [preset, setPreset] = useState<Preset>("30d");
  const [custom, setCustom] = useState({ from: addDays(today, -29), to: today });
  const range = useMemo(() => presetRange(preset, today, custom), [preset, today, custom]);
  const since = dayStartIso(range.from);
  const before = dayStartIso(addDays(range.to, 1));
  const valid = Boolean(since && before && range.from <= range.to);

  const { data, isLoading, isFetching, error } = useQuery({
    queryKey: ["cart-recovery", since, before],
    queryFn: () => report({ data: { since: since as string, before: before as string } }),
    enabled: valid,
    staleTime: 5 * 60_000,
    // Com o banco ocupado a 1ª leitura pode estourar o tempo e a 2ª costuma passar (dados já em
    // memória). Mais do que uma repetição só aumenta a carga.
    retry: 1,
    retryDelay: 1500,
    refetchOnWindowFocus: false,
  });

  return (
    <Box sx={{ maxWidth: 1400, mx: "auto", px: { xs: 2, md: 4 }, py: 4 }}>
      <Stack
        direction={{ xs: "column", md: "row" }}
        spacing={2}
        sx={{ alignItems: { md: "center" }, justifyContent: "space-between", mb: 2 }}
      >
        <Box>
          <Typography variant="h5" sx={{ fontWeight: 600 }}>
            Carrinho abandonado
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Quem abandonou, quem recebeu mensagem e quem comprou depois.
            {data && ` Atualizado em ${dateTimeBr(data.generatedAt)}.`}
          </Typography>
        </Box>
        <Stack direction="row" spacing={1.5} sx={{ flexWrap: "wrap", gap: 1 }}>
          <TextField
            select
            size="small"
            label="Período"
            value={preset}
            onChange={(e) => setPreset(e.target.value as Preset)}
            sx={{ minWidth: 180 }}
          >
            {PRESETS.map((p) => (
              <MenuItem key={p.value} value={p.value}>
                {p.label}
              </MenuItem>
            ))}
          </TextField>
          {preset === "custom" && (
            <>
              <TextField
                size="small"
                type="date"
                label="De"
                value={custom.from}
                onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))}
                slotProps={{ inputLabel: { shrink: true } }}
              />
              <TextField
                size="small"
                type="date"
                label="Até"
                value={custom.to}
                onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))}
                slotProps={{ inputLabel: { shrink: true } }}
              />
            </>
          )}
        </Stack>
      </Stack>

      <Box sx={{ borderBottom: 1, borderColor: "divider" }}>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto">
          <Tab
            value="visao-geral"
            icon={<LayoutDashboard size={16} />}
            iconPosition="start"
            label="Visão geral"
            sx={{ minHeight: 40 }}
          />
          <Tab
            value="carrinhos"
            icon={<ShoppingCart size={16} />}
            iconPosition="start"
            label="Carrinhos"
            sx={{ minHeight: 40 }}
          />
        </Tabs>
      </Box>

      {!valid && (
        <Alert severity="info" sx={{ mt: 2 }}>
          Escolha a data inicial e a final do período.
        </Alert>
      )}
      {error && (
        <Alert severity="error" sx={{ mt: 2 }}>
          {error instanceof Error && /timeout/i.test(error.message)
            ? "O banco de dados está ocupado agora e não respondeu a tempo. Tente de novo em um minuto ou escolha um período menor."
            : error instanceof Error
              ? error.message
              : "Erro ao carregar os carrinhos."}
        </Alert>
      )}
      {valid && isLoading && (
        <Typography color="text.secondary" sx={{ mt: 2 }}>
          Carregando…
        </Typography>
      )}
      {data && (
        <Box sx={{ opacity: isFetching ? 0.6 : 1, transition: "opacity .2s" }}>
          {tab === "visao-geral" && <CartOverviewPanel report={data} />}
          {tab === "carrinhos" && <CartListPanel report={data} />}
        </Box>
      )}
    </Box>
  );
}
