// EdgeLab · motor de análisis: modelo cuantitativo → mercado → capa IA → EV, confianza, stake y OT
import { all, chunk, db, getJson, getSettings, haversine, hoursTo, q, round } from "./lib.ts";
import type { TeamRow } from "./lib.ts";
import { aiDelta, capAdjustments, clampP, DEFAULT_PARAMS, devig, effProb, eloDiffFromProb, eloMarketProb, evFromMatrix, kelly, lambdas, median, probFromMatrix, scoreMatrix, SPORT, stakePct } from "./model.ts";
import type { Params, Team } from "./model.ts";
import { esNum, label } from "./labels.ts";
import { aiEnabled, ANALYSIS_SCHEMA, ANALYSIS_SYSTEM, askJson } from "./ai.ts";

const CITY: Record<string, string> = {
  "Arsenal": "London", "Chelsea": "London", "Tottenham Hotspur": "London", "West Ham United": "London", "Crystal Palace": "London", "Fulham": "London", "Brentford": "London",
  "Everton": "Liverpool", "Aston Villa": "Birmingham", "Wolverhampton Wanderers": "Wolverhampton", "Brighton and Hove Albion": "Brighton", "Nottingham Forest": "Nottingham",
  "Juventus": "Turin", "Torino": "Turin", "Inter Milan": "Milan", "AC Milan": "Milan", "Lazio": "Rome", "AS Roma": "Rome", "Atalanta": "Bergamo", "Fiorentina": "Florence", "Hellas Verona": "Verona", "Sassuolo": "Sassuolo",
  "Real Betis": "Seville", "Sevilla": "Seville", "Espanyol": "Barcelona", "Atletico Madrid": "Madrid", "Real Madrid": "Madrid", "Rayo Vallecano": "Madrid", "Getafe": "Getafe", "Leganes": "Leganes",
  "Real Sociedad": "San Sebastian", "Athletic Bilbao": "Bilbao", "Osasuna": "Pamplona", "Celta Vigo": "Vigo", "Levante": "Valencia", "Alaves": "Vitoria-Gasteiz", "Mallorca": "Palma", "Real Oviedo": "Oviedo", "Villarreal": "Villarreal",
  "Paris Saint Germain": "Paris", "Paris FC": "Paris", "Bayern Munich": "Munich", "Union Berlin": "Berlin", "Bayer Leverkusen": "Leverkusen", "Borussia Dortmund": "Dortmund", "Borussia Monchengladbach": "Monchengladbach",
  "Eintracht Frankfurt": "Frankfurt", "RB Leipzig": "Leipzig", "Werder Bremen": "Bremen", "Hamburger SV": "Hamburg", "St Pauli": "Hamburg", "FC Koln": "Cologne", "Mainz 05": "Mainz", "VfB Stuttgart": "Stuttgart", "VfL Wolfsburg": "Wolfsburg", "Hoffenheim": "Sinsheim",
};
const ORD = { baja: 0, media: 1, alta: 2 } as const;
const pc = (p: number) => `${(p * 100).toFixed(1)} %`;
const toTeam = (t: TeamRow): Team => ({ elo: Number(t.elo), att: Number(t.att), def: Number(t.def), n: t.matches_played, form: (t.form ?? []).map(Number) });

