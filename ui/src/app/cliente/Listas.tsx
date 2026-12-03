// Tareas de video y plan de marketing (plan 30/11, etapa 5): la misma grilla que «Cargar calendario», para lo que hoy vive en
// ClickUp y en la planilla de Producción. Se edita en un cliente sin ClickUp; en los demás se mira la copia diaria.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Plus, Trash2 } from "lucide-react";
import type { Client } from "../../api/clients";
import { api } from "../../api/client";
import { diaDe } from "../../lmtm/calendario";
import { Celda, celda, type Columna } from "./Carga";

interface Tarea { id: string; nombre: string; estado: string; cerrada: boolean; vence: string | null; texto: string; campos: Record<string, string> }
interface Datos { editable: boolean; estados: string[]; columnas: Columna[]; tareas: Tarea[] }
type Entrada = { nombre?: string; estado?: string; vence?: string | null; texto?: string; campos?: Record<string, string> };
const LISTAS = [{ id: "videos", nombre: "Videos", texto: "Guion o descripción" }, { id: "plan", nombre: "Plan de marketing", texto: "Detalle" }] as const;
const PAGINA = 40;

export function ListasTab({ client }: { client: Client }) {
  const qc = useQueryClient();
  const [lista, setLista] = useState<(typeof LISTAS)[number]>(LISTAS[0]);
  const [cerradas, setCerradas] = useState(false);
  const [ver, setVer] = useState(PAGINA);
  const clave = ["client", client.id, "listas", lista.id];
  const base = `/clients/${client.id}/listas/${lista.id}`;
  const q = useQuery({ queryKey: clave, queryFn: () => api.get<Datos>(base) });
  const alTerminar = { onSettled: () => qc.invalidateQueries({ queryKey: clave }) };
  const guardar = useMutation({ mutationFn: ({ id, e }: { id: string | null; e: Entrada }) => (id ? api.patch<{ id: string }>(`${base}/${id}`, e) : api.post<{ id: string }>(base, e)), ...alTerminar });
  const quitar = useMutation({ mutationFn: (id: string) => api.delete<{ id: string }>(`${base}/${id}`), ...alTerminar });
  const d = q.data;
  const filas = (d?.tareas ?? []).filter((t) => cerradas || !t.cerrada);
  const error = guardar.error ?? quitar.error;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-1" role="group" aria-label="Lista">
            {LISTAS.map((l) => (
              <button key={l.id} type="button" aria-pressed={l.id === lista.id} onClick={() => { setLista(l); setVer(PAGINA); }}
                className={`min-h-10 rounded-[10px] border px-4 text-[14px] font-medium ${l.id === lista.id ? "border-l-marca bg-l-marca-suave text-l-marca" : "border-l-linea-2 text-l-tinta-2"}`}>
                {l.nombre}
              </button>
            ))}
          </div>
          <label className="inline-flex min-h-10 items-center gap-2 px-2 text-[13px] text-l-tinta-2">
            <input type="checkbox" checked={cerradas} onChange={(e) => setCerradas(e.target.checked)} /> Ver las terminadas
          </label>
          {guardar.isPending && <Loader2 className="h-4 w-4 animate-spin text-l-tinta-3" aria-label="Guardando" />}
        </div>
        {d?.editable && (
          <button type="button" disabled={guardar.isPending} onClick={() => guardar.mutate({ id: null, e: { nombre: "Tarea nueva" } })}
            className="inline-flex min-h-10 items-center gap-2 rounded-[10px] bg-[image:var(--l-marca-grad)] px-4 text-[14px] font-semibold text-l-marca-tinta disabled:opacity-50">
            <Plus className="h-4 w-4" aria-hidden /> Agregar tarea
          </button>
        )}
      </div>

      {d && !d.editable && (
        <p className="mt-3 rounded-[12px] border border-l-linea bg-l-papel px-4 py-3 text-[13px] text-l-tinta-2">
          Solo lectura: este cliente trabaja en ClickUp. Es la copia que LMTM-OS guarda una vez por día.
        </p>
      )}
      {error && <p className="mt-3 text-[13px] text-l-critico-texto" role="alert">{error instanceof Error ? error.message : "No se pudo guardar."}</p>}
      {q.isLoading && <p className="mt-4 text-[14px] text-l-tinta-3">Cargando…</p>}
      {q.error && <p className="mt-4 text-[14px] text-l-critico-texto" role="alert">No se pudo leer la lista.</p>}
      {d && filas.length === 0 && <p className="mt-6 text-[14px] text-l-tinta-3">No hay tareas{cerradas ? "" : " abiertas"} en esta lista.</p>}

      {d && filas.length > 0 && (
        <div className="mt-4 overflow-x-auto rounded-[14px] border border-l-linea bg-l-sup">
          <table className="w-max min-w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-l-linea bg-l-papel/60 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-l-tinta-3">
                <th className="sticky left-0 z-10 min-w-[230px] bg-l-papel px-3 py-2.5">Tarea</th>
                <th className="min-w-[150px] px-3 py-2.5">Estado</th>
                <th className="min-w-[150px] px-3 py-2.5">Entrega</th>
                <th className="min-w-[320px] px-3 py-2.5">{lista.texto}</th>
                {d.columnas.map((c) => <th key={c.clave} className={`px-3 py-2.5 ${c.largo ? "min-w-[300px]" : "min-w-[180px]"}`}>{c.nombre}</th>)}
                {d.editable && <th className="px-3 py-2.5"><span className="sr-only">Sacar</span></th>}
              </tr>
            </thead>
            <tbody>
              {filas.slice(0, ver).map((t) => (
                <Fila key={t.id} t={t} d={d} onGuardar={(e) => guardar.mutate({ id: t.id, e })} onQuitar={() => quitar.mutate(t.id)} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {filas.length > ver && (
        <button type="button" onClick={() => setVer(ver + PAGINA)} className="mt-3 min-h-10 rounded-[10px] border border-l-linea-2 px-4 text-[14px] text-l-tinta-2">
          Ver más ({filas.length - ver} sin mostrar)
        </button>
      )}
    </div>
  );
}

const ESTADO: Columna = { clave: "estado", nombre: "Estado", tipo: "drop_down", opciones: [] };
const TEXTO: Columna = { clave: "texto", nombre: "Descripción", tipo: "text", opciones: [], largo: true };

function Fila({ t, d, onGuardar, onQuitar }: { t: Tarea; d: Datos; onGuardar: (e: Entrada) => void; onQuitar: () => void }) {
  const [nombre, setNombre] = useState(t.nombre);
  const [confirmar, setConfirmar] = useState(false);
  const dia = t.vence ? diaDe(t.vence) : "";
  const con = (opciones: string[], v: string) => (v && !opciones.includes(v) ? [v, ...opciones] : opciones);
  return (
    <tr className="border-b border-l-linea align-top last:border-b-0">
      <td className="sticky left-0 z-10 bg-l-sup px-1 py-1">
        <input value={nombre} disabled={!d.editable} aria-label="Nombre" onChange={(e) => setNombre(e.target.value)} onBlur={() => { if (nombre.trim() && nombre.trim() !== t.nombre) onGuardar({ nombre }); }} className={`${celda} font-semibold`} />
      </td>
      <td className="px-1 py-1"><Celda col={{ ...ESTADO, opciones: con(d.estados, t.estado) }} valor={t.estado} bloqueada={!d.editable} onGuardar={(v) => { if (v) onGuardar({ estado: v }); }} /></td>
      <td className="px-1 py-1">
        <input type="date" defaultValue={dia} disabled={!d.editable} aria-label="Fecha de entrega" onBlur={(e) => { if (e.target.value !== dia) onGuardar({ vence: e.target.value ? `${e.target.value}T12:00:00-03:00` : null }); }} className={celda} />
      </td>
      <td className="px-1 py-1"><Celda key={t.texto} col={TEXTO} valor={t.texto} bloqueada={!d.editable} onGuardar={(v) => onGuardar({ texto: v })} /></td>
      {d.columnas.map((c) => (
        <td key={c.clave} className="px-1 py-1">
          <Celda key={t.campos[c.clave] ?? ""} col={c.tipo === "drop_down" ? { ...c, opciones: con(c.opciones, t.campos[c.clave] ?? "") } : c} valor={t.campos[c.clave] ?? ""} bloqueada={!d.editable} onGuardar={(v) => onGuardar({ campos: { [c.clave]: v } })} />
        </td>
      ))}
      {d.editable && (
        <td className="px-1 py-1">
          {confirmar ? (
            <button type="button" onClick={onQuitar} onBlur={() => setConfirmar(false)} className="rounded-[8px] bg-l-critico-suave px-2 py-1.5 text-[12px] font-semibold text-l-critico-texto">Borrar la tarea</button>
          ) : (
            <button type="button" onClick={() => setConfirmar(true)} aria-label="Borrar esta tarea" title="Borrar" className="grid h-9 w-9 place-items-center rounded-[8px] text-l-tinta-3 hover:bg-l-papel"><Trash2 className="h-4 w-4" aria-hidden /></button>
          )}
        </td>
      )}
    </tr>
  );
}
