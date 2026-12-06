import type { ReactNode } from "react";
import { BarChart } from "@mui/x-charts/BarChart";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import type { CartRecoveryReport } from "@/lib/cart-recovery.server";
import { brl } from "@/components/afiliadas/format";

const pct = (part: number, whole: number): string =>
  whole > 0 ? `${((part / whole) * 100).toFixed(part / whole < 0.1 ? 1 : 0)}%` : "—";
const int = (n: number): string => n.toLocaleString("pt-BR");
const count = (n: number, one: string, many: string): string => `${int(n)} ${n === 1 ? one : many}`;

function waitLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min depois`;
  const hours = minutes / 60;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1).replace(".", ",")} h depois`;
}

function Metric({
  label,
  value,
  detail,
  tone,
}: {
  label: string;
  value: string;
  detail: string;
  tone?: "error" | "success";
}) {
  return (
    <Paper variant="outlined" sx={{ p: 2, borderRadius: 2 }}>
      <Typography variant="body2" color="text.secondary">
        {label}
      </Typography>
      <Typography
        variant="h5"
        sx={{ fontWeight: 600, my: 0.5, color: tone ? `${tone}.main` : "text.primary" }}
      >
        {value}
      </Typography>
      <Typography variant="caption" color="text.secondary">
        {detail}
      </Typography>
    </Paper>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <Paper variant="outlined" sx={{ p: 2, borderRadius: 2 }}>
      <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
        {title}
      </Typography>
      {hint && (
        <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 1 }}>
          {hint}
        </Typography>
      )}
      {children}
    </Paper>
  );
}

