// EdgeLab · noticias (RSS, Google News), grupos (Reddit, Telegram) y extracción de señales
import { chunk, db, env, getJson, getSettings, getText, norm, q, robotsAllowed, touchSource } from "./lib.ts";
import { aiEnabled, askJson, SIGNALS_SCHEMA, SIGNALS_SYSTEM } from "./ai.ts";

type Item = { title: string; url: string; summary: string; date: string | null; source?: string };
const decode = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/<[^>]+>/g, " ")
  .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/\s+/g, " ").trim();
const iso = (s: string) => { const d = new Date(s); return isNaN(d.getTime()) ? null : d.toISOString(); };

export function parseFeed(xml: string): Item[] {
  const out: Item[] = [];
  for (const b of xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/g) ?? []) {
    const tag = (t: string) => b.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`))?.[1] ?? "";
    const link = decode(tag("link")) || b.match(/<link[^>]*href="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&") || decode(tag("guid"));
    const title = decode(tag("title")); if (!title || !/^https?:/.test(link)) continue;
    out.push({ title: title.slice(0, 300), url: link, summary: decode(tag("description") || tag("summary") || tag("content")).slice(0, 600), date: iso(decode(tag("pubDate") || tag("published") || tag("updated") || tag("dc:date"))), source: decode(tag("source")) || undefined });
  }
  return out;
}
export function parseTelegram(html: string, channel: string): Item[] {
  const out: Item[] = [];
  for (const b of html.split('class="tgme_widget_message_wrap').slice(1)) {
    const text = decode(b.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "");
    const url = b.match(/class="tgme_widget_message_date" href="([^"]+)"/)?.[1], date = b.match(/<time[^>]*datetime="([^"]+)"/)?.[1];
    if (text.length > 20 && url) out.push({ title: text.slice(0, 200), url, summary: text.slice(0, 600), date: date ? iso(date) : null, source: `Telegram @${channel}` });
  }
  return out;
}
function parseHeadlines(html: string, base: string): Item[] {
  const out: Item[] = [], seen = new Set<string>();
  for (const m of html.matchAll(/<a\s[^>]*href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const title = decode(m[2]); if (title.length < 35 || title.length > 180) continue;
    let url: string; try { url = new URL(m[1], base).href; } catch { continue; }
    if (!seen.has(url)) { seen.add(url); out.push({ title, url, summary: "", date: null }); }
  }
  return out.slice(0, 60);
}

let redditToken: string | null = null;
async function fetchReddit(url: string): Promise<Item[]> {
  const sub = url.match(/\/r\/([^/?#]+)/)?.[1]; if (!sub) throw new Error("URL de subreddit no válida");
  const id = env("REDDIT_CLIENT_ID"), secret = env("REDDIT_CLIENT_SECRET");
  if (id && secret) {   // API oficial (OAuth de aplicación)
    if (!redditToken) redditToken = (await getJson<any>("https://www.reddit.com/api/v1/access_token", { method: "POST", headers: { Authorization: "Basic " + btoa(`${id}:${secret}`), "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" })).access_token;
    const data = await getJson<any>(`https://oauth.reddit.com/r/${sub}/new?limit=60`, { headers: { Authorization: `Bearer ${redditToken}` } });
    return (data.data?.children ?? []).map((c: any) => ({ title: String(c.data.title).slice(0, 300), url: `https://www.reddit.com${c.data.permalink}`, summary: `${String(c.data.selftext ?? "").slice(0, 500)} [${c.data.score} votos, ${c.data.num_comments} comentarios]`, date: new Date(c.data.created_utc * 1000).toISOString(), source: `r/${sub}` }));
  }
  const feed = `https://www.reddit.com/r/${sub}/new/.rss?limit=50`;
  if (!(await robotsAllowed(feed))) throw new Error("robots.txt no permite leer este feed sin API; añade REDDIT_CLIENT_ID/SECRET");
  return parseFeed(await getText(feed)).map((i) => ({ ...i, source: `r/${sub}` }));
}

async function fetchSource(s: any): Promise<Item[]> {
  if (s.kind === "rss") return parseFeed(await getText(s.url));
  if (s.kind === "reddit") return fetchReddit(s.url);
  if (!(await robotsAllowed(s.url))) throw new Error("Bloqueado por robots.txt: no se rastrea");
  if (s.kind === "telegram") { const ch = s.url.match(/t\.me\/(?:s\/)?([A-Za-z0-9_]+)/)?.[1]; if (!ch) throw new Error("Canal no válido"); return parseTelegram(await getText(`https://t.me/s/${ch}`), ch); }
  const html = await getText(s.url), feed = html.match(/<link[^>]+type="application\/(?:rss|atom)\+xml"[^>]*href="([^"]+)"/)?.[1];
  if (feed) { const f = new URL(feed.replace(/&amp;/g, "&"), s.url).href; if (await robotsAllowed(f)) return parseFeed(await getText(f)); }
  return parseHeadlines(html, s.url);
}

