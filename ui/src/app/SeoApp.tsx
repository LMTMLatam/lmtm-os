// LMTM: la sección «SEO y Google Ads» (plan 27/11, F3). Pedido de Naza: «que quede todo anotado, separado por
// clientes: lo que se hace, con palabras clave de Google Ads, SEO y demás, y que mida mejoras». Sección propia del
// panel principal, no de la ficha del cliente. Los datos salen de la bitácora (services/seo-registro.ts) y de la foto
// semanal de Search Console.

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { api } from "../api/client";
import { Encabezado } from "./Shell";
import { Panel } from "../lmtm/componentes";
import { Chispa, Linea } from "../lmtm/graficos";

interface Foto { semana: string; posicion: number | null; clics: number; impresiones: number }
interface Entrada {
  id: string; clientId: string; cliente: string; area: string; tipo: string; titulo: string; porque: string | null;
  keywords: string[]; url: string | null; gravedad: string | null; estado: string; fuente: string;
  datos: Record<string, unknown>; medicion: Record<string, unknown> | null; resueltoAt: string | null; createdAt: string; updatedAt: string;
}
interface Semana { semana: string; clics: number; impresiones: number; posicion: string | null; sesiones: number | null; eventos_clave: number | null }
interface Conteo { area: string; tipo: string; estado: string; veredicto: string | null; n: number }

const AREAS: Array<{ k: string; label: string }> = [
  { k: "", label: "Todo" }, { k: "seo", label: "SEO" }, { k: "google_ads", label: "Google Ads" }, { k: "web", label: "Web" }, { k: "geo", label: "GEO" },
];
const AREA_LABEL: Record<string, string> = { seo: "SEO", google_ads: "Google Ads", web: "Web", geo: "GEO" };
const ESTADO_LABEL: Record<string, string> = { pendiente: "Pendiente", hecho: "Hecho", descartado: "Descartado", fallo: "Falló" };
// El veredicto de SEO (seo-registro) y el de Google Ads (action-outcomes) dicen lo mismo con otras palabras.
const VEREDICTO: Record<string, { texto: string; tono: string }> = {
  mejoro: { texto: "Mejoró", tono: "text-l-bien-texto" }, improved: { texto: "Mejoró", tono: "text-l-bien-texto" },
  empeoro: { texto: "Empeoró", tono: "text-l-critico-texto" }, worse: { texto: "Empeoró", tono: "text-l-critico-texto" },
  igual: { texto: "Quedó igual", tono: "text-l-tinta-2" }, neutral: { texto: "Quedó igual", tono: "text-l-tinta-2" },
  sin_datos: { texto: "Todavía sin medir", tono: "text-l-tinta-3" }, insufficient_data: { texto: "Sin datos suficientes", tono: "text-l-tinta-3" },
};
const num = (n: number) => n.toLocaleString("es-AR");
const dia = (s: string) => new Date(s).toLocaleDateString("es-AR", { day: "numeric", month: "short" });
const veredictoDe = (m: Record<string, unknown> | null) => (m ? String(m.veredicto ?? m.verdict ?? "") : "");

function Medicion({ e }: { e: Entrada }) {
  const m = e.medicion;
  const v = VEREDICTO[veredictoDe(m)];
  const antes = m?.antes as Foto | undefined;
  const ahora = m?.ahora as Foto | undefined;
  const inicial = (e.datos?.inicial ?? null) as Foto | null;
  const ultimo = (e.datos?.ultimo ?? null) as Foto | null;
  const desde = antes ?? inicial;
  const hasta = ahora ?? ultimo;
  const cplA = m?.clientCplBefore as number | undefined;
  const cplD = m?.clientCplAfter as number | undefined;
  if (!v && !desde && cplA == null) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px]">
      {v && <span className={`font-semibold ${v.tono}`}>{v.texto}</span>}
      {desde?.posicion != null && hasta?.posicion != null && (
        // GEO guarda { nombrado, posicion } (lugar en la respuesta de la IA), sin clics: el 30/11 eso dejó la sección en blanco.
        <span className="tabular-nums text-l-tinta-2">
          {e.area === "geo" ? "Lugar en la respuesta" : "Posición"} {desde.posicion} → {hasta.posicion}
          {desde.clics != null && hasta.clics != null && <> · clics {num(desde.clics)} → {num(hasta.clics)}</>}
        </span>
      )}
      {cplA != null && cplD != null && <span className="tabular-nums text-l-tinta-2">CPL del cliente ${num(cplA)} → ${num(cplD)}</span>}
    </div>
  );
}

