// Despacho propio (plan 30/11, etapas 4 y 6). Al llegar la hora de un posteo LMTM-OS decide qué sale y a dónde, y
// deja escrito lo que NO sale y por qué (el despachador de Make lo descartaba en silencio: ver
// doc/plans/2026-11-30-absorber-publicacion.md). Lee de la copia propia (calendario_posteos).
//
// Arranca en SOMBRA para todos: solo anota. Se cambia por cliente con metadata.despacho:
//   "make"    → LMTM-OS le manda el posteo al escenario del cliente en Make.
//   "directo" → LMTM-OS publica en Facebook, Instagram y en las redes elegidas en la ficha (LinkedIn, Google, YouTube;
//               ver publicar-redes.ts); lo demás sigue yendo a Make.
// En los dos casos, antes hay que agregarle « (LMTM-OS)» a su nombre en el data store de Make (ver leerNombreDeDestino):
// si el despachador de Make lo sigue encontrando, acá no se publica nada, para que no salga dos veces.
// Todo el reloj se apaga con LMTM_DESPACHO=off.
import { and, eq, gte, lt, lte, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { calendarioPosteos, clients, despachos } from "@paperclipai/db";
import { fechaDePost, sinHorario } from "./cadena-publicacion.js";

export type Modo = "sombra" | "make" | "directo";
export type Forma = "texto" | "foto" | "carrusel" | "video" | "story";
export interface Destino { red: string; forma: Forma; via: "meta" | "propia" | "make" }
export interface Descarte { red: string | null; motivo: string }
export interface Decision { destinos: Destino[]; descartes: Descarte[] }

const HORA = 3_600_000;
/** Un posteo cuya hora pasó hace más que esto ya no se despacha solo: se anota como vencido. */
const TOLERANCIA = 6 * HORA;

/** Puro. La forma en que se publica cada «Tipo de Contenido» de ClickUp. null: ese tipo no tiene forma de salir. */
export function formaDe(formato: string | null): Forma | null {
  const f = (formato ?? "").toLowerCase();
  if (/story|historia/.test(f)) return "story";
  if (/carrusel|carousel/.test(f)) return "carrusel";
  if (/reel|clip|video/.test(f)) return "video";
  if (/art[ií]culo/.test(f)) return "texto";
  if (/post|foto|photo|placa/.test(f)) return "foto";
  return null; // Guia, Vivo, Blog, Tips y trucos: nadie definió cómo se publican
}

/** Puro. Qué redes publica LMTM-OS directo y con qué formas. Lo que no está acá, en modo directo, va por Make. */
const DIRECTO: Record<string, Forma[]> = {
  instagram: ["foto", "carrusel", "video", "story"],
  facebook: ["texto", "foto", "carrusel", "video"],
  // Estas tres, solo si el cliente las tiene elegidas en su ficha.
  linkedin: ["texto", "foto", "carrusel", "video"],
  google: ["texto", "foto"],
  youtube: ["video"],
};
const DE_META = ["instagram", "facebook"];
/** Puro. Lo que el escenario de Make de un cliente sabe publicar (plantilla 1670709). */
const MAKE: Record<string, Forma[]> = {
  instagram: ["foto", "carrusel", "video"],
  facebook: ["texto", "foto", "carrusel", "video"],
  linkedin: ["texto", "foto", "video"],
  pinterest: ["foto", "video"],
  youtube: ["video"],
  // La plantilla no tiene rama de Google, pero hay escenarios de clientes que publican en Google Business (24 activos
  // al 30/11): se le pasa a Make y decide el escenario. shortcut: no se sabe cliente por cliente; revisar al leer los escenarios reales.
  google: ["texto", "foto"],
};

/**
 * Puro. Qué sale y qué no, con el motivo de cada descarte. Las compuertas son las del despachador (aprobado, copy,
 * pieza) más las que Make aplicaba sin avisar: red sin rama, tipo sin rama. `elegidas`: las redes propias de su ficha.
 */
export function decidirDespacho(p: { redes: string[]; formato: string | null; aprobacion: string | null; copy: string | null; piezaLink: string | null; tareaId?: string }, modo: Modo, elegidas: string[] = []): Decision {
  const todo = (motivo: string): Decision => ({ destinos: [], descartes: [{ red: null, motivo }] });
  if (!/aprobad/i.test(p.aprobacion ?? "")) return todo("No estaba aprobado a la hora de salir.");
  const forma = formaDe(p.formato);
  if (!forma) return todo(p.formato ? `El tipo «${p.formato}» no tiene una forma definida de publicarse.` : "No tiene «Tipo de Contenido».");
  if (forma !== "story" && !(p.copy ?? "").trim()) return todo("No tiene copy.");
  if (forma !== "texto" && !/drive\.google\.com/.test(p.piezaLink ?? "")) return todo("No tiene la pieza cargada (link de Drive).");
  if (!p.redes.length) return todo("No tiene redes elegidas en «Plataformas».");
  const d: Decision = { destinos: [], descartes: [] };
  for (const red of p.redes) {
    const k = red.toLowerCase();
    if (modo === "directo" && DIRECTO[k]?.includes(forma) && (DE_META.includes(k) || elegidas.includes(k))) d.destinos.push({ red, forma, via: DE_META.includes(k) ? "meta" : "propia" });
    // Make saca el copy de la tarea de ClickUp: un posteo que solo vive acá (id «os-…») no puede ir por Make.
    else if (MAKE[k]?.includes(forma) && p.tareaId?.startsWith("os-")) d.descartes.push({ red, motivo: `${red} sale por Make, y Make necesita la tarea en ClickUp: este posteo no está allá.` });
    else if (MAKE[k]?.includes(forma)) d.destinos.push({ red, forma, via: "make" });
    else d.descartes.push({ red, motivo: MAKE[k] || DIRECTO[k] ? `${red} no publica ese tipo (${p.formato}) por este camino.` : `${red} no tiene un camino de publicación armado.` });
  }
  return d;
}

/** Puro. Lo que le falta a un posteo para poder salir: las mismas compuertas que decidirDespacho, todas juntas y en dos palabras. */
export function queLeFalta(p: { redes: string[]; formato: string | null; aprobacion: string | null; copy: string | null; piezaLink: string | null }): string[] {
  const forma = formaDe(p.formato);
  return [
    ...(/aprobad/i.test(p.aprobacion ?? "") ? [] : ["aprobación"]),
    ...(forma ? [] : ["tipo de contenido"]),
    ...(forma === "story" || (p.copy ?? "").trim() ? [] : ["copy"]),
    ...(forma === "texto" || /drive\.google\.com/.test(p.piezaLink ?? "") ? [] : ["pieza"]),
    ...(p.redes.length ? [] : ["redes"]),
  ];
}

/** Puro. La hora real de salida: un posteo «sin horario» (04:00, lo deja así la planilla) sale a las 09:00 de ese día. */
export function horaDeSalida(fecha: Date): Date {
  return sinHorario(fecha.toISOString()) ? new Date(fecha.getTime() + 5 * HORA) : fecha;
}

/** Puro. El modo de un cliente. Cualquier cosa que no sea «make» o «directo» es sombra. */
export function modoDe(metadata: unknown): Modo {
  const m = (metadata as { despacho?: unknown } | null)?.despacho;
  return m === "make" || m === "directo" ? m : "sombra";
}

const TIPO_MAKE: Record<Forma, string> = { texto: "Article", foto: "Photo_Post", carrusel: "Carousel", video: "Video_Clip", story: "Story" };

/**
 * Le manda el posteo al escenario del cliente en Make, con el mismo cuerpo que el despachador.
 * La dirección sale del data store de Make y la clave de MAKE_DESPACHO_CLAVE: ninguna se guarda ni se imprime.
 */
async function enviarAMake(url: string | undefined, cliente: string, tareaId: string, destinos: Destino[], piezaLink: string | null, formato: string | null): Promise<{ ok: boolean; error?: string }> {
  const clave = process.env.MAKE_DESPACHO_CLAVE?.trim();
  if (!clave) return { ok: false, error: "Falta MAKE_DESPACHO_CLAVE en el servidor." };
  if (!url) return { ok: false, error: `«${cliente}» no tiene destino en el data store de Make.` };
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", [process.env.MAKE_DESPACHO_HEADER?.trim() || "x-make-apikey"]: clave },
    body: JSON.stringify({
      taskID: tareaId, Client: cliente, "Content Types": /largo/i.test(formato ?? "") ? "Video_Large" : TIPO_MAKE[destinos[0]!.forma], Platforms: destinos.map((d) => d.red).join(", "),
      "Copy o/y Subtitulo": "map from CU task", "Client Post Status": "APROBADO", driveLink: piezaLink ?? "No Link Found",
    }),
    signal: AbortSignal.timeout(40_000),
  }).catch((e) => ({ ok: false, status: 0, statusText: e instanceof Error ? e.message : String(e) }) as Response);
  return r.ok ? { ok: true } : { ok: false, error: `Make respondió ${r.status} ${r.statusText}`.trim() };
}

