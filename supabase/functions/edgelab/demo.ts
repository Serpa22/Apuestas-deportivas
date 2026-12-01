// EdgeLab · datos de demostración (constructor puro y determinista; ids ≥ 9 000 000, is_demo = true)
import { esNum, label } from "./labels.ts";
import { scoreObs, statusOf, outcome } from "./model.ts";

export const DEMO_ID = 9_000_000;
type L = { id: number; code: string; name: string; sport_id: string };
type T = { id: number; name: string };
const BOOKS = ["Bet365", "Pinnacle", "William Hill", "Betfair", "888sport", "Bwin"];
const NEWS = [
  ["lesion", "{p} se pierde el partido por una lesión muscular", -0.45, 0.9, "Marca · Fútbol", "rss"],
  ["sancion", "{p} cumple ciclo de amarillas y es baja", -0.35, 0.95, "AS · Fútbol", "rss"],
  ["regreso", "{p} vuelve a la convocatoria tras un mes fuera", 0.3, 0.8, "Mundo Deportivo · Fútbol", "rss"],
  ["rotacion", "El técnico del {t} avisa de rotaciones pensando en Europa", -0.2, 0.6, "BBC Sport · Football", "rss"],
  ["alineacion", "Once probable del {t}: novedades en el centro del campo", 0, 0.7, "Google News por equipo/jugador", "gnews"],
  ["sentimiento", "La afición del {t} duda del momento del equipo tras dos derrotas", -0.15, 0.3, "r/soccer", "reddit"],
  ["declaracion", "«Llegamos en nuestro mejor momento», dice el capitán del {t}", 0.1, 0.4, "ESPN · Soccer", "rss"],
] as const;
const PLAYERS = ["Álvarez", "Morata", "Saka", "Musiala", "Barella", "Dembélé", "Pedri", "Rodri", "Wirtz", "Leão", "Valverde", "Ødegaard"];

