// EdgeLab · utilidades compartidas de las Edge Functions
import { createClient } from "npm:@supabase/supabase-js@2";

export const env = (k: string) => Deno.env.get(k) ?? "";
export const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false, autoRefreshToken: false } });
export const UA = "EdgeLabBot/1.0 (uso personal; respeta robots.txt)";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const chunk = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
export const hoursTo = (iso: string) => (new Date(iso).getTime() - Date.now()) / 36e5;
export const round = (x: number, d = 4) => Math.round(x * 10 ** d) / 10 ** d;

/** Lanza si PostgREST devuelve error. */
export async function q<T = any>(p: PromiseLike<{ data: any; error: any }>): Promise<T> {
  const { data, error } = await p; if (error) throw new Error(error.message ?? JSON.stringify(error)); return data as T;
}
/** Lee todas las filas paginando de 1000 en 1000. */
export async function all<T = any>(build: () => any): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) { const rows = await q<T[]>(build().range(from, from + 999)); out.push(...rows); if (rows.length < 1000) break; }
  return out;
}

// ───────────── HTTP educado: timeout, pausa por host y robots.txt ─────────────
const lastHit = new Map<string, number>();
export async function http(url: string, init: RequestInit = {}, ms = 15000, gap = 500): Promise<Response> {
  const host = new URL(url).host, wait = (lastHit.get(host) ?? 0) + gap - Date.now();
  lastHit.set(host, Date.now() + Math.max(0, wait)); if (wait > 0) await sleep(wait);
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...init, signal: ctl.signal, headers: { "User-Agent": UA, ...(init.headers ?? {}) } }); }
  finally { clearTimeout(t); }
}
export async function getText(url: string, init: RequestInit = {}, ms = 15000) {
  const r = await http(url, init, ms); if (!r.ok) throw new Error(`HTTP ${r.status} en ${new URL(url).host}`); return await r.text();
}
export async function getJson<T = any>(url: string, init: RequestInit = {}, ms = 15000): Promise<T> {
  const r = await http(url, init, ms); if (!r.ok) throw new Error(`HTTP ${r.status} en ${new URL(url).host}: ${(await r.text()).slice(0, 200)}`); return await r.json();
}
/** Comprueba robots.txt (grupo User-agent: *), con caché de 24 h en base de datos. */
export async function robotsAllowed(url: string): Promise<boolean> {
  const u = new URL(url); let body: string | null = null;
  const c = await q<any[]>(db.from("robots_cache").select("*").eq("host", u.host));
  if (c[0] && Date.now() - new Date(c[0].fetched_at).getTime() < 864e5) body = c[0].body;
  else {
    try { const r = await http(`${u.origin}/robots.txt`, {}, 8000); body = r.ok ? await r.text() : ""; } catch { body = ""; }
    await db.from("robots_cache").upsert({ host: u.host, body: body!.slice(0, 20000), fetched_at: new Date().toISOString() });
  }
  let on = false, best = "", allow = true; const path = u.pathname + u.search;
  for (const raw of (body ?? "").split(/\r?\n/)) {
    const line = raw.split("#")[0].trim(), i = line.indexOf(":"); if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
    if (k === "user-agent") on = v === "*";
    else if (on && (k === "disallow" || k === "allow") && v && path.startsWith(v.replace(/\*.*$/, "")) && v.length > best.length) { best = v; allow = k === "allow"; }
  }
  return allow;
}

