// LMTM-OS: el motor de decisiones. Corre todas las reglas y deja la tabla al día.
//
// Determinístico a propósito: ninguna decisión sale de un modelo. Cada una se
// puede rastrear hasta la fila o la llamada que la produjo, y si una regla se
// equivoca se arregla la regla, no un prompt.
//
// Corre una vez por día a las 8:30 (antes del resumen de las 9:00) y a mano
// desde `POST /api/decisiones/motor`. Las reglas que llaman a APIs de afuera
// (Make, Meta, Google) son las mismas llamadas que ya hacían los monitores de
// cada módulo una vez por día.

import type { Db } from "@paperclipai/db";
import { activityLog, adsAdsets, adsCampaigns, clients, decisiones, informesSemanales } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { saludFuentes } from "../ingest/salud.js";
import { costoPorCliente, DIAS_RECIENTES } from "../services/costo-de-no-hacer.js";
import { filasColaHumana } from "../services/cola-humana.js";
import { logActivity } from "../services/activity-log.js";
import { empresaDelCliente } from "./empresa.js";
import { ESTADOS_VIVOS, type Accion, type DecisionFila, type Propuesta, type ResultadoEjecucion } from "./tipos.js";
import { escalaAIncidente, planificar, verificarEfecto, verificaPorEfecto, type FilaEntidad, type Operacion, type ResultadoConFecha, type Viva } from "./reconciliar.js";
import {
  clientesConPautaCiega,
  propuestaDeCadena,
  propuestasDeCobertura,
  propuestasDeCola,
  propuestasDeCosto,
  propuestasDeInforme,
  propuestasDeSaldo,
} from "./reglas/existentes.js";
import { reglaCalificados, reglaCostoCalificado, reglaEscalar, reglaFrecuencia, reglaSinLeads, type ClienteVentana } from "./reglas/pauta.js";
import { anunciosPorCliente, conjuntosEscalables, contextoPauta, fechaLocal, unidadesSinLeads, ventanas, type ContextoPauta } from "./motor-datos.js";
import { metricasCliente, type MetricasCliente } from "../metricas/index.js";
import { aFila, listarDecisiones } from "./store.js";
import { armarFranjas } from "./hoy.js";
import { FOLDERS_ORIGEN_PLANTILLA } from "../ingest/plantilla-clickup.js";
import { avisarIncidentes, type IncidenteNuevo } from "../avisos/incidentes.js";

export interface ResumenMotor {
  inicio: string;
  fin: string;
  reglas: Array<{ regla: string; evaluada: boolean; propuestas: number; nota?: string }>;
  operaciones: Record<Operacion["op"], number>;
  efecto: { verificadas: number; noConfirmadas: number };
  /** Incidentes nuevos de esta corrida y qué pasó con su aviso. */
  incidentes: { nuevos: number; aviso: string | null };
  /** Plata parada por día después de la corrida: de acá sale su evolución en Hoy. */
  plataParada?: number | null;
  clientesParados?: number;
}

/** Inicio del día de hoy en Buenos Aires: los datos de pauta llegan hasta acá. */
function inicioDeHoy(ahora: Date): Date {
  // Argentina no tiene horario de verano: UTC-3 fijo.
  return new Date(`${fechaLocal(ahora)}T00:00:00-03:00`);
}

async function correrRegla(
  regla: string,
  datosHasta: Date,
  fn: () => Promise<Propuesta[] | { propuestas: Propuesta[]; evaluada: boolean; nota?: string }>,
): Promise<ResultadoConFecha> {
  try {
    const r = await fn();
    if (Array.isArray(r)) return { regla, evaluada: true, propuestas: r, datosHasta };
    return { regla, datosHasta, ...r };
  } catch (e) {
    const nota = e instanceof Error ? e.message : String(e);
    console.warn(`[decisiones] la regla ${regla} no pudo mirar:`, nota);
    return { regla, evaluada: false, propuestas: [], nota: nota.slice(0, 300), datosHasta };
  }
}

