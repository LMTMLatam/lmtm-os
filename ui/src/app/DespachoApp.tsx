// LMTM: el despacho de posteos (plan 30/11, etapa 4). Lo que LMTM-OS decidió con cada posteo al llegar su hora,
// al lado de lo que hizo Make. Mientras un cliente está en sombra, acá se ve si los dos coinciden: es lo que se
// mira antes de pasarlo a que despache LMTM-OS.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import { diaDe, horaDe } from "../lmtm/calendario";
import { PublicarEn } from "./PublicarEn";
import { PublicarTiktok } from "./PublicarTiktok";
import { Encabezado } from "./Shell";

interface Fila {
  cliente: string; nombre: string; fecha: string; modo: string; estado: string; saldria: string[];
  descartes: Array<{ red: string | null; motivo: string }>; makeLoMando: boolean; difiere: boolean;
  resultado: Record<string, { ok?: boolean; link?: string | null; error?: string }> | null;
}
const MODO: Record<string, string> = { sombra: "Solo anota", make: "Pide a Make", directo: "Publica LMTM-OS" };
const ESTADO: Record<string, { nombre: string; clase: string }> = {
  sombra: { nombre: "Anotado", clase: "text-l-tinta-3" },
  descartado: { nombre: "No salió", clase: "text-l-critico-texto" },
  enviado: { nombre: "Enviado a Make", clase: "text-l-bien-texto" },
  publicado: { nombre: "Publicado", clase: "text-l-bien-texto" },
  parcial: { nombre: "Salió en parte", clase: "text-l-atencion-texto" },
  fallo: { nombre: "Falló", clase: "text-l-critico-texto" },
  "en curso": { nombre: "En curso", clase: "text-l-tinta-3" },
};

export function DespachoApp() {
  const [vista, setVista] = useState<"posteos" | "conexiones" | "tiktok">(() => (/[?&](conectado|error)=/.test(window.location.search) ? "conexiones" : "posteos"));
  const [solo, setSolo] = useState<"todo" | "difieren" | "no-salio">("todo");
  const q = useQuery({ queryKey: ["ops", "despacho"], queryFn: () => api.get<{ total: number; difieren: number; filas: Fila[] }>("/ops/despacho?dias=14"), refetchInterval: 5 * 60_000 });
  const filas = (q.data?.filas ?? []).filter((f) => solo === "todo" || (solo === "difieren" ? f.difiere : f.saldria.length === 0 || f.estado === "fallo" || f.estado === "parcial"));
  const boton = (id: typeof solo, texto: string) => (
    <button type="button" onClick={() => setSolo(id)} aria-pressed={solo === id}
      className={`min-h-9 rounded-full border px-3 text-[13px] font-medium ${solo === id ? "border-l-marca bg-l-marca-suave text-l-marca" : "border-l-linea-2 text-l-tinta-2"}`}>{texto}</button>
  );
  return (
    <>
      <Encabezado titulo="Despacho de posteos" bajada="Qué decidió LMTM-OS con cada posteo de los últimos 14 días, y si Make hizo lo mismo" />
      <div className="flex gap-5 border-b border-l-linea px-4 md:px-8" role="tablist" aria-label="Despacho">
        {([["posteos", "Posteos"], ["conexiones", "Dónde puede publicar cada cliente"], ["tiktok", "Publicar en TikTok"]] as const).map(([id, texto]) => (
          <button key={id} type="button" role="tab" aria-selected={vista === id} onClick={() => setVista(id)}
            className={`-mb-px min-h-10 border-b-2 text-[14px] font-medium ${vista === id ? "border-l-marca text-l-tinta" : "border-transparent text-l-tinta-2"}`}>{texto}</button>
        ))}
      </div>
      {vista === "conexiones" ? <PublicarEn /> : vista === "tiktok" ? <PublicarTiktok /> : <div className="flex flex-col gap-4 px-4 pb-10 pt-4 md:px-8">
        <div className="flex flex-wrap items-center gap-2">
          {boton("todo", `Todos${q.data ? ` (${q.data.total})` : ""}`)}
          {boton("difieren", `No coinciden con Make${q.data ? ` (${q.data.difieren})` : ""}`)}
          {boton("no-salio", "No salieron o fallaron")}
        </div>
        {q.isLoading && <p className="text-[14px] text-l-tinta-3">Cargando…</p>}
        {q.error && <p className="text-[14px] text-l-critico-texto" role="alert">No se pudo leer el despacho. Lo ve solo un administrador.</p>}
        {q.data && filas.length === 0 && <p className="text-[14px] text-l-tinta-3">{q.data.total === 0 ? "Todavía no pasó la hora de ningún posteo desde que se prendió el despacho." : "Nada para mostrar con este filtro."}</p>}
        {filas.length > 0 && (
          <div className="overflow-x-auto rounded-[14px] border border-l-linea bg-l-sup">
            <table className="w-full min-w-[860px] border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-l-linea bg-l-papel/60 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-l-tinta-3">
                  <th className="px-3 py-2.5">Salía</th><th className="px-3 py-2.5">Cliente</th><th className="px-3 py-2.5">Posteo</th>
                  <th className="px-3 py-2.5">LMTM-OS</th><th className="px-3 py-2.5">Make</th><th className="px-3 py-2.5">Quién despacha</th>
                </tr>
              </thead>
              <tbody>
                {filas.map((f, i) => (
                  <tr key={i} className={`border-b border-l-linea align-top last:border-b-0 ${f.difiere ? "bg-l-atencion/10" : ""}`}>
                    <td className="whitespace-nowrap px-3 py-2 text-l-tinta-2">{diaDe(f.fecha).slice(5).split("-").reverse().join("/")} {horaDe(f.fecha)}</td>
                    <td className="px-3 py-2 font-semibold">{f.cliente}</td>
                    <td className="px-3 py-2">{f.nombre}</td>
                    <td className="px-3 py-2">
                      <div className={`font-semibold ${ESTADO[f.estado]?.clase ?? ""}`}>{f.modo === "sombra" ? (f.saldria.length ? `Saldría en ${f.saldria.join(", ")}` : "No saldría") : ESTADO[f.estado]?.nombre ?? f.estado}</div>
                      {f.descartes.map((d, j) => <div key={j} className="text-l-tinta-2">{d.red ? `${d.red}: ` : ""}{d.motivo}</div>)}
                      {Object.entries(f.resultado ?? {}).map(([red, r]) => typeof r === "object" && r && (
                        <div key={red} className={r.ok ? "text-l-tinta-2" : "text-l-critico-texto"}>{red}: {r.ok ? (r.link ? <a href={r.link} target="_blank" rel="noreferrer" className="underline">ver</a> : "ok") : r.error}</div>
                      ))}
                    </td>
                    <td className="px-3 py-2 text-l-tinta-2">{f.makeLoMando ? "Lo mandó" : "No lo mandó"}</td>
                    <td className="px-3 py-2 text-l-tinta-2">{MODO[f.modo] ?? f.modo}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>}
    </>
  );
}