type PorRed = Record<string, unknown>;
const salio = (r: unknown) => (r as { ok?: unknown } | null)?.ok === true;

/**
 * Puro. ¿Le toca a este posteo? null: no. Si ya tuvo su turno, solo vuelve a tocarle cuando el equipo le puso una fecha
 * posterior (2 de 38 en los primeros tres días), y `yaSalieron` trae las redes que no hay que repetir.
 */
export function leToca(previo: { fecha: Date; modo: string; estado: string; resultado: PorRed | null } | null, sale: Date, postId: string | null): { yaSalieron: PorRed } | null {
  if (!previo) return { yaSalieron: {} };
  if (previo.estado === "en curso" || sale.getTime() <= previo.fecha.getTime()) return null;
  // Lo había mandado Make: si el posteo real está en la red, ya salió.
  if (previo.modo === "sombra" && postId) return null;
  return { yaSalieron: Object.fromEntries(Object.entries(previo.resultado ?? {}).filter(([, r]) => salio(r))) };
}

/** Decide y, según el modo, ejecuta un posteo. Devuelve el estado y el resultado por red. */
async function ejecutar(db: Db, c: { id: string; name: string; metadata: unknown }, p: typeof calendarioPosteos.$inferSelect, modo: Modo, vencido: boolean, yaSalieron: PorRed) {
  const { dondePublica, publicarEnRedes } = await import("./publicar-redes.js");
  const decision = decidirDespacho(p, modo, Object.keys(dondePublica(c.metadata)));
  if (modo === "sombra") return { decision, estado: "sombra", resultado: null };
  if (vencido) return { decision, estado: "descartado", resultado: { ...yaSalieron, motivo: "Se pasó la hora sin despacharse (el servidor no estaba corriendo, no se pudo leer ClickUp o el posteo se cargó tarde)." } };
  if (!decision.destinos.length) return { decision, estado: "descartado", resultado: Object.keys(yaSalieron).length ? yaSalieron : null };
  // Alguien ya lo subió a mano, o lo sacó Make: hay un posteo real con ese mismo texto.
  if (p.postId && !Object.keys(yaSalieron).length) return { decision, estado: "descartado", resultado: { motivo: "Ya está publicado en Instagram con ese mismo texto: no se repitió. Para repetirlo hay que cambiarle el comienzo." } };
  const faltan = decision.destinos.filter((d) => !(d.red in yaSalieron));
  const { makeDestinos } = await import("./make.js");
  const suyos = (await makeDestinos().catch(() => [])).filter((d) => d.cliente.toLowerCase() === c.name.trim().toLowerCase());
  if (suyos.some((d) => !d.porLmtmOs)) {
    return { decision, estado: "descartado", resultado: { ...yaSalieron, motivo: "El despachador de Make todavía lo tiene con su nombre: no se publicó acá para que no salga dos veces." } };
  }
  const resultado: PorRed = { ...yaSalieron };
  const aMake = faltan.filter((d) => d.via === "make");
  if (aMake.length) {
    const r = await enviarAMake(suyos[0]?.webhook, c.name.trim(), p.tareaId, aMake, p.piezaLink, p.formato);
    for (const d of aMake) resultado[d.red] = r.ok ? { ok: true, via: "make" } : { ok: false, via: "make", error: r.error };
  }
  const aMeta = faltan.filter((d) => d.via === "meta");
  if (aMeta.length) {
    const { publicarEnMeta } = await import("./publicar-meta.js");
    Object.assign(resultado, await publicarEnMeta(db, c.id, aMeta, { copy: p.copy ?? "", piezaLink: p.piezaLink, largo: /largo/i.test(p.formato ?? "") }));
  }
  const propias = faltan.filter((d) => d.via === "propia");
  if (propias.length) Object.assign(resultado, await publicarEnRedes(db, c.metadata, propias, { copy: p.copy ?? "", piezaLink: p.piezaLink }));
  const oks = decision.destinos.filter((d) => salio(resultado[d.red])).length;
  const soloMake = decision.destinos.every((d) => d.via === "make");
  return { decision, estado: oks === 0 ? "fallo" : oks < decision.destinos.length ? "parcial" : soloMake ? "enviado" : "publicado", resultado };
}