/** Todas las reglas. Cada una aislada: que falle una no apaga a las otras. */
export async function correrReglas(db: Db, ahora = new Date()): Promise<ResultadoConFecha[]> {
  const hoy = inicioDeHoy(ahora);
  const v = ventanas(ahora);

  const activos = await db
    .select({ id: clients.id, name: clients.name, folder: clients.clickupFolderId, industry: clients.industry })
    .from(clients)
    .where(eq(clients.status, "active"));
  const nombres = new Map(activos.map((c) => [c.id, c.name.trim()]));
  const activosIds = new Set(activos.map((c) => c.id));
  // "Cliente Natural" y "Cliente Inmobiliario" son las carpetas de las que se
  // copia la plantilla de ClickUp, no clientes: la cadena de publicación les
  // abría decisiones (06/10). Se reconocen por la carpeta, como en el ingest.
  // Y los de prueba (TESTEO MARCOS, rubro interno-test) tampoco: el 07/10
  // tenía dos decisiones abiertas en Hoy.
  const plantillas = new Set(
    activos.filter((c) => (c.folder && FOLDERS_ORIGEN_PLANTILLA.includes(c.folder)) || c.industry === "interno-test").map((c) => c.id),
  );

  // Lo que comparten varias reglas se lee una vez.
  const salud = await saludFuentes(db).catch((e) => {
    console.warn("[decisiones] sin salud de fuentes:", e instanceof Error ? e.message : e);
    return null;
  });
  const costos = await costoPorCliente(db).catch(() => null);

  const resultados: ResultadoConFecha[] = [];

  resultados.push(await correrRegla("cobertura", ahora, async () => {
    if (!salud) return { propuestas: [], evaluada: false, nota: "No se pudo leer la salud de las fuentes." };
    return propuestasDeCobertura(salud.filter((s) => activosIds.has(s.clientId)), ahora);
  }));

  // Saldo primero: las cuentas frenadas explican la plata parada de su cliente.
  const conCuentaFrenada = new Set<string>();
  const saldo = await correrRegla("saldo", ahora, async () => {
    const { fetchAccountBalances, motivoFrenada } = await import("../services/balance-monitor.js");
    const balances = await fetchAccountBalances(db);
    const props = propuestasDeSaldo(
      balances.filter((b) => b.clientId && activosIds.has(b.clientId)),
      costos ?? new Map(),
      { motivoFrenada },
    );
    for (const p of props) if (p.tipo === "saldo:frenada") conCuentaFrenada.add(p.clientId);
    return props;
  });
  resultados.push(saldo);

  resultados.push(await correrRegla("costo_de_no_hacer", hoy, async () => {
    if (!costos) return { propuestas: [], evaluada: false, nota: "No se pudo calcular la plata parada." };
    // Sin saldos no se sabe qué clientes tienen la cuenta frenada: su plata
    // parada saldría dos veces (acá y en la decisión de saldo que sigue abierta).
    if (!saldo.evaluada) return { propuestas: [], evaluada: false, nota: "Sin saldos no se puede separar una cuenta frenada de una caída sin explicar." };
    // Sin salud de fuentes no se sabe qué pauta estamos viendo mal: sin eso,
    // una caída de gasto puede ser un sync roto, y no se afirma.
    if (!salud) return { propuestas: [], evaluada: false, nota: "Sin salud de fuentes no se puede separar caída real de sync roto." };
    const excluir = new Set([...conCuentaFrenada, ...clientesConPautaCiega(salud)]);
    const soloActivos = new Map([...costos].filter(([id]) => activosIds.has(id)));
    // La ventana son los mismos días del "gasto diario ahora" (antes decía 3 y el número era de 4).
    const desde = new Date(`${v.hasta}T12:00:00Z`);
    desde.setUTCDate(desde.getUTCDate() - (DIAS_RECIENTES - 1));
    return propuestasDeCosto(soloActivos, nombres, excluir, { desde: desde.toISOString().slice(0, 10), hasta: v.hasta });
  }));

  resultados.push(await correrRegla("cola_humana", ahora, async () => {
    const filas = await filasColaHumana(db);
    return propuestasDeCola(filas.filter((f) => f.clientId && activosIds.has(f.clientId)), nombres);
  }));

  resultados.push(await correrRegla("informe_sin_publicar", ahora, async () => {
    const { ultimaSemana } = await import("./informe.js");
    const semana = ultimaSemana(ahora).desde;
    const filas = await db.select({ clientId: informesSemanales.clientId, semana: informesSemanales.semana, numeros: informesSemanales.numeros })
      .from(informesSemanales).where(and(eq(informesSemanales.semana, semana), eq(informesSemanales.estado, "aprobado")));
    return propuestasDeInforme(filas.filter((f) => activosIds.has(f.clientId))
      .map((f) => ({ clientId: f.clientId, semana: f.semana, inversion: typeof f.numeros?.inversion === "number" ? f.numeros.inversion : null })));
  }));

  resultados.push(await correrRegla("cadena_publicacion", ahora, async () => {
    const { revisarCadena } = await import("../services/cadena-publicacion.js");
    const r = await revisarCadena(db);
    if (r.ciego) return { propuestas: [], evaluada: false, nota: "No se pudo leer Make: no se sabe si la cadena está sana." };
    // Sin calendario cargado pero con publicaciones en la red esta semana: publica por otra vía. No es una decisión.
    return r.rotas.filter((x) => !(x.eslabon === "sin_calendario" && (x.publicoEnLaSemana ?? 0) > 0)).map(propuestaDeCadena);
  }));

  // Lo que no se está publicando (salud-posteos.ts): conexiones de Make por
  // vencer, escenarios apagados con posts esperando, posts fallidos y posts que
  // pasaron su hora sin dispararse. A Hoy como decisión; el aviso que interrumpe
  // lo manda el monitor de cada 3 horas, no el motor (no se avisa dos veces).
  resultados.push(await correrRegla("salud_posteos", ahora, async () => {
    const { revisarPosteos } = await import("../services/salud-posteos.js");
    const r = await revisarPosteos(db, ahora);
    if (r.ciego) return { propuestas: [], evaluada: false, nota: "No se pudo leer Make." };
    const agencia = activos.find((c) => /^(agencia\s+)?lmtm$/i.test(c.name.trim()));
    return r.hallazgos.flatMap((h): Propuesta[] => {
      const clientId = h.clientId ?? agencia?.id;
      if (!clientId) return [];
      return [{
        clientId,
        tipo: `cadena:${h.tipo}`,
        clave: `posteos:${h.clave}`,
        que: h.que,
        porque: { resumen: h.detalle, datos: [] },
        arsPorDia: null,
        responsable: "equipo",
        creadaPor: "regla:salud_posteos",
        accion: { tipo: "tarea", titulo: h.que.slice(0, 180), descripcion: h.detalle },
        venceEnDias: 3,
      }];
    });
  }));

  // ── Pauta ──────────────────────────────────────────────────────────────
  // Todo número de pauta sale de `metricas` (A2): metricasCliente() para la
  // calidad y el objetivo, metricasCampanas() para lo que se juzga campaña por
  // campaña. Si falla para un cliente, la regla se marca como no evaluada: no
  // se cierra nada de lo que no se miró.
  const metricas = new Map<string, MetricasCliente>();
  const contextos = new Map<string, ContextoPauta>();
  let metricasIncompletas = false;
  for (const c of activos) {
    try {
      metricas.set(c.id, await metricasCliente(db, c.id, { desde: v.desde14, hasta: v.hasta }));
      contextos.set(c.id, await contextoPauta(db, { id: c.id, nombre: c.name.trim() }, v));
    } catch (e) {
      metricasIncompletas = true;
      console.warn(`[decisiones] sin métricas de ${c.name.trim()}:`, e instanceof Error ? e.message : e);
    }
  }
  const ventanaDe = (c: { id: string; name: string }, plataforma: "meta" | "google"): ClienteVentana | null => {
    const cp = contextos.get(c.id);
    const tcpl = cp?.ctx.tcpl[plataforma];
    if (!cp || tcpl == null) return null;
    return { clientId: c.id, cliente: c.name.trim(), tcpl, tcplFuente: cp.fuente[plataforma], plataforma, desde: v.desde14, hasta: v.hasta };
  };
  // Para la calidad (CRM): el objetivo general del cliente, como hasta ahora.
  const conObjetivo = activos
    .map((c) => ({ c, m: metricas.get(c.id) }))
    .filter(({ m }) => m != null && m.objetivo.tcpl != null && (m.objetivo.tcplFuente === "cliente" || m.objetivo.tcplFuente === "historial"))
    .map(({ c, m }) => ({
      clientId: c.id,
      cliente: c.name.trim(),
      tcpl: m!.objetivo.tcpl,
      tcplFuente: m!.objetivo.tcplFuente as "cliente" | "historial",
      desde: v.desde14,
      hasta: v.hasta,
    }));
  const sinMetricas = { propuestas: [] as Propuesta[], evaluada: false, nota: "No se pudieron leer las métricas de todos los clientes." };

  resultados.push(await correrRegla("pauta_sin_leads", hoy, async () => {
    if (metricasIncompletas) return sinMetricas;
    const out: Propuesta[] = [];
    for (const c of activos) {
      for (const plataforma of ["meta", "google"] as const) {
        const cv = ventanaDe(c, plataforma);
        if (!cv) continue;
        const p = reglaSinLeads(cv, unidadesSinLeads(contextos.get(c.id)!, plataforma));
        if (p) out.push(p);
      }
    }
    return out;
  }));
  // La frecuencia se mide por anuncio (metricas no trae alcance todavía) y
  // para TODOS los activos: la fatiga no depende del objetivo.
  resultados.push(await correrRegla("pauta_frecuencia", hoy, async () => {
    const a = await anunciosPorCliente(db, [...activosIds], v);
    return activos.flatMap((c) =>
      reglaFrecuencia({ clientId: c.id, cliente: c.name.trim(), tcpl: null, desde: v.desde14, hasta: v.hasta }, a.get(c.id) ?? []),
    );
  }));
  resultados.push(await correrRegla("pauta_escalar", hoy, async () => {
    if (metricasIncompletas) return sinMetricas;
    const out: Propuesta[] = [];
    for (const c of activos) {
      const cv = ventanaDe(c, "meta");
      if (!cv) continue;
      const p = reglaEscalar(cv, await conjuntosEscalables(db, contextos.get(c.id)!, v), ahora);
      if (p) out.push(p);
    }
    return out;
  }));

  // Calidad: necesita calificados del CRM. Hoy metricasCliente() los devuelve
  // en null para todos (el CRM vive en otra base) y estas reglas no afirman
  // nada; el día que lleguen, deciden solas. Sin calificados en NINGÚN cliente
  // la regla se marca como no evaluada, para que se vea en la corrida.
  const conCalificados = conObjetivo.filter((c) => metricas.get(c.clientId)?.leadsCalificados != null);
  resultados.push(await correrRegla("pauta_calificados", hoy, async () => {
    if (conCalificados.length === 0) return { propuestas: [], evaluada: false, nota: "Sin CRM: no hay calificados medidos." };
    return conCalificados
      .map((c) => {
        const m = metricas.get(c.clientId)!;
        return reglaCalificados(c, { gasto14: m.inversion ?? 0, leads14: m.leads ?? 0, calificados14: m.leadsCalificados });
      })
      .filter((p): p is Propuesta => p != null);
  }));
  resultados.push(await correrRegla("pauta_costo_calificado", hoy, async () => {
    if (conCalificados.length === 0) return { propuestas: [], evaluada: false, nota: "Sin CRM: no hay calificados medidos." };
    const out: Propuesta[] = [];
    for (const c of conCalificados) {
      const s1 = await metricasCliente(db, c.clientId, v.semana1);
      const s2 = await metricasCliente(db, c.clientId, v.semana2);
      const semanas =
        s1.leadsCalificados != null && s2.leadsCalificados != null && s1.inversion != null && s2.inversion != null
          ? ([{ gasto: s1.inversion, calificados: s1.leadsCalificados }, { gasto: s2.inversion, calificados: s2.leadsCalificados }] as [
              { gasto: number; calificados: number },
              { gasto: number; calificados: number },
            ])
          : null;
      const p = reglaCostoCalificado(c, semanas);
      if (p) out.push(p);
    }
    return out;
  }));

  // Google: términos de búsqueda que gastan sin convertir → negativas; palabras
  // clave que gastan sin convertir → pausar. Se aprueban en Hoy y se ejecutan
  // por la misma ruta que usan los agentes (ensayo con validateOnly primero).
  resultados.push(await correrRegla("keywords_google", hoy, async () => {
    const { auditarKeywords } = await import("../services/ads-keywords.js");
    const { propuestasDeKeywords } = await import("./reglas/keywords.js");
    const out: Propuesta[] = [];
    let fallas = 0;
    let primerError = "";
    const conGoogle = activos.filter((c) => (metricas.get(c.id)?.frescura ?? []).some((f) => f.fuente === "google_ads" && f.estado === "ok"));
    for (const c of conGoogle) {
      try {
        const a = await auditarKeywords(db, c.id, 30);
        if (a) out.push(...propuestasDeKeywords({ clientId: c.id, cliente: c.name.trim() }, a));
      } catch (e) {
        fallas += 1;
        primerError ||= `${c.name.trim()}: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`;
        console.warn(`[decisiones] auditoría de keywords de ${c.name.trim()} falló:`, e instanceof Error ? e.message : e);
      }
    }
    // Si no se pudo auditar alguna cuenta, no se cierra nada de lo suyo.
    if (fallas > 0) return { propuestas: out, evaluada: false, nota: `No se pudieron auditar ${fallas} de ${conGoogle.length} cuentas de Google. Primer error: ${primerError}` };
    return out;
  }));

  // Search Console y Analytics: caída de visitas desde Google, búsquedas para
  // subir, pauta sin conversiones medidas y landings de pauta flojas.
  resultados.push(await correrRegla("web_google", hoy, async () => {
    const { googleWebConexiones, webPropiedades, webDiario, webRanking } = await import("@paperclipai/db");
    const { fuenteRota, propuestasWeb } = await import("./reglas/web.js");
    const [conexion] = await db.select({ id: googleWebConexiones.id }).from(googleWebConexiones).where(eq(googleWebConexiones.estado, "activa")).limit(1);
    if (!conexion) return { propuestas: [], evaluada: false, nota: "Sin cuenta de Google conectada para Search Console y Analytics." };
    // Una fila por web: se junta por cliente (el diario y el ranking ya son la suma de sus webs).
    const porCliente = new Map<string, { clientId: string; gscSitio: string | null; ga4Propiedad: string | null; ultimoError: string | null; sincronizadoAt: Date | null }>();
    for (const p of await db.select().from(webPropiedades)) {
      if (!activosIds.has(p.clientId) || !(p.gscSitio || p.ga4Propiedad)) continue;
      const x = porCliente.get(p.clientId);
      if (!x) { porCliente.set(p.clientId, { clientId: p.clientId, gscSitio: p.gscSitio, ga4Propiedad: p.ga4Propiedad, ultimoError: p.ultimoError, sincronizadoAt: p.sincronizadoAt }); continue; }
      x.gscSitio ??= p.gscSitio;
      x.ga4Propiedad ??= p.ga4Propiedad;
      x.ultimoError = [x.ultimoError, p.ultimoError].filter(Boolean).join(" · ") || null;
      // La más vieja manda: si una web no se sincronizó, no se sabe cómo está el cliente.
      x.sincronizadoAt = !x.sincronizadoAt || !p.sincronizadoAt ? null : (x.sincronizadoAt < p.sincronizadoAt ? x.sincronizadoAt : p.sincronizadoAt);
    }
    const props = [...porCliente.values()];
    if (props.length === 0) return [];
    // Sin una sincronización buena en 2 días no se sabe cómo está: no se cierra nada.
    // (ultimoError también trae avisos, como "elegí una propiedad", que no son fallas.)
    const viejos = props.filter((p) => !p.sincronizadoAt || ahora.getTime() - new Date(p.sincronizadoAt).getTime() > 2 * 86_400_000);
    // Una fuente rota no tapa a la otra: se usa la que anda y no se cierra nada
    // (lo de la rota no se sabe cómo está).
    const parciales = props.filter((p) => fuenteRota(p.ultimoError, "Search Console") || fuenteRota(p.ultimoError, "Analytics"));
    const ids = props.map((p) => p.clientId);
    const [dias, ranking, conGasto] = await Promise.all([
      db.select().from(webDiario).where(and(inArray(webDiario.clientId, ids), sql`${webDiario.fecha} >= current_date - 70`)),
      db.select().from(webRanking).where(and(inArray(webRanking.clientId, ids), inArray(webRanking.tipo, ["consulta", "landing", "evento"]))),
      db.execute(sql`select distinct client_id from ads_insights where date >= current_date - 30 and spend > 0 and client_id is not null`),
    ]);
    const filas = (Array.isArray(conGasto) ? conGasto : (conGasto as { rows?: unknown[] }).rows ?? []) as Array<{ client_id: string }>;
    const conPauta = new Set(filas.map((f) => f.client_id));
    const out: Propuesta[] = [];
    const { campanasPorPagina } = await import("../services/ads-destinos.js");
    for (const p of props) {
      if (viejos.includes(p)) continue;
      const r = ranking.filter((x) => x.clientId === p.clientId);
      const porPagina = p.ga4Propiedad && conPauta.has(p.clientId) ? await campanasPorPagina(db, p.clientId).catch(() => undefined) : undefined;
      out.push(...propuestasWeb({
        campanasPorPagina: porPagina,
        clientId: p.clientId, cliente: nombres.get(p.clientId) ?? "",
        conGsc: !!p.gscSitio && !fuenteRota(p.ultimoError, "Search Console"),
        conGa: !!p.ga4Propiedad && !fuenteRota(p.ultimoError, "Analytics"),
        conPauta: conPauta.has(p.clientId),
        dias: dias.filter((d) => d.clientId === p.clientId),
        consultas: r.filter((x) => x.tipo === "consulta"),
        landings: r.filter((x) => x.tipo === "landing"),
        eventos: r.filter((x) => x.tipo === "evento"),
      }, ahora));
    }
    if (viejos.length || parciales.length) {
      return { propuestas: out, evaluada: false, nota: `${viejos.length} clientes con la web sin sincronizar y ${parciales.length} con una fuente con error.` };
    }
    return out;
  }));

  // Stories: un cliente que las hace y lleva días sin subir una (pedido del equipo 16/10).
  resultados.push(await correrRegla("stories", ahora, async () => {
    const { datosStories, propuestasStories } = await import("../services/stories.js");
    const d = await datosStories(db, ahora);
    if (!d) return { propuestas: [], evaluada: false, nota: "La captura de stories no corrió bien en las últimas 12 horas." };
    const datos = d.datos
      .filter((x) => activosIds.has(x.clientId) && !plantillas.has(x.clientId))
      .map((x) => ({ ...x, cliente: nombres.get(x.clientId) ?? "" }));
    return propuestasStories(datos, d.leidos, ahora);
  }));

  // Lo que hay para ganar: contenido que funcionó y a quién ofrecerle pauta.
  resultados.push(await correrRegla("oportunidades", ahora, async () => {
    const { analisisContenido } = await import("../services/contenido-analisis.js");
    const { propuestasDeOportunidad } = await import("./reglas/oportunidades.js");
    const a = await analisisContenido(db, 180);
    const conGasto = await db.execute(sql`select distinct client_id from ads_insights where date >= current_date - 30 and spend > 0 and client_id is not null`);
    const filas = (Array.isArray(conGasto) ? conGasto : (conGasto as { rows?: unknown[] }).rows ?? []) as Array<{ client_id: string }>;
    return propuestasDeOportunidad(a, new Set(filas.map((f) => f.client_id)), ahora);
  }));

  return soloClientesReales(resultados, activosIds, plantillas);
}

