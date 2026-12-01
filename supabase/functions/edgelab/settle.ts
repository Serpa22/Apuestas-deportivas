// EdgeLab · tras cada partido: resultados → ratings (Elo), apuestas, OT, post-mortem y métricas de calibración
import { all, chunk, db, getSettings, q, round } from "./lib.ts";
import { collectFixtures, collectScores } from "./collect.ts";
import { DEFAULT_PARAMS, outcome, scoreObs, statusOf, updateElo, updateFootball } from "./model.ts";
import type { Obs, Params, Team } from "./model.ts";
import { aiEnabled, askJson, POSTMORTEM_SCHEMA, POSTMORTEM_SYSTEM } from "./ai.ts";

async function postmortem(ot: any, factors: any[], m: any, r: number, settings: any, useAi: boolean) {
  const won = r > 0, score = `${m.home_score}-${m.away_score}`;
  const moved = factors.filter((f) => f.sort > 0 && Math.abs(Number(f.delta_pp)) >= 0.5);
  const right = moved.filter((f) => (Number(f.delta_pp) > 0) === won).map((f) => f.name), wrong = moved.filter((f) => (Number(f.delta_pp) > 0) !== won).map((f) => f.name);
  const base = { result: statusOf(r), score, right, wrong, at: new Date().toISOString(),
    text: r === 0 ? `Marcador ${score}: la apuesta quedó nula.` : won
      ? `Marcador ${score}: acierto. Dábamos un ${(ot.p_final * 100).toFixed(0)} % a «${ot.label}»; que saliera no prueba que el análisis fuese bueno, pero los factores que empujaban a favor se cumplieron.`
      : `Marcador ${score}: fallo. Con un ${(ot.p_final * 100).toFixed(0)} % estimado, perder entra dentro de lo esperable ${ot.p_final < 0.5 ? "más de la mitad de las veces" : `${(100 - ot.p_final * 100).toFixed(0)} de cada 100 veces`}; revisa los factores que apuntaban en contra.`,
    lesson: null as string | null, model: null as string | null };
  if (!useAi) return base;
  try {
    const { data, model } = await askJson<any>(settings.ai?.volume_model ?? "claude-sonnet-5-5", POSTMORTEM_SYSTEM, JSON.stringify({ pronostico: ot.label, cuota: ot.price, prob_estimada: ot.p_final, prob_mercado: ot.p_implied, marcador: score, resultado: statusOf(r), explicacion_previa: ot.explanation, riesgos_previos: ot.risks, factores: factors.map((f) => ({ nombre: f.name, capa: f.layer, puntos: f.delta_pp, detalle: f.detail })) }), POSTMORTEM_SCHEMA, "low", 2000);
    return { ...base, ...data, model };
  } catch { return base; }
}