/** Lo que el servidor dejó a medio publicar porque se reinició. No se reintenta solo: puede haber salido en alguna red. */
async function cerrarCortados(db: Db, ahora: number): Promise<void> {
  const motivo = "El servidor se reinició mientras lo publicaba. Mirá si salió en la red antes de volver a programarlo.";
  const filas = await db.update(despachos).set({ estado: "fallo", resultado: { motivo } })
    .where(and(eq(despachos.estado, "en curso"), ne(despachos.modo, "sombra"), lt(despachos.creadoAt, new Date(ahora - HORA)))).returning();
  for (const d of filas) {
    const [c] = await db.select({ name: clients.name }).from(clients).where(eq(clients.id, d.clientId)).limit(1);
    await avisar(db, d, `${c?.name.trim() ?? "Cliente"}: «${d.nombre}» (${fechaDePost(d.fecha.toISOString())}) quedó a medias. ${motivo}`, true);
  }
}

/** Un posteo que tenía que salir por LMTM-OS y no salió interrumpe; lo que le faltaba cargar al equipo va al resumen de las 9:00. */
async function avisar(db: Db, d: { clientId: string; tareaId: string; fecha: Date }, texto: string, falla: boolean): Promise<void> {
  const { avisarAlEquipo } = await import("./wa-embudo.js");
  await avisarAlEquipo(db, { origen: "despacho", nivel: falla ? 5 : 3, clave: `despacho:${d.clientId}:${d.tareaId}:${d.fecha.toISOString()}`, clientId: d.clientId, texto }).catch(() => {});
}