/**
 * Lo que se propone es solo para clientes activos que no son plantilla. Casi
 * todas las reglas ya filtran por activos; la cadena de publicación no (lee
 * Make), y ninguna sabía de las plantillas. Puro.
 */
export function soloClientesReales<T extends { propuestas: Propuesta[] }>(resultados: T[], activos: Set<string>, plantillas: Set<string>): T[] {
  return resultados.map((r) => ({ ...r, propuestas: r.propuestas.filter((p) => activos.has(p.clientId) && !plantillas.has(p.clientId)) }));
}

// ── Lado con base ────────────────────────────────────────────────────────

const DIA = 86_400_000;

/**
 * Los descartes de los últimos 60 días (el plazo más largo de una regla):
 * planificar decide, con el plazo de cada propuesta, si ya se puede reabrir.
 */
async function leerDescartadas(db: Db): Promise<Map<string, Date>> {
  const filas = await db
    .select({ clave: decisiones.clave, at: sql<string>`max(${decisiones.updatedAt})` })
    .from(decisiones)
    .where(and(eq(decisiones.estado, "descartada"), sql`${decisiones.updatedAt} > now() - interval '60 days'`))
    .groupBy(decisiones.clave);
  return new Map(filas.map((d) => [d.clave, new Date(d.at)]));
}

