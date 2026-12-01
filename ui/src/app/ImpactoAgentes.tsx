// LMTM: «Antes y después de los agentes» en Hoy (pedido de Naza 20/11: «que muestren que está sirviendo el equipo de
// agentes: comparativas de antes y después; Google Ads, webs, SEO, reflejado en visual»). Solo lo que se midió de
// verdad (server/src/services/impacto.ts); lo que todavía se está midiendo se dice así, sin inventar mejoras.

import { useQuery } from "@tanstack/react-query";
import { Link } from "@/lib/router";
import { api } from "../api/client";
import type { ResumenTrabajo } from "../api/trabajo";
import { Panel } from "../lmtm/componentes";
import { pesos } from "../lmtm/formato";
import { AntesDespues, BarrasH, fechaCorta, Lineas, Proporcion } from "../lmtm/graficos";

interface Impacto {
  pauta: {
    mejoraron: number;
    igual: number;
    empeoraron: number;
    midiendo: number;
    clientes: Array<{ cliente: string; slug: string; cambios: number; cplAntes: number; cplDespues: number }>;
  };
  web: { webs: number; total: number; porTipo: Array<{ tipo: string; n: number }>; primerCambio: string | null; semanas: Array<{ semana: string; conAgentes: number; sinAgentes: number }> };
  google: { enCola: number; esperan: number };
}

const AREA = { pauta: "Pauta", web: "Web", contenido: "Contenido", analisis: "Análisis", informe: "Informes" } as const;
const entero = (n: number) => Math.round(n).toLocaleString("es-AR");
const plural = (n: number, uno: string, varios: string) => `${entero(n)} ${n === 1 ? uno : varios}`;
/** Base 100 dicho como cambio: 112 → «+12%». */
const contraAntes = (n: number) => {
  const d = Math.round(n - 100);
  return d === 0 ? "igual" : `${d > 0 ? "+" : "−"}${Math.abs(d)}%`;
};
/** Más clientes que esto llenaba una pantalla entera con un solo panel. */
const MAX_CLIENTES = 6;

