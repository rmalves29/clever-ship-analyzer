import { useMemo, useState } from "react";
import { Download, ExternalLink, MessageCircle } from "lucide-react";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TablePagination from "@mui/material/TablePagination";
import TableRow from "@mui/material/TableRow";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { OUTCOME_LABEL, REASON_LABEL, type CartOutcome } from "@/lib/cart-recovery";
import type { CartRecoveryReport } from "@/lib/cart-recovery.server";
import {
  brl,
  csvCell,
  dateTimeBr,
  downloadCsv,
  formatWhatsapp,
} from "@/components/afiliadas/format";

const COLOR: Record<CartOutcome, "default" | "success" | "warning" | "error" | "info"> = {
  recovered: "success",
  bought_alone: "info",
  in_progress: "warning",
  no_purchase: "default",
  not_contacted: "error",
};

const OUTCOMES = Object.keys(OUTCOME_LABEL) as CartOutcome[];
const MIN_VALUES = [0, 100, 200, 400];

const digits = (value: string | null): string => (value ?? "").replace(/\D/g, "");

const SHORT_DATE = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
/** "30/11 10:26" no horário de Brasília — a lista não precisa de ano nem de segundos. */
const shortDate = (iso: string): string => SHORT_DATE.format(new Date(iso)).replace(",", "");

