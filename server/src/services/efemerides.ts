// LMTM-OS: marketing key dates (Argentina-focused). Used by the operational
// auditor and the opportunities engine to anticipate content.

// `movil` = [n, díaSemana (0 = domingo), díasDespués]: el n-ésimo día de la semana del mes de `md`.
// `pascua` = días desde el domingo de Pascua (Carnaval y Semana Santa se corren con ella).
// Las fechas que cambian de año en año van así; `md` queda como referencia.
export interface Efemeride { md: string; name: string; rubros?: string[]; angulo?: string; movil?: [number, number, number?]; pascua?: number }

/** Domingo de Pascua (cálculo gregoriano de Meeus). Pura. */
function domingoDePascua(anio: number): Date {
  const a = anio % 19, b = Math.floor(anio / 100), c = anio % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((8 * b + 13) / 25) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const n = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
  return new Date(Date.UTC(anio, Math.floor(n / 31) - 1, (n % 31) + 1));
}
const mmdd = (d: Date) => d.toISOString().slice(5, 10);

/** "MM-DD" de la efeméride en ese año. Pura. */
export function fechaEn(e: Efemeride, anio: number): string {
  if (e.pascua !== undefined) return mmdd(new Date(domingoDePascua(anio).getTime() + e.pascua * 86_400_000));
  if (!e.movil) return e.md;
  const [n, dow, despues = 0] = e.movil;
  const mes = Number(e.md.slice(0, 2)) - 1;
  const primero = new Date(Date.UTC(anio, mes, 1)).getUTCDay();
  return mmdd(new Date(Date.UTC(anio, mes, 1 + ((dow - primero + 7) % 7) + (n - 1) * 7 + despues)));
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

  // De la planilla «Fechas de redes importantes» del equipo (pedido de Marcos, 03/12/2026): solo las que le sirven a un
  // rubro que manejamos. Una sin `rubros` es una tarea por cada cliente: las de oficio van siempre con rubro.
  // El corredor inmobiliario estaba el 26/9: en la Argentina es el 1/12, y en 2026 no se avisó a ninguna inmobiliaria.
  { md: "12-01", name: "Día del Corredor Inmobiliario", rubros: ["inmobiliaria", "desarrollador"], angulo: "humanizar al equipo comercial" },
  { md: "11-08", name: "Día Mundial del Urbanismo", rubros: ["inmobiliaria", "desarrollador", "loteos"], angulo: "cómo cambia la zona donde está el proyecto" },
  { md: "07-01", name: "Día del Arquitecto", rubros: ["desarrollador", "servicios-profesionales", "construccion-materiales", "muebles-amoblamientos"], angulo: "los profesionales con los que se trabaja" },
  { md: "04-22", name: "Día del Trabajador de la Construcción", rubros: ["construccion-materiales", "desarrollador"], angulo: "la gente de la obra" },
  { md: "03-19", name: "Día del Carpintero", rubros: ["muebles-amoblamientos", "construccion-materiales"], angulo: "el oficio detrás del producto" },
  { md: "02-24", name: "Día del Mecánico", rubros: ["automotor-autopartes", "gomeria"], angulo: "reconocer al taller que elige la marca" },
  { md: "06-10", name: "Día de la Seguridad Vial", rubros: ["automotor-autopartes", "gomeria"], angulo: "qué revisar antes de salir a la ruta" },
  { md: "12-15", name: "Día del Camionero", rubros: ["automotor-autopartes", "gomeria"], angulo: "quienes mueven el país" },
  { md: "04-28", name: "Día de la Seguridad y Salud en el Trabajo", rubros: ["industria-b2b", "insumo-industrial"], angulo: "cómo se cuida al equipo en planta" },
  { md: "06-06", name: "Día de la Ingeniería Argentina", rubros: ["industria-b2b", "insumo-industrial", "construccion-materiales"], angulo: "el equipo técnico" },
  { md: "09-07", name: "Día del Metalúrgico", rubros: ["industria-b2b", "insumo-industrial"], angulo: "el oficio en planta" },
  { md: "06-27", name: "Día de las PyMEs", rubros: ["finanzas-servicios", "industria-b2b", "insumo-industrial", "agencia-marketing", "empresa"], angulo: "historias de clientes que son pyme" },
  { md: "04-07", name: "Día Mundial de la Salud", rubros: ["insumo-medico"], angulo: "prevención" },
  { md: "09-21", name: "Día de la Sanidad", rubros: ["insumo-medico"], angulo: "reconocer a los equipos de salud" },
  { md: "11-21", name: "Día de la Enfermería", rubros: ["insumo-medico"], angulo: "reconocer a los equipos de salud" },
  { md: "12-03", name: "Día del Médico", rubros: ["insumo-medico"], angulo: "reconocer a los equipos de salud" },
  { md: "10-31", name: "Día Mundial del Ahorro", rubros: ["finanzas-servicios"], angulo: "educación financiera" },
  { md: "12-17", name: "Día del Contador", rubros: ["finanzas-servicios"], angulo: "reconocer a los contadores con los que se trabaja" },
  { md: "02-08", name: "Carnaval — finde largo", rubros: ["turismo-hoteleria", "entretenimiento-eventos"], angulo: "escapadas y reservas", pascua: -48 },
  { md: "03-25", name: "Semana Santa — finde largo", rubros: ["turismo-hoteleria"], angulo: "escapadas y reservas", pascua: -3 },
  { md: "04-27", name: "Día del Agente de Viajes", rubros: ["turismo-hoteleria"], angulo: "las agencias que traen huéspedes" },
  { md: "08-02", name: "Día del Trabajador Hotelero y Gastronómico", rubros: ["turismo-hoteleria"], angulo: "el equipo del hotel" },
  { md: "09-27", name: "Día Mundial del Turismo", rubros: ["turismo-hoteleria"], angulo: "por qué elegir el destino" },
  { md: "01-06", name: "Día de Reyes", rubros: ["retail-consumo", "entretenimiento-eventos"], angulo: "regalos, familia" },
  { md: "10-31", name: "Halloween", rubros: ["entretenimiento-eventos"], angulo: "fiestas y disfraces" },
  { md: "06-03", name: "Día Mundial de la Bicicleta", rubros: ["bicicletas"], angulo: "salidas en grupo, cuidado de la bici" },
  { md: "01-25", name: "Día del Community Manager", rubros: ["agencia-marketing"], angulo: "el equipo detrás de las cuentas", movil: [4, 1] },
  { md: "05-17", name: "Día de Internet", rubros: ["tecnologia", "agencia-marketing"], angulo: "qué cambió en el negocio" },
  { md: "12-04", name: "Día de la Publicidad", rubros: ["agencia-marketing"], angulo: "campañas propias y lo que enseñaron" },
  { md: "12-11", name: "Día del Profesional Informático", rubros: ["tecnologia"], angulo: "el equipo técnico" },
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
