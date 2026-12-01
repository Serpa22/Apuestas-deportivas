// EdgeLab · calendario, resultados y cuotas
import { all, chunk, db, env, getJson, getSettings, getText, http, parseCsv, q, setIntegration, TeamIndex, touchSource, ukToUtc, upsertMatch } from "./lib.ts";
import { seasonCodes } from "./backtest.ts";

const FD = "https://api.football-data.org/v4", ODDS = "https://api.the-odds-api.com/v4", UK = "https://www.football-data.co.uk";
const day = (offset: number) => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);
const FD_STATUS: Record<string, string> = { FINISHED: "finished", AWARDED: "finished", IN_PLAY: "live", PAUSED: "live", POSTPONED: "postponed", SUSPENDED: "postponed", CANCELLED: "cancelled" };
const num = (s?: string) => { const x = parseFloat(s ?? ""); return isFinite(x) && x > 1 ? x : null; };

type Snap = { match_id: number; bookmaker: string; market: string; selection: string; line: number | null; price: number; source: string };
/** Guarda solo las cuotas que han cambiado respecto al último snapshot (ahorra espacio y deja limpia la evolución). */
async function saveSnapshots(snaps: Snap[]) {
  if (!snaps.length) return 0;
  const ids = [...new Set(snaps.map((s) => s.match_id))], last = new Map<string, number>();
  for (const c of chunk(ids, 40)) {
    const rows = await all<any>(() => db.from("odds_snapshots").select("match_id,bookmaker,market,selection,line,price,taken_at").in("match_id", c).gte("taken_at", new Date(Date.now() - 3 * 864e5).toISOString()).order("taken_at", { ascending: true }));
    for (const r of rows) last.set(`${r.match_id}|${r.bookmaker}|${r.market}|${r.selection}|${r.line ?? ""}`, Number(r.price));
  }
  const fresh = snaps.filter((s) => last.get(`${s.match_id}|${s.bookmaker}|${s.market}|${s.selection}|${s.line ?? ""}`) !== s.price);
  for (const c of chunk(fresh, 500)) await q(db.from("odds_snapshots").insert(c));
  return fresh.length;
}

