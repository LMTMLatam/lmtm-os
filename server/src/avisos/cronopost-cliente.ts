// LMTM-OS: el cronopost al grupo del cliente con lo que cambió (pedido de Marcos, 08/12: «el equipo carga el sheet y
// no le manda el cronopost al cliente»; «la actualización debería ser real, desde el último mensaje»).
// Paso 1 (esto): la comparación y el texto, puros. Falta: guardar la foto al mandar, el aviso al grupo del equipo con
// el mensaje armado y el OK de una persona antes de escribir en el grupo del cliente (Marcos 08/12: «vamos con el equipo»).
import { fechaDePost } from "../services/cadena-publicacion.js";

/** Lo que importa de cada posteo para decirle al cliente qué cambió. Clave: el id de la tarea. */
export interface PosteoFoto { nombre: string; fecha: string; copy: string }
export type Foto = Record<string, PosteoFoto>;

export interface Cambios {
  nuevos: PosteoFoto[];
  movidos: Array<{ nombre: string; de: string; a: string }>;
  copy: PosteoFoto[];
  sacados: PosteoFoto[];
}

const igual = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/**
 * Puro. Qué cambió en el calendario desde la última foto que se le mandó al cliente. Solo lo que sale de `desde` en
 * adelante: lo ya publicado no es novedad. Sin foto anterior, todo lo que viene cuenta como nuevo.
 */
export function cambiosDelCrono(antes: Foto | null, ahora: Foto, desde: Date): Cambios {
  const futuro = (p: PosteoFoto) => new Date(p.fecha).getTime() >= desde.getTime();
  const previo = antes ?? {};
  const c: Cambios = { nuevos: [], movidos: [], copy: [], sacados: [] };
  for (const [id, p] of Object.entries(ahora)) {
    const a = previo[id];
    if (!futuro(p) && !(a && futuro(a))) continue;
    if (!a) c.nuevos.push(p);
    else if (new Date(a.fecha).getTime() !== new Date(p.fecha).getTime()) c.movidos.push({ nombre: p.nombre, de: a.fecha, a: p.fecha });
    else if (!igual(a.copy, p.copy)) c.copy.push(p);
  }
  for (const [id, a] of Object.entries(previo)) if (!ahora[id] && futuro(a)) c.sacados.push(a);
  const porFecha = (x: PosteoFoto, y: PosteoFoto) => new Date(x.fecha).getTime() - new Date(y.fecha).getTime();
  c.nuevos.sort(porFecha);
  c.copy.sort(porFecha);
  c.sacados.sort(porFecha);
  c.movidos.sort((x, y) => new Date(x.a).getTime() - new Date(y.a).getTime());
  return c;
}

/** Puro. El mensaje para el grupo del cliente, o null si no cambió nada (Marcos: si no hay novedades, no se manda). */
export function mensajeCronopost(link: string, c: Cambios): string | null {
  const dia = (iso: string) => fechaDePost(iso);
  const lineas = [
    ...c.nuevos.map((p) => `• Nuevo: «${p.nombre}» para el ${dia(p.fecha)}`),
    ...c.movidos.map((m) => `• Cambió de fecha: «${m.nombre}» pasa del ${dia(m.de)} al ${dia(m.a)}`),
    ...c.copy.map((p) => `• Actualizamos el texto de «${p.nombre}» (${dia(p.fecha)})`),
    ...c.sacados.map((p) => `• Sacamos «${p.nombre}» del ${dia(p.fecha)}`),
  ];
  if (!lineas.length) return null;
  return ["¡Hola! Te dejamos el cronopost actualizado:", link, "", "Novedades desde el último que te pasamos:", ...lineas].join("\n");
}