/**
 * Una vuelta del reloj: los posteos cuya hora ya llegó y a los que todavía les toca (ver leToca). La fila se reserva
 * ANTES de publicar (unicidad por tarea): dos vueltas a la vez no publican dos veces el mismo posteo.
 */
export async function despacharPendientes(db: Db, ahora = Date.now()): Promise<{ vistos: number; porEstado: Record<string, number> }> {
  // La ventana hacia atrás cubre la tolerancia más las 5 h que se corre un posteo «sin horario».
  const buscar = async () => (await db.select({ p: calendarioPosteos, c: { id: clients.id, name: clients.name, metadata: clients.metadata }, previo: despachos })
    .from(calendarioPosteos).innerJoin(clients, eq(clients.id, calendarioPosteos.clientId))
    .leftJoin(despachos, and(eq(despachos.clientId, calendarioPosteos.clientId), eq(despachos.tareaId, calendarioPosteos.tareaId)))
    .where(and(eq(clients.status, "active"), gte(calendarioPosteos.fecha, new Date(ahora - TOLERANCIA - 24 * HORA)), lte(calendarioPosteos.fecha, new Date(ahora)))))
    .flatMap((f) => {
      const sale = horaDeSalida(f.p.fecha);
      const toca = sale.getTime() <= ahora ? leToca(f.previo, sale, f.p.postId) : null;
      return toca ? [{ ...f, sale, modo: modoDe(f.c.metadata), yaSalieron: toca.yaSalieron }] : [];
    });
  await cerrarCortados(db, ahora);
  let filas = await buscar();
  // La copia del calendario es de hace hasta una hora. Antes de publicar se relee: si no, sale con el copy viejo o en la
  // fecha que el equipo ya cambió. Si ClickUp no contesta se espera a la vuelta siguiente.
  const porSalir = new Set(filas.filter((f) => f.modo !== "sombra").map((f) => f.c.id));
  const sinLeer = new Set<string>();
  if (porSalir.size) {
    const { sincronizarCalendario } = await import("./calendario-propio.js");
    for (const id of porSalir) await sincronizarCalendario(db, id).catch((e) => { sinLeer.add(id); console.warn("[despacho] no se pudo releer el calendario:", e instanceof Error ? e.message : e); });
    filas = await buscar();
  }
  const porEstado: Record<string, number> = {};
  let vistos = 0;
  for (const { p, c, previo, sale: salida, modo, yaSalieron } of filas) {
    const sale = salida.getTime();
    const vencido = ahora - sale > TOLERANCIA;
    if (modo !== "sombra" && !vencido && (sinLeer.has(c.id) || !porSalir.has(c.id))) continue;
    vistos++;
    const turno = { nombre: p.nombre, fecha: salida, modo, estado: "en curso", decision: {}, creadoAt: new Date() };
    const [reserva] = previo
      ? await db.update(despachos).set(turno).where(and(eq(despachos.id, previo.id), eq(despachos.fecha, previo.fecha), ne(despachos.estado, "en curso"))).returning({ id: despachos.id })
      : await db.insert(despachos).values({ clientId: c.id, tareaId: p.tareaId, ...turno }).onConflictDoNothing().returning({ id: despachos.id });
    if (!reserva) continue;
    const r = await ejecutar(db, c, p, modo, vencido, yaSalieron).catch((e) => ({ decision: { destinos: [], descartes: [] } as Decision, estado: "fallo", resultado: { ...yaSalieron, motivo: e instanceof Error ? e.message : String(e) } as PorRed }));
    await db.update(despachos).set({ estado: r.estado, decision: r.decision as unknown as Record<string, unknown>, resultado: r.resultado }).where(eq(despachos.id, reserva.id));
    // Lo que despachó LMTM-OS se marca acá: ClickUp ya no se entera (la etiqueta la ponía el despachador de Make).
    if (["enviado", "publicado", "parcial"].includes(r.estado)) await db.update(calendarioPosteos).set({ publicado: true }).where(eq(calendarioPosteos.id, p.id));
    const propio = modo !== "sombra";
    const texto = propio || process.env.LMTM_DESPACHO_AVISOS === "on" ? avisoDeDescarte(c.name.trim(), p.nombre, salida, r.decision, r.resultado) : null;
    // La decisión tenía a dónde mandarlo y no salió: es falla nuestra. Sin destinos, le faltaba algo que carga el equipo.
    if (texto) await avisar(db, { clientId: c.id, tareaId: p.tareaId, fecha: salida }, propio ? `${texto} Para que salga: corregilo y ponele una fecha nueva.` : texto, propio && (r.estado === "fallo" || (r.decision.destinos.length > 0 && r.estado !== "publicado" && r.estado !== "enviado")));
    porEstado[r.estado] = (porEstado[r.estado] ?? 0) + 1;
  }
  return { vistos, porEstado };
}

