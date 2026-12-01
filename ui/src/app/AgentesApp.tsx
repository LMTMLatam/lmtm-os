// LMTM: Agentes (fase C1). Qué hizo cada rol, con el registro de pasos de cada
// corrida (cada herramienta: qué pidió y qué volvió) y lo verificado separado de
// lo supuesto. Y "pedirle algo" a un rol.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, OctagonAlert, Send } from "lucide-react";
import { Link, useParams, useSearchParams } from "@/lib/router";
import { api } from "../api/client";
import { clientsApi } from "../api/clients";
import { cronLegible, haceCuanto } from "../lmtm/formato";
import { agentesApi, nombreRol, ROLES, type EstadoTrabajo, type PasoAgente, type Trabajo } from "./api";
import { EstadoPunto, HallazgoAgente, Tarjeta, TituloFranja } from "./HoyApp";
import { Encabezado } from "./Shell";

const ESTADOS: Array<{ k: EstadoTrabajo | "todos"; label: string }> = [
  { k: "todos", label: "Todos" },
  { k: "hecho", label: "Hechos" },
  { k: "corriendo", label: "Corriendo" },
  { k: "pendiente", label: "En la cola" },
  { k: "fallo", label: "Fallaron" },
];

const ESTADO_TEXTO: Record<EstadoTrabajo, string> = { hecho: "Hecho", corriendo: "Corriendo", pendiente: "En la cola", fallo: "Falló", cancelado: "Cancelado" };

/** El mensaje de un error de la API: el `motivo` del cuerpo si lo trae (los 422 del motor), si no el texto. */
const textoError = (e: unknown) => ((e as { body?: { motivo?: string } } | null)?.body?.motivo ?? (e instanceof Error ? e.message : "error"));

const MOTIVO: Record<Trabajo["motivo"], string> = { decision: "por una decisión", horario: "por horario", pedido: "por un pedido" };

export function AgentesApp() {
  const { id } = useParams<{ id?: string }>();
  return id ? <DetalleTrabajo id={id} /> : <ListaTrabajos />;
}

