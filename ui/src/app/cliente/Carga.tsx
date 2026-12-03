// La carga del calendario en LMTM-OS (plan 30/11, etapa 3): la grilla que reemplaza a la planilla Cronopost.
// Una fila por posteo, una columna por columna de la planilla. Cada celda se guarda al salir de ella, queda en
// el historial y se manda a ClickUp. Mientras el cliente no tenga la carga propia prendida, es de solo lectura.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronLeft, ChevronRight, History, Loader2, Plus, Trash2 } from "lucide-react";
import type { Client } from "../../api/clients";
import { api } from "../../api/client";
import { diaDe, horaDe, moverMes, nombreDelMes } from "../../lmtm/calendario";

export interface Columna { clave: string; nombre: string; tipo: string; opciones: string[]; largo?: boolean }
interface Posteo { id: string; nombre: string; fecha: string; estado: string | null; campos: Record<string, string>; publicado: boolean; pendienteSubir: boolean; errorSubir: string | null }
interface Datos { editable: boolean; mes: string; columnas: Columna[]; posteos: Posteo[] }
interface Cambio { quien: string; campo: string; antes: string | null; despues: string | null; at: string }
type Entrada = { nombre?: string; fecha?: string; campos?: Record<string, string> };

/** El orden en que el equipo lee la planilla; lo que la lista tenga de más va al final. */
const ORDEN = ["APROBACION_DE_CLIENTE", "TIPO_DE_CONTENIDO", "PLATAFORMAS", "COPY_OY_SUBTITULO", "ENLACE_DE_PUBLICACION", "OBJETIVO_DE_CONTENIDO", "ESTADO_DE_PRODUCCION", "COMENTARIO_DE_CLIENTE"];
/** Estas las da la fecha de la fila: no se cargan a mano. */
const OCULTAS = ["DIA_DE_PUBLICACION", "HORARIO", "MES_DE_PUBLICACION", "CLIENTE"];
const ANCHO: Record<string, string> = { COPY_OY_SUBTITULO: "min-w-[340px]", ENLACE_DE_PUBLICACION: "min-w-[220px]", COMENTARIO_DE_CLIENTE: "min-w-[240px]" };
export const celda = "w-full rounded-[8px] border border-transparent bg-transparent px-2 py-1.5 text-[13px] text-l-tinta outline-none hover:border-l-linea-2 focus:border-l-marca focus:bg-l-sup disabled:hover:border-transparent";

/** «AAAA-MM-DDTHH:MM» de Buenos Aires ↔ instante. */
const aLocal = (iso: string) => `${diaDe(iso)}T${horaDe(iso)}`;
const deLocal = (local: string) => new Date(`${local}:00-03:00`).toISOString();

