// EdgeLab · modelo cuantitativo puro (sin dependencias: corre en Deno y en Node)
// Fútbol: Elo + Poisson bivariante con corrección Dixon-Coles, forma y descanso.
// Baloncesto / tenis: Elo → margen normal.

export type Params = {
  k: number; hfa: number; eloPerGoal: number; eloW: number; rho: number;
  alpha: number; formW: number; restPen: number; maxGoals: number;
  totW: number;   // cuánto se fía del total de goles propio frente a la media de la liga (0–1)
};
export const DEFAULT_PARAMS: Params = {
  k: 20, hfa: 55, eloPerGoal: 170, eloW: 0.7, rho: -0.1,
  alpha: 0.03, formW: 0.12, restPen: 0.08, maxGoals: 10, totW: 0.5,
};
export type Team = { elo: number; att: number; def: number; n: number; form: number[]; last?: number };
export const newTeam = (promoted = false): Team =>
  promoted ? { elo: 1420, att: 0.88, def: 1.12, n: 0, form: [] } : { elo: 1500, att: 1, def: 1, n: 0, form: [] };
export type Mu = { h: number; a: number };
export type Ctx = { restH?: number | null; restA?: number | null };

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
export const clampP = (p: number) => clamp(p, 0.01, 0.99);
const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

/** Goles esperados. `upTo` permite calcular pasos intermedios para el desglose de factores. */
export function lambdas(h: Team, a: Team, mu: Mu, P: Params, ctx: Ctx = {}, upTo: "base" | "ratings" | "elo" | "form" | "rest" = "rest") {
  if (upTo === "base") return { lh: mu.h, la: mu.a };
  const lh0 = mu.h * h.att * a.def, la0 = mu.a * a.att * h.def;
  if (upTo === "ratings") return { lh: lh0, la: la0 };
  const w = P.totW ?? 1, tot = (mu.h + mu.a) * (1 - w) + (lh0 + la0) * w;
  let sup = (1 - P.eloW) * (lh0 - la0) + P.eloW * ((h.elo - a.elo + P.hfa) / P.eloPerGoal);
  if (upTo !== "elo") {
    sup += P.formW * (mean(h.form) - mean(a.form));
    if (upTo !== "form") {
      const short = (r?: number | null) => (r != null && r <= 3 ? 1 : 0);
      sup -= P.restPen * (short(ctx.restH) - short(ctx.restA));
    }
  }
  return { lh: Math.max(0.15, (tot + sup) / 2), la: Math.max(0.15, (tot - sup) / 2) };
}

function pois(l: number, n: number) {
  const out = new Array(n + 1); let p = Math.exp(-l); out[0] = p;
  for (let i = 1; i <= n; i++) { p *= l / i; out[i] = p; }
  return out as number[];
}
/** Matriz de marcadores P(i,j) con ajuste Dixon-Coles para marcadores bajos. */
export function scoreMatrix(lh: number, la: number, rho: number, n = 10) {
  const ph = pois(lh, n), pa = pois(la, n); const m: number[][] = []; let s = 0;
  for (let i = 0; i <= n; i++) {
    m.push([]);
    for (let j = 0; j <= n; j++) {
      let t = 1;
      if (i === 0 && j === 0) t = 1 - lh * la * rho; else if (i === 0 && j === 1) t = 1 + lh * rho;
      else if (i === 1 && j === 0) t = 1 + la * rho; else if (i === 1 && j === 1) t = 1 - rho;
      const v = Math.max(0, ph[i] * pa[j] * t); m[i].push(v); s += v;
    }
  }
  for (const r of m) for (let j = 0; j < r.length; j++) r[j] /= s;
  return m;
}

/** Resultado de una selección: 1 gana, .5 media ganada, 0 nula, -.5 media perdida, -1 pierde. */
const lineOutcome = (d: number) => (d >= 0.49 ? 1 : d >= 0.24 ? 0.5 : d > -0.24 ? 0 : d > -0.49 ? -0.5 : -1);
export function outcome(market: string, sel: string, line: number, hs: number, as: number): number {
  const gd = hs - as, tot = hs + as, w = (b: boolean) => (b ? 1 : -1);
  switch (market) {
    case "1X2": return w(sel === "H" ? gd > 0 : sel === "D" ? gd === 0 : gd < 0);
    case "ML": return gd === 0 ? 0 : w(sel === "H" ? gd > 0 : gd < 0);
    case "DC": return w(sel === "1X" ? gd >= 0 : sel === "12" ? gd !== 0 : gd <= 0);
    case "BTTS": return w((hs > 0 && as > 0) === (sel === "Y"));
    case "OU": return lineOutcome(sel === "O" ? tot - line : line - tot);
    case "AH": return lineOutcome(sel === "H" ? gd + line : -gd + line); // line = hándicap de la selección
  }
  return 0;
}
export const statusOf = (r: number) => (r === 1 ? "ganada" : r === 0.5 ? "media_ganada" : r === 0 ? "nula" : r === -0.5 ? "media_perdida" : "perdida");