function Fila({ e, conCliente }: { e: Entrada; conCliente: boolean }) {
  return (
    <li className="border-b border-l-linea py-3 last:border-0">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-l-tinta-3">
        <span className="rounded-full bg-l-papel px-2 py-0.5 font-medium text-l-tinta-2">{AREA_LABEL[e.area] ?? e.area}</span>
        <span>{e.tipo === "accion" ? "Se hizo" : "Se encontró"}</span>
        {conCliente && <span className="font-medium text-l-tinta-2">{e.cliente.trim()}</span>}
        <span>{dia(e.createdAt)}</span>
        {e.gravedad && e.tipo === "hallazgo" && <span>gravedad {e.gravedad}</span>}
        <span className="ml-auto">{ESTADO_LABEL[e.estado] ?? e.estado}{e.resueltoAt ? ` el ${dia(e.resueltoAt)}` : ""}</span>
      </div>
      <p className="mt-1 text-[14px] font-medium text-l-tinta">{e.titulo}</p>
      {e.porque && <p className="mt-0.5 text-[13px] text-l-tinta-2">{e.porque}</p>}
      {e.keywords.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {e.keywords.slice(0, 12).map((k) => <span key={k} className="rounded-md border border-l-linea-2 px-1.5 py-0.5 text-[11px] text-l-tinta-2">{k}</span>)}
          {e.keywords.length > 12 && <span className="text-[11px] text-l-tinta-3">y {e.keywords.length - 12} más</span>}
        </div>
      )}
      <Medicion e={e} />
    </li>
  );
}