function ListaTrabajos() {
  // El filtro va en la URL (?estado=fallo): se puede mandar «mirá lo que falló» y sobrevive al volver de un trabajo.
  const [params, setParams] = useSearchParams();
  const estado = ESTADOS.find((e) => e.k === params.get("estado"))?.k ?? "todos";
  const setEstado = (k: EstadoTrabajo | "todos") => setParams(k === "todos" ? {} : { estado: k }, { replace: true });
  const [cuantos, setCuantos] = useState(50);
  const q = useQuery({
    queryKey: ["lmtm", "agentes", "lista", estado],
    queryFn: () => agentesApi.trabajos({ estado: estado === "todos" ? undefined : estado, limite: 200 }),
    refetchInterval: 60_000, // el canal en vivo refresca al instante; esto es el respaldo (20/11)
  });
  // Solo hacen falta los nombres: la lista de clientes, no la cartera con sus métricas.
  const clientes = useQuery({ queryKey: ["clients", "agentes"], queryFn: () => clientsApi.list(), staleTime: 3 * 60_000 });
  const nombres = new Map((clientes.data?.clients ?? []).map((c) => [c.id, c.name]));
  const activos = (clientes.data?.clients ?? []).filter((c) => c.status === "active").sort((a, b) => a.name.localeCompare(b.name));
  const sufijo = params.toString() ? `?${params}` : "";
  const ts = q.data?.trabajos ?? [];
  const tokens = ts.reduce((s, t) => s + (t.tokensEntrada ?? 0) + (t.tokensSalida ?? 0), 0);

  return (
    <>
      <Encabezado titulo="Agentes" bajada="Los roles del motor propio y la flota: cada trabajo deja su registro." />
      <Roles />
      {/* Debajo de 1280 px el pedido va arriba de la lista; la flota, después. En xl, los dos a la derecha. */}
      <div className="grid gap-x-8 gap-y-6 px-4 md:px-8 xl:grid-cols-[minmax(0,1fr)_340px] xl:grid-rows-[auto_1fr]">
        <div className="xl:col-start-2 xl:row-start-1">
          <Pedir clientes={activos.map((c) => ({ id: c.id, nombre: c.name }))} cargandoClientes={clientes.isLoading} />
        </div>
        <div className="min-w-0 xl:col-start-1 xl:row-span-2 xl:row-start-1">
          <div className="mb-3 flex gap-1.5 overflow-x-auto" role="group" aria-label="Filtrar por estado">
            {ESTADOS.map((e) => (
              <button
                key={e.k}
                type="button"
                aria-pressed={estado === e.k}
                onClick={() => setEstado(e.k)}
                className={`min-h-9 shrink-0 rounded-full border px-3 text-[13px] ${estado === e.k ? "border-transparent bg-[image:var(--l-marca-grad)] font-semibold text-l-marca-tinta" : "border-l-linea-2 text-l-tinta-2"}`}
              >
                {e.label}
              </button>
            ))}
          </div>
          {q.isLoading && <p className="text-[14px] text-l-tinta-3">Cargando…</p>}
          {q.error && <p className="text-[14px] text-l-critico-texto">No se pudo cargar: {q.error instanceof Error ? q.error.message : "error"}</p>}
          {q.data && ts.length === 0 && <p className="text-[14px] text-l-tinta-2">No hay trabajos con ese filtro.</p>}
          {ts.length > 0 && (
            <ul className="overflow-hidden rounded-2xl border border-l-linea bg-l-sup">
              {ts.slice(0, cuantos).map((t) => (
                <li key={t.id} className="border-b border-l-linea last:border-b-0">
                  <Link to={`/agentes/${t.id}${sufijo}`} className="grid grid-cols-[1fr_auto] gap-x-3 px-4 py-3.5 text-inherit hover:bg-l-papel/60">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 text-[12px] text-l-tinta-3">
                        <EstadoPunto estado={t.estado} />
                        <span>{ESTADO_TEXTO[t.estado]} ·</span>
                        <span className="font-semibold text-l-tinta-2">{nombreRol(t.rol)}</span>
                        {t.clientId && nombres.has(t.clientId) && <span>· {nombres.get(t.clientId)}</span>}
                        <span>· {MOTIVO[t.motivo]}</span>
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[14px] leading-[1.45]">
                        {t.resultado?.resumen ?? (t.estado === "fallo" ? `No pudo terminar: ${t.error ?? "sin detalle"}` : t.estado === "corriendo" ? "Trabajando…" : "En la cola")}
                      </div>
                    </div>
                    <div className="text-right text-[12px] text-l-tinta-3">{haceCuanto(t.finishedAt ?? t.startedAt ?? t.createdAt)}</div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {ts.length > cuantos && (
            <button type="button" onClick={() => setCuantos((c) => c + 50)} className="mt-3 min-h-10 rounded-[10px] border border-l-linea-2 px-4 text-[14px] text-l-tinta-2">
              Ver más ({ts.length - cuantos})
            </button>
          )}
        </div>

        <aside className="space-y-6 xl:col-start-2 xl:row-start-2">
          <Tarjeta>
            <TituloFranja>Consumo de la lista</TituloFranja>
            <p className="text-[13px] text-l-tinta-2">
              {ts.length} trabajos · {Math.round(tokens / 1000).toLocaleString("es-AR")} mil tokens (MiniMax)
            </p>
          </Tarjeta>
          <Flota />
        </aside>
      </div>
    </>
  );
}

interface AgenteFlota {
  name: string;
  status: string;
  latido: number | null;
  corridas: number;
  fallas: number;
  /** Despertares cortados por la cuota del modelo en 7 días. */
  frenadas: number;
  ultima: string | null;
  rutinas: Array<{ titulo: string; cron: string | null }>;
}

/**
 * Los agentes heredados de paperclip, sin salir de la app: siguen corriendo
 * mientras cada rol pasa al runner y le gana en el evaluador
 * (docs/rediseno/OPTIMIZACION-EQUIPO.md).
 */
interface AgenteMotor {
  id: string; nombre: string; estado: string; enMotorPropio: boolean; corridas7d: number; bien7d: number; cortadas7d: number; tareasTerminadas7d: number; ultima: string | null;
  /** Tiene una tarea para correr y el motor no la arranca: por qué y desde cuándo. */
  frenado?: { motivo: string; tarea: string | null; desde: string } | null;
}
/** La cuota del plan de MiniMax como la ve el motor (0 a 1). */
interface CuotaMotor { semanaRestante: number; ventanaRestante: number; adelantado: number; finSemana: string; finVentana: string }
/** Los topes del motor, como están en el código del server. */
interface TopesMotor { turnos: number; corridasPorDia: number; cortesSeguidos: number }

const MOTIVO_FRENO: Record<string, string> = {
  "llm.ritmo_semanal": "el gasto de la semana va adelantado",
  "llm.cuota_agotada": "la cuota del modelo está agotada",
  "llm.tope_hora": "ya arrancaron las corridas de esta hora",
  "llm.tope_diario": "se llegó al tope de corridas del día",
  "cuota ajustada: solo corre lo de valor": "con la cuota justa solo corre lo de más valor",
};

function Flota() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["lmtm", "agentes", "flota"], queryFn: () => api.get<{ agentes: AgenteFlota[] }>("/agentes/flota"), staleTime: 5 * 60_000 });
  const motor = useQuery({ queryKey: ["lmtm", "agentes", "motor"], queryFn: () => api.get<{ agentes: AgenteMotor[]; cuota?: CuotaMotor | null; topes?: TopesMotor }>("/agentes/motor"), refetchInterval: 60_000 });
  const cuota = motor.data?.cuota ?? null;
  const topes = motor.data?.topes;
  const [confirmar, setConfirmar] = useState<string | null>(null);
  const migrar = useMutation({
    mutationFn: (b: { agentId: string; alMotor: boolean }) => api.post<{ ok: boolean; motivo?: string }>("/agentes/motor/migrar", b),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["lmtm", "agentes"] }),
  });
  const as = q.data?.agentes ?? [];
  const porNombre = new Map((motor.data?.agentes ?? []).map((m) => [m.nombre, m]));
  return (
    <Tarjeta>
      <TituloFranja>La flota · 7 días</TituloFranja>
      {topes && (
        <details className="-mt-1.5 mb-2 text-[12px] leading-[1.45] text-l-tinta-3">
          <summary className="cursor-pointer select-none">Cómo se lee la flota</summary>
          <p className="mt-1">
            «Motor LMTM»: lo corre el motor propio (mismas herramientas y skills, tope de {topes.turnos} turnos por corrida y de {topes.corridasPorDia} corridas por tarea por día; con {topes.cortesSeguidos} cortes seguidos la tarea se frena para que la mire una persona). «Paperclip»: el heartbeat viejo. Las fallas no cuentan los cortes por el tope.
          </p>
        </details>
      )}
      {(q.error || motor.error) && (
        <p className="mb-2 text-[12px] text-l-critico-texto" role="alert">
          No se pudo leer {q.error ? "la flota" : "el estado del motor"}: {textoError(q.error ?? motor.error)}
        </p>
      )}
      {cuota && (
        <p className="mb-2 text-[12px] leading-[1.45] text-l-tinta-2">
          Cuota del modelo: queda el <span className="font-semibold text-l-tinta">{Math.round(cuota.semanaRestante * 100)} %</span> de la semana y el {Math.round(cuota.ventanaRestante * 100)} % de la ventana de 5 horas.{" "}
          {cuota.adelantado >= 0.1
            ? `El gasto va ${Math.round(cuota.adelantado * 100)} puntos adelantado a la semana: lo automático espera.`
            : cuota.adelantado >= 0.05
              ? `El gasto va ${Math.round(cuota.adelantado * 100)} puntos adelantado: solo corre lo de más valor (rutinas, lo pedido por una persona y lo urgente de un cliente).`
              : "El gasto va al ritmo de la semana: corre todo."}
        </p>
      )}
      {migrar.error && <p className="mb-2 text-[12px] text-l-critico-texto" role="alert">No se pudo cambiar: {textoError(migrar.error)}</p>}
      {as.some((a) => a.frenadas > 0) && (
        <p className="mb-2 text-[12px] leading-[1.45] text-l-tinta-2">
          «Frenado por cuota»: el sistema no lo despertó para no pasarse del ritmo semanal del modelo. Es a propósito; por eso algunos corren poco.
        </p>
      )}
      {q.isLoading && <p className="text-[13px] text-l-tinta-3">Cargando…</p>}
      <ul className="space-y-2.5">
        {as.map((a) => (
          <li key={a.name} className="text-[13px]">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium text-l-tinta">
                {a.name}
                {a.status === "error" && <span className="ml-1.5 rounded-full bg-l-critico-suave px-1.5 py-px text-[11px] font-semibold text-l-critico-texto">en error</span>}
              </span>
              <span className="shrink-0 tabular-nums text-l-tinta-3">
                {a.corridas} corridas{a.fallas > 0 && <span className="text-l-critico-texto"> · {a.fallas} fallas</span>}
              </span>
            </div>
            <div className="text-[12px] text-l-tinta-3">
              {a.rutinas.length > 0 ? a.rutinas.map((r) => (r.cron ? `${r.titulo} (${cronLegible(r.cron)})` : r.titulo)).join(" · ") : "sin rutinas"}
              {/* En el motor propio no hay latido de paperclip: el intervalo guardado ya no corre. */}
              {a.latido && !porNombre.get(a.name)?.enMotorPropio ? ` · latido cada ${Math.round(a.latido / 3600)} h` : ""}
              {a.ultima ? ` · ${haceCuanto(a.ultima)}` : ""}
            </div>
            {a.frenadas > 0 && <div className="text-[12px] text-l-atencion-texto">Frenado por cuota {a.frenadas.toLocaleString("es-AR")} veces en 7 días</div>}
            {porNombre.get(a.name)?.frenado && (() => {
              const f = porNombre.get(a.name)!.frenado!;
              // En minutos y horas: «haceCuanto» cuenta por días y un freno dura un rato.
              const min = Math.max(1, Math.round((Date.now() - new Date(f.desde).getTime()) / 60_000));
              return <div className="text-[12px] text-l-atencion-texto">Esperando hace {min < 90 ? `${min} min` : `${Math.round(min / 60)} h`}: {MOTIVO_FRENO[f.motivo] ?? f.motivo}{f.tarea ? ` (le toca ${f.tarea})` : ""}</div>;
            })()}
            {porNombre.get(a.name) && (() => {
              const m = porNombre.get(a.name)!;
              return (
                <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px]">
                  <span className={`rounded-full px-2 py-px font-semibold ${m.enMotorPropio ? "bg-l-marca-suave text-l-marca" : "bg-l-papel text-l-tinta-3"}`}>
                    {m.enMotorPropio ? "Motor LMTM" : "Paperclip"}
                  </span>
                  {/* Lo que cuenta es la tarea terminada; cortarse por el tope y retomar es diseño, no falla (20/11). */}
                  {m.enMotorPropio && (
                    <span className="tabular-nums text-l-tinta-3">
                      <span className="font-semibold text-l-tinta">{m.tareasTerminadas7d} {m.tareasTerminadas7d === 1 ? "tarea terminada" : "tareas terminadas"}</span>
                      {` · ${m.corridas7d} corridas`}
                      {m.cortadas7d > 0 ? ` (${m.cortadas7d} cortadas por el tope y retomadas)` : ""}
                    </span>
                  )}
                  {/* Cambia quién corre al agente: se confirma en la fila antes de mandarlo. */}
                  {confirmar === m.id ? (
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span className="text-l-tinta">{m.enMotorPropio ? `¿Volver ${a.name} a paperclip?` : `¿Pasar ${a.name} al motor LMTM?`}</span>
                      <button type="button" disabled={migrar.isPending} onClick={() => migrar.mutate({ agentId: m.id, alMotor: !m.enMotorPropio }, { onSettled: () => setConfirmar(null) })}
                        className="min-h-9 rounded-[8px] bg-[image:var(--l-marca-grad)] px-2.5 font-semibold text-l-marca-tinta disabled:opacity-50">
                        {migrar.isPending ? "Cambiando…" : "Sí, cambiar"}
                      </button>
                      <button type="button" disabled={migrar.isPending} onClick={() => setConfirmar(null)} className="min-h-9 rounded-[8px] border border-l-linea-2 px-2.5 text-l-tinta-2">
                        Cancelar
                      </button>
                    </span>
                  ) : (
                    <button type="button" disabled={migrar.isPending} onClick={() => { migrar.reset(); setConfirmar(m.id); }}
                      className="min-h-9 rounded-[8px] border border-l-linea-2 px-2.5 text-l-tinta-2 hover:text-l-tinta disabled:opacity-50">
                      {m.enMotorPropio ? "Volver a paperclip" : "Pasar al motor LMTM"}
                    </button>
                  )}
                </div>
              );
            })()}
          </li>
        ))}
      </ul>
    </Tarjeta>
  );
}