/** Puro. El aviso de un posteo que no salió entero, con el motivo. null si salió todo. */
export function avisoDeDescarte(cliente: string, nombre: string, sale: Date, d: Decision, resultado: Record<string, unknown> | null): string | null {
  const motivos = [
    ...d.descartes.map((x) => `${x.red ? `${x.red}: ` : ""}${x.motivo}`),
    ...Object.entries(resultado ?? {}).flatMap(([red, r]) => (r && typeof r === "object" && (r as { ok?: boolean }).ok === false ? [`${red}: ${String((r as { error?: string }).error ?? "falló")}`] : [])),
    ...(typeof resultado?.motivo === "string" ? [resultado.motivo] : []),
  ];
  if (!motivos.length) return null;
  const total = d.destinos.length === 0 || (resultado && !Object.values(resultado).some(salio)) ? "no salió" : "salió a medias";
  return `${cliente}: «${nombre}» (${fechaDePost(sale.toISOString())}) ${total}. ${motivos.join(" · ")}`;
}

export interface FilaSombra {
  cliente: string; nombre: string; fecha: string; modo: string; estado: string;
  /** Lo que habría salido según LMTM-OS, y si en ClickUp quedó marcado como mandado a Make. */
  saldria: string[]; descartes: Descarte[]; makeLoMando: boolean; resultado: Record<string, unknown> | null;
  /** true cuando LMTM-OS y Make no coinciden: es lo que hay que mirar antes de pasar un cliente a «make». */
  difiere: boolean;
}