export async function leerVivas(db: Db): Promise<DecisionFila[]> {
  const filas = await db.select().from(decisiones).where(inArray(decisiones.estado, [...ESTADOS_VIVOS]));
  return filas.map(aFila);
}

function valoresDePropuesta(p: Propuesta, ahora: Date) {
  return {
    clientId: p.clientId,
    tipo: p.tipo,
    que: p.que,
    porque: p.porque as unknown as Record<string, unknown>,
    arsPorDia: p.arsPorDia == null ? null : String(Math.round(p.arsPorDia)),
    responsable: p.responsable,
    creadaPor: p.creadaPor,
    venceAt: new Date(ahora.getTime() + p.venceEnDias * DIA),
    updatedAt: ahora,
  };
}

async function aplicar(db: Db, op: Operacion, vivas: Map<string, DecisionFila>, ahora: Date): Promise<void> {
  if (op.op === "insertar") {
    const p = op.propuesta;
    // 27/11: ninguna regla propone pausar (SIN_PAUSAS); por si una vieja lo arma, no entra a Hoy.
    const tipoAccion = (p.accion as { tipo?: string } | null)?.tipo;
    if (tipoAccion === "pausar" || tipoAccion === "pausar_keywords") return;
    await db
      .insert(decisiones)
      .values({ ...valoresDePropuesta(p, ahora), clave: p.clave, accion: p.accion as Record<string, unknown> | null, estado: "abierta" })
      // Si otra corrida la insertó en el medio, la clave viva ya existe: no es un error.
      .onConflictDoNothing();
    return;
  }
  if (op.op === "actualizar") {
    const actual = vivas.get(op.id);
    const v = valoresDePropuesta(op.propuesta, ahora);
    if (actual?.estado === "aprobada") {
      // Lo que una persona aprobó no cambia solo: se refrescan los números,
      // pero el qué y la acción quedan como se aprobaron. Si el mundo cambió,
      // el ejecutor lo rechaza contra el estado de hoy (ver ejecutar.ts).
      await db
        .update(decisiones)
        .set({ porque: v.porque, arsPorDia: v.arsPorDia, venceAt: v.venceAt, updatedAt: v.updatedAt })
        .where(and(eq(decisiones.id, op.id), eq(decisiones.estado, "aprobada")));
      return;
    }
    // Abierta: todo se refresca. Si hubo un intento fallido, su resultado queda
    // en la acción nueva como historia (el próximo que la abra ve por qué falló).
    const nueva = op.propuesta.accion as Record<string, unknown> | null;
    const accion = nueva && actual?.accion?.resultado ? { ...nueva, resultado: actual.accion.resultado } : nueva;
    await db
      .update(decisiones)
      .set({ ...v, accion })
      .where(and(eq(decisiones.id, op.id), eq(decisiones.estado, "abierta")));
    return;
  }
  if (op.op === "refrescar") {
    // Ejecutada y la regla la sigue viendo: el texto y los números de hoy (lo
    // que suma "Plata parada"), sin tocar el estado, la acción ni cuándo se hizo.
    // La nota del ciclo ("se marcó hecha y…"), si había, se conserva.
    const nota = vivas.get(op.id)?.porque?.nota;
    const v = valoresDePropuesta(op.propuesta, ahora);
    await db
      .update(decisiones)
      .set({ que: op.propuesta.que, porque: nota ? { ...v.porque, nota } : v.porque, arsPorDia: v.arsPorDia, updatedAt: ahora })
      .where(and(eq(decisiones.id, op.id), eq(decisiones.estado, "ejecutada")));
    return;
  }
  if (op.op === "sin_confirmacion") {
    await db
      .update(decisiones)
      .set({ estado: "vencida", updatedAt: ahora })
      .where(and(eq(decisiones.id, op.id), eq(decisiones.estado, "ejecutada")));
    return;
  }
  if (op.op === "verificar") {
    await db
      .update(decisiones)
      .set({ estado: "verificada", verificadaAt: ahora, updatedAt: ahora })
      .where(and(eq(decisiones.id, op.id), eq(decisiones.estado, "ejecutada")));
    return;
  }
  if (op.op === "no_confirmada") {
    const actual = vivas.get(op.id);
    const base = op.propuesta ? valoresDePropuesta(op.propuesta, ahora) : { updatedAt: ahora };
    const porque = (op.propuesta?.porque ?? actual?.porque ?? { resumen: "", datos: [] }) as unknown as Record<string, unknown>;
    await db
      .update(decisiones)
      .set({ ...base, porque: { ...porque, nota: op.nota }, estado: "abierta", ejecutadaAt: null })
      .where(and(eq(decisiones.id, op.id), eq(decisiones.estado, "ejecutada")));
    return;
  }
  // vencer
  await db
    .update(decisiones)
    .set({ estado: "vencida", updatedAt: ahora })
    .where(and(eq(decisiones.id, op.id), inArray(decisiones.estado, ["abierta", "aprobada"])));
}

