// LMTM-OS: marketing key dates (Argentina-focused). Used by the operational
// auditor and the opportunities engine to anticipate content.

// `movil` = [n, díaSemana (0 = domingo), díasDespués]: el n-ésimo día de la semana del mes de `md`.
// Las fechas que cambian de año en año van así; `md` queda como referencia.
export interface Efemeride { md: string; name: string; rubros?: string[]; angulo?: string; movil?: [number, number, number?] }

/** "MM-DD" de la efeméride en ese año. Pura. */
export function fechaEn(e: Efemeride, anio: number): string {
  if (!e.movil) return e.md;
  const [n, dow, despues = 0] = e.movil;
  const mes = Number(e.md.slice(0, 2)) - 1;
  const primero = new Date(Date.UTC(anio, mes, 1)).getUTCDay();
  const d = new Date(Date.UTC(anio, mes, 1 + ((dow - primero + 7) % 7) + (n - 1) * 7 + despues));
  return `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

// md = "MM-DD". Keep it pragmatic; operators can extend later.
export const EFEMERIDES: Efemeride[] = [
  { md: "02-14", name: "San Valentín / Día de los Enamorados", rubros: ["retail-consumo", "turismo-hoteleria", "entretenimiento-eventos"], angulo: "experiencias en pareja" },
  { md: "03-08", name: "Día de la Mujer" },
  { md: "03-21", name: "Inicio del otoño / Día de la Felicidad" },
  { md: "04-01", name: "Día de la Educación / temporada" },
  { md: "05-01", name: "Día del Trabajador" },
  { md: "05-25", name: "Revolución de Mayo" },
  { md: "06-20", name: "Día de la Bandera" },
  { md: "06-21", name: "Día del Padre", movil: [3, 0] },
  { md: "07-09", name: "Día de la Independencia" },
  { md: "07-20", name: "Día del Amigo" },
  { md: "08-16", name: "Día del Niño", movil: [3, 0], rubros: ["retail-consumo", "entretenimiento-eventos"], angulo: "regalos, promos, familia" },
  { md: "08-17", name: "Feriado San Martín — finde largo", rubros: ["turismo-hoteleria"], angulo: "escapadas y reservas" },
  { md: "09-02", name: "Día de la Industria", rubros: ["industria-b2b", "insumo-industrial", "construccion-materiales"], angulo: "orgullo de planta, historia, B2B" },
  { md: "09-26", name: "Día del Corredor Inmobiliario", rubros: ["inmobiliaria", "desarrollador"], angulo: "humanizar al equipo comercial" },
  { md: "09-21", name: "Día del Estudiante / Primavera" },
  { md: "10-12", name: "Día de la Diversidad Cultural" },
  { md: "10-18", name: "Día de la Madre", movil: [3, 0], rubros: ["retail-consumo", "entretenimiento-eventos", "turismo-hoteleria"], angulo: "frases icónicas de madres argentinas, regalos y experiencias" },
  { md: "11-02", name: "CyberMonday AR (aprox. 2-4/11)", rubros: ["retail-consumo", "tecnologia", "finanzas-servicios"], angulo: "ofertas online, urgencia" },
  { md: "11-20", name: "Día de la Soberanía — finde largo", rubros: ["turismo-hoteleria"], angulo: "escapadas" },
  // El viernes después del 4º jueves de noviembre (2026: 27/11). Fijo en el 29/11 llegaba tarde.
  { md: "11-27", name: "Black Friday / Cyber Monday", movil: [4, 4, 1] },
  { md: "12-08", name: "Inmaculada Concepción / inicio temporada navideña" },
  // Una sola por fiesta: Nochebuena y Navidad (y Fin de año y Año Nuevo) eran dos tareas iguales por cliente, con un día de diferencia.
  { md: "12-24", name: "Nochebuena / Navidad" },
  { md: "12-31", name: "Fin de año / Año Nuevo" },
];

/** Efemérides within the next `days` days from `from`. */
export function upcomingEfemerides(from: Date, days = 14): Array<{ name: string; date: string; inDays: number }> {
  const out: Array<{ name: string; date: string; inDays: number }> = [];
  for (let i = 0; i <= days; i++) {
    const d = new Date(from.getTime() + i * 86400000);
    const md = `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    for (const e of EFEMERIDES) {
      if (fechaEn(e, d.getUTCFullYear()) === md) out.push({ name: e.name, date: d.toISOString().slice(0, 10), inDays: i });
    }
  }
  return out;
}

/** ¿Esta efeméride de nicho aplica al rubro del cliente? Pura.
 *  Antes se comparaba también `r.includes(rubro)`: con el rubro vacío eso da
 *  siempre verdadero ("inmobiliaria".includes("") === true), así que a todo
 *  cliente sin rubro cargado le tocaban TODAS las efemérides de nicho. */
export function aplicaAlRubro(rubrosEfemeride: string[] | undefined, industry: string | null | undefined): boolean {
  if (!rubrosEfemeride?.length) return true; // genérica: para todos
  const rubro = (industry ?? "").trim().toLowerCase();
  if (!rubro) return false; // sin rubro no se puede afirmar que una de nicho aplique
  return rubrosEfemeride.some((r) => rubro.includes(r) || (rubro.length >= 5 && r.includes(rubro)));
}

/** Efemérides próximas filtradas por rubro del cliente (pedido 18/7): las
 *  etiquetadas con rubros solo aplican a esos; las genéricas, a todos. */
export function efemeridesProximasPorRubro(
  industry: string | null | undefined,
  days = 21,
  from: Date = new Date(),
): Array<{ name: string; date: string; inDays: number; angulo?: string }> {
  return upcomingEfemerides(from, days)
    .filter((u) => aplicaAlRubro(EFEMERIDES.find((e) => e.name === u.name)?.rubros, industry))
    .map((u) => ({ ...u, angulo: EFEMERIDES.find((e) => e.name === u.name)?.angulo }));
}

/** Días de anticipación con los que una efeméride se vuelve tarea. */
export const EFEMERIDE_TAREA_DESDE = 10;
export const EFEMERIDE_TAREA_HASTA = 3;

/**
 * Prioridad de la oportunidad de una efeméride. Pura.
 * Antes era `70 - días`: con el corte de tarea en 70 la tarea nacía el mismo día de la fecha (60 tareas
 * «Contenido para Black Friday» el 29/11, cuando ya no había tiempo de producir nada). Ahora nace entre 10 y 3
 * días antes; más lejos o más cerca queda como sugerencia.
 */
export function prioridadEfemeride(inDays: number): number {
  return inDays <= EFEMERIDE_TAREA_DESDE && inDays >= EFEMERIDE_TAREA_HASTA ? 70 : Math.min(69, 69 - inDays);
}
