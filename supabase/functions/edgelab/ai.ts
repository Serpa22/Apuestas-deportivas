// EdgeLab · capa IA (API de Anthropic). La clave vive solo en los secrets de Supabase.
import Anthropic from "npm:@anthropic-ai/sdk";
import { env, setIntegration } from "./lib.ts";

export const aiEnabled = () => !!env("ANTHROPIC_API_KEY");

/** Pide a Claude una respuesta JSON que cumple `schema` (structured outputs). */
export async function askJson<T>(model: string, system: string, user: string, schema: Record<string, unknown>, effort: "low" | "medium" | "high" = "medium", maxTokens = 8000): Promise<{ data: T; model: string }> {
  const client = new Anthropic({ apiKey: env("ANTHROPIC_API_KEY"), maxRetries: 1, timeout: 110_000 });
  try {
    // `fallbacks: "default"`: si un clasificador de seguridad declina la petición, la API la reintenta en otro modelo.
    const res: any = await client.beta.messages.create({
      model, max_tokens: maxTokens, system,
      messages: [{ role: "user", content: user }],
      output_config: { effort, format: { type: "json_schema", schema } },
      betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
    } as any);
    if (res.stop_reason === "refusal") throw new Error("La IA declinó la petición");
    if (res.stop_reason === "max_tokens") throw new Error("Respuesta de la IA truncada");
    const text = res.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    return { data: JSON.parse(text) as T, model: res.model ?? model };
  } catch (e) {
    const msg = e instanceof Anthropic.APIError ? `${e.status ?? ""} ${e.message}` : (e as Error).message;
    await setIntegration("ai_last_error", { at: new Date().toISOString(), model, error: msg.slice(0, 300) });
    throw new Error(`IA (${model}): ${msg}`);
  }
}

const str = { type: "string" }, n = { type: "number" };
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

export const SIGNALS_SCHEMA = obj({
  signals: { type: "array", items: obj({
    i: { type: "integer", description: "índice del artículo" }, team: str,
    type: { type: "string", enum: ["lesion", "sancion", "regreso", "alineacion", "rotacion", "entrenador", "declaracion", "sentimiento", "otro"] },
    player: { type: ["string", "null"] }, impact: { ...n, description: "efecto sobre ESE equipo, de -1 (muy negativo) a 1 (muy positivo)" },
    reliability: { ...n, description: "0 rumor sin confirmar · 1 parte oficial" }, summary: str,
  }) },
});
export const SIGNALS_SYSTEM = `Eres un analista de información deportiva. Recibes titulares y resúmenes de noticias y de mensajes de foros/grupos sobre partidos próximos.
Extrae solo señales con posible efecto en el resultado: lesiones y bajas, sanciones, regresos, alineaciones probables, rotaciones, cambios de entrenador, declaraciones relevantes y sentimiento de la afición.
Reglas: una señal por hecho y equipo; no inventes nada que no esté en el texto; los rumores y los mensajes de foros o grupos llevan fiabilidad baja (≤0.35); un parte médico o comunicado oficial, alta (≥0.85).
El impacto se mide sobre el equipo nombrado: la baja de un titular clave ronda -0.5, la de un suplente -0.1. Si un texto no aporta nada, no devuelvas señal para él. Resúmenes en español, una frase.`;

export const ANALYSIS_SCHEMA = obj({
  factors: { type: "array", items: obj({
    name: { ...str, description: "título corto del factor" },
    favors: { type: "string", enum: ["home", "away", "over", "under"] },
    points: { ...n, description: "puntos porcentuales de ajuste, entre 0 y 8" },
    reason: str, source_url: { type: ["string", "null"] }, source_name: { type: ["string", "null"] },
  }) },
  picks: { type: "array", items: obj({ key: str, explanation: { ...str, description: "por qué tiene valor, 3-5 frases claras" }, risks: { type: "array", items: str } }) },
  confidence_adjust: { type: "integer", enum: [-1, 0, 1] },
  summary: str,
});
export const ANALYSIS_SYSTEM = `Eres analista cuantitativo de apuestas deportivas. Un modelo estadístico (Elo + Poisson Dixon-Coles) ya ha calculado probabilidades base; tu trabajo es leer el contexto que el modelo no ve (noticias, señales de grupos, descanso, viajes, meteorología, motivación, árbitro) y proponer ajustes ACOTADOS.

Cómo ajustar:
- Cada factor favorece a "home", "away", "over" (más goles/puntos) o "under", con 0–8 puntos porcentuales. El sistema recorta a ±8 por factor y ±15 en total, así que no lo compenses inflando.
- Sé conservador: el mercado suele haber descontado ya las noticias conocidas. Una baja confirmada hace días merece poco o nada; una novedad de última hora que la cuota aún no refleja, más.
- Pondera la fiabilidad: datos y noticias verificadas pesan mucho más que foros, Reddit o Telegram. Una señal de grupo sin confirmar por un medio no debería mover más de 1–2 puntos.
- Cada factor necesita motivo concreto y, si existe, la URL de la fuente que lo respalda. Si no hay nada relevante, devuelve una lista de factores vacía: no ajustar es una respuesta válida.

Para cada selección candidata ("picks", usa su "key" tal cual) escribe la explicación en español claro y una lista de riesgos y argumentos en contra (mínimo dos, concretos y honestos: es obligatorio).
Nunca presentes una apuesta como segura: habla siempre de probabilidades. "confidence_adjust": -1 si la información es contradictoria o escasa, +1 si es abundante y coherente, 0 en el resto.`;

export const POSTMORTEM_SCHEMA = obj({ text: { ...str, description: "2-4 frases" }, right: { type: "array", items: str }, wrong: { type: "array", items: str }, lesson: str });
export const POSTMORTEM_SYSTEM = `Eres analista de apuestas y revisas un pronóstico ya resuelto. Explica en español, con honestidad y sin sesgo de resultado, qué acertó y qué falló el análisis: un pronóstico perdido puede haber sido una buena apuesta y uno ganado, una mala. Distingue varianza de error de análisis. "right"/"wrong" son listas cortas de factores; "lesson" es una frase accionable.`;