/**
 * Las acciones sobre la cuenta (presupuesto, pausa, copia) se verifican
 * mirando la cuenta: el sync de la noche trae el estado nuevo y se compara con
 * lo que se ejecutó.
 */
async function verificarAccionesDePlataforma(db: Db, vivas: DecisionFila[], ahora: Date) {
  let verificadas = 0;
  let noConfirmadas = 0;
  const pendientes = vivas.filter((v) => v.estado === "ejecutada" && v.ejecutadaAt && verificaPorEfecto(v.accion));

  const leerEntidad = async (tipo: "campaign" | "adset", id: string): Promise<FilaEntidad | null> => {
    const t = tipo === "campaign" ? adsCampaigns : adsAdsets;
    const [f] = await db
      .select({ syncedAt: t.syncedAt, platform: t.platform, status: t.status, dailyBudget: t.dailyBudget })
      .from(t)
      .where(eq(t.id, id))
      .limit(1);
    return f ? { syncedAt: f.syncedAt, platform: f.platform, status: f.status, dailyBudget: f.dailyBudget == null ? null : Number(f.dailyBudget) } : null;
  };

  for (const v of pendientes) {
    const accion = v.accion!;
    const ejecutadaAt = v.ejecutadaAt!;
    let veredictos: ReturnType<typeof verificarEfecto>[] = [];
    if (accion.tipo === "presupuesto" || accion.tipo === "pausar") {
      veredictos = [verificarEfecto(accion, ejecutadaAt, await leerEntidad(accion.entityType, accion.entityId), ahora)];
    } else if (accion.tipo === "duplicar") {
      const copiaId = String(accion.resultado?.efecto?.copiaId ?? "");
      veredictos = [verificarEfecto(accion, ejecutadaAt, copiaId ? await leerEntidad("adset", copiaId) : null, ahora)];
    } else if (accion.tipo === "mover_presupuesto") {
      // Las dos patas, cada una como un cambio de presupuesto propio.
      const efecto = (accion.resultado?.efecto ?? {}) as { desde?: { nuevo?: number }; hacia?: { nuevo?: number } };
      const patas: Array<[typeof accion.desde, number | undefined]> = [[accion.desde, efecto.desde?.nuevo], [accion.hacia, efecto.hacia?.nuevo]];
      for (const [e, nuevo] of patas) {
        if (nuevo == null) continue;
        const pseudo: Accion = { tipo: "presupuesto", entityType: e.entityType, entityId: e.entityId, nuevoDiario: nuevo };
        veredictos.push(verificarEfecto(pseudo, ejecutadaAt, await leerEntidad(e.entityType, e.entityId), ahora));
      }
    }
    if (veredictos.length === 0) continue;
    const malo = veredictos.find((x) => x.veredicto === "no_confirmada");
    if (malo && malo.veredicto === "no_confirmada") {
      await aplicar(db, { op: "no_confirmada", id: v.id, propuesta: null, nota: malo.nota }, new Map([[v.id, v]]), ahora);
      noConfirmadas += 1;
    } else if (veredictos.every((x) => x.veredicto === "verificar")) {
      await aplicar(db, { op: "verificar", id: v.id }, new Map(), ahora);
      verificadas += 1;
    }
  }
  return { verificadas, noConfirmadas };
}

