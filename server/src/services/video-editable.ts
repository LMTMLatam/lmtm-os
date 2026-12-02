// El proyecto editable de un reel filmado (02/12): la secuencia para Premiere y DaVinci, para que una corrección la haga
// una persona en vez de gastar créditos del Editor. Sale del proyecto guardado al entregar; no usa ningún modelo.
//
//   V   los cortes sobre los crudos del NAS, con su encuadre (y la imagen sostenida del cierre). Si el crudo no llena el
//       cuadro vertical, abajo va una pista más con la toma terminada: pone el fondo desenfocado
//   V+1 la gráfica (títulos, tarjetas, insertos, cierre) con fondo transparente
//   A1  la voz limpia, cortada y enlazada con la imagen · A2 la voz cruda, apagada · A3 música · A4 efectos, apagados
//
// Los crudos no viajan (son GB): el XML apunta a su ruta del NAS y el programa los vuelve a vincular.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Db } from "@paperclipai/db";
import { agentDeliverables, clients } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";

const run = promisify(execFile);
const ff = (...a: string[]) => run("ffmpeg", ["-v", "error", "-y", ...a], { maxBuffer: 1 << 24, timeout: 10 * 60_000 });

export interface Clip { archivo: string; desde: number; hasta: number; en: number; escala?: number; enlace?: number; ganancia?: number; activo?: boolean; canal?: number }
export interface Armado {
  nombre: string; formato: string; fps: number; video: Clip[][]; audio: Clip[][];
  info: Record<string, [number, number, number, boolean]>; rutas: Record<string, string>; palabras?: Array<[number, number, string]>;
}

