# EdgeLab

App personal que analiza partidos, cuotas, noticias y grupos para detectar apuestas con valor esperado positivo («OT») y lleva el historial de apuestas y la banca. **No apuesta sola**: analiza, explica y registra.

## Piezas

| Pieza | Dónde | Qué hace |
|---|---|---|
| Frontend | `index.html` (+ `vendor/` con ECharts y supabase-js en versión fija) | HTML + CSS + JS sin build. Dashboard, partidos, OT, detalle, historial, modelo, fuentes y ajustes. |
| Base de datos | `supabase/migrations/` | Esquema, índices, RLS, triggers de banca, usuario único y tareas `pg_cron`. |
| Edge Function | `supabase/functions/edgelab/` | Una función con enrutado por tarea: `collect`, `news`, `analyze`, `settle`, `backtest`, `seed_demo`, `clear_demo`. |

Proyecto Supabase: `mkjthfjzaojmloboyehx` (eu-west-3).

## Cómo se calcula el %

1. **Modelo cuantitativo** (`model.ts`): Elo + fuerzas de ataque/defensa por equipo, ventaja de campo, forma y descanso → goles esperados → matriz de marcadores Poisson con corrección Dixon-Coles → 1X2, doble oportunidad, más/menos, ambos marcan y hándicap asiático.
2. **Ajuste hacia el mercado**: mezcla con el consenso de las casas sin margen (por defecto 50 %).
3. **Capa IA** (`ai.ts`, `analyze.ts`): Claude propone ajustes con motivo y fuente, recortados a ±8 puntos por factor y ±15 en total. Sin clave de Anthropic se usan reglas simples sobre las señales.
4. **Decisión**: EV = p × cuota − 1 frente a la mejor cuota; OT solo si EV ≥ umbral, confianza suficiente y cuota en rango. Stake = ¼ de Kelly con tope de % de banca. Las probabilidades se limitan siempre a 1–99 %.

`backtest.ts` descarga cinco temporadas de football-data.co.uk, ajusta parámetros con la segunda y evalúa fuera de muestra las tres últimas (Brier, log-loss, calibración y ROI simulado a cuota máxima). Si el modelo no supera las comprobaciones, la app lo avisa en todas las pantallas.

## Tareas programadas

| Tarea | Frecuencia |
|---|---|
| `collect` (calendario y cuotas) | cada 6 h |
| `news` (RSS, Google News, Reddit, Telegram → señales) | cada 30 min |
| `analyze` (preliminar a 72 h, completo a 24 h, final a 2 h) | cada 15 min |
| `settle` (resultados, liquidación, Elo, calibración, post-mortem) | cada 30 min |
| `backtest` | semanal |

## Secrets (Supabase → Edge Functions → Secrets)

| Nombre | Para qué | Obligatoria |
|---|---|---|
| `FOOTBALL_DATA_API_KEY` | Calendario, resultados, árbitros (football-data.org, gratis) | No: sin ella se usa football-data.co.uk |
| `ODDS_API_KEY` | Cuotas de varias casas; resultados de baloncesto y tenis (the-odds-api.com) | Para cuotas multi-casa, baloncesto y tenis |
| `ANTHROPIC_API_KEY` | Capa IA | No: sin ella, reglas simples |
| `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` | API oficial de Reddit | No |

Ninguna clave va en el frontend: `index.html` solo lleva la URL del proyecto y la clave pública (publishable).

## Desarrollo

- Abrir `index.html` con cualquier servidor estático.
- Comprobar tipos de la función: `deno check supabase/functions/edgelab/index.ts`.
- El scraping solo se hace sobre fuentes que lo permiten en `robots.txt`, con pausas por host.