export interface EnsayoMotor {
  reglas: ResumenMotor["reglas"];
  /** Lo que haría la corrida, sin hacerlo. */
  operaciones: Record<Operacion["op"], number>;
  /** Las propuestas de hoy, ordenadas por plata, para mirarlas a ojo. */
  propuestas: Array<Pick<Propuesta, "clientId" | "tipo" | "que" | "arsPorDia" | "responsable"> & { regla: string }>;
}

/**
 * Corre las reglas y planifica, SIN escribir nada. Es lo que se usa para
 * verificar el motor contra producción después de un deploy: muestra qué
 * decisiones abriría, cerraría o verificaría, sin tocar la tabla.
 */
export async function ensayarMotor(db: Db, ahora = new Date()): Promise<EnsayoMotor> {
  const resultados = await correrReglas(db, ahora);
  const vivas = await leerVivas(db);
  const ops = planificar(vivas as Viva[], resultados, ahora, await leerDescartadas(db));
  const operaciones: Record<Operacion["op"], number> = { insertar: 0, actualizar: 0, refrescar: 0, verificar: 0, no_confirmada: 0, vencer: 0, sin_confirmacion: 0 };
  for (const o of ops) operaciones[o.op] += 1;
  const propuestas = resultados
    .flatMap((r) => r.propuestas.map((p) => ({ regla: r.regla, clientId: p.clientId, tipo: p.tipo, que: p.que, arsPorDia: p.arsPorDia, responsable: p.responsable })))
    .sort((a, b) => (b.arsPorDia ?? -1) - (a.arsPorDia ?? -1));
  return {
    reglas: resultados.map((r) => ({ regla: r.regla, evaluada: r.evaluada, propuestas: r.propuestas.length, ...(r.nota ? { nota: r.nota } : {}) })),
    operaciones,
    propuestas,
  };
}