/** Lo que ya se midió del proyecto. Pura: de acá salen las pistas. */
export interface Partes {
  nombre: string;
  /** Carpeta del zip: los archivos que viajan quedan en <carpeta>/media. */
  carpeta: string;
  /** Duración de la toma ya cortada (sin la cola del cierre). */
  toma: number;
  cortes: number[];
  cola: number;
  /** El armado que dejó vtool; null en voz en off + tomas o en un reel anterior al 02/12. */
  base: Armado | null;
  musica: { archivo: string; dur: number; volDb: number } | null;
  efectos: boolean;
  grafica: number | null;
  palabras: Array<[number, number, string]>;
  premiere: boolean;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function armarEditable(p: Partes): Armado {
  const m = (n: string) => `media/${n}`;
  const rutas: Record<string, string> = {};
  const viaja = (n: string) => { rutas[m(n)] = `/${p.carpeta}/media/${n}`; return m(n); };
  // La página agranda la toma 7 % en un corte sí y otro no (plantilla-filmado.mjs): se repite acá como escala del clip.
  const zoom = (en: number) => (p.cortes.filter((c) => c <= en + 0.05).length % 2 ? 1.07 : 1);
  const bordes = [0, ...p.cortes.filter((c) => c > 0 && c < p.toma - 0.05), p.toma];
  const tramos: Clip[] = p.base?.video[0]?.length
    ? p.base.video[0]
    : bordes.slice(0, -1).map((b, i) => ({ archivo: "", desde: b, hasta: bordes[i + 1], en: b }));

  const info: Armado["info"] = {};
  const v1: Clip[] = [], fondo: Clip[] = [], voz: Clip[] = [], cruda: Clip[] = [];
  tramos.forEach((t, i) => {
    const largo = t.hasta - t.desde;
    const deLaToma = { desde: r3(t.en), hasta: r3(Math.min(p.toma, t.en + largo)), en: t.en, enlace: i };
    const nas = p.base?.rutas[t.archivo];
    const medidas = p.base?.info[t.archivo];
    if (nas && medidas) {
      rutas[nas] = nas;
      info[nas] = medidas;
      v1.push({ archivo: nas, desde: t.desde, hasta: t.hasta, en: t.en, escala: Math.round((t.escala ?? 100) * zoom(t.en) * 100) / 100, enlace: i });
      const llena = (medidas[1] * (t.escala ?? 100)) / 100 >= 1078 && (medidas[2] * (t.escala ?? 100)) / 100 >= 1918;
      if (!llena) fondo.push({ archivo: viaja("toma.mp4"), ...deLaToma, escala: 100 * zoom(t.en) });
      if (medidas[3]) cruda.push({ archivo: nas, desde: t.desde, hasta: t.hasta, en: t.en, enlace: i, activo: false });
    } else {
      // Sin el original en el NAS (vino por Drive, voz en off): el tramo sale de la toma ya armada.
      v1.push({ archivo: viaja("toma.mp4"), ...deLaToma, escala: 100 * zoom(t.en) });
    }
    voz.push({ archivo: viaja("voz-limpia.wav"), ...deLaToma });
  });
  if (p.cola > 0.05) v1.push({ archivo: viaja("cola.mp4"), desde: 0, hasta: p.cola, en: p.toma, escala: 100 * zoom(p.toma) });

  const fin = p.toma + p.cola;
  const musica: Clip[] = [];
  if (p.musica) {
    for (let t = 0; t < fin - 0.05; t += p.musica.dur) {
      musica.push({ archivo: viaja(p.musica.archivo), desde: 0, hasta: r3(Math.min(p.musica.dur, fin - t)), en: r3(t), ganancia: 10 ** (p.musica.volDb / 20) });
    }
  }
  // La voz limpia ya trae los efectos mezclados: la pista suelta va apagada, por si los quieren mover.
  const efectos: Clip[] = p.efectos ? [{ archivo: viaja("efectos.wav"), desde: 0, hasta: p.toma, en: 0, activo: false }] : [];
  // Premiere escribe cada pista estéreo como dos (izquierda y derecha); DaVinci, como una.
  const estereo = (pista: Clip[]) => (p.premiere ? [1, 2].map((canal) => pista.map((c) => ({ ...c, canal }))) : [pista]);
  return {
    nombre: p.nombre, formato: "9:16", fps: p.base?.fps ?? 30,
    video: [...(fondo.length ? [fondo] : []), v1, ...(p.grafica ? [[{ archivo: viaja("grafica.mov"), desde: 0, hasta: p.grafica, en: 0 }]] : [])],
    audio: [...estereo(voz), cruda, ...estereo(musica), ...estereo(efectos)].filter((x) => x.length),
    info, rutas, palabras: p.palabras,
  };
}

export function leeme(p: { titulo: string; crudos: string[]; toma: boolean; fondo: boolean; grafica: boolean; musica: boolean; efectos: boolean }): string {
  return [
    `${p.titulo}: proyecto editable`,
    "",
    "PREMIERE",
    "1. Descomprimí esta carpeta entera en tu PC.",
    "2. Archivo > Importar > el archivo que termina en «- Premiere.xml».",
    "3. Pide los archivos que no encuentra: elegí uno y marcá «Volver a vincular otros automáticamente».",
    "",
    "DAVINCI RESOLVE",
    "1. Descomprimí esta carpeta entera en tu PC.",
    "2. File > Import > Timeline > el archivo que termina en «- DaVinci.xml».",
    "3. Si algo queda en rojo: clic derecho en el Media Pool > Relink Selected Clips > la carpeta del crudo o «media».",
    "",
    ...(p.crudos.length ? ["DÓNDE ESTÁN LOS CRUDOS (en el NAS, no viajan acá)", ...p.crudos.map((c) => `- ${c}`), ""] : []),
    "QUÉ HAY EN CADA PISTA",
    ...(p.fondo ? ["- V1: el fondo desenfocado de las tomas que no llenan el cuadro vertical."] : []),
    `- ${p.fondo ? "V2" : "V1"}: los cortes${p.crudos.length ? " sobre los crudos: se pueden alargar, correr o cambiar por otra toma" : ""}.`,
    ...(p.toma ? ["  Los tramos de «toma.mp4» ya vienen recortados (el original no está en el NAS): se acortan, no se alargan."] : []),
    ...(p.grafica ? ["- La pista de arriba: títulos, tarjetas e insertos con fondo transparente. Es UN video: para cambiar un texto, cortá ese pedazo y escribilo en el programa."] : ["- La capa de títulos no se pudo generar: está en el video entregado."]),
    "- Voz: la limpia, cortada igual que la imagen. Debajo, apagada, la original de cámara.",
    ...(p.musica ? ["- Música: a volumen fijo. En el video entregado, además, baja cuando se habla."] : ["- Sin pista de música aparte."]),
    ...(p.efectos ? ["- Efectos: apagados, porque la voz limpia ya los trae. Si los prendés, se escuchan dos veces."] : []),
    "- El archivo .srt son los subtítulos: se importan aparte, si los querés.",
  ].join("\r\n");
}

const duracion = async (f: string) =>
  Number((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f])).stdout.trim()) || 0;