/** Valor esperado por unidad apostada a `price`, dado el reparto de marcadores. */
export function evFromMatrix(m: number[][], market: string, sel: string, line: number, price: number) {
  let ev = 0;
  for (let i = 0; i < m.length; i++) for (let j = 0; j < m.length; j++) {
    const r = outcome(market, sel, line, i, j); ev += m[i][j] * (r > 0 ? r * (price - 1) : r);
  }
  return ev;
}
/** Probabilidad "efectiva" de ganar: la de una apuesta binaria con el mismo EV a esa cuota. */
export const effProb = (ev: number, price: number) => (ev + 1) / price;
export function probFromMatrix(m: number[][], market: string, sel: string, line: number, price?: number) {
  if (price && (market === "OU" || market === "AH" || market === "ML")) return clampP(effProb(evFromMatrix(m, market, sel, line, price), price));
  let p = 0, push = 0;
  for (let i = 0; i < m.length; i++) for (let j = 0; j < m.length; j++) {
    const r = outcome(market, sel, line, i, j); if (r > 0) p += m[i][j] * r; else if (r === 0) push += m[i][j];
  }
  return clampP(push < 1 ? p / (1 - push) : 0.5);
}

/** Actualiza ratings tras un partido (devuelve el Elo ganado por el local). */
export function updateFootball(h: Team, a: Team, mu: Mu, P: Params, hs: number, as: number, when?: number) {
  const { lh, la } = lambdas(h, a, mu, P, {}, "elo");
  const exp = 1 / (1 + Math.pow(10, -(h.elo - a.elo + P.hfa) / 400));
  const gd = Math.abs(hs - as), g = gd <= 1 ? 1 : gd === 2 ? 1.5 : (11 + gd) / 8;
  const d = P.k * g * ((hs > as ? 1 : hs === as ? 0.5 : 0) - exp);
  const ha = h.att, hd = h.def, aa = a.att, ad = a.def, al = P.alpha;
  h.att = clamp(ha + al * (clamp(hs / (mu.h * ad), 0, 4) - ha), 0.4, 2.5);
  a.def = clamp(ad + al * (clamp(hs / (mu.h * ha), 0, 4) - ad), 0.4, 2.5);
  a.att = clamp(aa + al * (clamp(as / (mu.a * hd), 0, 4) - aa), 0.4, 2.5);
  h.def = clamp(hd + al * (clamp(as / (mu.a * aa), 0, 4) - hd), 0.4, 2.5);
  h.elo += d; a.elo -= d; h.n++; a.n++;
  const res = clamp((hs - as) - (lh - la), -3, 3);
  h.form = [...h.form, res].slice(-5); a.form = [...a.form, -res].slice(-5);
  if (when) { h.last = when; a.last = when; }
  mu.h += 0.004 * (hs - mu.h); mu.a += 0.004 * (as - mu.a);
  return d;
}

// ───────────── baloncesto / tenis ─────────────
const phi = (x: number) => { // CDF normal estándar
  const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
};
export const SPORT = {
  basketball: { hfa: 70, k: 18, ptsPerElo: 1 / 28, sd: 12.5, sdTot: 18 },
  tennis: { hfa: 0, k: 28, ptsPerElo: 0, sd: 1, sdTot: 1 },
} as const;
export function eloProb(h: Team, a: Team, sport: "basketball" | "tennis") {
  return 1 / (1 + Math.pow(10, -(h.elo - a.elo + SPORT[sport].hfa) / 400));
}
/** Probabilidad binaria para ML / hándicap / totales en baloncesto y ML en tenis. */
export function eloMarketProb(h: Team, a: Team, sport: "basketball" | "tennis", mu: Mu, market: string, sel: string, line: number) {
  const S = SPORT[sport];
  if (market === "ML") { const p = eloProb(h, a, sport); return clampP(sel === "H" ? p : 1 - p); }
  if (sport !== "basketball") return null;
  const margin = (h.elo - a.elo + S.hfa) * S.ptsPerElo;
  if (market === "AH") return clampP(sel === "H" ? phi((margin + line) / S.sd) : phi((-margin + line) / S.sd));
  if (market === "OU") { const tot = mu.h * h.att * a.def + mu.a * a.att * h.def; const p = phi((tot - line) / S.sdTot); return clampP(sel === "O" ? p : 1 - p); }
  return null;
}
export function updateElo(h: Team, a: Team, sport: "basketball" | "tennis", mu: Mu, hs: number, as: number, when?: number) {
  const S = SPORT[sport], exp = eloProb(h, a, sport);
  const g = sport === "basketball" ? Math.pow(Math.abs(hs - as) + 3, 0.8) / (7.5 + 0.006 * Math.abs(h.elo - a.elo)) : 1;
  const d = S.k * g * ((hs > as ? 1 : 0) - exp);
  if (sport === "basketball") {
    const ha = h.att, hd = h.def, aa = a.att, ad = a.def, al = 0.08;
    h.att = clamp(ha + al * (hs / (mu.h * ad) - ha), 0.7, 1.4); a.def = clamp(ad + al * (hs / (mu.h * ha) - ad), 0.7, 1.4);
    a.att = clamp(aa + al * (as / (mu.a * hd) - aa), 0.7, 1.4); h.def = clamp(hd + al * (as / (mu.a * aa) - hd), 0.7, 1.4);
    mu.h += 0.01 * (hs - mu.h); mu.a += 0.01 * (as - mu.a);
  }
  h.elo += d; a.elo -= d; h.n++; a.n++;
  h.form = [...h.form, hs > as ? 1 : -1].slice(-5); a.form = [...a.form, hs > as ? -1 : 1].slice(-5);
  if (when) { h.last = when; a.last = when; }
  return d;
}
/** Diferencia de Elo (local − visitante, sin ventaja de campo) que reproduce una probabilidad de mercado. */
export const eloDiffFromProb = (p: number, hfa: number) => 400 * Math.log10(clampP(p) / (1 - clampP(p))) - hfa;