const ISO: Record<string, string> = { "España": "ES", "Inglaterra": "GB", "Italia": "IT", "Alemania": "DE", "Francia": "FR", "EE. UU.": "US" };
async function geocode(t: TeamRow, country?: string) {
  if (t.lat != null || t.geo_tried || t.sport_id === "tennis") return;
  t.geo_tried = true; const city = CITY[t.name] ?? t.name.replace(/\b(FC|CF|AC|AS|SC|RC|CD|UD|VfB|VfL|Real|United|City|05|04)\b/g, "").trim();
  try {
    const r = (await getJson<any>(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en${country && ISO[country] ? `&countryCode=${ISO[country]}` : ""}`, {}, 8000)).results?.[0];
    if (r) { t.lat = r.latitude; t.lon = r.longitude; t.city = r.name; }
  } catch { /* sin geocodificación no hay meteo ni viaje */ }
  await db.from("teams").update({ lat: t.lat, lon: t.lon, city: t.city, geo_tried: true }).eq("id", t.id);
}

const tableCache = new Map<number, Map<number, { pts: number; pj: number; pos: number }>>();
async function standings(leagueId: number) {
  if (tableCache.has(leagueId)) return tableCache.get(leagueId)!;
  const y = new Date().getUTCMonth() >= 6 ? new Date().getUTCFullYear() : new Date().getUTCFullYear() - 1;
  const ms = await all<any>(() => db.from("matches").select("home_team_id,away_team_id,home_score,away_score").eq("league_id", leagueId).eq("status", "finished").eq("is_demo", false).gte("kickoff", `${y}-07-01`));
  const t = new Map<number, { pts: number; pj: number; gd: number; pos: number }>(), g = (id: number) => t.get(id) ?? t.set(id, { pts: 0, pj: 0, gd: 0, pos: 0 }).get(id)!;
  for (const m of ms) { const h = g(m.home_team_id), a = g(m.away_team_id), d = m.home_score - m.away_score; h.pj++; a.pj++; h.gd += d; a.gd -= d; if (d > 0) h.pts += 3; else if (d < 0) a.pts += 3; else { h.pts++; a.pts++; } }
  [...t.values()].sort((a, b) => b.pts - a.pts || b.gd - a.gd).forEach((x, i) => (x.pos = i + 1));
  tableCache.set(leagueId, t); return t;
}

async function buildContext(m: any, home: TeamRow, away: TeamRow, league: any) {
  const ctx: any = { ...(m.context ?? {}) }; delete ctx.rule_factors; delete ctx.ai_error;
  const rest = async (id: number) => {
    const p = (await q<any[]>(db.from("matches").select("kickoff").or(`home_team_id.eq.${id},away_team_id.eq.${id}`).lt("kickoff", m.kickoff).eq("is_demo", false).neq("status", "postponed").order("kickoff", { ascending: false }).limit(1)))[0];
    return p ? round((new Date(m.kickoff).getTime() - new Date(p.kickoff).getTime()) / 864e5, 1) : null;
  };
  [ctx.rest_home, ctx.rest_away] = await Promise.all([rest(home.id), rest(away.id)]);
  if (m.sport_id !== "tennis") {
    await Promise.all([geocode(home, league.country), geocode(away, league.country)]);
    if (home.lat != null && away.lat != null) { ctx.travel_km = haversine({ lat: Number(home.lat), lon: Number(home.lon) }, { lat: Number(away.lat), lon: Number(away.lon) }); ctx.derby = !!home.city && home.city === away.city; }
  }
  if (m.sport_id === "football") {
    const h = hoursTo(m.kickoff);
    if (home.lat != null && h < 120 && h > 0) try {
      const hour = m.kickoff.slice(0, 13) + ":00";
      const w = await getJson<any>(`https://api.open-meteo.com/v1/forecast?latitude=${home.lat}&longitude=${home.lon}&hourly=temperature_2m,precipitation,wind_speed_10m&start_hour=${hour}&end_hour=${hour}&timezone=UTC`, {}, 8000);
      ctx.weather = { temp_c: w.hourly.temperature_2m[0], rain_mm: w.hourly.precipitation[0], wind_kmh: w.hourly.wind_speed_10m[0], source: "Open-Meteo" };
    } catch { /* la meteo es opcional */ }
    const t = await standings(league.id), sh = t.get(home.id), sa = t.get(away.id);
    if (sh && sa) ctx.table = { home: sh, away: sa, teams: t.size };
    ctx.knockout = !!m.stage && !/REGULAR|LEAGUE|GROUP/i.test(m.stage);
  }
  if (m.referee) ctx.referee = m.referee;
  return ctx;
}

type Cand = { market: string; sel: string; line: number; key: string; label: string; price: number; book: string; books: number; pm: number | null; pq: number; steps: number[]; blend: number; deltas: number[]; pf: number; ev: number; conf: number; level: "baja" | "media" | "alta" };

/** Consenso del mercado (mediana de probabilidades sin margen) y mejor cuota por selección. */
function market(odds: any[]) {
  const groups = new Map<string, Map<string, Map<string, number>>>();   // mercado|línea → casa → selección → cuota
  for (const o of odds) {
    const gk = `${o.market}|${o.market === "OU" ? o.line : o.market === "AH" ? (o.selection === "H" ? Number(o.line) : -Number(o.line)) : 0}`;
    const g = groups.get(gk) ?? groups.set(gk, new Map()).get(gk)!, b = g.get(o.bookmaker) ?? g.set(o.bookmaker, new Map()).get(o.bookmaker)!;
    b.set(o.selection, Number(o.price));
  }
  const out: { market: string; sel: string; line: number; price: number; book: string; books: number; pm: number | null }[] = [], count = new Map<string, number>();
  for (const [gk, g] of groups) { const mk = gk.split("|")[0]; count.set(mk, Math.max(count.get(mk) ?? 0, g.size)); }
  for (const [gk, g] of groups) {
    const [mk, hl] = gk.split("|"), sels = mk === "1X2" ? ["H", "D", "A"] : mk === "OU" ? ["O", "U"] : ["H", "A"];
    if (g.size < Math.max(1, (count.get(mk) ?? 1) * 0.5)) continue;   // líneas alternativas poco ofrecidas: fuera
    const fair: number[][] = sels.map(() => []);
    for (const [bk, b] of g) if (!bk.startsWith("Máxima") && sels.every((s) => b.has(s))) devig(sels.map((s) => b.get(s)!)).forEach((p, i) => fair[i].push(p));
    sels.forEach((sel, i) => {
      // la mejor cuota tiene que ser de una casa real: los agregados (media/máxima del mercado) no se pueden apostar
      let price = 0, book = ""; for (const [bk, b] of g) if (!/ del mercado$/.test(bk) && (b.get(sel) ?? 0) > price) { price = b.get(sel)!; book = bk; }
      if (price > 1) out.push({ market: mk, sel, line: mk === "OU" ? Number(hl) : mk === "AH" ? (sel === "H" ? Number(hl) : -Number(hl)) : 0, price, book, books: fair[i].length, pm: fair[i].length ? median(fair[i]) : null });
    });
  }
  return out;
}

function templateRisks(c: Cand, home: TeamRow, away: TeamRow, validated: boolean, signals: any[]) {
  const r: string[] = [];
  if (c.pm != null && c.pq - c.pm > 0.06) r.push("En el backtest, las apuestas donde el modelo veía bastante más probabilidad que el mercado perdieron más que apostar al azar: esta discrepancia es, por sí sola, una señal en contra.");
  if (c.pm != null) r.push(`El mercado le da un ${pc(c.pm)} y nuestro modelo un ${pc(c.pf)}. Cuando discrepamos de las casas, lo más frecuente es que ellas tengan información que el modelo no ve.`);
  if (!validated) r.push("El backtest todavía no demuestra que el modelo gane al mercado a largo plazo: trata el valor esperado como una hipótesis.");
  if (Math.min(home.matches_played, away.matches_played) < 15) r.push("Poco historial de alguno de los equipos: sus ratings son menos fiables.");
  if (c.books <= 2) r.push("Pocas casas cotizando: la cuota de referencia es menos sólida y puede moverse.");
  if (c.price >= 3) r.push(`A cuota ${c.price} se pierde la mayoría de las veces aunque el análisis sea correcto: la varianza es alta.`);
  if (!signals.length) r.push("No hay noticias recientes procesadas de estos equipos: una baja de última hora cambiaría el análisis.");
  r.push("Las alineaciones no están confirmadas hasta ~1 h antes; revisa el reanálisis previo al partido.");
  return r.slice(0, 5);
}

async function analyzeMatch(m: any, league: any, teams: Map<number, TeamRow>, settings: any, P: Params, bankroll: number, validated: boolean, ai: { budget: number }) {
  const home = teams.get(m.home_team_id)!, away = teams.get(m.away_team_id)!, sport = m.sport_id as "football" | "basketball" | "tennis";
  const raw = await q<any[]>(db.from("odds_snapshots").select("bookmaker,market,selection,line,price,taken_at").eq("match_id", m.id).order("taken_at", { ascending: false }).limit(4000));
  const newest = raw[0] ? new Date(raw[0].taken_at).getTime() : 0, seen = new Set<string>();
  const odds = raw.filter((o) => { const k = `${o.bookmaker}|${o.market}|${o.selection}|${o.line}`; if (seen.has(k) || newest - new Date(o.taken_at).getTime() > 30 * 36e5) return false; seen.add(k); return true; });
  const mk = market(odds), ctx = await buildContext(m, home, away, league);
  const H = toTeam(home), A = toTeam(away), mu = { h: Number(league.mu_home), a: Number(league.mu_away) }, hrs = hoursTo(m.kickoff);
  const phase = hrs <= 2.5 ? "final" : hrs <= 24 ? "completo" : "preliminar";
  const thin = Math.min(H.n, A.n) < 5;

  // Equipos sin historial (o deportes sin backtest): el Elo inicial se ancla al mercado para no inventar valor.
  if (thin || sport !== "football") {
    const ref = mk.find((x) => (x.market === "1X2" || x.market === "ML") && x.sel === "H" && x.pm != null), opp = mk.find((x) => (x.market === "1X2" || x.market === "ML") && x.sel === "A" && x.pm != null);
    if (ref && opp && Math.min(H.n, A.n) < 3) {
      const d = eloDiffFromProb(ref.pm! / (ref.pm! + opp.pm!), sport === "football" ? P.hfa : SPORT[sport].hfa), mid = H.n >= 3 ? H.elo - d / 2 : A.n >= 3 ? A.elo + d / 2 : 1500;
      if (H.n < 3) H.elo = mid + d / 2; if (A.n < 3) A.elo = mid - d / 2;
      for (const [row, t] of [[home, H], [away, A]] as const) if (row.matches_played < 3) await db.from("teams").update({ elo: round(t.elo, 1) }).eq("id", row.id);
    }
  }
  const stepsFb = ["base", "ratings", "elo", "form", "rest"] as const, restCtx = { restH: ctx.rest_home, restA: ctx.rest_away };
  const mats = sport === "football" ? stepsFb.map((s) => { const { lh, la } = lambdas(H, A, mu, P, restCtx, s); return { lh, la, m: scoreMatrix(lh, la, P.rho, P.maxGoals) }; }) : [];
  const quant = (market_: string, sel: string, line: number, price?: number): number[] | null => {
    if (sport === "football") return mats.map((x) => (price ? clampP(effProb(evFromMatrix(x.m, market_, sel, line, price), price)) : probFromMatrix(x.m, market_, sel, line)));
    const flat: Team = { ...H, elo: A.elo, att: 1, def: 1 }, p0 = eloMarketProb(flat, { ...A, att: 1, def: 1 }, sport, mu, market_, sel, line), p1 = eloMarketProb(H, A, sport, mu, market_, sel, line);
    return p0 == null || p1 == null ? null : [p0, p1];
  };

  // ── señales y capa IA ──
  const signals = (await q<any[]>(db.from("signals").select("*").eq("match_id", m.id).gte("published_at", new Date(Date.now() - 5 * 864e5).toISOString()).order("published_at", { ascending: false }).limit(60)));
  const s0 = Number(settings.market_shrink), shrink = thin || sport !== "football" ? Math.max(s0, 0.75) : s0, thr = Number(settings.ev_threshold);
  const build = (factors: any[], confAdj: number): Cand[] => mk.map((x) => {
    const steps = quant(x.market, x.sel, x.line, x.price); if (!steps) return null;
    const pq = steps[steps.length - 1], blend = x.pm != null ? (1 - shrink) * pq + shrink * x.pm : pq;
    const deltas = capAdjustments(factors.map((f) => aiDelta(f.favors, Math.max(0, Math.min(8, Number(f.points) || 0)), x.market, x.sel)));
    const pf = clampP(blend + deltas.reduce((s, d) => s + d, 0) / 100), ev = pf * x.price - 1, gap = x.pm != null ? Math.abs(pq - x.pm) : 0.1;
    let conf = 50 + (sport === "football" && Math.min(H.n, A.n) >= 30 ? 15 : 0) - (Math.min(H.n, A.n) < 8 ? 20 : 0) + (x.books >= 5 ? 10 : x.books <= 1 ? -10 : 0)
      + (gap < 0.03 ? 10 : gap > 0.1 ? -30 : gap > 0.06 ? -15 : 0) + (phase === "final" ? 5 : 0) + (sport === "football" ? (validated ? 10 : -10) : -15) + 10 * confAdj;
    conf = Math.max(0, Math.min(100, conf));
    let level: Cand["level"] = conf < 45 ? "baja" : conf < 65 ? "media" : "alta"; if (sport !== "football" && Math.min(H.n, A.n) < 10) level = "baja";
    if (!validated && level === "alta") level = "media";   // sin backtest favorable nunca hay confianza alta
    return { ...x, key: `${x.market}|${x.sel}|${x.line}`, label: label(x.market, x.sel, x.line, home.name, away.name, sport), pq, steps, blend, deltas, pf, ev, conf, level };
  }).filter(Boolean) as Cand[];

  let aiRes: any = ctx.ai ?? null, cands = build(aiRes?.factors ?? [], aiRes?.confidence_adjust ?? 0);
  const wantAi = aiEnabled() && settings.ai?.enabled !== false && phase !== "preliminar" && m.ai_phase !== phase && ai.budget > 0 && mk.length > 0;
  if (wantAi) {
    ai.budget--;
    const top = [...cands].filter((c) => c.pm != null).sort((a, b) => b.ev - a.ev).slice(0, 4);
    const input = {
      partido: { deporte: sport, liga: league.name, local: home.name, visitante: away.name, inicio_utc: m.kickoff, horas_para_el_inicio: round(hrs, 1), fase: phase, eliminatoria: ctx.knockout ?? false },
      modelo: { goles_esperados: mats.length ? { local: round(mats[4].lh, 2), visitante: round(mats[4].la, 2) } : undefined, elo: { local: round(H.elo, 0), visitante: round(A.elo, 0) }, forma_residual_ultimos5: { local: H.form, visitante: A.form }, partidos_en_historial: { local: H.n, visitante: A.n } },
      contexto: { descanso_dias: { local: ctx.rest_home, visitante: ctx.rest_away }, viaje_km_visitante: ctx.travel_km, derbi: ctx.derby, meteo: ctx.weather, clasificacion: ctx.table, arbitro: ctx.referee },
      candidatas: top.map((c) => ({ key: c.key, seleccion: c.label, cuota: c.price, casa: c.book, prob_modelo: round(c.pq, 3), prob_mercado_sin_margen: c.pm && round(c.pm, 3), prob_combinada: round(c.blend, 3), ev: round(c.blend * c.price - 1, 3) })),
      senales: signals.slice(0, 40).map((s) => ({ equipo: teams.get(s.team_id)?.name, tipo: s.type, jugador: s.player, resumen: s.summary, impacto: s.impact, fiabilidad: s.reliability, fuente: s.source_name, tipo_fuente: s.source_kind, url: s.url, fecha: s.published_at })),
    };
    try {
      const { data, model } = await askJson<any>(settings.ai?.final_model ?? "claude-fable-5-2", ANALYSIS_SYSTEM, JSON.stringify(input), ANALYSIS_SCHEMA, "medium", 6000);
      aiRes = { ...data, model, phase, at: new Date().toISOString() }; cands = build(aiRes.factors ?? [], aiRes.confidence_adjust ?? 0);
    } catch (e) { ctx.ai_error = (e as Error).message; }
  }
  if (!aiRes && signals.length) {   // sin IA: reglas deterministas sobre las señales más fuertes (una por jugador/tipo)
    const uniq = new Map<string, any>(); for (const s of signals) { const k = `${s.team_id}|${s.type}|${s.player ?? s.summary.slice(0, 30)}`; if (!uniq.has(k)) uniq.set(k, s); }
    const factors = [...uniq.values()].map((s) => ({ s, x: Number(s.impact) * Number(s.reliability) })).filter((f) => Math.abs(f.x) >= 0.08).sort((a, b) => Math.abs(b.x) - Math.abs(a.x)).slice(0, 2)   // sin IA, las reglas por palabras clave mueven poco: máx. 2 factores de 2 puntos
      .map(({ s, x }) => ({ name: `${s.type}: ${s.player ?? teams.get(s.team_id)?.name}`, favors: (s.team_id === home.id) === (x > 0) ? "home" : "away", points: round(Math.min(2, Math.abs(x) * 4), 1), reason: s.summary, source_url: s.url, source_name: s.source_name }));
    if (factors.length) cands = build(factors, 0), ctx.rule_factors = factors;
  }
  const factorsIA: any[] = aiRes?.factors ?? ctx.rule_factors ?? [];
  if (aiRes) ctx.ai = aiRes;

  // ── resumen del partido y predicciones (para calibración) ──
  const find = (market_: string, sel: string, line = 0) => cands.find((c) => c.market === market_ && c.sel === sel && c.line === line);
  const main = sport === "football" ? "1X2" : "ML", p: Record<string, number> = {}, best: Record<string, unknown> = {}, pmk: Record<string, number> = {};
  const preds: any[] = [];
  const pred = (market_: string, sel: string, line: number, tag: string) => {
    const c = find(market_, sel, line), base = c ? null : quant(market_, sel, line); if (!c && !base) return;
    const pq = c ? c.pq : base![base!.length - 1], d = c ? 0 : capAdjustments(factorsIA.map((f) => aiDelta(f.favors, Number(f.points) || 0, market_, sel))).reduce((s, x) => s + x, 0) / 100;
    const pf = c ? c.pf : clampP(pq + d); p[tag] = round(pf, 4);
    if (c) { best[tag] = { price: c.price, book: c.book }; if (c.pm != null) pmk[tag] = round(c.pm, 4); }
    preds.push({ match_id: m.id, market: market_, selection: sel, line, p_quant: round(pq, 4), p_final: round(pf, 4), p_market: c?.pm != null ? round(c.pm, 4) : null, best_price: c?.price ?? null, updated_at: new Date().toISOString() });
  };
  pred(main, "H", 0, "H"); if (sport === "football") { pred("1X2", "D", 0, "D"); pred("OU", "O", 2.5, "O25"); pred("OU", "U", 2.5, "U25"); pred("BTTS", "Y", 0, "BTTS"); pred("DC", "1X", 0, "1X"); pred("DC", "X2", 0, "X2"); } pred(main, "A", 0, "A");
  await q(db.from("predictions").upsert(preds.filter((x) => x.market !== "DC"), { onConflict: "match_id,market,selection,line" }));

  // ── OT: EV por encima del umbral, confianza suficiente y cuota en rango; una por mercado, máx. 3 por partido ──
  const minC = ORD[settings.min_confidence as keyof typeof ORD] ?? 1, picked: Cand[] = [];
  for (const c of [...cands].sort((a, b) => b.ev - a.ev)) {
    if (c.pm == null || c.ev < thr || ORD[c.level] < minC || c.price < Number(settings.min_price) || c.price > Number(settings.max_price)) continue;
    if (picked.some((x) => x.market === c.market) || picked.length >= 3) continue; picked.push(c);
  }
  const existing = await q<any[]>(db.from("ots").select("id,market,selection,line,status").eq("match_id", m.id));
  const exKey = (o: any) => `${o.market}|${o.selection}|${Number(o.line)}`;
  for (const c of picked) {
    const pct = stakePct(c.pf, c.price, Number(settings.kelly_fraction), Number(settings.max_stake_pct)), pick = aiRes?.picks?.find((x: any) => x.key === c.key), prev = existing.find((o) => exKey(o) === c.key);
    const names = sport === "football" ? ["Media de la liga y ventaja de campo", "Ataque y defensa de ambos equipos", "Diferencia de Elo", "Forma reciente", "Descanso entre partidos"] : ["Punto de partida (equipos igualados)", "Diferencia de Elo y ventaja de campo"];
    const details = sport === "football" ? [`Goles medios de ${league.name}: ${mu.h.toFixed(2)} local, ${mu.a.toFixed(2)} visitante`, `Ataque/defensa: ${home.name} ${H.att.toFixed(2)}/${H.def.toFixed(2)} · ${away.name} ${A.att.toFixed(2)}/${A.def.toFixed(2)} (1 = media)`, `Elo ${Math.round(H.elo)} vs ${Math.round(A.elo)}`, `Rendimiento sobre lo esperado en los últimos 5: ${home.name} ${(H.form.reduce((s, x) => s + x, 0) / (H.form.length || 1)).toFixed(2)}, ${away.name} ${(A.form.reduce((s, x) => s + x, 0) / (A.form.length || 1)).toFixed(2)}`, `Días de descanso: ${ctx.rest_home ?? "?"} local, ${ctx.rest_away ?? "?"} visitante`] : ["", `Elo ${Math.round(H.elo)} vs ${Math.round(A.elo)}`];
    const fac: any[] = c.steps.map((s, i) => ({ layer: "quant", name: names[i], delta_pp: round((i ? s - c.steps[i - 1] : s) * 100, 2), detail: details[i], sort: i }));
    fac.push({ layer: "mercado", name: "Ajuste hacia el consenso del mercado", delta_pp: round((c.blend - c.pq) * 100, 2), detail: esNum(`Mezcla ${Math.round(shrink * 100)} % mercado (${pc(c.pm!)} sin margen, ${c.books} casas) y ${Math.round((1 - shrink) * 100)} % modelo (${pc(c.pq)})`), sort: 10 });
    factorsIA.forEach((f, i) => { if (c.deltas[i]) fac.push({ layer: "ia", name: f.name, delta_pp: c.deltas[i], detail: f.reason, source_name: f.source_name ?? (aiRes ? null : "reglas (sin IA)"), source_url: f.source_url, sort: 20 + i }); });
    const explanation = pick?.explanation ?? `El modelo estima un ${pc(c.pq)} para «${c.label}»; el mercado, quitando el margen, un ${pc(c.pm!)}. Combinando ambos${factorsIA.length ? " y aplicando los ajustes por noticias" : ""} queda en ${pc(c.pf)}. La mejor cuota (${c.price} en ${c.book}) implica un ${pc(1 / c.price)}, así que el valor esperado es ${(c.ev * 100).toFixed(1)} % por euro apostado.`;
    const row = { match_id: m.id, market: c.market, selection: c.sel, line: c.line, label: c.label, price: c.price, bookmaker: c.book, p_quant: round(c.pq, 4), p_final: round(c.pf, 4), p_implied: round(c.pm!, 4), edge: round(c.pf - c.pm!, 4), ev: round(c.ev, 4),
      confidence: c.level, confidence_score: Math.round(c.conf), kelly: round(kelly(c.pf, c.price), 4), stake_pct: round(pct, 4), stake_amount: round(bankroll * pct, 2), phase, explanation: pick?.explanation ? explanation : esNum(explanation),
      risks: pick?.risks?.length >= 2 ? pick.risks : templateRisks(c, home, away, validated, signals).map(esNum), ai_model: aiRes?.model ?? null, updated_at: new Date().toISOString(), ...(prev && prev.status === "registrada" ? {} : { status: "activa" }) };
    const id = prev ? (await q(db.from("ots").update(row).eq("id", prev.id)), prev.id) : (await q<any[]>(db.from("ots").insert(row).select("id")))[0].id;
    await q(db.from("ot_factors").delete().eq("ot_id", id)); await q(db.from("ot_factors").insert(fac.map((f) => ({ ...f, ot_id: id }))));
  }
  const drop = existing.filter((o) => o.status === "activa" && !picked.some((c) => c.key === exKey(o))).map((o) => o.id);
  if (drop.length) await q(db.from("ots").update({ status: "descartada", updated_at: new Date().toISOString() }).in("id", drop));
  await q(db.from("matches").update({ context: ctx, analyzed_at: new Date().toISOString(), ai_phase: aiRes?.phase === phase ? phase : m.ai_phase,
    model: { phase, lh: mats[4] ? round(mats[4].lh, 2) : null, la: mats[4] ? round(mats[4].la, 2) : null, p, best, pm: pmk, books: Math.max(0, ...mk.map((x) => x.books)), elo: [Math.round(H.elo), Math.round(A.elo)], top_ev: picked[0] ? round(picked[0].ev, 4) : null, ots: picked.length } }).eq("id", m.id));
  return picked.length;
}

export async function analyze(opts: { match_id?: number } = {}) {
  const settings = await getSettings(), P: Params = { ...DEFAULT_PARAMS, ...(settings.model_params ?? {}) };
  const leagues = new Map((await q<any[]>(db.from("leagues").select("*"))).map((l) => [l.id, l]));
  let qb = db.from("matches").select("*").eq("status", "scheduled").eq("is_demo", false).order("kickoff");
  qb = opts.match_id ? qb.eq("id", opts.match_id) : qb.gte("kickoff", new Date().toISOString()).lte("kickoff", new Date(Date.now() + 72 * 36e5).toISOString());
  const matches = (await q<any[]>(qb.limit(300))).filter((m) => opts.match_id || leagues.get(m.league_id)?.followed);
  const ids = [...new Set(matches.flatMap((m) => [m.home_team_id, m.away_team_id]))], teams = new Map<number, TeamRow>();
  for (const c of chunk(ids, 150)) for (const t of await q<TeamRow[]>(db.from("teams").select("*").in("id", c))) teams.set(t.id, t);
  const ev = await q<any[]>(db.from("bankroll_events").select("amount").eq("is_demo", false).limit(10000));
  const bankroll = Number(settings.initial_bankroll) + ev.reduce((s, e) => s + Number(e.amount), 0);
  const bt = (await q<any[]>(db.from("model_metrics").select("details").eq("scope", "backtest").eq("league", "all").eq("market", "all").eq("is_demo", false)))[0];
  const stats = { matches: matches.length, ots: 0, ai_calls: 0, errors: [] as string[] }, ai = { budget: 4 }, t0 = Date.now();
  tableCache.clear();
  for (const m of matches) {
    if (Date.now() - t0 > 110_000) { stats.errors.push("tiempo agotado: el resto se analiza en la siguiente pasada"); break; }
    try { stats.ots += await analyzeMatch(m, leagues.get(m.league_id), teams, settings, P, bankroll, !!bt?.details?.verdict?.validated, ai); } catch (e) { stats.errors.push(`${m.id}: ${(e as Error).message}`); }
  }
  stats.ai_calls = 4 - ai.budget;
  // OT activas de partidos ya empezados → expiradas
  const act = await q<any[]>(db.from("ots").select("id,match_id,matches(kickoff)").eq("status", "activa").eq("is_demo", false));
  const gone = act.filter((o) => o.matches && new Date(o.matches.kickoff).getTime() < Date.now()).map((o) => o.id);
  if (gone.length) await q(db.from("ots").update({ status: "expirada" }).in("id", gone));
  return stats;
}