/**
 * Una tarjeta por rol, últimos 7 días. La nota del evaluador es código (las
 * reglas del playbook contra los números del día), no la opinión de otro agente;
 * al lado, la de los agentes de paperclip que hacen lo mismo, para comparar.
 */
function Roles() {
  const q = useQuery({ queryKey: ["lmtm", "agentes", "resumen"], queryFn: () => agentesApi.resumen(), refetchInterval: 120_000 });
  const roles = q.data?.roles ?? [];
  if (q.error) return <p className="mb-6 px-4 text-[13px] text-l-critico-texto md:px-8" role="alert">No se pudo leer el resumen de los roles: {textoError(q.error)}</p>;
  if (roles.length === 0) return null;
  const viejos = (q.data?.evaluador ?? []).filter((n) => !roles.some((r) => r.agente === n.agente));
  return (
    <div className="mb-6 grid gap-3 px-4 sm:grid-cols-2 md:px-8 xl:grid-cols-3">
      {roles.map((r) => (
        <Tarjeta key={r.rol}>
          <div className="flex items-baseline justify-between gap-2">
            <div className="text-[15px] font-semibold">{nombreRol(r.rol)}</div>
            <div className="text-[12px] text-l-tinta-3">últimos 7 días</div>
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
            <span>
              <span className="font-semibold tabular-nums">{r.hechos}</span> <span className="text-l-tinta-3">hechos</span>
            </span>
            {r.fallos > 0 && (
              <span>
                <span className="font-semibold tabular-nums text-l-critico-texto">{r.fallos}</span> <span className="text-l-tinta-3">fallaron</span>
              </span>
            )}
            {r.enCurso > 0 && (
              <span>
                <span className="font-semibold tabular-nums">{r.enCurso}</span> <span className="text-l-tinta-3">en curso</span>
              </span>
            )}
            <span className="text-l-tinta-3">
              {Math.round(r.tokens / 1000).toLocaleString("es-AR")} mil tokens{r.segundos != null ? ` · ${r.segundos} s promedio` : ""}
            </span>
          </div>
          {r.evaluador && (
            <div className="mt-2 text-[13px]">
              <span className="font-semibold">
                {r.evaluador.defendibles}/{r.evaluador.propuestas}
              </span>{" "}
              <span className="text-l-tinta-2">propuestas defendibles según el evaluador</span>
              {viejos.map((v) => (
                <span key={v.agente} className="block text-[12px] text-l-tinta-3">
                  {v.agente} (paperclip): {v.defendibles}/{v.propuestas}
                </span>
              ))}
            </div>
          )}
        </Tarjeta>
      ))}
    </div>
  );
}

