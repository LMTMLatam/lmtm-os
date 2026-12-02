// El kit de marca de cada cliente (02/12): las carpetas «Assets_<cliente>» que arma el equipo en Drive, con los logos
// oficiales, las tipografías, los íconos y las placas. Ya entraban al índice de material, pero perdidas entre miles de
// archivos. Acá se separan: se ven en la ficha y, con LMTM_ASSETS=on, encabezan el material de la guía de los agentes.
import type { ArchivoDrive, IndiceDrive } from "./guia-contenido.js";

interface Carpeta { id: string; ruta: string }

/**
 * Puro. Las carpetas del kit de ESTE cliente: la cargada a mano (`assetsCarpeta`) y solo esa, o las «Assets_algo» que llevan
 * su nombre. Una carpeta «assets» a secas (la de una web) no cuenta. «Luz y Fuerza Mar del Plata» también encontraba la de
 * «Luz y Fuerza SB», que es otro hotel (02/12): para esos casos está la cargada a mano.
 */
export const raicesDelKit = (carpetas: Carpeta[], propia: string | null): Carpeta[] =>
  carpetas.filter((c) => (propia ? c.id === propia : /(^|\/)assets?[ _-]+[^/]+$/i.test(c.ruta)));

/** Puro. En cuál de esas carpetas está un archivo. */
export const raizDe = (ruta: string, raices: Carpeta[]): Carpeta | undefined => raices.find((r) => ruta === r.ruta || ruta.startsWith(`${r.ruta}/`));

const esTipografia = (n: string) => /\.(ttf|otf|woff2?)$/i.test(n);

export interface GrupoDelKit { nombre: string; archivos: ArchivoDrive[] }
export interface KitDeMarca { carpetas: Array<{ id: string; ruta: string }>; total: number; logos: ArchivoDrive[]; tipografias: ArchivoDrive[]; grupos: GrupoDelKit[] }

/** Puro. El kit de un cliente a partir de su índice de Drive, o null si no tiene. Los grupos son las subcarpetas del kit. */
export function kitDeMarca(ix: Pick<IndiceDrive, "archivos" | "kit"> | null | undefined): KitDeMarca | null {
  const carpetas = ix?.kit ?? [];
  const archivos = (ix?.archivos ?? []).filter((a) => raizDe(a.ruta, carpetas));
  if (archivos.length === 0) return null;
  const grupos = new Map<string, ArchivoDrive[]>();
  for (const a of archivos) {
    const sub = a.ruta.slice(raizDe(a.ruta, carpetas)!.ruta.length + 1).split("/")[0] || "sueltos";
    const nombre = esTipografia(a.n) ? "Tipografías" : sub.replace(/[_-]+/g, " ").trim();
    (grupos.get(nombre) ?? grupos.set(nombre, []).get(nombre)!).push(a);
  }
  const orden = (n: string) => (/logo/i.test(n) ? 0 : n === "Tipografías" ? 1 : 2);
  return {
    carpetas, total: archivos.length,
    logos: archivos.filter((a) => a.tipo === "logo" || /logo/i.test(a.ruta)),
    tipografias: archivos.filter((a) => esTipografia(a.n)),
    grupos: [...grupos].map(([nombre, lista]) => ({ nombre, archivos: lista.sort((a, b) => a.n.localeCompare(b.n, "es", { numeric: true })) }))
      .sort((a, b) => orden(a.nombre) - orden(b.nombre) || a.nombre.localeCompare(b.nombre, "es")),
  };
}

/** Puro. El bloque de la guía de los agentes. `etiqueta` es cómo la guía muestra un archivo (con su id). */
export function bloqueDelKit(kit: KitDeMarca, etiqueta: (a: ArchivoDrive) => string): string[] {
  const L = ["", "## Kit de marca del cliente (lo armó el equipo: usalo ANTES que cualquier otro logo, tipografía o ícono)"];
  if (kit.logos.length) L.push("Logos oficiales. Elegí la versión que contraste con el fondo; no los redibujes ni les cambies el color:", ...kit.logos.slice(0, 12).map(etiqueta));
  if (kit.tipografias.length) L.push("Tipografías de la marca (bajalas y usalas, no las reemplaces por una parecida):", ...kit.tipografias.slice(0, 10).map(etiqueta));
  for (const g of kit.grupos) {
    const resto = g.archivos.filter((a) => !kit.logos.includes(a) && !kit.tipografias.includes(a));
    if (resto.length) L.push(`${g.nombre} (${resto.length}):`, ...resto.slice(0, 5).map(etiqueta));
  }
  return L;
}
