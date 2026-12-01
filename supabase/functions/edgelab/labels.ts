// EdgeLab · texto legible de una selección
export function label(market: string, sel: string, line: number, home: string, away: string, sport = "football") {
  const u = sport === "football" ? "goles" : "puntos", sign = (x: number) => (x > 0 ? `+${x}` : `${x}`);
  if (market === "1X2" || market === "ML") return sel === "D" ? "Empate" : `Gana ${sel === "H" ? home : away}`;
  if (market === "DC") return sel === "1X" ? `${home} o empate` : sel === "X2" ? `${away} o empate` : `${home} o ${away}`;
  if (market === "OU") return `${sel === "O" ? "Más" : "Menos"} de ${line} ${u}`;
  if (market === "BTTS") return `Ambos marcan: ${sel === "Y" ? "sí" : "no"}`;
  return `${sel === "H" ? home : away} ${sign(line)} (hándicap)`;
}
/** Pasa los decimales con punto de un texto en español a coma (44.9 % → 44,9 %). */
export const esNum = (t: string) => t.replace(/(\d)\.(\d)/g, "$1,$2");