export async function settle() {
  const stats: any = { results: null, rated: 0, bets: 0, ots: 0, predictions: 0, errors: [] as string[] };
  try { stats.results = { football: await collectFixtures(), other: await collectScores() }; } catch (e) { stats.errors.push((e as Error).message); }
  const settings = await getSettings(), P: Params = { ...DEFAULT_PARAMS, ...(settings.model_params ?? {}) };
  const leagues = new Map((await q<any[]>(db.from("leagues").select("*"))).map((l) => [l.id, l]));

  // 1) ratings: partidos terminados aún no contabilizados, en orden cronológico
  const fin = await q<any[]>(db.from("matches").select("*").eq("status", "finished").is("settled_at", null).eq("is_demo", false).not("home_score", "is", null).order("kickoff").limit(400));
  if (fin.length) {
    const ids = [...new Set(fin.flatMap((m) => [m.home_team_id, m.away_team_id]))], teams = new Map<number, Team & { id: number }>();
    for (const c of chunk(ids, 150)) for (const t of await q<any[]>(db.from("teams").select("*").in("id", c))) teams.set(t.id, { id: t.id, elo: Number(t.elo), att: Number(t.att), def: Number(t.def), n: t.matches_played, form: (t.form ?? []).map(Number), last: t.last_match_at ? new Date(t.last_match_at).getTime() : undefined });
    const mus = new Map<number, { h: number; a: number }>();
    for (const m of fin) {
      const l = leagues.get(m.league_id), mu = mus.get(l.id) ?? mus.set(l.id, { h: Number(l.mu_home), a: Number(l.mu_away) }).get(l.id)!;
      const h = teams.get(m.home_team_id)!, a = teams.get(m.away_team_id)!, when = new Date(m.kickoff).getTime();
      if (m.sport_id === "football") updateFootball(h, a, mu, P, m.home_score, m.away_score, when); else updateElo(h, a, m.sport_id, mu, m.home_score, m.away_score, when);
    }
    for (const t of teams.values()) await q(db.from("teams").update({ elo: round(t.elo, 1), att: round(t.att, 3), def: round(t.def, 3), matches_played: t.n, form: t.form.map((x) => round(x, 2)), last_match_at: t.last ? new Date(t.last).toISOString() : null }).eq("id", t.id));
    for (const [id, mu] of mus) await q(db.from("leagues").update({ mu_home: round(mu.h, 3), mu_away: round(mu.a, 3) }).eq("id", id));
    for (const c of chunk(fin.map((m) => m.id), 200)) await q(db.from("matches").update({ settled_at: new Date().toISOString() }).in("id", c));
    stats.rated = fin.length;
  }

  // 2) predicciones, apuestas y OT de partidos terminados en los últimos 14 días
  const recent = await all<any>(() => db.from("matches").select("id,home_score,away_score,kickoff").eq("status", "finished").eq("is_demo", false).not("home_score", "is", null).gte("kickoff", new Date(Date.now() - 14 * 864e5).toISOString()));
  const byId = new Map(recent.map((m) => [m.id, m])), mids = [...byId.keys()], useAi = aiEnabled() && settings.ai?.enabled !== false; let aiLeft = 6;
  for (const c of chunk(mids, 100)) {
    const preds = await q<any[]>(db.from("predictions").select("id,match_id,market,selection,line").in("match_id", c).is("outcome", null).eq("is_demo", false));
    for (const p of preds) { const m = byId.get(p.match_id)!, r = outcome(p.market, p.selection, Number(p.line), m.home_score, m.away_score); if (r !== 0) { await q(db.from("predictions").update({ outcome: r > 0 ? 1 : 0 }).eq("id", p.id)); stats.predictions++; } }
    const ots = await q<any[]>(db.from("ots").select("*, ot_factors(*)").in("match_id", c).in("status", ["activa", "registrada", "expirada", "descartada"]).is("result", null).eq("is_demo", false));
    const pms = new Map<number, any>();
    for (const o of ots) {
      const m = byId.get(o.match_id)!, r = outcome(o.market, o.selection, Number(o.line), m.home_score, m.away_score);
      const pm = await postmortem(o, o.ot_factors ?? [], m, r, settings, useAi && o.status !== "descartada" && aiLeft-- > 0); pms.set(o.id, pm);
      await q(db.from("ots").update({ result: statusOf(r), postmortem: pm, status: o.status === "descartada" ? "descartada" : "liquidada", updated_at: new Date().toISOString() }).eq("id", o.id)); stats.ots++;
    }
    const bets = await q<any[]>(db.from("bets").select("*").in("match_id", c).eq("status", "pendiente").eq("is_demo", false));
    for (const b of bets) {
      const m = byId.get(b.match_id)!, r = outcome(b.market, b.selection, Number(b.line), m.home_score, m.away_score);
      const close = (await q<any[]>(db.from("odds_snapshots").select("price").eq("match_id", b.match_id).eq("market", b.market).eq("selection", b.selection).lte("taken_at", m.kickoff).order("taken_at", { ascending: false }).limit(30))).map((x) => Number(x.price));
      await q(db.from("bets").update({ status: statusOf(r), closing_price: close.length ? Math.max(...close.slice(0, 12)) : null, postmortem: (b.ot_id && pms.get(b.ot_id)) || { result: statusOf(r), score: `${m.home_score}-${m.away_score}` } }).eq("id", b.id)); stats.bets++;
    }
  }

  // 3) métricas en vivo: Brier, log-loss y calibración de las predicciones ya resueltas
  const done = await all<any>(() => db.from("predictions").select("market,p_final,p_market,outcome").not("outcome", "is", null).eq("is_demo", false));
  const groups: Record<string, Obs[]> = { all: [] };
  for (const p of done) { const o: Obs = { p: Number(p.p_final), o: Number(p.outcome), pm: p.p_market == null ? null : Number(p.p_market) }; groups.all.push(o); (groups[p.market] ??= []).push(o); }
  const rows = Object.entries(groups).filter(([, o]) => o.length).map(([market, o]) => { const s = scoreObs(o); return { scope: "live", sport: "all", league: "all", market, n: s.n, brier: s.brier, logloss: s.logloss, brier_market: s.brier_market, logloss_market: s.logloss_market, calibration: s.calibration, details: { ece: s.ece }, computed_at: new Date().toISOString(), is_demo: false }; });
  if (rows.length) await q(db.from("model_metrics").upsert(rows, { onConflict: "scope,sport,league,market,is_demo" }));
  // limpieza: snapshots de más de 120 días
  await db.from("odds_snapshots").delete().lt("taken_at", new Date(Date.now() - 120 * 864e5).toISOString());
  return stats;
}
