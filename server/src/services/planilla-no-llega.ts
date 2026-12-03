// Planillas que no llegan a ClickUp. El script de cada cliente termina «COMPLETED» aunque no haga nada: HANSHI estuvo del
// 06/11 al 30/11 sin crear posteos porque la pestaña cambió de nombre, y Hotel Libertador dos meses sin mandar lo que el
// equipo corregía. El monitor de scripts mira si corrió; esto mira si lo que dice la planilla está en el calendario.
//
// Solo lee. Se corre una vez por día después de las 12 (los scripts corren entre las 10 y las 11). Una diferencia se acusa
// si ya estaba hace 20 horas: lo que el equipo cambió hoy a la tarde entra mañana y no es una falla.
import { and, eq, gte, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { calendarioPosteos, clientContextCache, clients } from "@paperclipai/db";
import { clienteReal } from "./intel-common.js";
import { cargaPropia } from "./calendario-propio.js";
import type { Hallazgo } from "./salud-posteos.js";

const DIA = 86_400_000;
const FUENTE = "planilla-diferencias";
const norm = (s: unknown) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim().toUpperCase();

export interface FilaPlanilla { nombre: string; dia: string; hora: string | null; aprobado: boolean; copy: string; id: string }
export interface EnCalendario { tareaId: string; nombre: string; dia: string; hora: string; aprobado: boolean }

/** Puro. Las filas con fecha de una pestaña Cronopost. null: no se reconoce la cabecera. El nombre, si su columna quedó sin título, es la primera. */
export function leerCronopost(valores: string[][]): FilaPlanilla[] | null {
  const i = valores.findIndex((f) => f.some((x) => norm(x) === "DIA DE PUBLICACION"));
  if (i < 0) return null;
  const cab = valores[i]!.map(norm);
  const col = (n: string) => cab.indexOf(n);
  const [dia, hora, apr, copy, id] = ["DIA DE PUBLICACION", "HORARIO", "APROBACION DE CLIENTE", "COPY O/Y SUBTITULO", "TASK ID"].map(col) as [number, number, number, number, number];
  const nombre = Math.max(0, col("NOMBRE"));
  const v = (f: string[], c: number) => (c < 0 ? "" : String(f[c] ?? "").trim());
  return valores.slice(i + 1).flatMap((f) => {
    const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(v(f, dia));
    if (!m) return [];
    const h = /(\d{1,2})[:.](\d{2})/.exec(v(f, hora));
    return [{
      nombre: v(f, nombre), dia: `${m[3]!.length === 2 ? `20${m[3]}` : m[3]}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`,
      hora: h ? `${h[1]!.padStart(2, "0")}:${h[2]}` : null, aprobado: /APROBADO/.test(norm(v(f, apr))), copy: v(f, copy), id: v(f, id),
    }];
  });
}

const corta = (dia: string) => `${dia.slice(8, 10)}/${dia.slice(5, 7)}`;

/** Puro. Lo que la planilla dice y el calendario no, para los días entre `desde` y `hasta` (AAAA-MM-DD). Una frase por posteo. */
export function noLlegaron(filas: FilaPlanilla[], calendario: EnCalendario[], desde: string, hasta: string): string[] {
  const usados = new Set<string>();
  return filas.filter((f) => f.dia >= desde && f.dia <= hasta && f.nombre && f.copy).flatMap((f) => {
    const p = calendario.find((x) => f.id && x.tareaId === f.id) ?? calendario.find((x) => !usados.has(x.tareaId) && norm(x.nombre) === norm(f.nombre));
    if (!p) return [`«${f.nombre}» (${corta(f.dia)}) no está en ClickUp`];
    usados.add(p.tareaId);
    if (p.dia !== f.dia || (f.hora && p.hora !== f.hora)) return [`«${f.nombre}» es el ${corta(f.dia)}${f.hora ? ` ${f.hora}` : ""} en la planilla y el ${corta(p.dia)} ${p.hora} en ClickUp`];
    return f.aprobado && !p.aprobado ? [`«${f.nombre}» (${corta(f.dia)}) está aprobado en la planilla y no en ClickUp`] : [];
  });
}

/** Puro. La pestaña que el script busca no está: cómo se llama la que se le parece. */
export function pestanaParecida(busca: string, hay: string[]): string | null {
  return hay.find((h) => norm(h) === norm(busca)) ?? hay.find((h) => norm(h).startsWith(norm(busca).slice(0, 6))) ?? null;
}

export async function planillasQueNoLlegan(db: Db, ahora = new Date()): Promise<Hallazgo[]> {
  const { scriptGetContent, sheetsMetadata, sheetsRead } = await import("@paperclipai/mcp-google");
  const lista = await db.select({ id: clients.id, name: clients.name, metadata: clients.metadata }).from(clients).where(and(clienteReal(), sql`${clients.metadata}->>'redesScriptId' is not null`));
  const dia = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
  const [desde, hasta] = [dia(ahora), dia(new Date(ahora.getTime() + 10 * DIA))];
  const out: Hallazgo[] = [];
  for (const c of lista) {
    if (cargaPropia(c.metadata)) continue;
    const cliente = c.name.trim();
    try {
      const s = (await scriptGetContent({ scriptId: (c.metadata as { redesScriptId: string }).redesScriptId })) as { files?: Array<{ type: string; source: string }> };
      const src = (s.files ?? []).filter((f) => f.type === "SERVER_JS").map((f) => f.source).join("\n");
      const spreadsheetId = /spreadsheetId:\s*["']([\w-]{20,})["']/.exec(src)?.[1];
      const hoja = /sheetName:\s*["']([^"']+)["']/.exec(src)?.[1] ?? "Cronopost";
      if (!spreadsheetId) continue;
      const meta = (await sheetsMetadata({ spreadsheetId })) as { sheets?: Array<{ properties?: { title?: string } }> };
      const hojas = (meta.sheets ?? []).map((h) => h.properties?.title ?? "");
      if (!hojas.includes(hoja)) {
        const otra = pestanaParecida(hoja, hojas);
        out.push({
          tipo: "planilla_no_llega", clientId: c.id, cliente, grave: true, clave: `pestana:${c.id}:${hoja}`,
          que: `Renombrar la pestaña de la planilla de ${cliente}: tiene que llamarse «${hoja}»${otra ? ` y se llama «${otra}»` : ""}`,
          detalle: "El script no la encuentra y termina sin avisar: nada de lo que se cargue en esa planilla llega a ClickUp, y no se publica.",
        });
        continue;
      }
      const filas = leerCronopost(((await sheetsRead({ spreadsheetId, range: `'${hoja}'!A1:AZ3000` })) as { values?: string[][] }).values ?? []);
      if (!filas) continue;
      const local = sql<string>`to_char(${calendarioPosteos.fecha} at time zone 'America/Argentina/Buenos_Aires', 'YYYY-MM-DD HH24:MI')`;
      const cal = await db.select({ tareaId: calendarioPosteos.tareaId, nombre: calendarioPosteos.nombre, cuando: local, aprobacion: calendarioPosteos.aprobacion }).from(calendarioPosteos)
        .where(and(eq(calendarioPosteos.clientId, c.id), gte(calendarioPosteos.fecha, new Date(ahora.getTime() - 60 * DIA)), lte(calendarioPosteos.fecha, new Date(ahora.getTime() + 90 * DIA))));
      const dif = noLlegaron(filas, cal.map((p) => ({ tareaId: p.tareaId, nombre: p.nombre, dia: p.cuando.slice(0, 10), hora: p.cuando.slice(11), aprobado: /aprobad/i.test(p.aprobacion ?? "") })), desde, hasta);

      // Desde cuándo está cada diferencia. Lo que ya no está, se olvida.
      const donde = and(eq(clientContextCache.clientId, c.id), eq(clientContextCache.source, FUENTE));
      const [previa] = await db.select({ payload: clientContextCache.payload }).from(clientContextCache).where(donde).limit(1);
      const antes = (previa?.payload as { desde?: Record<string, string> } | undefined)?.desde ?? {};
      const vistas = Object.fromEntries(dif.map((x) => [x, antes[x] ?? ahora.toISOString()]));
      const valores = { externalId: spreadsheetId, payload: { desde: vistas } as Record<string, unknown>, fetchedAt: ahora, updatedAt: ahora };
      await db.insert(clientContextCache).values({ clientId: c.id, source: FUENTE, ...valores }).onConflictDoUpdate({ target: [clientContextCache.clientId, clientContextCache.source], set: valores });

      const firmes = dif.filter((x) => Date.parse(vistas[x]!) <= ahora.getTime() - 20 * 3_600_000);
      if (firmes.length) {
        out.push({
          tipo: "planilla_no_llega", clientId: c.id, cliente, grave: true, clave: `planilla:${c.id}:${firmes.slice().sort().join("|")}`.slice(0, 200),
          que: `Revisar el script de la planilla de ${cliente}: ${firmes.length === 1 ? "un posteo no llega" : `${firmes.length} posteos no llegan`} a ClickUp como está${firmes.length === 1 ? "" : "n"} en la planilla`,
          detalle: `${firmes.slice(0, 4).join("; ")}${firmes.length > 4 ? ` y ${firmes.length - 4} más` : ""}. Va a salir lo que dice ClickUp.`,
        });
      }
    } catch (e) {
      console.warn(`[planilla-no-llega] ${cliente}:`, e instanceof Error ? e.message.slice(0, 160) : e);
    }
    // Google Sheets corta a las 60 lecturas por minuto.
    await new Promise((ok) => setTimeout(ok, 2_500));
  }
  return out;
}
