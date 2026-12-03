// Las tareas de video y el plan de marketing de un cliente que no usa ClickUp (plan 30/11, etapa 5). Viven en la misma copia
// que ya leen los agentes (client_context_cache): lo que se carga acá lo ven sin cambiar nada más. En un cliente con ClickUp
// se miran y no se editan, porque la copia diaria pisaría el cambio.
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { clients } from "@paperclipai/db";
import { guardarCopia, leerCopia, sinClickUp, type Fuente, type TareaCopiada } from "./clickup-copia.js";

interface Columna { clave: string; nombre: string; tipo: "text" | "drop_down" | "labels"; opciones: string[]; largo?: boolean }
interface Lista { fuente: Fuente; estados: string[]; cerrados: string[]; columnas: Columna[] }

const MESES = ["ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO", "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE", "PLAN"];
const texto = (clave: string, nombre = clave, largo = false): Columna => ({ clave, nombre, tipo: "text", opciones: [], largo });
const una = (clave: string, opciones: string[], nombre = clave): Columna => ({ clave, nombre, tipo: "drop_down", opciones });

/** Las columnas y opciones que el equipo usa de verdad, leídas de la copia de ClickUp el 02/12. La clave es el nombre del campo allá. */
export const LISTAS: Record<"videos" | "plan", Lista> = {
  videos: {
    fuente: "clickup-videos",
    estados: ["concepto", "scriptwriting", "story boarding", "grabacion", "edicion", "edicion final", "enviado"],
    cerrados: ["enviado"],
    columnas: [
      texto("Gancho", "Gancho", true), texto("Descripcion", "Desarrollo", true), texto("Cierre de video", "Cierre", true), una("Canal", ["Redes", "META Ads"]),
      una("Categoria de video", ["Estructura", "UGC", "VSL", "Creativos", "Producto"], "Categoría"), texto("Copy o/y Subtitulo", "Copy o subtítulo", true),
      una("Revision cliente", ["REVISION MENOR", "APROBADO"], "Revisión del cliente"),
    ],
  },
  plan: {
    fuente: "clickup-plan-marketing",
    estados: ["Open", "pending", "in progress", "in review", "blocked", "completo", "Closed"],
    cerrados: ["completo", "Closed"],
    columnas: [
      una("Canal", ["Google Ads", "Redes", "META Ads", "Multipropósito", "Email Marketing", "Merchant center", "Meet", "Sitio web", "Mercado Libre", "Diseño gráfico", "Portales", "RRHH", "Linkedin", "Branding", "Google MyBusiness", "Eventos", "Whatsapp", "Clientes"]),
      una("Mes de publicacion", MESES, "Mes"),
      { clave: "Markerting Objetivos", nombre: "Objetivos", tipo: "labels", opciones: ["Comercial", "Branding", "META ADS", "Publicidad", "GOOGLE ADS", "Remarketing", "Contenido", "PMAX VIDEO", "PMAX  GRAFICO", "Organicos", "Merchant Center"] },
      una("Etapa de crecimiento", ["⭐", "⭐⭐", "⭐⭐⭐", "⭐⭐⭐⭐", "⭐⭐⭐⭐⭐"], "Etapa"), una("Esfuerzo", ["Push", "Pull"]),
      una("OKR", ["Incrementar el trafico al sitio web", "Aumentar el conocimiento de marca", "Incrementar Ventas", "Incrementar Seguidores", "Aumentar el trafico organico"]),
      texto("Prespuesto", "Presupuesto"),
    ],
  },
};
export const esLista = (x: string): x is keyof typeof LISTAS => Object.hasOwn(LISTAS, x);

export interface EntradaTarea { nombre?: string; estado?: string; vence?: string | null; texto?: string; campos?: Record<string, string> }

