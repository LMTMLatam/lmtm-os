// El pedido al Editor de video (02/12, a partir de las pruebas de Gustavo): carpetas, guion, archivos de referencia y si
// puede usar material de otro lado. Vive en la descripción de la tarea: la lee el agente y, en cada herramienta, el
// servidor, que no deja salir de las carpetas pedidas. Antes solo lo decía el prompt y «tomó crudos de cualquier lado».
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ItemNas } from "./nas.js";

export interface PedidoEditor {
  clienteNombre: string;
  clientId: string;
  rutas: string[];
  pedido: string;
  guion?: string;
  /** Lo que subieron desde el panel: la carpeta en REFERENCIAS y los archivos. */
  referencias?: { grupo: string; archivos: string[] } | null;
  /** true = puede completar con otro material del cliente. Por defecto, solo las carpetas pedidas. */
  completar?: boolean;
}

// ── la descripción de la tarea, ida y vuelta ─────────────────────────────────

/** Nada de lo que escribe una persona puede cerrar un bloque ni fingir una marca. */
const plano = (t: string) => t.replace(/<!--|-->/g, "").replace(/```/g, "'''").trim();

export function descripcionDelPedido(p: PedidoEditor): string {
  const solo = !p.completar;
  return [
    "Crudos para editar y dejar listos para redes.",
    "",
    `- Cliente: ${p.clienteNombre} (clientId \`${p.clientId}\`)`,
    ...p.rutas.map((r) => `- Carpeta del NAS: \`${r}\``),
    ...(p.referencias?.archivos.length ? [`- Archivos de referencia: ${p.referencias.archivos.join(", ")} <!-- referencias:${p.referencias.grupo} -->`] : []),
    "- Pedido, tal cual:",
    "",
    plano(p.pedido) || (p.guion ? "(sin indicaciones: una pieza por cada bloque del guion)" : "(sin indicaciones: sacá las piezas que el material permita, según los tipos de video del cliente)"),
    ...(p.guion ? ["", "## Guion", "", "```text", "<!-- guion -->", plano(p.guion), "<!-- /guion -->", "```"] : []),
    "",
    "## Cómo se trabaja este pedido",
    "- `lmtmCrudosPreparar` con la primera carpeta alcanza: trae los videos de todas (y de sus subcarpetas) y deja INVENTARIO.md.",
    ...(solo ? [
      "- **SOLO esos crudos.** <!-- solo-crudos --> No busques ni bajes videos ni fotos de otras carpetas, del Drive, de la web ni de otro pedido: el servidor los frena. De afuera, únicamente el logo y la tipografía de la marca. Lo que falte se dice como FALTA; no se tapa con otra toma, con la misma repetida ni con un panel de color.",
    ] : ["- Primero, esos crudos. Si algo no está ahí, podés completar con otro material del MISMO cliente, diciendo en el comentario qué tomaste y de dónde."]),
    ...(p.guion ? [
      "- **El guion manda:** el orden, las ideas y el gancho son los suyos (no propongas otros ganchos). INVENTARIO.md trae «Guion contra lo grabado»: qué toma le corresponde a cada línea y cuáles faltan. Las indicaciones de cámara («plano de la cocina») no se dicen: buscalas en «Qué se ve en cada uno».",
      "- Antes de editar, UN comentario con la tabla: línea del guion → archivo, toma y segundo → lo que se dice de verdad → OK, CAMBIA o FALTA.",
      "- En `fuente/guion.txt` van las frases tal como se dijeron, en el orden del guion. Una línea que FALTA sale del video y queda en el comentario: no la inventes ni la pongas como texto en pantalla. Si faltan más de la mitad, bloqueá la tarea con la lista de lo que hay que grabar.",
    ] : []),
    ...(p.referencias?.archivos.length ? [
      "- Los archivos de referencia quedan en `<carpeta>/referencias/` y descriptos en INVENTARIO.md. Son para copiar el estilo (ritmo, encuadre, textos, música): no van adentro del video, salvo que el pedido lo diga. Una tipografía se usa: copiala a `assets/marca/` y cargá `marca.fuente` y `marca.fuenteArchivo`.",
    ] : []),
    "- Entregá con armar.mjs (reel filmado): de ahí sale solo el proyecto editable para Premiere y DaVinci.",
  ].join("\n");
}