const RULES: [RegExp, string, number][] = [
  [/\b(lesion|lesionado|baja|bajas|rotura|esguince|se pierde|descartado|injur|ruled out|sidelined|out for|miss(es)? )/, "lesion", -0.4],
  [/\b(sancion|sancionado|suspendido|expulsad|roja directa|suspended|suspension|ban(ned)?)\b/, "sancion", -0.35],
  [/\b(vuelve|regresa|recuperado|alta medica|reaparece|returns?|back in training|fit again|available again)\b/, "regreso", 0.25],
  [/\b(rotacion|rotaciones|descanso para|reservara|suplentes|rotat|rested)/, "rotacion", -0.2],
  [/\b(destituid|cesado|nuevo entrenador|dimite|sacked|new manager|new head coach|resigns)\b/, "entrenador", -0.1],
  [/\b(alineacion|once probable|convocatoria|lineup|line-up|starting xi|team news)\b/, "alineacion", 0],
];

/** Recoge noticias y grupos de los equipos con partido en las próximas 72 h y extrae señales. */
export async function collectNews() {
  const settings = await getSettings(), stats = { sources: 0, articles: 0, signals: 0, gnews: 0, errors: [] as string[] };
  const matches = await q<any[]>(db.from("matches").select("id,league_id,home_team_id,away_team_id,kickoff").eq("status", "scheduled").eq("is_demo", false).gte("kickoff", new Date().toISOString()).lte("kickoff", new Date(Date.now() + 72 * 36e5).toISOString()));
  if (!matches.length) return { ...stats, note: "sin partidos en 72 h" };
  const teamIds = [...new Set(matches.flatMap((m) => [m.home_team_id, m.away_team_id]))];
  const teams = (await Promise.all(chunk(teamIds, 150).map((c) => q<any[]>(db.from("teams").select("id,name,aliases,news_fetched_at,sport_id").in("id", c))))).flat();
  const leagues = await q<any[]>(db.from("leagues").select("id,lang,name"));
  const needles = teams.map((t) => ({ t, keys: [...new Set([t.name, ...(t.aliases ?? [])].map(norm).filter((k: string) => k.length >= 4))] }));
  const matchOf = (teamId: number) => matches.filter((m) => m.home_team_id === teamId || m.away_team_id === teamId).map((m) => m.id);
  const tag = (i: Item, forced?: number) => {
    const text = ` ${norm(`${i.title} ${i.summary}`)} `, ids = new Set<number>(forced ? [forced] : []);
    for (const n of needles) if (n.keys.some((k) => text.includes(` ${k} `))) ids.add(n.t.id);
    return [...ids];
  };
  const rows: any[] = [], cutoff = Date.now() - 5 * 864e5;
  const add = (items: Item[], s: any, kind: string, forced?: number) => {
    for (const i of items) {
      if (i.date && new Date(i.date).getTime() < cutoff) continue;
      const ids = tag(i, forced); if (!ids.length) continue;
      rows.push({ source_id: s.id, kind, url: i.url.slice(0, 600), title: i.title, summary: i.summary || null, published_at: i.date, team_ids: ids, match_ids: [...new Set(ids.flatMap(matchOf))] });
    }
  };
  const sources = await q<any[]>(db.from("sources").select("*").eq("enabled", true).in("kind", ["rss", "reddit", "telegram", "web"]));
  await Promise.all(sources.map(async (s) => {
    try { const items = await fetchSource(s); add(items, s, s.kind === "rss" || s.kind === "web" ? "news" : "social"); stats.sources++; await touchSource({ id: s.id }, true, "", items.length); }
    catch (e) { stats.errors.push(`${s.name}: ${(e as Error).message}`); await touchSource({ id: s.id }, false, (e as Error).message); }
  }));
  // Google News por equipo/jugador (los que juegan antes y llevan más tiempo sin consultar)
  const gn = (await q<any[]>(db.from("sources").select("*").eq("kind", "gnews").eq("enabled", true)))[0];
  if (gn) {
    const soon = new Set(matches.filter((m) => new Date(m.kickoff).getTime() < Date.now() + 48 * 36e5).flatMap((m) => [m.home_team_id, m.away_team_id]));
    const queue = teams.filter((t) => soon.has(t.id)).sort((a, b) => (a.news_fetched_at ?? "").localeCompare(b.news_fetched_at ?? "")).slice(0, 10); let n = 0;
    for (const t of queue) {
      const lang = leagues.find((l) => matches.some((m) => m.league_id === l.id && (m.home_team_id === t.id || m.away_team_id === t.id)))?.lang ?? "es";
      const terms = t.sport_id === "tennis" ? (lang === "es" ? "(lesión OR retirada OR molestias)" : "(injury OR withdraws OR fitness)") : lang === "es" ? "(lesión OR baja OR alineación OR sancionado OR convocatoria)" : '(injury OR lineup OR suspended OR "team news")';
      const loc = lang === "es" ? "hl=es&gl=ES&ceid=ES:es" : "hl=en-GB&gl=GB&ceid=GB:en";
      try { const items = parseFeed(await getText(`${gn.url}?q=${encodeURIComponent(`"${t.name}" ${terms} when:3d`)}&${loc}`)).slice(0, 12); add(items, gn, "news", t.id); n += items.length; stats.gnews++; }
      catch (e) { stats.errors.push(`Google News ${t.name}: ${(e as Error).message}`); }
      await db.from("teams").update({ news_fetched_at: new Date().toISOString() }).eq("id", t.id);
    }
    await touchSource({ id: gn.id }, stats.gnews > 0 || !queue.length, "", n);
  }
  const uniq = [...new Map(rows.map((r) => [r.url, r])).values()];
  for (const c of chunk(uniq, 200)) stats.articles += (await q<any[]>(db.from("articles").upsert(c, { onConflict: "url", ignoreDuplicates: true }).select("id"))).length;

  // ── señales ──
  const pending = await q<any[]>(db.from("articles").select("*, sources(name,kind,weight)").eq("processed", false).eq("is_demo", false).order("published_at", { ascending: false }).limit(60));
  const name = (id: number) => teams.find((t) => t.id === id)?.name ?? "", sig: any[] = [];
  const base = (a: any, teamId: number) => ({ article_id: a.id, team_id: teamId, source_kind: a.sources?.kind ?? a.kind, source_name: a.sources?.name ?? null, url: a.url, published_at: a.published_at ?? a.fetched_at });
  const useAi = aiEnabled() && settings.ai?.enabled !== false; let aiOk = false;
  if (useAi && pending.length) try {
    for (const c of chunk(pending, 30)) {
      const input = c.map((a, i) => ({ i, tipo: a.kind === "social" ? "grupo/foro" : "noticia", fuente: a.sources?.name, titulo: a.title, resumen: a.summary, equipos: a.team_ids.map(name).filter(Boolean) }));
      const { data, model } = await askJson<{ signals: any[] }>(settings.ai?.volume_model ?? "claude-sonnet-5-5", SIGNALS_SYSTEM, JSON.stringify(input), SIGNALS_SCHEMA, "low");
      for (const s of data.signals) {
        const a = c[s.i]; if (!a) continue;
        const tid = a.team_ids.find((id: number) => norm(name(id)) === norm(s.team)) ?? a.team_ids.find((id: number) => norm(s.team).includes(norm(name(id))) || norm(name(id)).includes(norm(s.team))); if (!tid) continue;
        const w = Number(a.sources?.weight ?? 0.5);
        sig.push({ ...base(a, tid), type: s.type, player: s.player, summary: String(s.summary).slice(0, 400), impact: Math.max(-1, Math.min(1, s.impact)), reliability: Math.max(0, Math.min(w, s.reliability)), model });
      }
    }
    aiOk = true;
  } catch (e) { stats.errors.push((e as Error).message); sig.length = 0; }
  if (!aiOk) for (const a of pending) {   // reglas simples cuando no hay IA
    const text = norm(`${a.title} ${a.summary ?? ""}`), rule = RULES.find(([re]) => re.test(text)); if (!rule) continue;
    const w = Number(a.sources?.weight ?? 0.5);
    for (const tid of a.team_ids.slice(0, 2)) if (name(tid)) sig.push({ ...base(a, tid), type: rule[1], player: null, summary: a.title, impact: a.team_ids.length > 1 ? rule[2] / 2 : rule[2], reliability: Math.min(w, 0.5), model: "reglas" });
  }
  const withMatch = sig.flatMap((s) => { const ms = matchOf(s.team_id); return ms.length ? ms.map((id) => ({ ...s, match_id: id })) : []; });
  for (const c of chunk(withMatch, 200)) await q(db.from("signals").insert(c));
  if (pending.length) for (const c of chunk(pending.map((a) => a.id), 200)) await q(db.from("articles").update({ processed: true }).in("id", c));
  stats.signals = withMatch.length;
  return stats;
}