/** Puro. La tarea con los cambios puestos, o por qué no se puede guardar. */
export function aplicarTarea(actual: TareaCopiada | null, e: EntradaTarea, lista: Lista, ahora: string, id: string): TareaCopiada | { motivo: string } {
  const nombre = (e.nombre ?? actual?.nombre ?? "").trim().slice(0, 300);
  if (!nombre) return { motivo: "Falta el nombre." };
  const estado = e.estado ?? actual?.estado ?? lista.estados[0]!;
  if (estado !== actual?.estado && !lista.estados.includes(estado)) return { motivo: `«${estado}» no es un estado de esta lista.` };
  const vence = e.vence === undefined ? actual?.vence ?? null : e.vence ? new Date(e.vence) : null;
  if (vence instanceof Date && Number.isNaN(vence.getTime())) return { motivo: "La fecha no se entiende." };
  const campos = { ...(actual?.campos ?? {}) };
  for (const [k, v] of Object.entries(e.campos ?? {})) {
    if (!lista.columnas.some((c) => c.clave === k)) return { motivo: `Esta lista no tiene la columna «${k}».` };
    if (v.trim()) campos[k] = v.trim().slice(0, 20_000); else delete campos[k];
  }
  return {
    id: actual?.id ?? id, nombre, estado, cerrada: lista.cerrados.includes(estado), creada: actual?.creada ?? ahora, actualizada: ahora,
    vence: vence instanceof Date ? vence.toISOString() : vence, url: actual?.url ?? null, texto: (e.texto ?? actual?.texto ?? "").trim().slice(0, 20_000),
    etiquetas: actual?.etiquetas ?? [], campos,
  };
}

/** La lista de un cliente, lo último tocado primero. */
export async function listaPropia(db: Db, clientId: string, cual: keyof typeof LISTAS) {
  const { fuente, estados, columnas } = LISTAS[cual];
  const [[c], tareas] = await Promise.all([db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1), leerCopia(db, clientId, fuente)]);
  return { editable: sinClickUp(c?.metadata), estados, columnas, tareas: [...(tareas ?? [])].sort((a, b) => (b.actualizada ?? "").localeCompare(a.actualizada ?? "")) };
}

type Guardado = { ok: true; id: string } | { ok: false; motivo: string };

/** Cambia la lista con el cliente tomado: dos personas cargando a la vez no se pisan. */
async function cambiar(db: Db, clientId: string, cual: keyof typeof LISTAS, hacer: (tareas: TareaCopiada[]) => { tareas: TareaCopiada[]; id: string } | { motivo: string }): Promise<Guardado> {
  return db.transaction(async (t) => {
    const tx = t as unknown as Db;
    const [c] = await tx.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).for("update").limit(1);
    if (!sinClickUp(c?.metadata)) return { ok: false, motivo: "Este cliente todavía trabaja en ClickUp: se edita allá." };
    const r = hacer((await leerCopia(tx, clientId, LISTAS[cual].fuente)) ?? []);
    if ("motivo" in r) return { ok: false, motivo: r.motivo };
    await guardarCopia(tx, clientId, LISTAS[cual].fuente, "lmtm-os", r.tareas);
    return { ok: true, id: r.id };
  });
}

/** Guarda una tarea (id null = nueva). */
export const guardarTarea = (db: Db, clientId: string, cual: keyof typeof LISTAS, id: string | null, e: EntradaTarea): Promise<Guardado> =>
  cambiar(db, clientId, cual, (tareas) => {
    const actual = id ? tareas.find((t) => t.id === id) : null;
    if (id && !actual) return { motivo: "No encuentro esa tarea." };
    const nueva = aplicarTarea(actual ?? null, e, LISTAS[cual], new Date().toISOString(), `os-${crypto.randomUUID()}`);
    if ("motivo" in nueva) return nueva;
    return { id: nueva.id, tareas: actual ? tareas.map((t) => (t === actual ? nueva : t)) : [nueva, ...tareas] };
  });

export const quitarTarea = (db: Db, clientId: string, cual: keyof typeof LISTAS, id: string): Promise<Guardado> =>
  cambiar(db, clientId, cual, (tareas) => (tareas.some((t) => t.id === id) ? { id, tareas: tareas.filter((t) => t.id !== id) } : { motivo: "No encuentro esa tarea." }));
