// EdgeLab · backtest con datos reales (football-data.co.uk) + siembra de ratings e histórico
import { all, chunk, db, getSettings, getText, parseCsv, q, TeamIndex, touchSource, ukToUtc } from "./lib.ts";
import { evaluate, tune } from "./bt.ts";
import type { BtRow } from "./bt.ts";
import { DEFAULT_PARAMS } from "./model.ts";
import type { Mu } from "./model.ts";

const num = (s?: string) => { const x = parseFloat(s ?? ""); return isFinite(x) ? x : NaN; };
const trio = (r: Record<string, string>, keys: string[]) => { const v = keys.map((k) => num(r[k])); return v.every((x) => x > 1) ? v : undefined; };

export function seasonCodes(now = new Date(), n = 6) {
  const y = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return Array.from({ length: n }, (_, i) => n - 1 - i).map((d) => { const a = y - d; return { start: a, code: `${String(a).slice(2)}${String(a + 1).slice(2)}` }; });
}
export function toRows(csv: string, div: string, season: string): BtRow[] {
  const out: BtRow[] = [];
  for (const r of parseCsv(csv)) {
    const [d, m, y] = (r.Date ?? "").split("/").map(Number), hs = num(r.FTHG), as = num(r.FTAG);
    if (!d || !r.HomeTeam || !r.AwayTeam || isNaN(hs) || isNaN(as)) continue;
    const [hh, mm] = (r.Time || "15:00").split(":").map(Number), ahl = num(r.AHh);
    const ahAvg = trio(r, ["AvgAHH", "AvgAHA"]), ahMax = trio(r, ["MaxAHH", "MaxAHA"]);
    out.push({
      div, season, t: new Date(ukToUtc(d, m, y < 100 ? 2000 + y : y, hh || 15, mm || 0)).getTime(), home: r.HomeTeam, away: r.AwayTeam, hs, as,
      avg: trio(r, ["AvgH", "AvgD", "AvgA"]) ?? trio(r, ["B365H", "B365D", "B365A"]), max: trio(r, ["MaxH", "MaxD", "MaxA"]) ?? trio(r, ["B365H", "B365D", "B365A"]),
      ouAvg: trio(r, ["Avg>2.5", "Avg<2.5"]), ouMax: trio(r, ["Max>2.5", "Max<2.5"]),
      ah: !isNaN(ahl) && ahAvg && ahMax ? { line: ahl, avg: ahAvg, max: ahMax } : undefined,
    });
  }
  return out;
}