export interface LimitesDelPedido { rutas: string[]; solo: boolean; guion: string | null; referencias: { grupo: string; archivos: string[] } | null; texto: string }

/** Lo que el servidor necesita del pedido, leído de la descripción de la tarea. null si no es un pedido al Editor. */
export function leerPedido(descripcion: string | null | undefined): LimitesDelPedido | null {
  const t = descripcion ?? "";
  const rutas = [...t.matchAll(/^- Carpeta del NAS: `([^`\n]+)`$/gm)].map((m) => m[1]);
  if (!rutas.length) return null;
  const ref = /^- Archivos de referencia: (.+) <!-- referencias:([0-9a-f-]{36}) -->$/m.exec(t);
  return {
    rutas,
    solo: t.includes("<!-- solo-crudos -->"),
    guion: /<!-- guion -->\n([\s\S]*?)\n<!-- \/guion -->/.exec(t)?.[1] ?? null,
    referencias: ref ? { grupo: ref[2], archivos: ref[1].split(", ") } : null,
    texto: t,
  };
}

// ── solo esos crudos ─────────────────────────────────────────────────────────

/** Adentro de una de las carpetas pedidas. En las cámaras Sony, CLIP y SUB (los proxies) son los mismos crudos. */
export function esDelPedido(ruta: string, rutas: string[]): boolean {
  const sinSony = (r: string) => r.replace(/\/+$/, "").replace(/(\/M4ROOT)\/(CLIP|SUB)$/i, "$1");
  return rutas.some((r) => { const base = sinSony(r); return ruta === r || ruta === base || ruta.startsWith(`${base}/`); });
}

export const SOLO_ESOS = "Este pedido es SOLO con los crudos de sus carpetas: no se completa con otro material. Si algo no está ahí, ponelo como FALTA en la tarea.";
const DE_MARCA = /\b(logo|logos|isotipo|isologo|isologotipo|tipograf[ií]as?|fuentes?|fonts?|brandbook|marca)\b/i;

/** Por qué esta llamada se sale del pedido, o null si puede. (drive_bajar se mira aparte: hay que abrir el link.) */
export function fueraDelPedido(tool: string, p: { ruta?: string | null; q?: string }, l: LimitesDelPedido): string | null {
  if (!l.solo) return null;
  if (tool === "buscar_material") return SOLO_ESOS;
  if (tool === "nas_buscar") return DE_MARCA.test(p.q ?? "") ? null : SOLO_ESOS;
  if (tool === "crudos_preparar") return p.ruta && esDelPedido(p.ruta, l.rutas) ? null : `${SOLO_ESOS} Las carpetas: ${l.rutas.join(" · ")}`;
  if (tool === "nas_bajar") {
    const ruta = p.ruta ?? "";
    const deMarca = /\.(png|svg|jpe?g|webp|ttf|otf|woff2?)$/i.test(ruta) && DE_MARCA.test(ruta.replace(/[_\-./]/g, " "));
    return esDelPedido(ruta, l.rutas) || deMarca ? null : `${SOLO_ESOS} Las carpetas: ${l.rutas.join(" · ")}`;
  }
  return null;
}

// ── los videos de una carpeta, con sus subcarpetas ───────────────────────────

const ES_VIDEO = /\.(mp4|mov|mxf|m4v|mts|avi|mkv)$/i;
const NO_ES_CRUDO = /^(thmbnl|proxy|proxies|renders?|export(s|ados)?|terminados|\..*|@.*)$/i;

/**
 * Los videos de lo pedido: un archivo suelto o una carpeta con sus subcarpetas (3 niveles), sin lo exportado. En
 * M4ROOT (Sony) se usan los proxies livianos de SUB cuando están.
 */
export async function videosDeCrudos(ruta: string, listar: (r: string) => Promise<ItemNas[]>, nivel = 0): Promise<ItemNas[]> {
  const r = ruta.replace(/\/+$/, "");
  const videos = (xs: ItemNas[]) => xs.filter((i) => !i.carpeta && ES_VIDEO.test(i.nombre) && !i.nombre.startsWith("."));
  if (ES_VIDEO.test(r)) return videos(await listar(r.slice(0, r.lastIndexOf("/")) || "/")).filter((i) => i.ruta === r);
  if (/\/M4ROOT(\/CLIP)?$/i.test(r)) {
    const raiz = r.replace(/\/CLIP$/i, "");
    for (const sub of ["SUB", "CLIP"]) {
      const v = videos(await listar(`${raiz}/${sub}`).catch(() => []));
      if (v.length) return v;
    }
    return [];
  }
  const items = await listar(r);
  const todos = videos(items);
  if (nivel >= 3) return todos;
  for (const c of items.filter((i) => i.carpeta && !NO_ES_CRUDO.test(i.nombre))) todos.push(...await videosDeCrudos(c.ruta, listar, nivel + 1));
  return todos;
}

/** El nombre con que se baja cada uno: dos tarjetas de la misma cámara traen las dos un C0001. Sin «__»: vtool los saltea. */
export function nombresLocales(items: Array<Pick<ItemNas, "nombre" | "ruta">>): Map<string, string> {
  const usados = new Set<string>();
  const out = new Map<string, string>();
  for (const i of items) {
    const partes = i.ruta.split("/").slice(0, -1).reverse().filter((p) => !/^(CLIP|SUB|M4ROOT|PRIVATE)$/i.test(p));
    let nombre = i.nombre.replace(/_{2,}/g, "_");
    for (let k = 0; usados.has(nombre.toLowerCase()) && k < partes.length; k++) nombre = `${partes[k].replace(/_{2,}/g, "_")}-${nombre}`;
    for (let n = 2; usados.has(nombre.toLowerCase()); n++) nombre = `${n}-${i.nombre}`;
    usados.add(nombre.toLowerCase());
    out.set(i.ruta, nombre);
  }
  return out;
}

// ── archivos de referencia ───────────────────────────────────────────────────

export const REFERENCIAS = process.env.LMTM_VIDEO_REFERENCIAS ?? "/data/videos/referencias";
export const REFERENCIA_OK = /\.(jpe?g|png|webp|heic|mp4|mov|m4v|webm|mp3|wav|m4a|aac|ogg|ttf|otf|woff2?)$/i;
export const REFERENCIA_MAX_MB = 300;
const GRUPO = /^[0-9a-f-]{36}$/;

/** El nombre con que se guarda: sin carpetas ni comas (la coma separa los nombres en la tarea). */
export const nombreDeReferencia = (original: string) =>
  path.basename(original.replace(/\\/g, "/")).replace(/[^\p{L}\p{N} ._()-]/gu, "-").replace(/^[.\s]+/, "").slice(-120) || "archivo";

export const nuevoGrupo = (pedido: unknown) => (typeof pedido === "string" && GRUPO.test(pedido) ? pedido : randomUUID());

/** Los archivos que de verdad están: el nombre viene del navegador. */
export function referenciasSubidas(x: unknown): { grupo: string; archivos: string[] } | null {
  const r = (x ?? {}) as { grupo?: unknown; archivos?: unknown };
  if (typeof r.grupo !== "string" || !GRUPO.test(r.grupo) || !Array.isArray(r.archivos)) return null;
  const grupo = r.grupo;
  const archivos = r.archivos.filter((a): a is string => typeof a === "string" && a === nombreDeReferencia(a) && fs.existsSync(path.join(REFERENCIAS, grupo, a)));
  return archivos.length ? { grupo, archivos } : null;
}

/** Los de hace más de un mes se van: el pedido ya se entregó. */
export function limpiarReferencias(ahora = Date.now()): void {
  if (!fs.existsSync(REFERENCIAS)) return;
  for (const g of fs.readdirSync(REFERENCIAS)) {
    const dir = path.join(REFERENCIAS, g);
    if (GRUPO.test(g) && ahora - fs.statSync(dir).mtimeMs > 30 * 86_400_000) fs.rmSync(dir, { recursive: true, force: true });
  }
}