export function buildDemo(leagues: L[], teamsByLeague: Record<number, T[]>, now = Date.now(), taken = new Set<string>(), bankroll0 = 1000) {
  let seed = 20261201; const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = <X>(a: readonly X[]) => a[Math.floor(rnd() * a.length)], r2 = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d, iso = (t: number) => new Date(t).toISOString();
  let id = DEMO_ID; const nid = () => ++id;
  const out = { teams: [] as any[], matches: [] as any[], odds_snapshots: [] as any[], articles: [] as any[], signals: [] as any[], predictions: [] as any[], ots: [] as any[], ot_factors: [] as any[], bets: [] as any[], model_metrics: [] as any[] };
  const pool = leagues.filter((l) => (teamsByLeague[l.id]?.length ?? 0) >= 4);
  // equipos de demo para baloncesto y tenis
  const extra: Record<string, string[]> = { basketball: ["Real Madrid Baloncesto", "Barça Basket", "Olympiacos BC", "Fenerbahçe Beko", "Panathinaikos BC", "AS Monaco Basket"], tennis: ["C. Alcaraz", "J. Sinner", "A. Zverev", "N. Djokovic", "D. Medvedev", "C. Ruud"] };
  const demoLeagues: (L & { teams: T[] })[] = pool.map((l) => ({ ...l, teams: teamsByLeague[l.id] }));
  for (const sp of ["basketball", "tennis"]) {
    const ts = extra[sp].map((name) => ({ id: nid(), name })); out.teams.push(...ts.map((t) => ({ ...t, sport_id: sp, aliases: [], elo: 1500 + Math.round((rnd() - 0.5) * 300), matches_played: 40 })));
    const l = leagues.find((x) => x.sport_id === sp); if (l) demoLeagues.push({ ...l, teams: ts });
  }
  const fb = demoLeagues.filter((l) => l.sport_id === "football"), other = demoLeagues.filter((l) => l.sport_id !== "football");
  const fixture = (l: L & { teams: T[] }, t: number) => {
    for (let k = 0; k < 20; k++) { const h = pick(l.teams), a = pick(l.teams), key = `${h.id}|${a.id}|${iso(t).slice(0, 10)}`; if (h.id !== a.id && !taken.has(key)) { taken.add(key); return { h, a }; } }
    return null;
  };
  /** Genera una selección con su probabilidad "real" simulada, cuota y factores. */
  const selection = (sport: string, h: T, a: T) => {
    const mk = sport === "football" ? pick(["1X2", "1X2", "1X2", "OU", "OU", "AH", "BTTS"] as const) : sport === "basketball" ? pick(["ML", "AH", "OU"] as const) : "ML";
    const sel = mk === "1X2" ? pick(["H", "H", "D", "A"]) : mk === "OU" ? pick(["O", "U"]) : mk === "BTTS" ? "Y" : pick(["H", "A"]);
    const line = mk === "OU" ? (sport === "football" ? 2.5 : 162.5) : mk === "AH" ? (sport === "football" ? pick([-1, -0.5, 0.5]) : pick([-4.5, -2.5, 3.5])) : 0;
    const pf = r2(mk === "1X2" && sel === "D" ? 0.24 + rnd() * 0.1 : 0.3 + rnd() * 0.42, 4), pm = r2(pf / (1.03 + rnd() * 0.06), 4);
    const price = r2((1 / pm) * (0.995 + rnd() * 0.01)), ev = r2(pf * price - 1, 4);
    return { mk, sel, line, pf, pm, price, ev, lab: label(mk, sel, line, h.name, a.name, sport) };
  };
  const factors = (otId: number, s: ReturnType<typeof selection>, h: T, a: T, withIa: boolean) => {
    const ia = withIa ? r2((rnd() - 0.35) * 5, 1) : 0, mkt = r2(-(1 + rnd() * 3), 1), target = s.pf * 100 - ia - mkt, base = r2(target * (0.72 + rnd() * 0.12), 1);
    const rest = target - base, w = [0.5, 0.3, 0.14, 0.06].map((x) => x + (rnd() - 0.5) * 0.1), ws = w.reduce((p, c) => p + c, 0);
    const names = ["Ataque y defensa de ambos equipos", "Diferencia de Elo", "Forma reciente", "Descanso entre partidos"];
    const rows: any[] = [{ ot_id: otId, layer: "quant", name: "Media de la liga y ventaja de campo", delta_pp: base, detail: "Punto de partida antes de mirar a los equipos", sort: 0 }];
    names.forEach((n, i) => rows.push({ ot_id: otId, layer: "quant", name: n, delta_pp: r2((rest * w[i]) / ws, 2), detail: [`Ataque/defensa relativos de ${h.name} y ${a.name}`, `Elo ${1500 + Math.round(rnd() * 250)} vs ${1450 + Math.round(rnd() * 250)}`, "Rendimiento sobre lo esperado en los últimos 5 partidos", `Días de descanso: ${3 + Math.floor(rnd() * 5)} y ${3 + Math.floor(rnd() * 5)}`][i], sort: i + 1 }));
    rows.push({ ot_id: otId, layer: "mercado", name: "Ajuste hacia el consenso del mercado", delta_pp: mkt, detail: `Mezcla 50 % mercado (${(s.pm * 100).toFixed(1)} % sin margen) y 50 % modelo`, sort: 10 });
    if (withIa) { const nw = pick(NEWS), t = ia > 0 ? a : h; rows.push({ ot_id: otId, layer: "ia", name: `${nw[0]}: ${t.name}`, delta_pp: ia, detail: nw[1].replace("{p}", pick(PLAYERS)).replace("{t}", t.name), source_name: nw[4], source_url: "https://example.com/demo-noticia", sort: 20 }); }
    return rows;
  };
  const risks = (s: ReturnType<typeof selection>) => [
    `El mercado le da un ${(s.pm * 100).toFixed(1)} % y nosotros un ${(s.pf * 100).toFixed(1)} %: si discrepamos, lo normal es que las casas sepan algo que el modelo no ve.`,
    s.price >= 2.5 ? `A cuota ${s.price} se pierde la mayoría de las veces aunque el análisis sea correcto.` : "La ventaja estimada es pequeña: un cambio de alineación la borra.",
    "Las alineaciones no están confirmadas; revisa el reanálisis 2 h antes.",
  ];

  // ── historial: ~190 apuestas liquidadas en los últimos 150 días ──
  const obs: { p: number; o: number; pm: number }[] = [];
  for (let i = 0; i < 190; i++) {
    const l = rnd() < 0.8 || !other.length ? pick(fb.length ? fb : other) : pick(other), t = now - (2 + rnd() * 148) * 864e5, fx = fixture(l, t); if (!fx) continue;
    const s = selection(l.sport_id, fx.h, fx.a), ptrue = Math.max(0.03, Math.min(0.97, s.pf + 0.012 + (rnd() - 0.5) * 0.05)), win = rnd() < ptrue;
    // marcador coherente con el resultado de la selección
    let hs = 0, as = 0;
    for (let k = 0; k < 200; k++) {
      if (l.sport_id === "football") { hs = Math.floor(rnd() * 4); as = Math.floor(rnd() * 4); } else if (l.sport_id === "basketball") { hs = 70 + Math.floor(rnd() * 30); as = 70 + Math.floor(rnd() * 30); } else { hs = pick([2, 2, 0, 1]); as = hs === 2 ? pick([0, 1]) : 2; }
      const r = outcome(s.mk, s.sel, s.line, hs, as); if ((r > 0) === win && r !== 0 && Math.abs(r) === 1) break;
    }
    const res = outcome(s.mk, s.sel, s.line, hs, as), mid = nid(), oid = nid(), ko = iso(t), stake = r2(bankroll0 * Math.min(0.03, 0.25 * Math.max(0.01, (s.pf * s.price - 1) / (s.price - 1))), 0) || 5;
    const ev = `${fx.h.name} – ${fx.a.name}`, book = pick(BOOKS), fac = factors(oid, s, fx.h, fx.a, rnd() < 0.6);
    out.matches.push({ id: mid, sport_id: l.sport_id, league_id: l.id, home_team_id: fx.h.id, away_team_id: fx.a.id, kickoff: ko, match_date: ko.slice(0, 10), status: "finished", home_score: hs, away_score: as, settled_at: ko, is_demo: true });
    const moved = fac.filter((f) => f.sort > 0 && Math.abs(f.delta_pp) >= 0.5);
    const pm = { result: statusOf(res), score: `${hs}-${as}`, right: moved.filter((f) => (f.delta_pp > 0) === res > 0).map((f) => f.name), wrong: moved.filter((f) => (f.delta_pp > 0) !== res > 0).map((f) => f.name),
      text: res > 0 ? `Marcador ${hs}-${as}: acierto. Los factores que empujaban a favor se cumplieron, aunque un acierto aislado no valida el análisis.` : `Marcador ${hs}-${as}: fallo. Con un ${(s.pf * 100).toFixed(0)} % estimado, perder entra dentro de lo esperable; el mercado estaba más cerca esta vez.`,
      lesson: res > 0 ? "Mantener el criterio: el valor estaba en la cuota, no en el resultado." : "Revisar si la discrepancia con el mercado tenía una causa que no vimos." };
    out.ots.push({ id: oid, match_id: mid, market: s.mk, selection: s.sel, line: s.line, label: s.lab, price: s.price, bookmaker: book, p_quant: r2(s.pf + 0.02, 4), p_final: s.pf, p_implied: s.pm, edge: r2(s.pf - s.pm, 4), ev: s.ev, confidence: pick(["media", "media", "alta"]), confidence_score: 55 + Math.floor(rnd() * 30),
      kelly: r2((s.pf * s.price - 1) / (s.price - 1), 4), stake_pct: r2(stake / bankroll0, 4), stake_amount: stake, phase: "final", status: "liquidada", explanation: `Demo: estimamos un ${(s.pf * 100).toFixed(1)} % frente al ${(s.pm * 100).toFixed(1)} % del mercado.`, risks: risks(s), postmortem: pm, result: statusOf(res), created_at: iso(t - 20 * 36e5), updated_at: ko, is_demo: true });
    out.ot_factors.push(...fac);
    out.bets.push({ id: nid(), ot_id: oid, match_id: mid, placed_at: iso(t - (1 + rnd() * 18) * 36e5), sport: l.sport_id, league: l.name, event: ev, market: s.mk, selection: s.sel, line: s.line, label: s.lab, price: r2(s.price * (0.98 + rnd() * 0.03)), stake, bookmaker: book, p_final: s.pf, ev: s.ev, status: statusOf(res), settled_at: iso(t + 2 * 36e5), closing_price: r2(s.price * (0.93 + rnd() * 0.1)), postmortem: pm, is_demo: true });
    obs.push({ p: s.pf, o: res > 0 ? 1 : 0, pm: s.pm });
  }
  out.bets.sort((a, b) => a.placed_at.localeCompare(b.placed_at));
  const sc = scoreObs(obs);
  out.model_metrics.push({ scope: "live", sport: "all", league: "all", market: "all", n: sc.n, brier: sc.brier, logloss: sc.logloss, brier_market: sc.brier_market, logloss_market: sc.logloss_market, calibration: sc.calibration, details: { ece: sc.ece }, is_demo: true });

  // ── próximos partidos (72 h) con cuotas, noticias y OT ──
  for (let i = 0; i < 16; i++) {
    const l = i < 13 || !other.length ? fb[i % Math.max(1, fb.length)] ?? other[0] : other[i % other.length]; if (!l) break;
    const t = Math.floor((now + (4 + i * 4.3) * 36e5) / 9e5) * 9e5, fx = fixture(l, t); if (!fx) continue;
    const mid = nid(), ko = iso(t), isFb = l.sport_id === "football";
    const ph = 0.3 + rnd() * 0.3, pd = isFb ? 0.22 + rnd() * 0.07 : 0, pa = 1 - ph - pd, po = 0.42 + rnd() * 0.2, fair: Record<string, [string, number, number][]> = isFb
      ? { "1X2": [["H", 0, ph], ["D", 0, pd], ["A", 0, pa]], OU: [["O", 2.5, po], ["U", 2.5, 1 - po]], AH: [["H", ph > pa ? -0.5 : 0.5, ph > pa ? ph : ph + pd], ["A", ph > pa ? 0.5 : -0.5, ph > pa ? 1 - ph : pa]] }
      : { ML: [["H", 0, ph], ["A", 0, pa]] };
    const best: Record<string, { price: number; book: string }> = {};
    for (const [mk, sels] of Object.entries(fair)) for (const bk of BOOKS.slice(0, 5)) { const margin = 1.03 + rnd() * 0.04, drift = (rnd() - 0.5) * 0.06;
      for (const [sel, line, p] of sels) for (let k = 5; k >= 0; k--) {
        const price = r2(1 / (p * margin) * (1 + (drift * k) / 5 + (rnd() - 0.5) * 0.015));
        if (price > 1.01) out.odds_snapshots.push({ id: nid(), match_id: mid, bookmaker: bk, market: mk, selection: sel, line: mk === "1X2" || mk === "ML" ? null : line, price, taken_at: iso(now - k * 8 * 36e5 - rnd() * 36e5), source: "demo" });
        if (k === 0 && (mk === "1X2" || mk === "ML") && price > (best[sel]?.price ?? 0)) best[sel] = { price, book: bk };
      } }
    const p = isFb ? { H: r2(ph, 4), D: r2(pd, 4), A: r2(pa, 4), O25: r2(po, 4), U25: r2(1 - po, 4), BTTS: r2(0.45 + rnd() * 0.15, 4) } : { H: r2(ph, 4), A: r2(pa, 4) };
    const hasOt = i % 2 === 0 || i === 3, s = selection(l.sport_id, fx.h, fx.a), hrs = (t - now) / 36e5;
    out.matches.push({ id: mid, sport_id: l.sport_id, league_id: l.id, home_team_id: fx.h.id, away_team_id: fx.a.id, kickoff: ko, match_date: ko.slice(0, 10), status: "scheduled", round: isFb ? `Jornada ${14 + (i % 3)}` : null, referee: isFb ? pick(["Gil Manzano", "M. Oliver", "D. Orsato", "F. Zwayer"]) : null, analyzed_at: iso(now - 9e5), is_demo: true,
      context: { rest_home: 3 + Math.floor(rnd() * 5), rest_away: 3 + Math.floor(rnd() * 5), travel_km: Math.round(80 + rnd() * 900), derby: false, weather: isFb ? { temp_c: r2(4 + rnd() * 12, 1), rain_mm: r2(rnd() < 0.3 ? rnd() * 3 : 0, 1), wind_kmh: r2(5 + rnd() * 20, 0), source: "Open-Meteo" } : undefined, table: isFb ? { home: { pos: 1 + Math.floor(rnd() * 18), pts: 10 + Math.floor(rnd() * 25), pj: 14 }, away: { pos: 1 + Math.floor(rnd() * 18), pts: 10 + Math.floor(rnd() * 25), pj: 14 }, teams: 20 } : undefined },
      model: { phase: hrs <= 24 ? "completo" : "preliminar", lh: isFb ? r2(1 + rnd(), 2) : null, la: isFb ? r2(0.8 + rnd(), 2) : null, p, best, pm: {}, books: 5, elo: [1500 + Math.round(rnd() * 250), 1450 + Math.round(rnd() * 250)], top_ev: hasOt ? s.ev : null, ots: hasOt ? 1 : 0 } });
    for (const [tag, pv] of Object.entries(p)) if (["H", "D", "A"].includes(tag)) out.predictions.push({ id: nid(), match_id: mid, market: isFb ? "1X2" : "ML", selection: tag, line: 0, p_quant: pv, p_final: pv, p_market: r2(pv - 0.01, 4), best_price: best[tag]?.price ?? null, is_demo: true });
    // noticias y señales
    for (let k = 0; k < 2 + Math.floor(rnd() * 3); k++) {
      const nw = pick(NEWS), tm = rnd() < 0.5 ? fx.h : fx.a, title = nw[1].replace("{p}", pick(PLAYERS)).replace("{t}", tm.name), aid = nid(), at = iso(now - rnd() * 40 * 36e5);
      out.articles.push({ id: aid, kind: nw[5] === "reddit" ? "social" : "news", url: `https://example.com/demo/${aid}`, title: `${title} (${tm.name})`, summary: "Artículo de demostración generado para enseñar cómo se resumen las fuentes.", published_at: at, team_ids: [tm.id], match_ids: [mid], processed: true, is_demo: true });
      out.signals.push({ id: nid(), article_id: aid, match_id: mid, team_id: tm.id, type: nw[0], player: null, summary: title, impact: nw[2], reliability: nw[3], source_kind: nw[5], source_name: nw[4], url: `https://example.com/demo/${aid}`, published_at: at, model: "demo", is_demo: true });
    }
    if (hasOt) {
      const oid = nid(), pct = Math.min(0.03, 0.25 * Math.max(0, (s.pf * s.price - 1) / (s.price - 1)));
      out.ots.push({ id: oid, match_id: mid, market: s.mk, selection: s.sel, line: s.line, label: s.lab, price: s.price, bookmaker: pick(BOOKS), p_quant: r2(s.pf + 0.02, 4), p_final: s.pf, p_implied: s.pm, edge: r2(s.pf - s.pm, 4), ev: s.ev, confidence: pick(["media", "media", "alta", "baja"]), confidence_score: 45 + Math.floor(rnd() * 40),
        kelly: r2((s.pf * s.price - 1) / (s.price - 1), 4), stake_pct: r2(pct, 4), stake_amount: r2(bankroll0 * pct, 2), phase: hrs <= 24 ? "completo" : "preliminar", status: "activa", is_demo: true, created_at: iso(now - 5 * 36e5), updated_at: iso(now - 9e5),
        explanation: `El modelo estima un ${((s.pf + 0.02) * 100).toFixed(1)} % para «${s.lab}» y el mercado, sin margen, un ${(s.pm * 100).toFixed(1)} %. Tras combinar ambos y aplicar los ajustes por noticias queda en ${(s.pf * 100).toFixed(1)} %. A cuota ${s.price} (implica ${(100 / s.price).toFixed(1)} %), el valor esperado es ${(s.ev * 100).toFixed(1)} % por euro apostado.`, risks: risks(s) });
      out.ot_factors.push(...factors(oid, s, fx.h, fx.a, true));
    }
  }
  // dos apuestas pendientes sobre OT activas
  for (const o of out.ots.filter((x) => x.status === "activa").slice(0, 2)) {
    const m = out.matches.find((x) => x.id === o.match_id), l = leagues.find((x) => x.id === m.league_id)!, names = [m.home_team_id, m.away_team_id].map((tid) => demoLeagues.flatMap((d) => d.teams).find((t) => t.id === tid)?.name);
    out.bets.push({ id: nid(), ot_id: o.id, match_id: m.id, placed_at: iso(now - 3 * 36e5), sport: l.sport_id, league: l.name, event: names.join(" – "), market: o.market, selection: o.selection, line: o.line, label: o.label, price: o.price, stake: Math.max(5, Math.round(o.stake_amount)), bookmaker: o.bookmaker, p_final: o.p_final, ev: o.ev, status: "pendiente", is_demo: true });
    o.status = "registrada";
  }
  for (const o of out.ots) { o.explanation = esNum(o.explanation); o.risks = o.risks.map(esNum); if (o.postmortem) o.postmortem.text = esNum(o.postmortem.text); }
  for (const f of out.ot_factors) if (f.detail) f.detail = esNum(f.detail);
  return out;
}