/** `opts.dry` evalúa sin guardar nada (para experimentar con parámetros desde SQL). */
export async function runBacktest(opts: { dry?: boolean; seasons?: number; params?: Record<string, number>; grid?: Record<string, number[]>; shrink?: number; thr?: number } = {}) {
  const leagues = (await q<any[]>(db.from("leagues").select("*").eq("sport_id", "football"))).filter((l) => l.uk_code);
  const seasons = seasonCodes(new Date(), opts.seasons ?? 6), settings = await getSettings(), N = seasons.length;
  const files = await Promise.all(leagues.flatMap((l) => seasons.map(async (s) => {
    try { return toRows(await getText(`https://www.football-data.co.uk/mmz4281/${s.code}/${l.uk_code}.csv`, {}, 25000), l.uk_code, s.code); }
    catch (e) { return { err: `${l.uk_code} ${s.code}: ${(e as Error).message}` }; }
  })));
  const errors = files.filter((f): f is { err: string } => !Array.isArray(f)).map((f) => f.err);
  const rows = (files.filter(Array.isArray) as BtRow[][]).flat().sort((a, b) => a.t - b.t);
  await touchSource({ url: "https://www.football-data.co.uk" }, rows.length > 0, errors.join("; "), rows.length);
  if (rows.length < 2000) throw new Error(`Histórico insuficiente (${rows.length} partidos). ${errors.join("; ")}`);

  const mu0: Record<string, Mu> = {}; for (const l of leagues) mu0[l.uk_code] = { h: 1.5, a: 1.2 };
  const at = (i: number) => Date.UTC(seasons[i].start, 6, 1);
  // primeras temporadas = calentamiento de ratings · N-4 = ajuste de parámetros · las tres últimas = test fuera de muestra
  const tuned = opts.params && !opts.grid ? { params: { ...DEFAULT_PARAMS, ...opts.params }, loss: 0, combos: 0 } : tune(rows, mu0, at(N - 4), at(N - 3), opts.grid, opts.params);
  const shrink = opts.shrink ?? Number(settings.market_shrink), thr = opts.thr ?? Number(settings.ev_threshold);
  const ev = evaluate(rows, tuned.params, mu0, at(N - 3), shrink, thr, Number(settings.min_price), Number(settings.max_price));

  const all_ = ev.metrics["all"], main = ev.sims["main"] ?? { n: 0, roi: null, profit: 0, hit: null };
  const checks = {
    muestra: all_.final.n >= 3000,
    calibracion: all_.final.ece <= 0.025,
    frente_al_mercado: all_.final.logloss <= (all_.final.logloss_market ?? 0) + 0.003,
    rentabilidad: (main.roi ?? -1) > 0 && main.n >= 200,
  };
  const base = ev.sims["baseline"], over = ev.sims["gap|5: modelo 6+ pt por encima"];
  const adverse = !!base && !!over && over.n >= 300 && (over.roi ?? 0) < (base.roi ?? 0) - 0.02;
  const validated = Object.values(checks).every(Boolean);
  const verdict = {
    validated, checks, adverse,
    text: validated
      ? `Modelo validado fuera de muestra: calibración correcta (error medio ${(all_.final.ece * 100).toFixed(1)} pt) y ROI simulado ${((main.roi ?? 0) * 100).toFixed(1)} % en ${main.n} apuestas.`
      : `Modelo NO validado todavía: ${[!checks.muestra && "muestra pequeña", !checks.calibracion && `calibración desviada (${(all_.final.ece * 100).toFixed(1)} pt)`, !checks.frente_al_mercado && "predice peor que el mercado", !checks.rentabilidad && `el ROI simulado a cuota máxima es ${main.roi == null ? "n/d" : ((main.roi) * 100).toFixed(1) + " %"} en ${main.n} apuestas`].filter(Boolean).join("; ")}.${adverse ? ` Cuando el modelo ve bastante más probabilidad que el mercado, apostar habría dado ${((over.roi ?? 0) * 100).toFixed(1)} % frente al ${((base.roi ?? 0) * 100).toFixed(1)} % de apostar a todo: sus discrepancias con las casas no son una ventaja.` : ""} Las OT que solo se apoyan en esa discrepancia salen con confianza baja; trátalas como hipótesis y usa stakes mínimos.`,
  };

  // ── métricas ──
  const codeOf = (div: string) => leagues.find((l) => l.uk_code === div)?.code ?? div;
  const mrows = Object.entries(ev.metrics).map(([key, v]) => {
    const [market, div] = key === "all" ? ["all", null] : key.split("|"), league = div ? codeOf(div) : "all";
    const s = key === "all" ? main : div ? null : ev.sims[`market|${market}`];
    return {
      scope: "backtest", sport: "football", league, market, n: v.final.n, brier: v.final.brier, logloss: v.final.logloss,
      brier_market: v.final.brier_market, logloss_market: v.final.logloss_market, calibration: v.final.calibration,
      roi: s?.roi ?? null, n_bets: s?.n ?? null, hit_rate: s?.hit ?? null,
      details: key === "all"
        ? { verdict, params: tuned.params, tune_loss: tuned.loss, shrink, ev_threshold: thr, seasons: seasons.map((s) => s.code), test_from: new Date(at(N - 3)).toISOString().slice(0, 10), n_matches: ev.nMatches, sims: ev.sims, curve: ev.curve, quant: { ...all_.quant, calibration: undefined }, quant_calibration: all_.quant.calibration, ece: all_.final.ece, errors }
        : { ece: v.final.ece, quant: { brier: v.quant.brier, logloss: v.quant.logloss, ece: v.quant.ece } },
    };
  });
  if (opts.dry) return { dry: true, rows: rows.length, test_matches: ev.nMatches, params: tuned.params, combos: tuned.combos, shrink, thr, all: { final: { ...all_.final, calibration: undefined }, quant: { ...all_.quant, calibration: undefined } }, ou: ev.metrics["OU"] && { q: ev.metrics["OU"].quant.logloss, f: ev.metrics["OU"].final.logloss, m: ev.metrics["OU"].final.logloss_market }, x12: { q: ev.metrics["1X2"].quant.logloss, f: ev.metrics["1X2"].final.logloss, m: ev.metrics["1X2"].final.logloss_market }, sims: ev.sims, errors };
  await q(db.from("model_metrics").delete().eq("scope", "backtest").eq("is_demo", false));
  await q(db.from("model_metrics").insert(mrows));

  // ── siembra: parámetros, medias de liga, ratings e histórico reciente ──
  await q(db.from("settings").update({ model_params: tuned.params }).eq("id", 1));
  for (const l of leagues) { const mu = ev.state.mus.get(l.uk_code); if (mu) await db.from("leagues").update({ mu_home: Math.round(mu.h * 1e3) / 1e3, mu_away: Math.round(mu.a * 1e3) / 1e3 }).eq("id", l.id); }
  const idx = await new TeamIndex("football").load(), ids = new Map<string, number>();
  for (const name of ev.state.teams.keys()) ids.set(name, (await idx.resolve([name], true, false))!.id);   // nombres del CSV: sin similitud ("Milan" ≠ "Inter Milan")
  const trows = [...ev.state.teams.entries()].map(([name, t]) => {
    const row = idx.teams.find((x) => x.id === ids.get(name))!;
    return { id: row.id, sport_id: "football", name: row.name, elo: Math.round(t.elo * 10) / 10, att: Math.round(t.att * 1e3) / 1e3, def: Math.round(t.def * 1e3) / 1e3, matches_played: t.n, form: t.form.map((x) => Math.round(x * 100) / 100), last_match_at: t.last ? new Date(t.last).toISOString() : null };
  });
  const uniq = [...new Map(trows.map((t) => [t.id, t])).values()];
  for (const c of chunk(uniq, 200)) await q(db.from("teams").upsert(c, { onConflict: "id" }));
  const recent = rows.filter((r) => r.t >= at(N - 2)), now = new Date().toISOString();
  const hist = recent.map((r) => { const k = new Date(r.t).toISOString(); return { sport_id: "football", league_id: leagues.find((l) => l.uk_code === r.div)!.id, home_team_id: ids.get(r.home), away_team_id: ids.get(r.away), kickoff: k, match_date: k.slice(0, 10), status: "finished", home_score: r.hs, away_score: r.as, settled_at: now }; });
  const existing = new Set((await all<any>(() => db.from("matches").select("home_team_id,away_team_id,match_date").eq("is_demo", false).gte("match_date", new Date(at(N - 2)).toISOString().slice(0, 10)))).map((m) => `${m.home_team_id}|${m.away_team_id}|${m.match_date}`));
  const fresh = hist.filter((m) => !existing.has(`${m.home_team_id}|${m.away_team_id}|${m.match_date}`));
  for (const c of chunk(fresh, 500)) await q(db.from("matches").upsert(c, { onConflict: "home_team_id,away_team_id,match_date", ignoreDuplicates: true }));
  return { rows: rows.length, test_matches: ev.nMatches, params: tuned.params, verdict: verdict.text, main, teams: trows.length, history_inserted: fresh.length, errors };
}
