// Cuentas del calendario de posteos del cliente (plan 30/11, etapa 1). Todo en hora de Buenos Aires:
// el cliente puede abrir el link desde cualquier zona y el día de un posteo no tiene que cambiar.
const ZONA = "America/Argentina/Buenos_Aires";
const fmtDia = new Intl.DateTimeFormat("en-CA", { timeZone: ZONA, year: "numeric", month: "2-digit", day: "2-digit" });
const fmtHora = new Intl.DateTimeFormat("es-AR", { timeZone: ZONA, hour: "2-digit", minute: "2-digit", hour12: false });

/** «AAAA-MM-DD» del instante, en Buenos Aires. */
export const diaDe = (iso: string | Date) => fmtDia.format(typeof iso === "string" ? new Date(iso) : iso);
/** «HH:MM» en Buenos Aires. */
export const horaDe = (iso: string) => fmtHora.format(new Date(iso));

/** El mes anterior o siguiente de «AAAA-MM». */
export function moverMes(mes: string, n: number): string {
  const d = new Date(Date.UTC(Number(mes.slice(0, 4)), Number(mes.slice(5, 7)) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

/** «Diciembre 2026». */
export function nombreDelMes(mes: string): string {
  const s = new Intl.DateTimeFormat("es-AR", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${mes}-01T12:00:00Z`));
  return s.charAt(0).toUpperCase() + s.slice(1).replace(" de ", " ");
}

/** Las semanas del mes, de lunes a domingo: cada casilla es «AAAA-MM-DD» o null si cae fuera del mes. */
export function semanasDelMes(mes: string): Array<Array<string | null>> {
  const [a, m] = [Number(mes.slice(0, 4)), Number(mes.slice(5, 7))];
  const dias = new Date(Date.UTC(a, m, 0)).getUTCDate();
  const vacias = (new Date(Date.UTC(a, m - 1, 1)).getUTCDay() + 6) % 7;
  const casillas: Array<string | null> = [
    ...Array<null>(vacias).fill(null),
    ...Array.from({ length: dias }, (_, i) => `${mes}-${String(i + 1).padStart(2, "0")}`),
  ];
  while (casillas.length % 7) casillas.push(null);
  return Array.from({ length: casillas.length / 7 }, (_, i) => casillas.slice(i * 7, i * 7 + 7));
}

/** Agrupa por día de Buenos Aires, respetando el orden en que vienen. */
export function porDia<T extends { fecha: string }>(posteos: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const p of posteos) out.set(diaDe(p.fecha), [...(out.get(diaDe(p.fecha)) ?? []), p]);
  return out;
}