/** Calendario y resultados de fútbol: football-data.org si hay clave; si no, respaldo gratuito de football-data.co.uk. */
export async function collectFixtures() {
  const leagues = await q<any[]>(db.from("leagues").select("*").eq("sport_id", "football").eq("followed", true));
  const idx = await new TeamIndex("football").load(), key = env("FOOTBALL_DATA_API_KEY"), stats = { source: key ? "football-data.org" : "football-data.co.uk", matches: 0, snapshots: 0, errors: [] as string[] };
  if (key) {
    for (const l of leagues.filter((x) => x.fd_code)) {
      try {
        const data = await getJson<any>(`${FD}/competitions/${l.fd_code}/matches?dateFrom=${day(-4)}&dateTo=${day(8)}`, { headers: { "X-Auth-Token": key } }, 20000);
        for (const m of data.matches ?? []) {
          if (!m.homeTeam?.name || !m.awayTeam?.name) continue;
          const home = await idx.resolve([m.homeTeam.name, m.homeTeam.shortName]), away = await idx.resolve([m.awayTeam.name, m.awayTeam.shortName]);
          const sc = m.score?.regularTime ?? m.score?.fullTime ?? {}, status = FD_STATUS[m.status] ?? "scheduled";
          await upsertMatch({ sport_id: "football", league_id: l.id, home: home!, away: away!, kickoff: m.utcDate, status, home_score: status === "finished" ? sc.home : null, away_score: status === "finished" ? sc.away : null,
            stage: m.stage, round: m.matchday ? `Jornada ${m.matchday}` : null, referee: m.referees?.[0]?.name ?? null, ext: { fd: m.id } });
          stats.matches++;
        }
      } catch (e) { stats.errors.push(`${l.code}: ${(e as Error).message}`); }
    }
    await touchSource({ url: FD }, stats.matches > 0 || !stats.errors.length, stats.errors.join("; "), stats.matches);
    return stats;
  }
  // ── respaldo sin clave ──
  const byDiv = new Map(leagues.filter((l) => l.uk_code).map((l) => [l.uk_code, l])), snaps: Snap[] = [];
  try {
    for (const r of parseCsv(await getText(`${UK}/fixtures.csv`, {}, 20000))) {
      const l = byDiv.get(r.Div), [d, mo, y] = (r.Date ?? "").split("/").map(Number); if (!l || !d || !r.HomeTeam) continue;
      const [hh, mm] = (r.Time || "15:00").split(":").map(Number);
      const home = await idx.resolve([r.HomeTeam], true, false), away = await idx.resolve([r.AwayTeam], true, false);
      const id = await upsertMatch({ sport_id: "football", league_id: l.id, home: home!, away: away!, kickoff: ukToUtc(d, mo, y < 100 ? 2000 + y : y, hh, mm), status: "scheduled" });
      stats.matches++;
      const add = (bookmaker: string, market: string, sels: [string, string, number | null][]) => { const ps = sels.map(([, col]) => num(r[col])); if (ps.every(Boolean)) sels.forEach(([selection, , line], i) => snaps.push({ match_id: id, bookmaker, market, selection, line, price: ps[i]!, source: "football-data.co.uk" })); };
      const ah = parseFloat(r.AHh);
      for (const [bk, p] of [["Bet365", "B365"], ["Pinnacle", "PS"], ["Media del mercado", "Avg"], ["Máxima del mercado", "Max"]] as const) {
        add(bk, "1X2", [["H", `${p}H`, null], ["D", `${p}D`, null], ["A", `${p}A`, null]]);
        add(bk, "OU", [["O", `${p === "PS" ? "P" : p}>2.5`, 2.5], ["U", `${p === "PS" ? "P" : p}<2.5`, 2.5]]);
        if (isFinite(ah)) add(bk, "AH", [["H", `${p === "PS" ? "P" : p}AHH`, ah], ["A", `${p === "PS" ? "P" : p}AHA`, -ah]]);
      }
    }
    stats.snapshots = await saveSnapshots(snaps);
  } catch (e) { stats.errors.push(`fixtures.csv: ${(e as Error).message}`); }
  // resultados recientes desde el CSV de la temporada en curso
  const season = seasonCodes(new Date(), 1)[0].code, since = Date.now() - 12 * 864e5;
  for (const l of byDiv.values()) {
    try {
      for (const r of parseCsv(await getText(`${UK}/mmz4281/${season}/${l.uk_code}.csv`, {}, 20000))) {
        const [d, mo, y] = (r.Date ?? "").split("/").map(Number), hs = parseInt(r.FTHG), as = parseInt(r.FTAG); if (!d || isNaN(hs) || isNaN(as)) continue;
        const [hh, mm] = (r.Time || "15:00").split(":").map(Number), ko = ukToUtc(d, mo, y < 100 ? 2000 + y : y, hh, mm); if (new Date(ko).getTime() < since) continue;
        const home = await idx.resolve([r.HomeTeam], true, false), away = await idx.resolve([r.AwayTeam], true, false);
        await upsertMatch({ sport_id: "football", league_id: l.id, home: home!, away: away!, kickoff: ko, status: "finished", home_score: hs, away_score: as, referee: r.Referee || null });
      }
    } catch (e) { stats.errors.push(`${l.uk_code}: ${(e as Error).message}`); }
  }
  await touchSource({ url: UK }, stats.matches > 0 || !stats.errors.length, stats.errors.join("; "), stats.matches);
  return stats;
}

