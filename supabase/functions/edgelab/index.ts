// EdgeLab · Edge Function única con enrutado por tarea. La invocan pg_cron (cabecera x-cron-secret) y el frontend (JWT del usuario).
import { all, chunk, db, env, q, setIntegration } from "./lib.ts";
import { collectFixtures, collectOdds } from "./collect.ts";
import { collectNews } from "./news.ts";
import { analyze } from "./analyze.ts";
import { settle } from "./settle.ts";
import { runBacktest } from "./backtest.ts";
import { buildDemo, DEMO_ID } from "./demo.ts";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function seedDemo() {
  await clearDemo();
  const leagues = await q<any[]>(db.from("leagues").select("id,code,name,sport_id").order("id"));
  const since = new Date(Date.now() - 200 * 864e5).toISOString().slice(0, 10);
  const ms = await all<any>(() => db.from("matches").select("league_id,home_team_id,away_team_id,match_date").eq("is_demo", false).gte("match_date", since));
  const ids = new Map<number, Set<number>>(); for (const m of ms) (ids.get(m.league_id) ?? ids.set(m.league_id, new Set()).get(m.league_id)!).add(m.home_team_id);
  const names = new Map((await all<any>(() => db.from("teams").select("id,name"))).map((t) => [t.id, t.name]));
  const byLeague: Record<number, { id: number; name: string }[]> = {}; for (const [l, s] of ids) byLeague[l] = [...s].sort((a, b) => a - b).map((id) => ({ id, name: names.get(id)! }));
  if (!Object.keys(byLeague).length) throw new Error("Aún no hay equipos: ejecuta primero el backtest (siembra equipos e histórico).");
  const s = (await q<any[]>(db.from("settings").select("initial_bankroll").eq("id", 1)))[0];
  const d = buildDemo(leagues, byLeague, Date.now(), new Set(ms.map((m) => `${m.home_team_id}|${m.away_team_id}|${m.match_date}`)), Number(s.initial_bankroll));
  const counts: Record<string, number> = {};
  for (const t of ["teams", "matches", "odds_snapshots", "articles", "signals", "predictions", "ots", "ot_factors", "bets", "model_metrics"] as const) {
    for (const c of chunk(d[t], 500)) await q(db.from(t).insert(c)); counts[t] = d[t].length;
  }
  await setIntegration("demo", true);
  return counts;
}
async function clearDemo() {
  for (const t of ["bets", "bankroll_events", "ots", "predictions", "signals", "articles", "model_metrics", "matches"]) await q(db.from(t).delete().eq("is_demo", true));
  await q(db.from("teams").delete().gte("id", DEMO_ID));
  await setIntegration("demo", false);
  return { cleared: true };
}

const TASKS: Record<string, (body: any) => Promise<unknown>> = {
  collect: async () => ({ fixtures: await collectFixtures(), odds: await collectOdds() }),
  news: () => collectNews(),
  analyze: (b) => analyze({ match_id: b.match_id }),
  settle: () => settle(),
  backtest: (b) => runBacktest(b.opts ?? {}),
  seed_demo: seedDemo,
  clear_demo: clearDemo,
  // huella de los fuentes desplegados, para comprobar que coinciden byte a byte con el repositorio
  hash: async () => {
    const out: Record<string, string> = {};
    for (const f of ["index", "lib", "model", "bt", "backtest", "collect", "news", "ai", "analyze", "settle", "demo", "labels"]) {
      try { const d = await crypto.subtle.digest("SHA-256", await Deno.readFile(new URL(`./${f}.ts`, import.meta.url))); out[f] = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16); } catch (e) { out[f] = `error: ${(e as Error).message}`.slice(0, 80); }
    }
    return out;
  },
  status: async () => ({ keys: { anthropic: !!env("ANTHROPIC_API_KEY"), odds_api: !!env("ODDS_API_KEY"), football_data: !!env("FOOTBALL_DATA_API_KEY"), reddit: !!env("REDDIT_CLIENT_ID") && !!env("REDDIT_CLIENT_SECRET") } }),
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: any = {}; try { body = await req.json(); } catch { /* cuerpo vacío */ }
  const task = String(body.task ?? "");
  try {
    // ── alta del único usuario (solo mientras no exista ninguno) ──
    if (task === "setup_status") return json({ has_user: (await q<number>(db.rpc("user_count"))) > 0 });
    if (task === "setup") {
      if ((await q<number>(db.rpc("user_count"))) > 0) return json({ error: "Ya existe un usuario. EdgeLab es de un solo usuario." }, 403);
      if (!/^\S+@\S+\.\S+$/.test(body.email ?? "") || String(body.password ?? "").length < 8) return json({ error: "Email no válido o contraseña de menos de 8 caracteres." }, 400);
      const { error } = await db.auth.admin.createUser({ email: body.email, password: body.password, email_confirm: true });
      return error ? json({ error: error.message }, 400) : json({ ok: true });
    }
    // ── autorización: cron (secreto) o usuario con sesión ──
    const secret = req.headers.get("x-cron-secret"), token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const cron = !!secret && (await q<boolean>(db.rpc("check_cron_secret", { s: secret })));
    if (!cron) { const { data, error } = await db.auth.getUser(token); if (error || !data?.user) return json({ error: "No autorizado" }, 401); }
    const fn = TASKS[task]; if (!fn) return json({ error: `Tarea desconocida: ${task}` }, 400);
    const run = task === "status" || task === "hash" ? null : (await q<any[]>(db.from("job_runs").insert({ task }).select("id")))[0];
    try {
      const stats = await fn(body);
      if (run) await db.from("job_runs").update({ finished_at: new Date().toISOString(), ok: true, stats }).eq("id", run.id);
      return json({ ok: true, task, stats });
    } catch (e) {
      if (run) await db.from("job_runs").update({ finished_at: new Date().toISOString(), ok: false, error: String((e as Error).stack ?? e).slice(0, 2000) }).eq("id", run.id);
      return json({ ok: false, task, error: (e as Error).message }, 500);
    }
  } catch (e) { return json({ ok: false, error: (e as Error).message }, 500); }
});