export function ImpactoAgentes() {
  const q = useQuery({ queryKey: ["lmtm", "impacto"], queryFn: () => api.get<Impacto>("/impacto"), staleTime: 10 * 60_000 });
  const trabajo = useQuery({
    queryKey: ["lmtm", "trabajo", "resumen", 30],
    queryFn: () => api.get<{ dias: number; resumen: ResumenTrabajo }>("/trabajo?dias=30&resumen=1"),
    staleTime: 10 * 60_000,
  });
  const titulo = <h2 className="mb-1 text-[20px] font-semibold tracking-[-0.01em]">Antes y después de los agentes</h2>;
  const d = q.data;
  if (!d) {
    // Mientras carga, el lugar queda reservado: si no, la sección aparecía de golpe y empujaba las alertas.
    return (
      <section>
        {titulo}
        {q.error ? (
          <p className="text-[13px] text-l-critico-texto" role="alert">
            No se pudo leer lo que hicieron los agentes: {q.error instanceof Error ? q.error.message : "error"}
          </p>
        ) : (
          <div className="mt-4 grid gap-4 lg:grid-cols-2" role="status" aria-label="Cargando lo que hicieron los agentes">
            <div className="h-56 rounded-[20px] border border-l-linea bg-l-sup" />
            <div className="h-56 rounded-[20px] border border-l-linea bg-l-sup" />
          </div>
        )}
      </section>
    );
  }
  const p = d.pauta;
  const medidos = p.mejoraron + p.igual + p.empeoraron;
  const areas = trabajo.data
    ? (Object.entries(trabajo.data.resumen.porArea) as Array<[keyof typeof AREA, { hechos: number }]>)
        .map(([area, v]) => ({ etiqueta: AREA[area] ?? area, valor: v.hechos }))
        .sort((a, b) => b.valor - a.valor)
    : [];
  return (
    <section>
      {titulo}
      <p className="mb-4 text-[13px] text-l-tinta-3">Cada cambio que hicieron en cuentas y webs, con lo que pasó después en los datos del cliente.</p>
      {/* Con un número impar de paneles, el último ocupa la fila entera en vez de dejar medio hueco. */}
      <div className="grid gap-4 lg:grid-cols-2 lg:[&>:last-child:nth-child(odd)]:col-span-2">
        {p.clientes.length > 0 && (
          <Panel titulo="Pauta: costo por consulta" bajada="Antes del primer cambio de los agentes y después del último, por cliente · más a la izquierda es mejor">
            <AntesDespues
              filas={p.clientes.slice(0, MAX_CLIENTES).map((c) => ({ etiqueta: c.cliente, antes: c.cplAntes, despues: c.cplDespues, detalle: plural(c.cambios, "cambio", "cambios") }))}
              formato={pesos}
              menorEsMejor
            />
            {p.clientes.length > MAX_CLIENTES && <p className="mt-3 text-[12px] text-l-tinta-3">Y {plural(p.clientes.length - MAX_CLIENTES, "cliente más", "clientes más")}, con menos cambios.</p>}
          </Panel>
        )}
        <Panel titulo="Cambios en pauta: resultado a 7 días" bajada={`${plural(medidos, "cambio medido", "cambios medidos")}${p.midiendo ? ` · ${entero(p.midiendo)} midiéndose` : ""}`}>
          <Proporcion
            tramos={[
              { etiqueta: "mejoraron", valor: p.mejoraron, tono: "bien", marca: "✓" },
              { etiqueta: "igual", valor: p.igual, tono: "neutro", marca: "=" },
              { etiqueta: "empeoraron", valor: p.empeoraron, tono: "critico", marca: "✕" },
            ]}
          />
          <p className="mt-5 border-t border-l-linea pt-4 text-[12px] text-l-tinta-3">
            Cada cambio (pausar, mover presupuesto) se mide a los 7 días con el costo por consulta de todo el cliente, contra la semana anterior al cambio.
          </p>
        </Panel>
        {d.web.semanas.length > 1 && (
          <Panel titulo="Webs: clics desde Google" bajada="Clics por semana de las webs que tocaron los agentes y de las que no, contra su promedio antes del primer cambio">
            <Lineas
              x={d.web.semanas.map((s) => s.semana)}
              series={[
                { nombre: "Con agentes", valores: d.web.semanas.map((s) => s.conAgentes) },
                { nombre: "Sin agentes", valores: d.web.semanas.map((s) => s.sinAgentes) },
              ]}
              formato={contraAntes}
              base={{ valor: 100, etiqueta: "como antes" }}
              marca={d.web.primerCambio ? { x: d.web.primerCambio, etiqueta: `primer cambio (${fechaCorta(d.web.primerCambio)})` } : undefined}
            />
            <p className="mt-3 text-[12px] text-l-tinta-3">Google tarda semanas en reflejar un cambio: miralo 4 semanas después del primero.</p>
          </Panel>
        )}
        <Panel titulo="Cambios en webs" bajada={`${plural(d.web.total, "cambio", "cambios")} en ${plural(d.web.webs, "web", "webs")}, aprobados por el equipo`}>
          {d.web.porTipo.length > 0 ? <BarrasH filas={d.web.porTipo.map((t) => ({ etiqueta: t.tipo, valor: t.n }))} formato={entero} /> : <p className="text-[13px] text-l-tinta-3">Todavía ninguno.</p>}
        </Panel>
        <Panel titulo="Trabajo de los agentes" bajada="Cambios hechos en 30 días, por área">
          {trabajo.isLoading ? (
            <p className="text-[13px] text-l-tinta-3" role="status">Cargando…</p>
          ) : trabajo.error ? (
            <p className="text-[13px] text-l-critico-texto" role="alert">No se pudo leer: {trabajo.error instanceof Error ? trabajo.error.message : "error"}</p>
          ) : areas.some((a) => a.valor > 0) ? (
            <BarrasH filas={areas} formato={entero} />
          ) : (
            <p className="text-[13px] text-l-tinta-3">Nada en 30 días.</p>
          )}
          <div className="mt-5 flex items-center justify-between gap-3 border-t border-l-linea pt-4">
            <Dato
              grande={entero(d.google.enCola)}
              texto={`${d.google.enCola === 1 ? "cambio" : "cambios"} de keywords de Google Ads en cola: se aplican solos dentro de la hora${d.google.esperan ? ` · ${plural(d.google.esperan, "pausa de keywords espera", "pausas de keywords esperan")} aprobación` : ""}`}
            />
            {d.google.esperan > 0 && (
              <Link to="/decisiones?vista=aprobar" className="inline-flex min-h-11 shrink-0 items-center text-[13px] font-semibold text-l-marca hover:underline">
                Ver las pausas
              </Link>
            )}
          </div>
        </Panel>
      </div>
    </section>
  );
}

function Dato({ grande, texto }: { grande: string; texto: string }) {
  return (
    <p className="text-[13px] leading-snug text-l-tinta-2">
      <span className="mb-1 block text-[22px] font-semibold leading-none tracking-[-0.02em] tabular-nums text-l-tinta">{grande}</span>
      {texto}
    </p>
  );
}
