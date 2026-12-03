// Compara cada planilla Cronopost con la copia del calendario de LMTM-OS (plan 30/11): se corre antes de pasarle a un cliente
// el calendario por link o la carga propia. Solo lee. La planilla se elige por la configuración de su script, no por el nombre.
// Los scripts pasan la planilla a ClickUp cerca de las 10 de la mañana: lo que el equipo cargó después figura como diferencia.
//
//   railway run -s lmtm-os -e production -p <proyecto> node packages/mcp-servers/google/node_modules/tsx/dist/cli.mjs scripts/comparar-planillas.mts [slug,slug]
import { createRequire } from "node:module";
import { scriptGetContent, sheetsRead } from "../packages/mcp-servers/google/src/index.ts";

const postgres = createRequire(new URL("../packages/db/package.json", import.meta.url))("postgres");
// La base se ve desde afuera por el proxy público del servicio lmtm-postgres.
const u = new URL(process.env.DATABASE_URL!); u.hostname = "tokaido.proxy.rlwy.net"; u.port = "23051";
const sql = postgres(u.href, { prepare: false, max: 2, connection: { default_transaction_read_only: "on" } as any });
const norm = (s: unknown) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().toUpperCase();
// Un mes para atrás y dos para adelante.
const dia = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const DESDE = dia(-30), HASTA = dia(60);

const clientes = await sql`select id, name, slug, metadata->>'redesScriptId' script, clickup_list_redes_id lista from clients where status='active' and metadata->>'redesScriptId' is not null order by name`;
const solo = process.argv[2] ? process.argv[2].split(",") : null;