// ───────────── nombres de equipo ─────────────
export const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const STOP = new Set("fc cf ac afc as ss ssc sc rc rcd cd ud sd us club de del la el 1 fsv vfb vfl tsg sv bsc ogc losc stade calcio futbol football 04 05 1899 1846".split(" "));
export const tokens = (s: string) => { const t = norm(s).split(" ").filter((x) => x && !STOP.has(x)); return t.length ? t : norm(s).split(" "); };
export function similarity(a: string, b: string) {
  const A = tokens(a), B = tokens(b), used = new Set<number>(); let m = 0;
  for (const x of A) {
    const j = B.findIndex((y, i) => !used.has(i) && (x === y || (Math.min(x.length, y.length) >= 3 && (x.startsWith(y) || y.startsWith(x)))));
    if (j >= 0) { used.add(j); m++; }
  }
  return (2 * m) / (A.length + B.length);
}
/** Nombres "feos" de football-data.co.uk → nombre canónico legible. */
export const UK_NAMES: Record<string, string> = {
  "Ath Madrid": "Atletico Madrid", "Ath Bilbao": "Athletic Bilbao", "Sociedad": "Real Sociedad", "Betis": "Real Betis", "Celta": "Celta Vigo",
  "Vallecano": "Rayo Vallecano", "Espanol": "Espanyol", "Alaves": "Alaves", "Oviedo": "Real Oviedo", "Valladolid": "Real Valladolid",
  "Man United": "Manchester United", "Man City": "Manchester City", "Nott'm Forest": "Nottingham Forest", "Wolves": "Wolverhampton Wanderers",
  "Newcastle": "Newcastle United", "West Ham": "West Ham United", "Tottenham": "Tottenham Hotspur", "Brighton": "Brighton and Hove Albion", "Leeds": "Leeds United",
  "Inter": "Inter Milan", "Milan": "AC Milan", "Roma": "AS Roma", "Verona": "Hellas Verona",
  "M'gladbach": "Borussia Monchengladbach", "Ein Frankfurt": "Eintracht Frankfurt", "Leverkusen": "Bayer Leverkusen", "Dortmund": "Borussia Dortmund",
  "FC Koln": "FC Koln", "Mainz": "Mainz 05", "Hamburg": "Hamburger SV", "Stuttgart": "VfB Stuttgart", "Wolfsburg": "VfL Wolfsburg", "Bochum": "VfL Bochum",
  "Paris SG": "Paris Saint Germain", "St Etienne": "Saint Etienne", "Lyon": "Lyon", "Marseille": "Marseille",
};
const EXTRA_ALIASES: Record<string, string[]> = {
  "Paris Saint Germain": ["PSG", "Paris SG"], "Atletico Madrid": ["Atleti", "Atlético"], "Barcelona": ["Barça", "Barca"], "Saint Etienne": ["St Etienne", "ASSE"],
  "Wolverhampton Wanderers": ["Wolves"], "Borussia Monchengladbach": ["Gladbach", "M'gladbach"], "Bayern Munich": ["Bayern München", "Bayern"], "Espanyol": ["Espanol"],
  "FC Koln": ["Cologne", "Köln"], "Inter Milan": ["Internazionale"], "Tottenham Hotspur": ["Spurs"], "Manchester United": ["Man Utd"],
};

export type TeamRow = { id: number; sport_id: string; name: string; aliases: string[]; elo: number; att: number; def: number; matches_played: number; form: number[]; last_match_at: string | null; lat: number | null; lon: number | null; city: string | null; geo_tried: boolean };
export class TeamIndex {
  byKey = new Map<string, TeamRow>(); teams: TeamRow[] = [];
  constructor(public sport: string) {}
  async load() { this.teams = await all<TeamRow>(() => db.from("teams").select("*").eq("sport_id", this.sport).order("id")); for (const t of this.teams) this.index(t); return this; }
  index(t: TeamRow) { this.byKey.set(norm(t.name), t); for (const a of t.aliases ?? []) this.byKey.set(norm(a), t); }
  /** Busca por nombre exacto/alias y, si no (salvo `fuzzy = false`), por similitud. Crea el equipo si no existe. */
  async resolve(names: string[], create = true, fuzzy = true): Promise<TeamRow | null> {
    names = names.filter(Boolean); if (!names.length) return null;
    for (const n of names) { const t = this.byKey.get(norm(UK_NAMES[n] ?? n)) ?? this.byKey.get(norm(n)); if (t) return t; }
    let best: TeamRow | null = null, bs = 0, second = 0;
    if (fuzzy && this.sport !== "tennis") for (const t of this.teams) {
      const s = Math.max(...names.flatMap((n) => [t.name, ...(t.aliases ?? [])].map((c) => similarity(n, c))));
      if (s > bs) { second = bs; bs = s; best = t; } else if (s > second) second = s;
    }
    if (best && bs >= 0.6 && bs - second >= 0.05) {
      best.aliases = [...new Set([...(best.aliases ?? []), ...names])];
      await db.from("teams").update({ aliases: best.aliases }).eq("id", best.id); this.index(best); return best;
    }
    if (!create) return null;
    const name = UK_NAMES[names[0]] ?? names[0];
    const aliases = [...new Set([...names.filter((n) => n !== name), ...(EXTRA_ALIASES[name] ?? [])])];
    const row = (await q<TeamRow[]>(db.from("teams").upsert({ sport_id: this.sport, name, aliases }, { onConflict: "sport_id,name" }).select()))[0];
    this.teams.push(row); this.index(row); return row;
  }
}