export function Celda({ col, valor, bloqueada, onGuardar }: { col: Columna; valor: string; bloqueada: boolean; onGuardar: (v: string) => void }) {
  const [v, setV] = useState(valor);
  const salir = () => { if (v.trim() !== valor.trim()) onGuardar(v); };
  if (col.tipo === "drop_down") {
    return (
      <select value={valor} disabled={bloqueada} aria-label={col.nombre} onChange={(e) => onGuardar(e.target.value)} className={celda}>
        <option value="">—</option>
        {col.opciones.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  if (col.tipo === "labels") {
    const elegidas = valor.split(",").map((x) => x.trim()).filter(Boolean);
    return (
      <div className="flex flex-wrap gap-1 px-1 py-1" role="group" aria-label={col.nombre}>
        {col.opciones.map((o) => {
          const on = elegidas.includes(o);
          return (
            <button key={o} type="button" disabled={bloqueada} aria-pressed={on} onClick={() => onGuardar((on ? elegidas.filter((x) => x !== o) : [...elegidas, o]).join(", "))}
              className={`rounded-full border px-2 py-0.5 text-[12px] font-medium ${on ? "border-l-marca bg-l-marca-suave text-l-marca" : "border-l-linea-2 text-l-tinta-3"} disabled:opacity-60`}>
              {o}
            </button>
          );
        })}
      </div>
    );
  }
  return col.clave === "COPY_OY_SUBTITULO" || col.largo
    ? <textarea value={v} disabled={bloqueada} rows={2} aria-label={col.nombre} onChange={(e) => setV(e.target.value)} onBlur={salir} className={`${celda} resize-y leading-[1.4]`} />
    : <input value={v} disabled={bloqueada} aria-label={col.nombre} onChange={(e) => setV(e.target.value)} onBlur={salir} className={celda} />;
}

function Historial({ clientId, p }: { clientId: string; p: Posteo }) {
  const q = useQuery({ queryKey: ["client", clientId, "carga", "historial", p.id], queryFn: () => api.get<{ cambios: Cambio[] }>(`/clients/${clientId}/calendario-propio/${p.id}/cambios`) });
  return (
    <div className="border-t border-l-linea bg-l-papel/60 px-4 py-3 text-[13px] text-l-tinta-2">
      {q.isLoading && "Cargando el historial…"}
      {q.data && q.data.cambios.length === 0 && "Este posteo no se editó desde LMTM-OS."}
      <ul className="space-y-1">
        {q.data?.cambios.map((c, i) => (
          <li key={i}>
            <span className="text-l-tinta-3">{new Date(c.at).toLocaleString("es-AR", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" })} · {c.quien} · </span>
            <span className="font-semibold text-l-tinta">{c.campo.replaceAll("_", " ").toLowerCase()}</span>: {c.antes ? <s className="text-l-tinta-3">{c.antes.slice(0, 80)}</s> : <span className="text-l-tinta-3">vacío</span>} → {c.despues ? c.despues.slice(0, 120) : "vacío"}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function CargaTab({ client }: { client: Client }) {
  const qc = useQueryClient();
  const [mes, setMes] = useState(diaDe(new Date()).slice(0, 7));
  const [historial, setHistorial] = useState<string | null>(null);
  const clave = ["client", client.id, "carga", mes];
  const q = useQuery({ queryKey: clave, queryFn: () => api.get<Datos>(`/clients/${client.id}/calendario-propio?mes=${mes}`), placeholderData: (previo) => previo });
  const guardar = useMutation({
    mutationFn: ({ id, e }: { id: string | null; e: Entrada }) => (id ? api.patch<{ aviso: string | null }>(`/clients/${client.id}/calendario-propio/${id}`, e) : api.post<{ aviso: string | null }>(`/clients/${client.id}/calendario-propio`, e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["client", client.id, "carga"] }),
  });
  const quitar = useMutation({
    mutationFn: (id: string) => api.delete<{ ok: boolean }>(`/clients/${client.id}/calendario-propio/${id}`),
    onSettled: () => qc.invalidateQueries({ queryKey: ["client", client.id, "carga"] }),
  });
  const d = q.data?.mes === mes ? q.data : undefined;
  const columnas = (d?.columnas ?? []).filter((c) => !OCULTAS.includes(c.clave)).sort((a, b) => ((ORDEN.indexOf(a.clave) + 1) || 99) - ((ORDEN.indexOf(b.clave) + 1) || 99));
  const bloqueada = !d?.editable;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setMes(moverMes(mes, -1))} aria-label="Mes anterior" className="grid h-10 w-10 place-items-center rounded-[10px] border border-l-linea-2 text-l-tinta-2"><ChevronLeft className="h-4 w-4" aria-hidden /></button>
          <h2 className="min-w-[10ch] text-center text-[18px] font-semibold tracking-[-0.01em]">{nombreDelMes(mes)}</h2>
          <button type="button" onClick={() => setMes(moverMes(mes, 1))} aria-label="Mes siguiente" className="grid h-10 w-10 place-items-center rounded-[10px] border border-l-linea-2 text-l-tinta-2"><ChevronRight className="h-4 w-4" aria-hidden /></button>
          {guardar.isPending && <Loader2 className="h-4 w-4 animate-spin text-l-tinta-3" aria-label="Guardando" />}
        </div>
        {d?.editable && (
          <button type="button" disabled={guardar.isPending} onClick={() => guardar.mutate({ id: null, e: { nombre: "Posteo nuevo", fecha: deLocal(`${mes}-01T09:00`), campos: { APROBACION_DE_CLIENTE: "PENDIENTE" } } })}
            className="inline-flex min-h-10 items-center gap-2 rounded-[10px] bg-[image:var(--l-marca-grad)] px-4 text-[14px] font-semibold text-l-marca-tinta disabled:opacity-50">
            <Plus className="h-4 w-4" aria-hidden /> Agregar posteo
          </button>
        )}
      </div>

      {d && bloqueada && (
        <p className="mt-3 rounded-[12px] border border-l-linea bg-l-papel px-4 py-3 text-[13px] text-l-tinta-2">
          Solo lectura: este cliente todavía carga su calendario en la planilla. Para cargar acá, un administrador prende «Cargar el calendario en LMTM-OS» en la sección Cuenta.
        </p>
      )}
      {guardar.isError && <p className="mt-3 text-[13px] text-l-critico-texto" role="alert">{guardar.error instanceof Error ? guardar.error.message : "No se pudo guardar."}</p>}
      {quitar.isError && <p className="mt-3 text-[13px] text-l-critico-texto" role="alert">{quitar.error instanceof Error ? quitar.error.message : "No se pudo sacar."}</p>}
      {guardar.data?.aviso && <p className="mt-3 text-[13px] text-l-atencion-texto" role="status">Guardado acá, pero ClickUp avisó: {guardar.data.aviso}</p>}
      {q.isLoading && <p className="mt-4 text-[14px] text-l-tinta-3">Cargando…</p>}
      {q.error && <p className="mt-4 text-[14px] text-l-critico-texto" role="alert">No se pudo leer el calendario.</p>}
      {d && d.posteos.length === 0 && <p className="mt-6 text-[14px] text-l-tinta-3">No hay posteos en este mes.</p>}

      {d && d.posteos.length > 0 && (
        <div className="mt-4 overflow-x-auto rounded-[14px] border border-l-linea bg-l-sup">
          <table className="w-max min-w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-l-linea bg-l-papel/60 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-l-tinta-3">
                <th className="sticky left-0 z-10 min-w-[230px] bg-l-papel px-3 py-2.5">Posteo</th>
                <th className="px-3 py-2.5">Sale</th>
                {columnas.map((c) => <th key={c.clave} className={`px-3 py-2.5 ${ANCHO[c.clave] ?? "min-w-[150px]"}`}>{c.nombre}</th>)}
                <th className="px-3 py-2.5"><span className="sr-only">Historial</span></th>
              </tr>
            </thead>
            <tbody>
              {d.posteos.map((p) => (
                <FilaPosteo key={p.id} p={p} columnas={columnas} bloqueada={bloqueada} abierto={historial === p.id} clientId={client.id}
                  onHistorial={() => setHistorial(historial === p.id ? null : p.id)} onGuardar={(e) => guardar.mutate({ id: p.id, e })} onQuitar={() => quitar.mutate(p.id)} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function FilaPosteo({ p, columnas, bloqueada, abierto, clientId, onHistorial, onGuardar, onQuitar }: { p: Posteo; columnas: Columna[]; bloqueada: boolean; abierto: boolean; clientId: string; onHistorial: () => void; onGuardar: (e: Entrada) => void; onQuitar: () => void }) {
  const [nombre, setNombre] = useState(p.nombre);
  const [confirmar, setConfirmar] = useState(false);
  return (
    <>
      <tr className="border-b border-l-linea align-top last:border-b-0">
        <td className="sticky left-0 z-10 bg-l-sup px-1 py-1">
          <input value={nombre} disabled={bloqueada} aria-label="Nombre" onChange={(e) => setNombre(e.target.value)} onBlur={() => { if (nombre.trim() && nombre.trim() !== p.nombre) onGuardar({ nombre }); }} className={`${celda} font-semibold`} />
          <div className="flex flex-wrap gap-x-2 px-2 text-[11.5px]">
            {p.publicado && <span className="text-l-bien-texto">Ya salió</span>}
            {p.pendienteSubir && <span className="inline-flex items-center gap-1 text-l-atencion-texto" title={p.errorSubir ?? ""}><AlertTriangle className="h-3 w-3" aria-hidden /> Sin subir a ClickUp{p.errorSubir ? `: ${p.errorSubir.slice(0, 60)}` : ""}</span>}
            {!p.pendienteSubir && p.errorSubir && <span className="text-l-atencion-texto" title={p.errorSubir}>ClickUp: {p.errorSubir.slice(0, 60)}</span>}
          </div>
        </td>
        <td className="px-1 py-1">
          <input type="datetime-local" defaultValue={aLocal(p.fecha)} disabled={bloqueada} aria-label="Día y hora de publicación"
            onBlur={(e) => { if (e.target.value && e.target.value !== aLocal(p.fecha)) onGuardar({ fecha: deLocal(e.target.value) }); }} className={`${celda} min-w-[190px]`} />
        </td>
        {columnas.map((c) => (
          <td key={c.clave} className="px-1 py-1">
            <Celda key={p.campos[c.clave] ?? ""} col={c} valor={p.campos[c.clave] ?? ""} bloqueada={bloqueada} onGuardar={(v) => onGuardar({ campos: { [c.clave]: v } })} />
          </td>
        ))}
        <td className="px-1 py-1">
          <button type="button" onClick={onHistorial} aria-expanded={abierto} aria-label="Ver quién cambió qué" title="Quién cambió qué" className="grid h-9 w-9 place-items-center rounded-[8px] text-l-tinta-3 hover:bg-l-papel">
            <History className="h-4 w-4" aria-hidden />
          </button>
          {!bloqueada && !p.publicado && (confirmar ? (
            <button type="button" onClick={onQuitar} onBlur={() => setConfirmar(false)} className="rounded-[8px] bg-l-critico-suave px-2 py-1.5 text-[12px] font-semibold text-l-critico-texto">Sacar del calendario</button>
          ) : (
            <button type="button" onClick={() => setConfirmar(true)} aria-label="Sacar este posteo del calendario" title="Sacar del calendario" className="grid h-9 w-9 place-items-center rounded-[8px] text-l-tinta-3 hover:bg-l-papel">
              <Trash2 className="h-4 w-4" aria-hidden />
            </button>
          ))}
        </td>
      </tr>
      {abierto && <tr><td colSpan={columnas.length + 3} className="p-0"><Historial clientId={clientId} p={p} /></td></tr>}
    </>
  );
}
