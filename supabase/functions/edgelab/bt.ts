// EdgeLab · núcleo del backtest walk-forward (puro, sin E/S)
import { DEFAULT_PARAMS, devig, effProb, evFromMatrix, lambdas, newTeam, outcome, scoreMatrix, scoreObs, updateFootball } from "./model.ts";
import type { Mu, Obs, Params, Team } from "./model.ts";

export type BtRow = {
  div: string; season: string; t: number; home: string; away: string; hs: number; as: number;
  avg?: number[]; max?: number[];             // 1X2: H, D, A
  ouAvg?: number[]; ouMax?: number[];         // más/menos 2.5: O, U
  ah?: { line: number; avg: number[]; max: number[] }; // hándicap asiático: línea del local, H, A
};
export type BtState = { teams: Map<string, Team>; mus: Map<string, Mu>; seen: Map<string, number> };

function step(st: BtState, r: BtRow, P: Params, mu0: Record<string, Mu>) {
  let mu = st.mus.get(r.div); if (!mu) { mu = { ...(mu0[r.div] ?? { h: 1.5, a: 1.2 }) }; st.mus.set(r.div, mu); }
  const seen = st.seen.get(r.div) ?? 0;
  const get = (n: string) => { let t = st.teams.get(n); if (!t) { t = newTeam(seen > 150); st.teams.set(n, t); } return t; };
  const h = get(r.home), a = get(r.away);
  const rest = (t: Team) => (t.last ? (r.t - t.last) / 864e5 : null);
  return { h, a, mu, ctx: { restH: rest(h), restA: rest(a) }, done: () => { updateFootball(h, a, mu!, P, r.hs, r.as, r.t); st.seen.set(r.div, seen + 1); } };
}

/** Log-loss (1X2 + más/menos 2,5) del modelo cuantitativo en [from, to) — objetivo del ajuste de parámetros. */
export function tuneLoss(rows: BtRow[], P: Params, mu0: Record<string, Mu>, from: number, to: number) {
  const st: BtState = { teams: new Map(), mus: new Map(), seen: new Map() }; let ll = 0, n = 0;
  for (const r of rows) {
    if (r.t >= to) break; const s = step(st, r, P, mu0);
    if (r.t >= from) {
      const { lh, la } = lambdas(s.h, s.a, s.mu, P, s.ctx), m = scoreMatrix(lh, la, P.rho, 8); let ph = 0, pd = 0;
      let po = 0;
      for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) { if (i > j) ph += m[i][j]; else if (i === j) pd += m[i][j]; if (i + j > 2) po += m[i][j]; }
      const p = r.hs > r.as ? ph : r.hs === r.as ? pd : 1 - ph - pd;
      ll -= Math.log(Math.max(1e-6, p)) + Math.log(Math.max(1e-6, r.hs + r.as > 2 ? po : 1 - po)); n++;
    }
    s.done();
  }
  return ll / Math.max(1, n);
}
export const DEFAULT_GRID: Record<string, number[]> = { k: [14, 20, 28], eloW: [0.6, 0.8, 1], alpha: [0.02, 0.04], totW: [0.4, 0.7, 1], rho: [-0.06, -0.12] };
/** Búsqueda en rejilla: cada combinación se evalúa solo con partidos anteriores al periodo de test. */
export function tune(rows: BtRow[], mu0: Record<string, Mu>, from: number, to: number, grid: Record<string, number[]> = DEFAULT_GRID, base: Partial<Params> = {}) {
  let best: Params = { ...DEFAULT_PARAMS, ...base }, bl = Infinity, n = 0; const keys = Object.keys(grid);
  const rec = (i: number, cur: Record<string, number>) => {
    if (i === keys.length) { const P = { ...DEFAULT_PARAMS, ...base, ...cur } as Params, ll = tuneLoss(rows, P, mu0, from, to); n++; if (ll < bl) { bl = ll; best = P; } return; }
    for (const v of grid[keys[i]]) rec(i + 1, { ...cur, [keys[i]]: v });
  };
  rec(0, {});
  return { params: best, loss: bl, combos: n };
}

type Sim = { n: number; profit: number; wins: number };
const sim = (): Sim => ({ n: 0, profit: 0, wins: 0 });
const add = (s: Sim, pr: number) => { s.n++; s.profit += pr; if (pr > 0) s.wins++; };
const fin = (s: Sim) => ({ n: s.n, profit: Math.round(s.profit * 100) / 100, roi: s.n ? Math.round((s.profit / s.n) * 1e4) / 1e4 : null, hit: s.n ? Math.round((s.wins / s.n) * 1e3) / 1e3 : null });