const PLANTILLA = [process.env.LMTM_VIDEO_SKILLS, "/app/video-skills", path.resolve(process.cwd(), "../docker/video-skills")]
  .filter((d): d is string => !!d).map((d) => path.join(d, "lmtm-video", "plantilla", "plantilla-filmado.mjs"));

/** ¿De este proyecto guardado se puede sacar el editable? Los de voz generada (sin toma filmada), no. */
export const tieneEditable = (proyecto: unknown): proyecto is string =>
  typeof proyecto === "string" && ["filmado.json", "assets/base/base.mp4", "assets/base/origen.mp4"].every((f) => fs.existsSync(path.join(proyecto, f)));

/** Arma el zip desde el proyecto guardado y devuelve su ruta. `render` hace la gráfica transparente (.mov) de un proyecto. */
export async function zipEditable(proyecto: string, titulo: string, trabajo: string, render: (dir: string) => Promise<string>): Promise<string> {
  const S = JSON.parse(fs.readFileSync(path.join(proyecto, "filmado.json"), "utf8")) as {
    cortes?: number[]; editable?: { cola: number; musica: string | null; volMusica: number; palabras: Array<[number, number, string]> };
  };
  const b = (n: string) => path.join(proyecto, "assets", "base", n);
  const nombre = titulo.normalize("NFC").replace(/[^\p{L}\p{N} _()-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 70) || "Video";
  const carpeta = `${nombre} - EDITABLE`;
  const dir = path.join(trabajo, carpeta);
  const media = path.join(dir, "media");
  fs.mkdirSync(media, { recursive: true });

  let base: Armado | null = null;
  try { base = JSON.parse(fs.readFileSync(b("base.premiere.json"), "utf8")) as Armado; } catch { /* voz en off + tomas, o anterior al 02/12 */ }
  // El archivo dura un par de cuadros más que sus cortes: sin esto quedaban en negro antes del cierre.
  const ultimo = base?.video[0]?.at(-1);
  const toma = Math.min(await duracion(b("origen.mp4")), ultimo ? r3(ultimo.en + ultimo.hasta - ultimo.desde) : Infinity);
  const cola = Math.max(0, r3((await duracion(b("base.mp4"))) - toma));
  await ff("-i", b("origen.mp4"), "-vn", "-ac", "2", "-ar", "48000", path.join(media, "voz-limpia.wav"));
  if (cola > 0.05) await ff("-ss", String(toma), "-i", b("base.mp4"), "-an", "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", path.join(media, "cola.mp4"));
  const musicaSrc = S.editable?.musica ? path.join(proyecto, S.editable.musica) : null;
  const musica = musicaSrc && fs.existsSync(musicaSrc)
    ? { archivo: `musica${path.extname(musicaSrc)}`, dur: await duracion(musicaSrc), volDb: S.editable!.volMusica }
    : null;
  if (musica) fs.copyFileSync(musicaSrc!, path.join(media, musica.archivo));
  const efectos = fs.existsSync(b("base.efectos.wav"));
  if (efectos) fs.copyFileSync(b("base.efectos.wav"), path.join(media, "efectos.wav"));

  // La gráfica, sobre una copia: el proyecto guardado sigue igual para «Pedir cambios».
  let grafica: number | null = null;
  try {
    const copia = path.join(trabajo, "grafica");
    fs.cpSync(proyecto, copia, { recursive: true, filter: (x) => !/[\\/](base|con-cola|origen)\.mp4$|[\\/]assets[\\/](planos|voces)$/.test(x) });
    const plantilla = PLANTILLA.find((f) => fs.existsSync(f));
    if (!plantilla) throw new Error("no está plantilla-filmado.mjs");
    await run("node", [plantilla, "filmado.json", "--grafica"], { cwd: copia });
    const mov = await render(copia);
    const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt", "-of", "csv=p=0", mov]);
    if (!stdout.trim().startsWith("yuva")) throw new Error(`el render vino sin transparencia (${stdout.trim()})`);
    // Como sale del render pesa el doble, sin diferencia a la vista.
    await ff("-i", mov, "-c:v", "prores_ks", "-profile:v", "4444", "-qscale:v", "20", "-alpha_bits", "8", "-vendor", "apl0", "-pix_fmt", "yuva444p10le", path.join(media, "grafica.mov"));
    grafica = await duracion(path.join(media, "grafica.mov"));
  } catch (e) {
    console.warn("[editable] sin la capa de gráfica:", e instanceof Error ? e.message.slice(0, 500) : e);
  }

  let palabras = S.editable?.palabras ?? [];
  if (!palabras.length) {
    try { palabras = (JSON.parse(fs.readFileSync(b("base.palabras.json"), "utf8")) as { words: Array<{ word: string; start: number; end: number }> }).words.map((w) => [w.start, w.end, w.word.trim()]); } catch { /* sin subtítulos */ }
  }
  const partes = { nombre, carpeta, toma, cortes: S.cortes ?? [], cola, base, musica, efectos, grafica, palabras };
  let armado: Armado | null = null;
  for (const programa of ["Premiere", "DaVinci"]) {
    armado = armarEditable({ ...partes, premiere: programa === "Premiere" });
    if (armado.rutas["media/toma.mp4"]) fs.copyFileSync(b("origen.mp4"), path.join(media, "toma.mp4"));
    const json = path.join(dir, `${nombre} - ${programa}.json`);
    fs.writeFileSync(json, JSON.stringify(armado));
    await run("vtool", ["premiere", json], { timeout: 120_000 });
    fs.rmSync(json);
  }
  // Los subtítulos son los mismos en los dos: uno solo.
  fs.rmSync(path.join(dir, `${nombre} - DaVinci.srt`), { force: true });
  const srt = path.join(dir, `${nombre} - Premiere.srt`);
  if (fs.existsSync(srt)) fs.renameSync(srt, path.join(dir, `${nombre}.srt`));
  fs.writeFileSync(path.join(dir, "LEEME.txt"), "﻿" + leeme({
    titulo, crudos: Object.keys(armado!.info).sort(), toma: armado!.video.at(grafica != null ? -2 : -1)!.some((c) => c.archivo === "media/toma.mp4"), fondo: armado!.video.length > (grafica != null ? 2 : 1), grafica: grafica != null, musica: !!musica, efectos,
  }));
  const zip = path.join(trabajo, `${carpeta}.zip`);
  await run("python3", ["-m", "zipfile", "-c", zip, carpeta], { cwd: trabajo, timeout: 10 * 60_000 });
  return zip;
}

export interface EstadoEditable { estado: "armando" | "listo" | "fallo"; link?: string; error?: string; desde: string }

/** Se cortó a la mitad (un deploy): pasado este rato se puede volver a pedir. */
export const armandoDeVerdad = (e: EstadoEditable | null | undefined, ahora = Date.now()) =>
  e?.estado === "armando" && ahora - Date.parse(e.desde) < 45 * 60_000;

/** Arma el editable de una pieza entregada y lo deja en Drive, al lado del video. Nunca tira: el estado queda en la pieza. */
export async function entregarEditable(db: Db, deliverableId: string, render: (dir: string) => Promise<string>): Promise<EstadoEditable> {
  const desde = new Date().toISOString();
  const anotar = async (e: EstadoEditable) => {
    await db.update(agentDeliverables)
      .set({ metadata: sql`coalesce(${agentDeliverables.metadata}, '{}'::jsonb) || ${JSON.stringify({ editable: e })}::jsonb` })
      .where(eq(agentDeliverables.id, deliverableId));
    return e;
  };
  const trabajo = fs.mkdtempSync(path.join(os.tmpdir(), "editable-"));
  try {
    const [d] = await db.select({ title: agentDeliverables.title, clientId: agentDeliverables.clientId, metadata: agentDeliverables.metadata, cliente: clients.name })
      .from(agentDeliverables).innerJoin(clients, eq(clients.id, agentDeliverables.clientId)).where(eq(agentDeliverables.id, deliverableId)).limit(1);
    const proyecto = (d?.metadata as { proyecto?: unknown } | undefined)?.proyecto;
    if (!d?.clientId || !tieneEditable(proyecto)) throw new Error("ya no está guardado el proyecto de este video");
    await anotar({ estado: "armando", desde });
    const zip = await zipEditable(proyecto, d.title.replace(/^Video: /, ""), trabajo, render);
    const { subirDesdeUrl } = await import("./contenido-drive.js");
    const { pathToFileURL } = await import("node:url");
    const { link } = await subirDesdeUrl(db, { clientId: d.clientId, clienteNombre: d.cliente, url: pathToFileURL(zip).href, nombreArchivo: path.basename(zip), destino: "videos", mime: "application/zip" });
    return await anotar({ estado: "listo", link, desde });
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    console.warn(`[editable] ${deliverableId}: ${error}`);
    return await anotar({ estado: "fallo", error, desde });
  } finally {
    fs.rmSync(trabajo, { recursive: true, force: true });
  }
}