let corriendo: Promise<ResumenMotor> | null = null;

/** Una corrida completa. Si ya hay una en curso, devuelve esa misma. */
export function correrMotor(db: Db, ahora = new Date()): Promise<ResumenMotor> {
  if (!corriendo) {
    corriendo = correrMotorInterno(db, ahora).finally(() => {
      corriendo = null;
    });
  }
  return corriendo;
}

async function correrMotorInterno(db: Db, ahora: Date): Promise<ResumenMotor> {
  const inicio = new Date();
  const resultados = await correrReglas(db, ahora);
  const vivas = await leerVivas(db);
  const vivasPorId = new Map(vivas.map((v) => [v.id, v]));

  const ops = planificar(vivas as Viva[], resultados, ahora, await leerDescartadas(db));
  const conteo: Record<Operacion["op"], number> = { insertar: 0, actualizar: 0, refrescar: 0, verificar: 0, no_confirmada: 0, vencer: 0, sin_confirmacion: 0 };
  const incidentes: IncidenteNuevo[] = [];
  const nombres = new Map((await db.select({ id: clients.id, name: clients.name }).from(clients)).map((c) => [c.id, c.name.trim()]));
  for (const op of ops) {
    try {
      await aplicar(db, op, vivasPorId, ahora);
      conteo[op.op] += 1;
      // Un incidente se avisa cuando nace, cuando vuelve o cuando algo que ya
      // estaba en Hoy se vuelve incidente (saldo bajo → frenada, misma clave);
      // no mientras dura.
      const p =
        op.op === "insertar" || op.op === "no_confirmada"
          ? op.propuesta
          : op.op === "actualizar" && escalaAIncidente(vivasPorId.get(op.id) as Viva, op.propuesta)
            ? op.propuesta
            : null;
      if (p?.porque.nivel === 5) {
        incidentes.push({ cliente: nombres.get(p.clientId) ?? "Cliente", que: p.que, arsPorDia: p.arsPorDia, clave: p.clave, volvio: op.op === "no_confirmada" && !escalaAIncidente(vivasPorId.get(op.id) as Viva, p) });
      }
    } catch (e) {
      console.warn(`[decisiones] no se pudo aplicar ${op.op}:`, e instanceof Error ? e.message : e);
    }
  }
  const aviso = await avisarIncidentes(db, incidentes).catch((e) => {
    // Que falle el aviso no puede tumbar la corrida: el incidente ya está en Hoy.
    console.warn("[decisiones] no se pudo avisar los incidentes:", e instanceof Error ? e.message : e);
    return null;
  });

  // Piloto automático: lo que se puede hacer solo, se hace (si está prendido).
  const piloto = await import("../services/piloto-automatico.js")
    .then((m) => m.correrPiloto(db))
    .catch((e) => {
      console.warn("[decisiones] piloto automático falló:", e instanceof Error ? e.message : e);
      return null;
    });
  if (piloto) console.log(`[piloto] ${piloto.decisiones} acciones del motor hechas solas, ${piloto.tareas} tareas creadas en ClickUp, ${piloto.fallas} fallas`);

  const efecto = await verificarAccionesDePlataforma(db, await leerVivas(db), ahora).catch((e) => {
    console.warn("[decisiones] verificación por efecto falló:", e instanceof Error ? e.message : e);
    return { verificadas: 0, noConfirmadas: 0 };
  });

  const franjas = await listarDecisiones(db)
    .then(armarFranjas)
    .catch(() => null);
  const resumen: ResumenMotor = {
    inicio: inicio.toISOString(),
    fin: new Date().toISOString(),
    reglas: resultados.map((r) => ({ regla: r.regla, evaluada: r.evaluada, propuestas: r.propuestas.length, ...(r.nota ? { nota: r.nota } : {}) })),
    operaciones: conteo,
    efecto,
    incidentes: { nuevos: incidentes.length, aviso: aviso ? `${aviso.estado}${aviso.motivo ? ` (${aviso.motivo})` : ""}` : null },
    ...(franjas ? { plataParada: franjas.plataParada, clientesParados: franjas.clientesParados } : {}),
  };

  // Una entrada por corrida en el registro de actividad: qué cambió y qué
  // reglas no pudieron mirar.
  const [cualquiera] = await db.select({ id: clients.id }).from(clients).limit(1);
  const companyId = cualquiera ? await empresaDelCliente(db, cualquiera.id) : null;
  if (companyId) {
    await logActivity(db, {
      companyId,
      actorType: "system",
      actorId: "motor-decisiones",
      action: "decisiones.motor_corrido",
      entityType: "decisiones",
      entityId: "motor",
      details: resumen as unknown as Record<string, unknown>,
    }).catch((e) => console.warn("[decisiones] no se pudo registrar la corrida:", e instanceof Error ? e.message : e));
  }
  return resumen;
}