/** Evaluación fuera de muestra desde `from`: calibración, Brier/log-loss frente al mercado y simulación de apuestas a cuota máxima. */
export function evaluate(rows: BtRow[], P: Params, mu0: Record<string, Mu>, from: number, shrink: number, evThr: number, minPrice = 1.3, maxPrice = 6) {
  const st: BtState = { teams: new Map(), mus: new Map(), seen: new Map() };
  const obs: Record<string, { quant: Obs[]; final: Obs[] }> = {};
  const push = (key: string, pq: number, pf: number, pm: number | null, o: number) => { (obs[key] ??= { quant: [], final: [] }); obs[key].quant.push({ p: pq, o, pm }); obs[key].final.push({ p: pf, o, pm }); };
  const sims: Record<string, Sim> = {}; const S = (k: string) => (sims[k] ??= sim());
  const curve = new Map<string, number>(); let nMatches = 0;
  for (const r of rows) {
    const s = step(st, r, P, mu0);
    if (r.t >= from && r.avg && r.max) {
      nMatches++;
      const { lh, la } = lambdas(s.h, s.a, s.mu, P, s.ctx), m = scoreMatrix(lh, la, P.rho, P.maxGoals), month = new Date(r.t).toISOString().slice(0, 7);
      const groups: { market: string; sels: string[]; lines: number[]; avg: number[]; max: number[] }[] = [{ market: "1X2", sels: ["H", "D", "A"], lines: [0, 0, 0], avg: r.avg, max: r.max }];
      if (r.ouAvg && r.ouMax) groups.push({ market: "OU", sels: ["O", "U"], lines: [2.5, 2.5], avg: r.ouAvg, max: r.ouMax });
      if (r.ah) groups.push({ market: "AH", sels: ["H", "A"], lines: [r.ah.line, -r.ah.line], avg: r.ah.avg, max: r.ah.max });
      for (const g of groups) {
        const pm = devig(g.avg);
        g.sels.forEach((sel, i) => {
          const price = g.max[i]; if (!(price > 1) || !(g.avg[i] > 1)) return;
          const pq = effProb(evFromMatrix(m, g.market, sel, g.lines[i], price), price), pf = (1 - shrink) * pq + shrink * pm[i];
          const res = outcome(g.market, sel, g.lines[i], r.hs, r.as);
          if (g.market !== "AH") { const o = res > 0 ? 1 : 0; push(g.market, pq, pf, pm[i], o); push(`${g.market}|${r.div}`, pq, pf, pm[i], o); push("all", pq, pf, pm[i], o); }
          if (price < minPrice || price > maxPrice) return;
          const profit = res > 0 ? res * (price - 1) : res, gap = pq - pm[i];
          // diagnósticos: apostar a todo (línea base) y ROI según cuánto discrepa el modelo del mercado
          add(S("baseline"), profit); add(S(`baseline|${g.market}`), profit);
          add(S(`gap|${gap < -0.06 ? "1: modelo 6+ pt por debajo" : gap < -0.02 ? "2: 2–6 pt por debajo" : gap <= 0.02 ? "3: ±2 pt" : gap <= 0.06 ? "4: 2–6 pt por encima" : "5: modelo 6+ pt por encima"}`), profit);
          for (const thr of [0.02, 0.03, 0.05, 0.08]) if (pf * price - 1 >= thr) add(S(`thr|${thr}`), profit);
          if (pq * price - 1 >= evThr) add(S("quant_only"), profit);
          if (pf * price - 1 >= evThr) {
            add(S("main"), profit); add(S(`market|${g.market}`), profit); add(S(`league|${r.div}`), profit); add(S(`season|${r.season}`), profit);
            add(S(`odds|${price < 1.6 ? "1.30–1.59" : price < 2 ? "1.60–1.99" : price < 2.6 ? "2.00–2.59" : price < 3.5 ? "2.60–3.49" : "3.50–6.00"}`), profit);
            curve.set(month, (curve.get(month) ?? 0) + profit);
          }
        });
      }
    }
    s.done();
  }
  const metrics: Record<string, { quant: ReturnType<typeof scoreObs>; final: ReturnType<typeof scoreObs> }> = {};
  for (const k in obs) metrics[k] = { quant: scoreObs(obs[k].quant), final: scoreObs(obs[k].final) };
  const simsOut: Record<string, ReturnType<typeof fin>> = {}; for (const k in sims) simsOut[k] = fin(sims[k]);
  let acc = 0; const curveOut = [...curve.entries()].sort().map(([month, p]) => ({ month, profit: Math.round((acc += p) * 100) / 100 }));
  return { nMatches, metrics, sims: simsOut, curve: curveOut, state: st };
}