/** Cuotas de varias casas (The Odds API). También da de alta partidos de ligas sin fuente de calendario (baloncesto, tenis). */
export async function collectOdds() {
  const key = env("ODDS_API_KEY"); if (!key) { await touchSource({ url: ODDS }, false, "Falta la clave ODDS_API_KEY"); return { skipped: "sin ODDS_API_KEY" }; }
  const settings = await getSettings(), stats = { leagues: 0, events: 0, snapshots: 0, remaining: null as string | null, errors: [] as string[] };
  if (settings.integrations?.follow_tennis) {
    try {
      const sports = await getJson<any[]>(`${ODDS}/sports?apiKey=${key}`);   // gratis, no consume cuota
      const rows = sports.filter((s) => s.group === "Tennis" && s.active && !s.has_outrights).map((s) => ({ sport_id: "tennis", code: s.key, name: s.title, country: "Circuito", lang: "en", odds_key: s.key, followed: true }));
      if (rows.length) await q(db.from("leagues").upsert(rows, { onConflict: "code", ignoreDuplicates: true }));
    } catch (e) { stats.errors.push(`tenis: ${(e as Error).message}`); }
  }
  const leagues = (await q<any[]>(db.from("leagues").select("*").eq("followed", true))).filter((l) => l.odds_key);
  const soon = await q<any[]>(db.from("matches").select("league_id").eq("status", "scheduled").eq("is_demo", false).gte("kickoff", new Date().toISOString()).lte("kickoff", new Date(Date.now() + 72 * 36e5).toISOString()));
  const active = new Set(soon.map((m) => m.league_id)), hasFd = !!env("FOOTBALL_DATA_API_KEY"), idxs = new Map<string, TeamIndex>(), snaps: Snap[] = [];
  const to = new Date(Date.now() + 72 * 36e5).toISOString().slice(0, 19) + "Z";
  for (const l of leagues) {
    if (l.sport_id === "football" && hasFd && !active.has(l.id)) continue;   // sin partidos en 72 h: no gastamos créditos
    if (!idxs.has(l.sport_id)) idxs.set(l.sport_id, await new TeamIndex(l.sport_id).load());
    const idx = idxs.get(l.sport_id)!, markets = l.sport_id === "tennis" ? "h2h" : "h2h,totals,spreads";
    try {
      const r = await http(`${ODDS}/sports/${l.odds_key}/odds?apiKey=${key}&regions=eu&markets=${markets}&oddsFormat=decimal&dateFormat=iso&commenceTimeTo=${to}`, {}, 25000);
      stats.remaining = r.headers.get("x-requests-remaining") ?? stats.remaining;
      if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 150)}`);
      stats.leagues++;
      for (const ev of (await r.json()) as any[]) {
        if (!ev.home_team || !ev.away_team || new Date(ev.commence_time).getTime() < Date.now()) continue;
        const home = await idx.resolve([ev.home_team]), away = await idx.resolve([ev.away_team]);
        const id = await upsertMatch({ sport_id: l.sport_id, league_id: l.id, home: home!, away: away!, kickoff: ev.commence_time, status: "scheduled", ext: { odds: ev.id } });
        stats.events++;
        for (const b of ev.bookmakers ?? []) for (const mk of b.markets ?? []) for (const o of mk.outcomes ?? []) {
          if (!(o.price > 1)) continue;
          const side = o.name === ev.home_team ? "H" : o.name === ev.away_team ? "A" : null;
          const base = { match_id: id, bookmaker: b.title, price: o.price, source: "the-odds-api" };
          if (mk.key === "h2h") snaps.push({ ...base, market: l.sport_id === "football" ? "1X2" : "ML", selection: side ?? "D", line: null });
          else if (mk.key === "totals" && o.point != null) snaps.push({ ...base, market: "OU", selection: o.name === "Over" ? "O" : "U", line: o.point });
          else if (mk.key === "spreads" && side && o.point != null) snaps.push({ ...base, market: "AH", selection: side, line: o.point });
        }
      }
    } catch (e) { stats.errors.push(`${l.code}: ${(e as Error).message}`); }
  }
  stats.snapshots = await saveSnapshots(snaps);
  await setIntegration("odds_api", { remaining: stats.remaining, at: new Date().toISOString() });
  await touchSource({ url: ODDS }, stats.leagues > 0 || !stats.errors.length, stats.errors.join("; ") || (stats.remaining ? `Créditos restantes este mes: ${stats.remaining}` : ""), stats.events);
  return stats;
}

/** Resultados de baloncesto y tenis (The Odds API · scores). */
export async function collectScores() {
  const key = env("ODDS_API_KEY"); if (!key) return { skipped: "sin ODDS_API_KEY" };
  const pend = await q<any[]>(db.from("matches").select("id,league_id,ext_ids").neq("sport_id", "football").in("status", ["scheduled", "live"]).eq("is_demo", false).lt("kickoff", new Date(Date.now() - 2 * 36e5).toISOString()).gte("kickoff", new Date(Date.now() - 3 * 864e5).toISOString()));
  if (!pend.length) return { pending: 0 };
  const leagues = await q<any[]>(db.from("leagues").select("id,odds_key").in("id", [...new Set(pend.map((m) => m.league_id))])); let done = 0;
  for (const l of leagues) {
    const scores = await getJson<any[]>(`${ODDS}/sports/${l.odds_key}/scores?apiKey=${key}&daysFrom=3`).catch(() => []);
    for (const s of scores) {
      const m = pend.find((x) => x.ext_ids?.odds === s.id); if (!m || !s.completed || !s.scores) continue;
      const pts = (n: string) => parseInt(s.scores.find((x: any) => x.name === n)?.score ?? "");
      const hs = pts(s.home_team), as = pts(s.away_team); if (isNaN(hs) || isNaN(as)) continue;
      await q(db.from("matches").update({ status: "finished", home_score: hs, away_score: as }).eq("id", m.id)); done++;
    }
  }
  return { pending: pend.length, finished: done };
}