export function CartListPanel({ report }: { report: CartRecoveryReport }) {
  const [outcome, setOutcome] = useState<CartOutcome | "">("");
  const [minValue, setMinValue] = useState(0);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState(50);

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    const termDigits = term.replace(/\D/g, "");
    return report.carts.filter((c) => {
      if (outcome && c.outcome !== outcome) return false;
      if (c.total < minValue) return false;
      if (!term) return true;
      return (
        (c.firstName ?? "").toLowerCase().includes(term) ||
        (c.email ?? "").includes(term) ||
        c.itemsLabel.toLowerCase().includes(term) ||
        (termDigits.length >= 4 && digits(c.phone).includes(termDigits))
      );
    });
  }, [report.carts, outcome, minValue, search]);

  const total = filtered.reduce((sum, c) => sum + c.total, 0);
  const visible = filtered.slice(page * rowsPerPage, (page + 1) * rowsPerPage);
  const resetPage = () => setPage(0);

  const exportCsv = () => {
    const lines = [
      [
        "data",
        "cliente",
        "telefone",
        "email",
        "itens",
        "valor",
        "situacao",
        "motivo",
        "mensagens_enviadas",
        "mensagens_lidas",
        "pedido",
        "valor_pedido",
        "link_carrinho",
      ].join(";"),
    ];
    for (const c of filtered) {
      lines.push(
        [
          dateTimeBr(c.createdAt),
          c.firstName ?? "",
          c.phone ?? "",
          c.email ?? "",
          c.itemsLabel,
          String(c.total).replace(".", ","),
          OUTCOME_LABEL[c.outcome],
          c.reason ? REASON_LABEL[c.reason] : "",
          c.messagesSent,
          c.messagesRead,
          c.orderNumber ?? "",
          c.orderTotal === null ? "" : String(c.orderTotal).replace(".", ","),
          c.checkoutUrl ?? "",
        ]
          .map(csvCell)
          .join(";"),
      );
    }
    downloadCsv(`carrinhos-abandonados-${new Date().toISOString().slice(0, 10)}.csv`, lines);
  };

  return (
    <Stack spacing={2} sx={{ py: 2 }}>
      <Stack
        direction="row"
        spacing={1.5}
        sx={{ flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 1 }}
      >
        <Stack direction="row" spacing={1.5} sx={{ flexWrap: "wrap", gap: 1 }}>
          <TextField
            select
            size="small"
            label="Situação"
            value={outcome}
            onChange={(e) => {
              setOutcome(e.target.value as CartOutcome | "");
              resetPage();
            }}
            sx={{ minWidth: 240 }}
          >
            <MenuItem value="">Todas</MenuItem>
            {OUTCOMES.map((o) => (
              <MenuItem key={o} value={o}>
                {OUTCOME_LABEL[o]}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            select
            size="small"
            label="Valor mínimo"
            value={minValue}
            onChange={(e) => {
              setMinValue(Number(e.target.value));
              resetPage();
            }}
            sx={{ minWidth: 160 }}
          >
            {MIN_VALUES.map((v) => (
              <MenuItem key={v} value={v}>
                {v === 0 ? "Qualquer valor" : `A partir de ${brl(v)}`}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            size="small"
            label="Buscar"
            placeholder="Nome, telefone, e-mail ou produto"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              resetPage();
            }}
            sx={{ minWidth: 280 }}
          />
        </Stack>
        <Button
          size="small"
          variant="outlined"
          startIcon={<Download size={16} />}
          onClick={exportCsv}
          disabled={filtered.length === 0}
        >
          Exportar CSV
        </Button>
      </Stack>

      <Typography variant="body2" color="text.secondary">
        {filtered.length.toLocaleString("pt-BR")} carrinhos · {brl(total)}
      </Typography>

      <TableContainer
        sx={{ border: "1px solid", borderColor: "divider", borderRadius: 2, overflowX: "auto" }}
      >
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>Data</TableCell>
              <TableCell>Cliente</TableCell>
              <TableCell>Itens</TableCell>
              <TableCell align="right">Valor</TableCell>
              <TableCell align="center">Mensagens</TableCell>
              <TableCell>Situação</TableCell>
              <TableCell align="right">Ações</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {visible.map((c) => (
              <TableRow key={c.id} hover>
                <TableCell sx={{ whiteSpace: "nowrap" }} title={dateTimeBr(c.createdAt)}>
                  {shortDate(c.createdAt)}
                </TableCell>
                <TableCell>
                  <Typography variant="body2">{c.firstName ?? "Sem nome"}</Typography>
                  <Typography variant="caption" color="text.secondary">
                    {c.phone ? formatWhatsapp(c.phone) : (c.email ?? "sem contato")}
                  </Typography>
                </TableCell>
                <TableCell sx={{ maxWidth: 240 }}>
                  <Typography variant="body2" noWrap title={c.itemsLabel}>
                    {c.itemsLabel}
                  </Typography>
                </TableCell>
                <TableCell align="right" sx={{ whiteSpace: "nowrap" }}>
                  {brl(c.total)}
                </TableCell>
                <TableCell align="center" sx={{ whiteSpace: "nowrap" }}>
                  {c.messagesSent > 0
                    ? `${c.messagesSent} enviada${c.messagesSent > 1 ? "s" : ""}${c.messagesRead > 0 ? " · lida" : ""}`
                    : "—"}
                </TableCell>
                <TableCell>
                  <Chip
                    size="small"
                    color={COLOR[c.outcome]}
                    variant={c.outcome === "no_purchase" ? "outlined" : "filled"}
                    label={OUTCOME_LABEL[c.outcome]}
                  />
                  {c.reason && (
                    <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>
                      {REASON_LABEL[c.reason]}
                    </Typography>
                  )}
                  {c.orderNumber && (
                    <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>
                      Pedido{" "}
                      {String(c.orderNumber).startsWith("#") ? c.orderNumber : `#${c.orderNumber}`}{" "}
                      · {brl(c.orderTotal)}
                    </Typography>
                  )}
                </TableCell>
                <TableCell align="right" sx={{ whiteSpace: "nowrap" }}>
                  {digits(c.phone).length >= 10 && (
                    <Tooltip title="Abrir conversa no WhatsApp">
                      <IconButton
                        size="small"
                        component="a"
                        href={`https://wa.me/${digits(c.phone)}`}
                        target="_blank"
                        rel="noreferrer"
                        aria-label="Abrir conversa no WhatsApp"
                      >
                        <MessageCircle size={16} />
                      </IconButton>
                    </Tooltip>
                  )}
                  {c.checkoutUrl && (
                    <Tooltip title="Abrir o carrinho">
                      <IconButton
                        size="small"
                        component="a"
                        href={c.checkoutUrl}
                        target="_blank"
                        rel="noreferrer"
                        aria-label="Abrir o carrinho"
                      >
                        <ExternalLink size={16} />
                      </IconButton>
                    </Tooltip>
                  )}
                </TableCell>
              </TableRow>
            ))}
            {visible.length === 0 && (
              <TableRow>
                <TableCell colSpan={7} align="center" sx={{ color: "text.secondary", py: 4 }}>
                  Nenhum carrinho com esses filtros.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>
      <TablePagination
        component="div"
        count={filtered.length}
        page={page}
        onPageChange={(_, p) => setPage(p)}
        rowsPerPage={rowsPerPage}
        onRowsPerPageChange={(e) => {
          setRowsPerPage(Number(e.target.value));
          resetPage();
        }}
        rowsPerPageOptions={[25, 50, 100]}
        labelRowsPerPage="Por página"
        labelDisplayedRows={({ from, to, count }) => `${from}–${to} de ${count}`}
      />
    </Stack>
  );
}