function Keywords({ clientId }: { clientId: string }) {
  const q = useQuery({
    queryKey: ["lmtm", "seo", "keywords", clientId],
    queryFn: () => api.get<{ keywords: Array<{ consulta: string; serie: Foto[] }> }>(`/seo/keywords?clientId=${clientId}`),
    staleTime: 10 * 60_000,
  });
  const filas = (q.data?.keywords ?? []).map((k) => {
    const s = k.serie.filter((x) => x.posicion != null);
    const ult = s[s.length - 1];
    const hace = s.length > 4 ? s[s.length - 5] : s[0];
    return { ...k, s, ult, hace, cambio: ult && hace && ult !== hace ? Number(hace.posicion) - Number(ult.posicion) : null };
  }).filter((k) => k.ult).sort((a, b) => b.ult.impresiones - a.ult.impresiones);
  return (
    <Panel titulo="Palabras clave en Google" bajada="Las búsquedas con más impresiones la última semana. Cambio = lugares que subió (o bajó) contra hace 4 semanas.">
      {q.isLoading ? <p className="text-[13px] text-l-tinta-3">Cargando…</p> : filas.length === 0 ? (
        <p className="text-[13px] text-l-tinta-3">Sin datos de Search Console para este cliente todavía.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead><tr className="text-left text-[11px] text-l-tinta-3">
              <th className="py-1 pr-3 font-medium">Búsqueda</th><th className="py-1 pr-3 text-right font-medium">Posición</th>
              <th className="py-1 pr-3 text-right font-medium">Cambio</th><th className="py-1 pr-3 text-right font-medium">Clics</th>
              <th className="py-1 pr-3 text-right font-medium">Impresiones</th><th className="py-1 font-medium">Evolución</th>
            </tr></thead>
            <tbody>
              {filas.map((k) => (
                <tr key={k.consulta} className="border-t border-l-linea">
                  <td className="py-1.5 pr-3">{k.consulta}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{k.ult.posicion}</td>
                  <td className={`py-1.5 pr-3 text-right tabular-nums ${k.cambio == null || Math.abs(k.cambio) < 1 ? "text-l-tinta-3" : k.cambio > 0 ? "text-l-bien-texto" : "text-l-critico-texto"}`}>
                    {k.cambio == null ? "—" : `${k.cambio > 0 ? "+" : ""}${k.cambio.toFixed(1)}`}
                  </td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{num(k.ult.clics)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{num(k.ult.impresiones)}</td>
                  {/* La posición se dibuja invertida: arriba es mejor. */}
                  <td className="w-[110px] py-1.5">{k.s.length > 1 ? <Chispa valores={k.s.map((x) => -Number(x.posicion))} /> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

export function SeoApp() {
  const [clientId, setClientId] = useState("");
  const [area, setArea] = useState("");
  const [estado, setEstado] = useState("");
  const params = new URLSearchParams({ ...(clientId ? { clientId } : {}), ...(area ? { area } : {}), ...(estado ? { estado } : {}) }).toString();
  const reg = useQuery({
    queryKey: ["lmtm", "seo", "registro", params],
    queryFn: () => api.get<{ filas: Entrada[]; clientes: Array<{ id: string; nombre: string }> }>(`/seo/registro${params ? `?${params}` : ""}`),
    staleTime: 60_000,
  });
  const res = useQuery({
    queryKey: ["lmtm", "seo", "resumen", clientId],
    queryFn: () => api.get<{ semanas: Semana[]; conteos: Conteo[] }>(`/seo/resumen${clientId ? `?clientId=${clientId}` : ""}`),
    staleTime: 10 * 60_000,
  });
  const conteos = res.data?.conteos ?? [];
  const suma = (f: (c: Conteo) => boolean) => conteos.filter(f).reduce((s, c) => s + c.n, 0);
  const tarjetas = [
    { label: "Hallazgos pendientes", valor: suma((c) => c.tipo === "hallazgo" && c.estado === "pendiente") },
    { label: "Arreglados", valor: suma((c) => c.tipo === "hallazgo" && c.estado === "hecho") },
    { label: "Acciones hechas", valor: suma((c) => c.tipo === "accion" && c.estado === "hecho") },
    { label: "Mejoraron", valor: suma((c) => c.veredicto === "mejoro" || c.veredicto === "improved") },
    { label: "Empeoraron", valor: suma((c) => c.veredicto === "empeoro" || c.veredicto === "worse") },
  ];
  const semanas = (res.data?.semanas ?? []).slice(0, -1); // la semana en curso está a medias
  const clientes = reg.data?.clientes ?? [];
  const select = "h-9 rounded-full border border-l-linea-2 bg-l-sup px-3 text-[13px] text-l-tinta outline-none focus:border-l-marca";

  return (
    <>
      <Encabezado
        titulo="SEO y Google Ads"
        bajada="Todo lo que se encontró y se hizo en SEO, Google Ads, la web y GEO, cliente por cliente, con el porqué y si mejoró."
        derecha={
          <>
            <select value={clientId} onChange={(e) => setClientId(e.target.value)} className={select} aria-label="Cliente">
              <option value="">Todos los clientes</option>
              {clientes.map((c) => <option key={c.id} value={c.id}>{c.nombre.trim()}</option>)}
            </select>
            <select value={estado} onChange={(e) => setEstado(e.target.value)} className={select} aria-label="Estado">
              <option value="">Cualquier estado</option>
              {Object.entries(ESTADO_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </>
        }
      />
      <div className="space-y-6 px-4 pb-10 md:px-8">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
          {tarjetas.map((t) => (
            <div key={t.label} className="rounded-[16px] border border-l-linea bg-l-sup p-4">
              <p className="text-[12px] text-l-tinta-3">{t.label}</p>
              <p className="mt-1 text-[24px] font-semibold tabular-nums">{res.isLoading ? "…" : num(t.valor)}</p>
            </div>
          ))}
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <Panel titulo="Clics desde Google (sin pagar)" bajada={`Por semana, ${clientId ? "de este cliente" : "de todos los clientes con Search Console"}.`}>
            <Linea puntos={semanas.map((s) => ({ x: s.semana, y: s.clics ?? 0 }))} formato={num} etiqueta="Clics por semana" />
          </Panel>
          <Panel titulo="Posición media en Google" bajada="Más bajo es mejor: 1 es el primer resultado. Promedio pesado por impresiones.">
            <Linea puntos={semanas.filter((s) => s.posicion != null).map((s) => ({ x: s.semana, y: Number(s.posicion) }))} formato={(n) => n.toFixed(1)} etiqueta="Posición media por semana" />
          </Panel>
        </div>

        {clientId && <Keywords clientId={clientId} />}

        <Panel titulo="Bitácora" bajada="Lo más nuevo primero. Se llena sola con cada análisis SEO y cada acción de Google Ads o de la web; los agentes suman lo suyo.">
          <div className="mb-3 flex flex-wrap gap-1.5" role="tablist">
            {AREAS.map((a) => (
              <button key={a.k} type="button" role="tab" aria-selected={area === a.k} onClick={() => setArea(a.k)}
                className={`min-h-9 shrink-0 rounded-full border px-3 text-[13px] ${area === a.k ? "border-transparent bg-[image:var(--l-marca-grad)] font-semibold text-l-marca-tinta" : "border-l-linea-2 text-l-tinta-2"}`}>
                {a.label}
              </button>
            ))}
          </div>
          {reg.isLoading && <p className="flex items-center gap-2 text-[13px] text-l-tinta-3"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Cargando…</p>}
          {reg.error && <p className="text-[13px] text-l-critico-texto">No se pudo cargar: {reg.error instanceof Error ? reg.error.message : "error"}</p>}
          {reg.data && reg.data.filas.length === 0 && <p className="text-[13px] text-l-tinta-3">Nada anotado con estos filtros.</p>}
          <ul>{(reg.data?.filas ?? []).map((e) => <Fila key={e.id} e={e} conCliente={!clientId} />)}</ul>
        </Panel>
      </div>
    </>
  );
}