function fecha(d: string): string | null {
  let m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/.exec(d.trim());
  if (m) return `${m[3]!.length === 2 ? "20" + m[3] : m[3]}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d.trim());
  return m ? m[0] : null;
}
const hora = (h: string) => { const m = /(\d{1,2})[:.](\d{2})/.exec(h); return m ? `${m[1]!.padStart(2, "0")}:${m[2]}` : null; };

const informe: any[] = [];
for (const c of clientes) {
  if (solo && !solo.includes(c.slug)) continue;
  const out: any = { cliente: c.name.trim(), slug: c.slug };
  informe.push(out);
  try {
    const s = await scriptGetContent({ scriptId: c.script });
    const src = (s.files ?? []).filter((f: any) => f.type === "SERVER_JS").map((f: any) => f.source).join("\n");
    const sheetId = /spreadsheetId:\s*["']([\w-]{20,})["']/.exec(src)?.[1];
    const hoja = /sheetName:\s*["']([^"']+)["']/.exec(src)?.[1] ?? "Cronopost";
    const lista = /clickUpListId:\s*["'](\d+)["']/.exec(src)?.[1];
    out.planilla = sheetId; out.hoja = hoja;
    if (lista && lista !== c.lista) out.listaDistinta = `${lista} (script) / ${c.lista} (LMTM-OS)`;
    if (!sheetId) { out.error = "el script no dice qué planilla"; continue; }
    const r = await sheetsRead({ spreadsheetId: sheetId, range: `'${hoja}'!A1:AZ3000` });
    const filas: string[][] = r.values ?? [];
    const iCab = filas.findIndex((f) => f.some((x) => norm(x) === "NOMBRE"));
    const cab = (filas[iCab] ?? []).map(norm);
    const col = (n: string) => cab.indexOf(n);
    const ix = { nombre: col("NOMBRE"), dia: col("DIA DE PUBLICACION"), hora: col("HORARIO"), apr: col("APROBACION DE CLIENTE"), copy: col("COPY O/Y SUBTITULO"), pieza: col("ENLACE DE PUBLICACION"), id: col("TASK ID"), tipo: col("TIPO DE CONTENIDO"), plat: col("PLATAFORMAS") };
    if (ix.nombre < 0 || ix.dia < 0) { out.error = "cabecera no reconocida: " + cab.slice(0, 12).join("|"); continue; }
    const v = (f: string[], i: number) => (i < 0 ? "" : String(f[i] ?? "").trim());
    const todas = filas.slice(iCab + 1).map((f, i) => ({ fila: iCab + 2 + i, nombre: v(f, ix.nombre), dia: fecha(v(f, ix.dia)), crudo: v(f, ix.dia), hora: hora(v(f, ix.hora)), apr: norm(v(f, ix.apr)), copy: v(f, ix.copy), pieza: v(f, ix.pieza), id: v(f, ix.id), plat: v(f, ix.plat), tipo: v(f, ix.tipo) }))
      .filter((x) => x.nombre);
    const hoy = todas.filter((x) => x.dia && x.dia >= DESDE && x.dia <= HASTA);
    const pos = await sql`select tarea_id, nombre, to_char(fecha at time zone 'America/Argentina/Buenos_Aires','YYYY-MM-DD') dia, to_char(fecha at time zone 'America/Argentina/Buenos_Aires','HH24:MI') hora, aprobacion, copy, pieza_link, redes, formato from calendario_posteos where client_id=${c.id} and fecha >= ${DESDE + "T03:00Z"} and fecha < ${dia(61) + "T03:00Z"}`;
    out.enPlanilla = hoy.length; out.enCopia = pos.length;
    const porId = new Map(pos.map((p: any) => [p.tarea_id, p]));
    const usados = new Set<string>();
    const dif: string[] = [];
    let iguales = 0;
    for (const h of hoy) {
      let p: any = h.id ? porId.get(h.id) : undefined;
      if (!p) p = pos.find((x: any) => !usados.has(x.tarea_id) && norm(x.nombre) === norm(h.nombre) && x.dia === h.dia) ?? pos.find((x: any) => !usados.has(x.tarea_id) && norm(x.nombre) === norm(h.nombre));
      if (!p) { dif.push(`FALTA en la copia: fila ${h.fila} «${h.nombre.slice(0, 40)}» ${h.dia} ${h.hora ?? ""} apr=${h.apr || "-"} id=${h.id || "-"}`); continue; }
      usados.add(p.tarea_id);
      const d: string[] = [];
      if (p.dia !== h.dia) d.push(`día ${h.dia}→${p.dia}`);
      if (h.hora && p.hora !== h.hora) d.push(`hora ${h.hora}→${p.hora}`);
      if (norm(p.aprobacion) !== h.apr) d.push(`aprobación ${h.apr || "-"}→${norm(p.aprobacion) || "-"}`);
      if (norm(p.copy).slice(0, 400) !== norm(h.copy).slice(0, 400)) d.push(`copy (${h.copy.length}→${(p.copy ?? "").length})`);
      if (h.pieza && (p.pieza_link ?? "").trim() !== h.pieza) d.push("pieza");
      if (!h.pieza && p.pieza_link) d.push("pieza solo en la copia");
      if (d.length) dif.push(`${h.dia} «${h.nombre.slice(0, 40)}»: ${d.join(", ")}`); else iguales++;
    }
    for (const p of pos) if (!usados.has(p.tarea_id)) dif.push(`${todas.some((x) => x.id === p.tarea_id) ? `En la planilla con la fecha «${todas.find((x) => x.id === p.tarea_id)!.crudo}»` : "SOLO en la copia (no está en la planilla)"}: «${p.nombre.slice(0, 40)}» ${p.dia} ${p.hora} apr=${p.aprobacion ?? "-"} id=${p.tarea_id}`);
    out.iguales = iguales; out.dif = dif;
  } catch (e) { out.error = (e instanceof Error ? e.message : String(e)).slice(0, 200); }
  await new Promise((ok) => setTimeout(ok, 700));
}
await sql.end();
for (const o of informe) {
  if (!o.error && !o.enPlanilla && !o.enCopia) continue;
  console.log(`
${o.cliente}: planilla ${o.enPlanilla ?? "?"} · copia ${o.enCopia ?? "?"} · iguales ${o.iguales ?? "?"}${o.listaDistinta ? " · LISTA " + o.listaDistinta : ""}${o.error ? " · ERROR " + o.error : ""}`);
  for (const d of o.dif ?? []) console.log("  " + d);
}