// ───────────── mercado, EV, Kelly ─────────────
/** Quita el margen de la casa repartiéndolo proporcionalmente. */
export function devig(prices: number[]) {
  const inv = prices.map((p) => 1 / p), s = inv.reduce((x, y) => x + y, 0);
  return inv.map((x) => x / s);
}
export const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
export const kelly = (p: number, price: number) => Math.max(0, (p * price - 1) / (price - 1));
export const stakePct = (p: number, price: number, fraction: number, cap: number) => Math.min(cap, fraction * kelly(p, price));

/** Reparto de un factor IA (puntos a favor de local / visitante / más goles / menos goles) sobre una selección. */
export function aiDelta(favors: string, pts: number, market: string, sel: string): number {
  const t = favors === "home" ? 1 : favors === "away" ? -1 : 0, g = favors === "over" ? 1 : favors === "under" ? -1 : 0;
  if (market === "1X2") return sel === "H" ? (t > 0 ? pts : -0.6 * pts) * Math.abs(t) : sel === "A" ? (t < 0 ? pts : -0.6 * pts) * Math.abs(t) : -0.4 * pts * Math.abs(t);
  if (market === "DC") return sel === "1X" ? (t > 0 ? 0.6 : -1) * pts * Math.abs(t) : sel === "X2" ? (t < 0 ? 0.6 : -1) * pts * Math.abs(t) : 0.4 * pts * Math.abs(t);
  if (market === "ML" || market === "AH") return (sel === "H" ? t : -t) * pts;
  if (market === "OU") return (sel === "O" ? g : -g) * pts;
  if (market === "BTTS") return (sel === "Y" ? g : -g) * 0.6 * pts;
  return 0;
}
/** Aplica los topes de la capa IA: ±8 puntos por factor, ±15 en total. */
export function capAdjustments(deltas: number[]) {
  const capped = deltas.map((d) => clamp(d, -8, 8)); const tot = capped.reduce((s, x) => s + x, 0);
  const f = Math.abs(tot) > 15 ? 15 / Math.abs(tot) : 1;
  return capped.map((d) => Math.round(d * f * 100) / 100);
}

// ───────────── métricas de calibración ─────────────
export type Obs = { p: number; o: number; pm?: number | null };
export function scoreObs(obs: Obs[]) {
  let b = 0, l = 0, bm = 0, lm = 0, nm = 0;
  const bins = Array.from({ length: 10 }, (_, i) => ({ lo: i / 10, hi: (i + 1) / 10, n: 0, pred: 0, real: 0 }));
  for (const { p, o, pm } of obs) {
    const q = clampP(p); b += (q - o) ** 2; l -= Math.log(o ? q : 1 - q);
    const bin = bins[Math.min(9, Math.floor(q * 10))]; bin.n++; bin.pred += q; bin.real += o;
    if (pm != null) { const m = clampP(pm); bm += (m - o) ** 2; lm -= Math.log(o ? m : 1 - m); nm++; }
  }
  const n = obs.length || 1; let ece = 0;
  for (const x of bins) if (x.n) { x.pred /= x.n; x.real /= x.n; ece += (x.n / n) * Math.abs(x.pred - x.real); }
  const r = (x: number) => Math.round(x * 1e5) / 1e5;
  return { n: obs.length, brier: r(b / n), logloss: r(l / n), brier_market: nm ? r(bm / nm) : null, logloss_market: nm ? r(lm / nm) : null, ece: r(ece),
    calibration: bins.map((x) => ({ ...x, pred: r(x.pred), real: r(x.real) })) };
}
