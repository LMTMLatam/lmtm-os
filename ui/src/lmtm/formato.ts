// LMTM: cómo se dicen las cosas en las pantallas donde se decide.
//
// Puro y en un solo lugar: es lo que más se va a querer retocar ("¿cómo
// decimos esto?") y lo que tiene que decir lo mismo en Hoy, en Cartera y en
// el resumen de las 9:00.

import type { Accion, Decision, Responsable } from "../api/decisiones";

/** $48.217 — pesos argentinos con punto de miles, sin decimales. */
export function pesos(n: number): string {
  return `$${Math.round(n).toLocaleString("es-AR")}`;
}

/** "$11,3 M" desde un millón, para una tarjeta angosta (en el celular "$11.268.840" se cortaba); abajo de eso, `pesos`. */
export function pesosCorto(n: number): string {
  return Math.abs(n) >= 1_000_000 ? `$${(n / 1_000_000).toLocaleString("es-AR", { maximumFractionDigits: 1 })} M` : pesos(n);
}

/** Quién la tiene que mover, dicho como lo diría una persona. */
export function etiquetaResponsable(r: Responsable): string {
  if (r === "cliente") return "Le toca al cliente";
  if (r === "agente") return "Le toca a un agente";
  return "Le toca al equipo";
}

/** ¿La acción mueve algo en la cuenta de pauta? Ésas se ensayan antes de confirmar. */
export function tocaLaPauta(a: Accion | null): boolean {
  return !!a && a.tipo !== "tarea";
}

/**
 * El texto del botón: dice lo que hace, no "Ejecutar". "Subir a $18.000" se
 * entiende sin leer nada más; "Ejecutar acción" obliga a leer la fila entera.
 */
export function etiquetaAccion(d: Pick<Decision, "accion" | "responsable">): string {
  const a = d.accion;
  if (!a) return "Ya lo hice";
  switch (a.tipo) {
    case "presupuesto":
      // Sin el presupuesto anterior no se sabe si sube o baja: "Subir" en un
      // recorte sería mentirle a quien aprieta.
      if (a.anterior == null) return `Cambiar a ${pesos(a.nuevoDiario)} por día`;
      return a.nuevoDiario < a.anterior ? `Bajar a ${pesos(a.nuevoDiario)}` : `Subir a ${pesos(a.nuevoDiario)}`;
    case "mover_presupuesto":
      return `Mover ${pesos(a.monto)} por día`;
    case "duplicar":
      return "Duplicar (nace pausado)";
    case "pausar":
      return "Pausar";
    case "negativas":
      return `Agregar ${a.terminos.length} ${a.terminos.length === 1 ? "negativa" : "negativas"}`;
    case "pausar_keywords":
      return `Pausar ${a.textos.length} ${a.textos.length === 1 ? "palabra clave" : "palabras clave"}`;
    case "sumar_keywords":
      return `Sumar ${a.items.length} ${a.items.length === 1 ? "palabra clave" : "palabras clave"}`;
    case "tarea":
      return d.responsable === "cliente" ? "Avisarle al cliente" : "Asignar al equipo";
  }
}

/** "hace 3 días", "ayer", "hoy" — para lo que espera el dato. */
export function haceCuanto(iso: string | null, ahora = new Date()): string {
  if (!iso) return "";
  const dias = Math.floor((ahora.getTime() - new Date(iso).getTime()) / 86_400_000);
  if (dias <= 0) return "hoy";
  if (dias === 1) return "ayer";
  return `hace ${dias} días`;
}

const CORTOS = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];

/**
 * "lun a vie 9:30", "todos los días 7:00", "mié 10:00" — el horario de una rutina
 * (cron «m h * * días», en hora de Buenos Aires). Lo que no tenga esa forma se
 * muestra tal cual: mejor el cron que un horario inventado.
 */
export function cronLegible(cron: string | null): string {
  if (!cron) return "";
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6](?:-[0-6])?(?:,[0-6])*)$/.exec(cron.trim());
  if (!m) return cron;
  const hora = `${Number(m[2])}:${m[1].padStart(2, "0")}`;
  const d = m[3];
  if (d === "*") return `todos los días ${hora}`;
  const rango = /^([0-6])-([0-6])$/.exec(d);
  const dias = rango ? `${CORTOS[+rango[1]]} a ${CORTOS[+rango[2]]}` : d.split(",").map((x) => CORTOS[+x]).join(" y ");
  return `${dias} ${hora}`;
}

const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/** "2026-11-20": el día en Buenos Aires, como lo guarda la base (ads_insights.date). */
export function diaLocal(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/** Suma (o resta) días a un "AAAA-MM-DD" sin pasar por husos horarios. */
export function sumarDias(ymd: string, dias: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + dias * 86_400_000).toISOString().slice(0, 10);
}

/** "lunes 6 de octubre", en Buenos Aires (la pantalla se mira desde acá). */
export function fechaLarga(d: Date): string {
  const [y, m, dd] = diaLocal(d).split("-").map(Number);
  return `${DIAS[new Date(Date.UTC(y, m - 1, dd)).getUTCDay()]} ${dd} de ${MESES[m - 1]}`;
}

/** "8:30" en Buenos Aires. */
export function horaCorta(iso: string): string {
  return new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires", hour: "numeric", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
}

/** Un dato de la evidencia con su unidad. null → "sin dato", nunca 0. */
export function formatoDato(valor: number | string | null, unidad?: string): string {
  if (valor == null) return "sin dato";
  if (typeof valor === "string") {
    // Fechas YYYY-MM-DD de la evidencia, dichas como DD/MM.
    return /^\d{4}-\d{2}-\d{2}$/.test(valor) ? `${valor.slice(8, 10)}/${valor.slice(5, 7)}` : valor;
  }
  switch (unidad) {
    case "ars":
      return pesos(valor);
    case "ars_dia":
      return `${pesos(valor)} por día`;
    case "pct":
      return `${Math.round(valor)}%`;
    case "dias":
      return `${valor} ${valor === 1 ? "día" : "días"}`;
    case "veces":
      return `${String(valor).replace(".", ",")} veces`;
    case "leads":
      return `${valor} ${valor === 1 ? "lead" : "leads"}`;
    default:
      return valor.toLocaleString("es-AR");
  }
}