// ── Reloj ────────────────────────────────────────────────────────────────

/** Hora local de la corrida diaria: antes del resumen de las 9:00. */
export const HORA_CORRIDA = { hora: 8, minuto: 30 };

/** ¿Toca correr ahora? Una vez por día, a partir de las 8:30 de Buenos Aires. */
export function tocaCorrer(ahora: Date, ultimaCorrida: string | null): boolean {
  const hoy = fechaLocal(ahora);
  if (ultimaCorrida === hoy) return false;
  const partes = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(ahora);
  const hora = Number(partes.find((p) => p.type === "hour")?.value);
  const minuto = Number(partes.find((p) => p.type === "minute")?.value);
  return hora > HORA_CORRIDA.hora || (hora === HORA_CORRIDA.hora && minuto >= HORA_CORRIDA.minuto);
}

let reloj: ReturnType<typeof setInterval> | null = null;

/**
 * Programa la corrida diaria. `LMTM_MOTOR_DECISIONES=off` la apaga sin deploy.
 *
 * La última corrida se lee del registro de actividad y no de una variable en
 * memoria: un deploy a las 10:00 no tiene que volver a correr lo que ya corrió
 * a las 8:30. (No sirve mirar la decisión más nueva: una aprobación hecha a
 * las 8:10 la tocaría y el motor creería que ya corrió.)
 */
export function initMotorDecisiones(db: Db): void {
  if (reloj || process.env.LMTM_MOTOR_DECISIONES === "off") return;
  let ultima: string | null = null;
  const tick = async () => {
    const ahora = new Date();
    if (ultima == null) {
      const [r] = await db
        .select({ ultima: sql<string | null>`max(${activityLog.createdAt})` })
        .from(activityLog)
        .where(eq(activityLog.action, "decisiones.motor_corrido"))
        .catch(() => [{ ultima: null }]);
      ultima = r?.ultima ? fechaLocal(new Date(r.ultima)) : "";
    }
    if (!tocaCorrer(ahora, ultima || null)) return;
    ultima = fechaLocal(ahora);
    const res = await correrMotor(db, ahora).catch((e) => {
      console.warn("[decisiones] la corrida falló:", e instanceof Error ? e.message : e);
      return null;
    });
    if (res) console.log(`[decisiones] corrida: ${JSON.stringify(res.operaciones)}`);
    // El aviso de la cadena de publicación (medida por EFECTO: es lo único que habría cazado los 8 días de MAERS) sale
    // acá y no en db-maintenance, que corre a los 25 min de cada arranque: el 24/11 llegaba al resumen de las 9:00 con
    // la foto de 21 h antes y el primer post de la lista ya perdido. A las 8:30 entra fresco.
    await import("../services/cadena-publicacion.js")
      .then(({ avisarCadenaRota }) => avisarCadenaRota(db))
      .then((r) => {
        if (r.rotas || r.porPerder) console.log(`[decisiones] cadena de publicación: ${r.rotas} eslabones rotos, ${r.porPerder} posts por perderse en 7 días`);
      })
      .catch((e) => console.warn("[decisiones] el aviso de la cadena falló:", e instanceof Error ? e.message : e));
  };
  reloj = setInterval(() => void tick(), 10 * 60_000);
  setTimeout(() => void tick(), 2 * 60_000);
  console.log("[decisiones] motor programado (8:30 de Buenos Aires)");
}

export type { ResultadoEjecucion };