/** La comparación de la sombra contra lo que hizo Make, de los últimos `dias`. */
export async function compararSombra(db: Db, dias = 14): Promise<FilaSombra[]> {
  const filas = await db.select({ d: despachos, cliente: clients.name, publicado: calendarioPosteos.publicado })
    .from(despachos).innerJoin(clients, eq(clients.id, despachos.clientId))
    .leftJoin(calendarioPosteos, and(eq(calendarioPosteos.clientId, despachos.clientId), eq(calendarioPosteos.tareaId, despachos.tareaId)))
    .where(gte(despachos.fecha, new Date(Date.now() - dias * 24 * HORA))).orderBy(sql`${despachos.fecha} desc`);
  return filas.map(({ d, cliente, publicado }) => {
    const dec = d.decision as unknown as Partial<Decision>;
    const saldria = (dec.destinos ?? []).map((x) => x.red);
    return {
      cliente: cliente.trim(), nombre: d.nombre, fecha: d.fecha.toISOString(), modo: d.modo, estado: d.estado, saldria,
      descartes: dec.descartes ?? [], makeLoMando: publicado === true, resultado: d.resultado ?? null, difiere: d.modo === "sombra" && (saldria.length > 0) !== (publicado === true),
    };
  });
}

let reloj: ReturnType<typeof setInterval> | null = null;

/** Cada 5 minutos. Se apaga con LMTM_DESPACHO=off. */
export function initDespacho(db: Db): void {
  if (reloj || process.env.LMTM_DESPACHO === "off") return;
  let corriendo = false;
  const tick = async () => {
    if (corriendo) return;
    corriendo = true;
    try {
      const r = await despacharPendientes(db);
      if (r.vistos) console.log(`[despacho] ${r.vistos} posteos: ${Object.entries(r.porEstado).map(([k, v]) => `${v} ${k}`).join(", ")}`);
    } catch (e) {
      console.warn("[despacho] falló:", e instanceof Error ? e.message : e);
    } finally {
      corriendo = false;
    }
  };
  reloj = setInterval(() => { void tick(); }, 5 * 60_000);
  reloj.unref?.();
}