function Pedir({ clientes, cargandoClientes }: { clientes: Array<{ id: string; nombre: string }>; cargandoClientes: boolean }) {
  const qc = useQueryClient();
  const [rol, setRol] = useState(Object.keys(ROLES)[0]);
  const [clientId, setClientId] = useState("");
  const [pedido, setPedido] = useState("");
  const corto = pedido.trim().length < 5;
  const m = useMutation({
    mutationFn: () => agentesApi.pedir({ rol, clientId: clientId || null, pedido }),
    onSuccess: () => {
      setPedido("");
      void qc.invalidateQueries({ queryKey: ["lmtm", "agentes"] });
    },
  });
  return (
    <Tarjeta>
      <TituloFranja>Pedirle algo a un agente</TituloFranja>
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          m.mutate();
        }}
      >
        <label className="block text-[12px] font-medium text-l-tinta-2">
          A quién
          <select value={rol} onChange={(e) => setRol(e.target.value)} className="mt-1 h-10 w-full rounded-[10px] border border-l-linea-2 bg-l-sup px-2 text-[14px] text-l-tinta">
            {Object.entries(ROLES).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-[12px] font-medium text-l-tinta-2">
          Cliente
          <select value={clientId} onChange={(e) => setClientId(e.target.value)} disabled={cargandoClientes} className="mt-1 h-10 w-full rounded-[10px] border border-l-linea-2 bg-l-sup px-2 text-[14px] text-l-tinta disabled:opacity-60">
            <option value="">{cargandoClientes ? "Cargando clientes…" : "Sin cliente (toda la cartera)"}</option>
            {clientes.map((c) => (
              <option key={c.id} value={c.id}>
                {c.nombre}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-[12px] font-medium text-l-tinta-2">
          Qué necesitás
          <textarea
            value={pedido}
            onChange={(e) => setPedido(e.target.value)}
            rows={3}
            placeholder="Ej.: revisá por qué subió el costo por consulta esta semana"
            aria-describedby={pedido.length > 0 && corto ? "pedir-pista" : undefined}
            className="mt-1 w-full resize-y rounded-[10px] border border-l-linea-2 bg-l-sup px-3 py-2 text-[14px] text-l-tinta"
          />
        </label>
        {pedido.length > 0 && corto && (
          <p id="pedir-pista" className="text-[12px] text-l-tinta-3">
            Escribí al menos 5 letras.
          </p>
        )}
        <button
          type="submit"
          disabled={corto || m.isPending || cargandoClientes}
          className="inline-flex min-h-10 items-center gap-1.5 rounded-[10px] bg-[image:var(--l-marca-grad)] px-3.5 text-[14px] font-semibold text-l-marca-tinta disabled:opacity-50"
        >
          <Send className="h-4 w-4" aria-hidden /> {m.isPending ? "Mandando…" : "Pedir"}
        </button>
        {m.isSuccess && <p className="text-[13px] text-l-bien-texto">Quedó en la cola. Aparece en la lista en menos de un minuto.</p>}
        {m.error && <p className="text-[13px] text-l-critico-texto">{m.error instanceof Error ? m.error.message : "No se pudo."}</p>}
      </form>
    </Tarjeta>
  );
}

function DetalleTrabajo({ id }: { id: string }) {
  const q = useQuery({
    queryKey: ["lmtm", "agentes", "detalle", id],
    queryFn: () => agentesApi.trabajo(id),
    refetchInterval: (query) => (query.state.data?.trabajo.estado === "corriendo" || query.state.data?.trabajo.estado === "pendiente" ? 5_000 : false),
  });
  const [params] = useSearchParams();
  const t = q.data?.trabajo;
  const e = t?.entrada as { cliente?: { nombre?: string }; decision?: { que?: string }; pedido?: string; procedimiento?: string } | undefined;
  const duracion = t?.startedAt && t.finishedAt ? Math.round((new Date(t.finishedAt).getTime() - new Date(t.startedAt).getTime()) / 1000) : null;
  return (
    <>
      <Encabezado
        titulo={t ? nombreRol(t.rol) : "Trabajo"}
        bajada={
          <Link to={`/agentes${params.toString() ? `?${params}` : ""}`} className="inline-flex items-center gap-1 text-l-marca">
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden /> Todos los trabajos
          </Link>
        }
      />
      <div className="max-w-[860px] px-4 md:px-8">
        {q.isLoading && <p className="text-[14px] text-l-tinta-3">Cargando…</p>}
        {q.error && (
          <p className="flex gap-1.5 text-[14px] text-l-critico-texto">
            <OctagonAlert className="mt-0.5 h-4 w-4" aria-hidden /> {q.error instanceof Error ? q.error.message : "error"}
          </p>
        )}
        {t && (
          <div className="space-y-5">
            <Tarjeta>
              <div className="flex flex-wrap items-center gap-x-2 text-[12px] text-l-tinta-3">
                <EstadoPunto estado={t.estado} /> {ESTADO_TEXTO[t.estado]} · {MOTIVO[t.motivo]} · {haceCuanto(t.createdAt)}
                {duracion != null && ` · ${duracion} s`}
                {t.turnos != null && ` · ${t.turnos} turnos`}
                {t.tokensEntrada != null && ` · ${Math.round(((t.tokensEntrada ?? 0) + (t.tokensSalida ?? 0)) / 1000)} mil tokens`}
              </div>
              {e?.cliente?.nombre && <div className="mt-2 text-[13px] font-semibold text-l-tinta-2">{e.cliente.nombre}</div>}
              <div className="mt-0.5 text-[16px] font-medium leading-[1.4]">{e?.decision?.que ?? e?.pedido ?? e?.procedimiento}</div>
              <HallazgoAgente t={t} />
            </Tarjeta>
            <section>
              <TituloFranja>Cómo lo averiguó · {t.pasos.length} {t.pasos.length === 1 ? "paso" : "pasos"}</TituloFranja>
              {t.pasos.length === 0 ? (
                <p className="text-[13px] text-l-tinta-3">Sin pasos registrados.</p>
              ) : (
                <ol className="space-y-2">
                  {t.pasos.map((p, i) => (
                    <PasoTarjeta key={i} p={p} n={i + 1} />
                  ))}
                </ol>
              )}
            </section>
          </div>
        )}
      </div>
    </>
  );
}

/** Una herramienta usada: qué pidió y qué volvió, plegado. */
function PasoTarjeta({ p, n }: { p: PasoAgente; n: number }) {
  const [abierto, setAbierto] = useState(false);
  return (
    <li className="rounded-xl border border-l-linea bg-l-sup">
      <button type="button" onClick={() => setAbierto((a) => !a)} aria-expanded={abierto} className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left">
        <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-l-papel text-[12px] font-semibold text-l-tinta-2">{n}</span>
        <span className="min-w-0 flex-1">
          <span className="font-mono text-[13px] text-l-tinta">{p.herramienta}</span>
          <span className="ml-2 truncate text-[12px] text-l-tinta-3">{resumenEntrada(p.entrada)}</span>
        </span>
        {p.error && <span className="text-[12px] font-medium text-l-critico-texto">falló</span>}
        <ChevronDown className={`h-4 w-4 text-l-tinta-3 transition-transform ${abierto ? "rotate-180" : ""}`} aria-hidden />
      </button>
      {abierto && (
        <div className="space-y-2 border-t border-l-linea px-3.5 py-3">
          <div>
            <div className="text-[12px] font-semibold text-l-tinta-3">Pidió</div>
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-l-papel p-2 text-[12px]">{JSON.stringify(p.entrada, null, 2)}</pre>
          </div>
          <div>
            <div className="text-[12px] font-semibold text-l-tinta-3">Volvió</div>
            <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-l-papel p-2 text-[12px]">{p.salida}</pre>
          </div>
        </div>
      )}
    </li>
  );
}

function resumenEntrada(e: unknown): string {
  if (!e || typeof e !== "object") return "";
  return Object.entries(e as Record<string, unknown>)
    .filter(([k]) => k !== "clientId")
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v.slice(0, 40) : JSON.stringify(v)}`)
    .join(" · ");
}