/** Alta/actualización idempotente de un partido (clave: local, visitante y fecha). */
export async function upsertMatch(m: { sport_id: string; league_id: number; home: TeamRow; away: TeamRow; kickoff: string; status?: string; home_score?: number | null; away_score?: number | null; stage?: string | null; round?: string | null; referee?: string | null; ext?: Record<string, unknown> }) {
  const date = m.kickoff.slice(0, 10);
  // el mismo partido puede venir de dos fuentes con ±1 día por la zona horaria
  const near = [-1, 0, 1].map((d) => new Date(new Date(date).getTime() + d * 864e5).toISOString().slice(0, 10));
  const ex = (await q<any[]>(db.from("matches").select("id,ext_ids,status,kickoff").eq("home_team_id", m.home.id).eq("away_team_id", m.away.id).in("match_date", near).eq("is_demo", false)))[0];
  const patch: Record<string, unknown> = { kickoff: m.kickoff, match_date: date };
  if (m.status) patch.status = m.status;
  if (m.home_score != null) { patch.home_score = m.home_score; patch.away_score = m.away_score; }
  for (const k of ["stage", "round", "referee"] as const) if (m[k]) patch[k] = m[k];
  if (ex) {
    if (ex.status === "finished" && m.status !== "finished") { delete patch.status; delete patch.kickoff; delete patch.match_date; }
    if (m.ext) patch.ext_ids = { ...ex.ext_ids, ...m.ext };
    await q(db.from("matches").update(patch).eq("id", ex.id)); return ex.id as number;
  }
  const row = await q<any[]>(db.from("matches").insert({ sport_id: m.sport_id, league_id: m.league_id, home_team_id: m.home.id, away_team_id: m.away.id, ext_ids: m.ext ?? {}, ...patch }).select("id"));
  return row[0].id as number;
}

export async function getSettings() { return (await q<any[]>(db.from("settings").select("*").eq("id", 1)))[0]; }
export async function setIntegration(key: string, value: unknown) {
  const s = await getSettings(); await db.from("settings").update({ integrations: { ...s.integrations, [key]: value } }).eq("id", 1);
}
export async function touchSource(match: { url?: string; id?: number }, ok: boolean, info: string, items = 0) {
  const patch = { last_fetched_at: new Date().toISOString(), last_status: ok ? "ok" : "error", last_error: ok ? (info || null) : info.slice(0, 300), items_count: items };
  const b = db.from("sources").update(patch); await (match.id ? b.eq("id", match.id) : b.eq("url", match.url!));
}
export const haversine = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
  const R = 6371, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(x)));
};
/** Hora de Reino Unido (con horario de verano) → ISO UTC. */
export function ukToUtc(d: number, mo: number, y: number, hh = 15, mm = 0) {
  const lastSun = (month: number) => { const x = new Date(Date.UTC(y, month + 1, 0)); return x.getUTCDate() - x.getUTCDay(); };
  const t = Date.UTC(y, mo - 1, d, hh, mm), bst = t >= Date.UTC(y, 2, lastSun(2), 1) && t < Date.UTC(y, 9, lastSun(9), 1);
  return new Date(t - (bst ? 36e5 : 0)).toISOString();
}
export function parseCsv(text: string): Record<string, string>[] {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim()); if (!lines.length) return [];
  const head = lines[0].split(",").map((h) => h.trim());
  return lines.slice(1).map((l) => { const c = l.split(","), o: Record<string, string> = {}; head.forEach((h, i) => (o[h] = (c[i] ?? "").trim())); return o; });
}