function FunnelRow({ label, value, max }: { label: string; value: number; max: number }) {
  const width = max > 0 ? Math.max((value / max) * 100, value > 0 ? 1.5 : 0) : 0;
  return (
    <Box
      sx={{
        display: "grid",
        gridTemplateColumns: { xs: "130px 1fr 90px", sm: "200px 1fr 110px" },
        alignItems: "center",
        gap: 1.5,
        py: 0.5,
      }}
    >
      <Typography variant="body2">{label}</Typography>
      <Box sx={{ height: 12, borderRadius: 6, bgcolor: "action.hover", overflow: "hidden" }}>
        <Box
          sx={{ height: "100%", width: `${width}%`, bgcolor: "primary.main", borderRadius: 6 }}
        />
      </Box>
      <Typography variant="body2" sx={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
        {int(value)}{" "}
        <Typography component="span" variant="caption" color="text.secondary">
          ({pct(value, max)})
        </Typography>
      </Typography>
    </Box>
  );
}

export function CartOverviewPanel({ report }: { report: CartRecoveryReport }) {
  const s = report.summary;
  const regua = report.flows.filter((f) => f.kind === "regua");
  const activeRegua = regua.filter((f) => f.active);
  const stepInfo = new Map(regua.flatMap((f) => f.steps.map((st) => [st.id, st] as const)));
  const stepName = (id: string): string => {
    const info = stepInfo.get(id);
    if (info) return `${info.templateName ?? id} · ${waitLabel(info.afterMinutes)}`;
    if (id === "recovery_initial") return "Fluxo antigo · 1ª mensagem";
    if (id === "recovery_reminder") return "Fluxo antigo · lembrete";
    return id;
  };
  const chart = s.byDay.map((d) => ({
    label: `${d.day.slice(8, 10)}/${d.day.slice(5, 7)}`,
    semContato: d.carts - d.contacted,
    contatados: d.contacted,
  }));

  return (
    <Stack spacing={2} sx={{ py: 2 }}>
      {regua.length === 0 && (
        <Alert severity="warning">
          Nenhuma automação de carrinho abandonado cadastrada. Os carrinhos deste período não
          recebem mensagem.
        </Alert>
      )}
      {regua.length > 0 && activeRegua.length === 0 && (
        <Alert severity="warning">
          A automação de carrinho abandonado está desligada. Novos carrinhos não estão recebendo
          mensagem.
        </Alert>
      )}
      {activeRegua.map((f) => (
        <Stack
          key={f.id}
          direction="row"
          spacing={1}
          sx={{ alignItems: "center", flexWrap: "wrap", gap: 1 }}
        >
          <Chip size="small" color="success" label="Régua ativa" />
          <Typography variant="body2">{f.name}</Typography>
          <Typography variant="body2" color="text.secondary">
            {f.steps.map((st) => waitLabel(st.afterMinutes).replace(" depois", "")).join(" · ")}{" "}
            depois do abandono
          </Typography>
        </Stack>
      ))}

      <Box
        sx={{
          display: "grid",
          gap: 2,
          gridTemplateColumns: { xs: "1fr", sm: "repeat(2, 1fr)", lg: "repeat(4, 1fr)" },
        }}
      >
        <Metric
          label="Abandonado"
          value={brl(s.carts.value)}
          detail={count(s.carts.count, "carrinho", "carrinhos")}
        />
        <Metric
          label="Receberam mensagem"
          value={int(s.contacted.count)}
          detail={`${pct(s.contacted.count, s.carts.count)} dos carrinhos`}
        />
        <Metric
          label="Compraram depois da mensagem"
          value={brl(s.recovered.value)}
          detail={`${count(s.recovered.count, "pedido", "pedidos")} · ${pct(s.recovered.count, s.contacted.count)} de quem recebeu`}
          tone="success"
        />
        <Metric
          label="Compraram sem mensagem"
          value={brl(s.boughtAlone.value)}
          detail={count(s.boughtAlone.count, "pedido", "pedidos")}
        />
        <Metric
          label="Sem contato e sem compra"
          value={brl(s.notContacted.value)}
          detail={count(
            s.notContacted.count,
            "carrinho que não recebeu nada",
            "carrinhos que não receberam nada",
          )}
          tone="error"
        />
        <Metric
          label="Receberam e não compraram"
          value={brl(s.noPurchase.value)}
          detail={count(s.noPurchase.count, "carrinho", "carrinhos")}
        />
        <Metric
          label="Em andamento"
          value={brl(s.inProgress.value)}
          detail={count(s.inProgress.count, "carrinho ainda na régua", "carrinhos ainda na régua")}
        />
        <Metric
          label="Abandonos fora do horário"
          value={pct(s.offHours, s.carts.count)}
          detail={`${int(s.offHours)} entre 19h e 9h`}
        />
      </Box>

      <Section
        title="Funil de recuperação"
        hint="Percentuais sobre o total de carrinhos do período."
      >
        <FunnelRow label="Abandonaram" value={s.carts.count} max={s.carts.count} />
        <FunnelRow label="Têm telefone" value={s.withPhone} max={s.carts.count} />
        <FunnelRow label="Entraram na régua" value={s.enrolled} max={s.carts.count} />
        <FunnelRow label="Receberam mensagem" value={s.contacted.count} max={s.carts.count} />
        <FunnelRow label="Leram" value={s.read} max={s.carts.count} />
        <FunnelRow label="Compraram depois" value={s.recovered.count} max={s.carts.count} />
      </Section>

      <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", lg: "1fr 1fr" } }}>
        <Section
          title="Por que não receberam mensagem"
          hint="Carrinhos sem compra em que nenhuma mensagem saiu."
        >
          <TableContainer>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Motivo</TableCell>
                  <TableCell align="right">Carrinhos</TableCell>
                  <TableCell align="right">Valor</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {s.reasons.map((r) => (
                  <TableRow key={r.reason}>
                    <TableCell>{r.label}</TableCell>
                    <TableCell align="right">{int(r.count)}</TableCell>
                    <TableCell align="right">{brl(r.value)}</TableCell>
                  </TableRow>
                ))}
                {s.reasons.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={3} sx={{ color: "text.secondary" }}>
                      Todos os carrinhos sem compra receberam mensagem.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </TableContainer>
        </Section>

        <Section
          title="Desempenho por mensagem"
          hint="A compra conta para a última mensagem enviada antes do pedido."
        >
          <TableContainer>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Mensagem</TableCell>
                  <TableCell align="right">Enviadas</TableCell>
                  <TableCell align="right">Lidas</TableCell>
                  <TableCell align="right">Compras</TableCell>
                  <TableCell align="right">Valor</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {s.steps.map((st) => (
                  <TableRow key={st.step}>
                    <TableCell>{stepName(st.step)}</TableCell>
                    <TableCell align="right">{int(st.sent)}</TableCell>
                    <TableCell align="right">{pct(st.read, st.sent)}</TableCell>
                    <TableCell align="right">{int(st.purchases)}</TableCell>
                    <TableCell align="right">{brl(st.revenue)}</TableCell>
                  </TableRow>
                ))}
                {s.steps.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} sx={{ color: "text.secondary" }}>
                      Nenhuma mensagem enviada no período.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </TableContainer>
        </Section>
      </Box>

      <Section
        title="Carrinhos por dia"
        hint="Quantos receberam mensagem e quantos ficaram sem contato."
      >
        {chart.length > 0 ? (
          <BarChart
            dataset={chart}
            xAxis={[{ dataKey: "label", scaleType: "band" }]}
            series={[
              { dataKey: "contatados", label: "Receberam mensagem", stack: "a", color: "#7367F0" },
              { dataKey: "semContato", label: "Sem mensagem", stack: "a", color: "#CFCBFA" },
            ]}
            height={280}
            margin={{ left: 40, right: 16, top: 24, bottom: 32 }}
          />
        ) : (
          <Typography variant="body2" color="text.secondary">
            Nenhum carrinho no período.
          </Typography>
        )}
      </Section>

      <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", lg: "1fr 1fr" } }}>
        <Section title="Por faixa de valor">
          <TableContainer>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Faixa</TableCell>
                  <TableCell align="right">Carrinhos</TableCell>
                  <TableCell align="right">Compraram</TableCell>
                  <TableCell align="right">Valor perdido</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {s.bands.map((b) => (
                  <TableRow key={b.label}>
                    <TableCell>{b.label}</TableCell>
                    <TableCell align="right">{int(b.carts)}</TableCell>
                    <TableCell align="right">{pct(b.bought, b.carts)}</TableCell>
                    <TableCell align="right">{brl(b.lostValue)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </Section>

        <Section title="Produtos que mais ficam no carrinho" hint="Só carrinhos sem compra.">
          <TableContainer>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Produto</TableCell>
                  <TableCell align="right">Carrinhos</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {s.topProducts.map((p) => (
                  <TableRow key={p.title}>
                    <TableCell>{p.title}</TableCell>
                    <TableCell align="right">{int(p.carts)}</TableCell>
                  </TableRow>
                ))}
                {s.topProducts.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={2} sx={{ color: "text.secondary" }}>
                      Sem dados de produto no período.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </TableContainer>
        </Section>
      </Box>

      <Typography variant="caption" color="text.secondary">
        Compra = pedido pago do mesmo cliente em até {report.windowDays} dias depois do carrinho.
        “Compraram depois da mensagem” mostra quem comprou após receber, não quanto a mensagem
        causou: parte dessas pessoas compraria de qualquer forma.
      </Typography>
    </Stack>
  );
}
