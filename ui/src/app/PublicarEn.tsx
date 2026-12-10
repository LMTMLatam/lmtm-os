// LMTM: en qué redes puede publicar LMTM-OS por cada cliente (plan 30/11, etapa 6). Facebook e Instagram se le preguntan a
// Meta; LinkedIn, Google y YouTube se conectan acá y se elige la página, la ficha o el canal de cada cliente. Elegir no
// publica nada: recién sale por acá cuando el cliente pasa a «LMTM-OS publica» en su Cuenta.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, X } from "lucide-react";
import { Link } from "@/lib/router";
import { api } from "../api/client";
import { useCompany } from "../context/CompanyContext";

type Red = "linkedin" | "google" | "youtube" | "tiktok";
interface Permiso { ok: boolean; cuenta: string | null; motivo: string | null }
interface Cliente { id: string; slug: string; nombre: string; modo: string; facebook: Permiso; instagram: Permiso; propias: Partial<Record<Red, { conexion: string; id: string; nombre: string }>> }
interface Datos { redes: Array<{ red: Red; appLista: boolean; conexiones: Array<{ id: string; label: string; status: string; error: string | null }> }>; clientes: Cliente[] }
interface Destino { conexion: string; id: string; nombre: string; cuenta: string }

const NOMBRE: Record<Red, string> = { linkedin: "LinkedIn", google: "Ficha de Google", youtube: "YouTube", tiktok: "TikTok" };
const QUE: Record<Red, string> = {
  linkedin: "Entra quien administra las páginas de los clientes. Con una conexión alcanzan todas las que administre.",
  google: "Entra la cuenta que administra las fichas. Con una conexión alcanzan todas las que administre.",
  youtube: "Una conexión por canal: al entrar, Google pregunta cuál.",
  tiktok: "Una conexión por cuenta: entra quien maneja esa cuenta de TikTok.",
};

function MetaCelda({ p }: { p: Permiso }) {
  return (
    <td className="px-3 py-2">
      <span className={`inline-flex items-center gap-1 ${p.ok ? "text-l-bien-texto" : "text-l-tinta-3"}`}>
        {p.ok ? <Check className="h-3.5 w-3.5" aria-label="Puede publicar" /> : <X className="h-3.5 w-3.5" aria-label="No puede publicar" />}
        {p.cuenta ?? "—"}
      </span>
      {!p.ok && p.motivo && <span className="block max-w-[260px] text-[12px] text-l-tinta-3">{p.motivo}</span>}
    </td>
  );
}

function Elegir({ red, cliente, destinos }: { red: Red; cliente: Cliente; destinos: Destino[] }) {
  const qc = useQueryClient();
  const actual = cliente.propias[red];
  const guardar = useMutation({
    mutationFn: (d: Destino | null) => api.put(`/clients/${cliente.id}/publicar/${red}`, d ? { conexion: d.conexion, id: d.id } : { id: null }),
    onSuccess: (_r, d) => qc.setQueryData<Datos>(["ops", "publicar"], (x) => x && ({ ...x, clientes: x.clientes.map((c) => (c.id === cliente.id ? { ...c, propias: { ...c.propias, [red]: d ?? undefined } } : c)) })),
  });
  const clave = (d: { conexion: string; id: string }) => `${d.conexion}|${d.id}`;
  return (
    <td className="px-3 py-2">
      <select aria-label={`${NOMBRE[red]} de ${cliente.nombre}`} value={actual ? clave(actual) : ""} disabled={guardar.isPending} onChange={(e) => guardar.mutate(destinos.find((d) => clave(d) === e.target.value) ?? null)}
        className="min-h-9 w-full max-w-[220px] rounded-[8px] border border-l-linea-2 bg-l-sup px-2 text-[13px] text-l-tinta">
        <option value="">Sin elegir</option>
        {actual && !destinos.some((d) => clave(d) === clave(actual)) && <option value={clave(actual)}>{actual.nombre} (ya no se alcanza)</option>}
        {destinos.map((d) => <option key={clave(d)} value={clave(d)}>{d.nombre}</option>)}
      </select>
      {guardar.isError && <span className="block text-[12px] text-l-critico-texto" role="alert">{guardar.error instanceof Error ? guardar.error.message : "No se pudo guardar."}</span>}
    </td>
  );
}

export function PublicarEn() {
  const { selectedCompanyId: companyId } = useCompany();
  const [aviso] = useState(() => { const p = new URLSearchParams(window.location.search); return p.get("conectado") ? { ok: true, texto: `Conectado: ${p.get("conectado")}.` } : p.get("error") ? { ok: false, texto: p.get("error")! } : null; });
  const q = useQuery({ queryKey: ["ops", "publicar"], queryFn: () => api.get<Datos>(`/ops/publicar?companyId=${companyId}`), enabled: !!companyId, staleTime: 10 * 60_000, retry: false });
  const conectadas = (q.data?.redes ?? []).filter((r) => r.conexiones.length > 0).map((r) => r.red);
  const listas = useQuery({
    queryKey: ["ops", "publicar", "destinos", conectadas], enabled: conectadas.length > 0, staleTime: 10 * 60_000, retry: false,
    queryFn: async () => Object.fromEntries(await Promise.all(conectadas.map(async (red) => [red, await api.get<{ destinos: Destino[]; errores: string[] }>(`/ops/publicar/destinos?companyId=${companyId}&red=${red}`)] as const))) as Partial<Record<Red, { destinos: Destino[]; errores: string[] }>>,
  });
  if (q.isPending) return <p className="flex items-center gap-2 px-4 py-6 text-[14px] text-l-tinta-3 md:px-8"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Preguntándole a cada red. Tarda unos segundos…</p>;
  if (q.isError || !q.data) return <p className="px-4 py-6 text-[14px] text-l-critico-texto md:px-8" role="alert">{q.error instanceof Error ? q.error.message : "No se pudo leer."} Lo ve solo un administrador.</p>;
  const { redes, clientes } = q.data;
  return (
    <div className="flex flex-col gap-5 px-4 pb-10 pt-4 md:px-8">
      {aviso && <p className={`text-[14px] ${aviso.ok ? "text-l-bien-texto" : "text-l-critico-texto"}`} role="status">{aviso.texto}</p>}
      <p className="text-[14px] text-l-tinta-2">
        LMTM-OS puede publicar en Facebook por <b className="text-l-tinta">{clientes.filter((c) => c.facebook.ok).length}</b> de {clientes.length} clientes y en Instagram por <b className="text-l-tinta">{clientes.filter((c) => c.instagram.ok).length}</b>.
        Elegir una página acá no publica nada: sale por LMTM-OS recién cuando el cliente pasa a «LMTM-OS publica» en su Cuenta.
      </p>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        {redes.map((r) => (
          <section key={r.red} className="rounded-[14px] border border-l-linea bg-l-sup p-4" aria-label={NOMBRE[r.red]}>
            <h3 className="text-[15px] font-semibold text-l-tinta">{NOMBRE[r.red]}</h3>
            <p className="mt-1 text-[13px] text-l-tinta-3">{QUE[r.red]}</p>
            {r.conexiones.map((c) => <p key={c.id} className="mt-2 text-[13px] text-l-tinta">{c.label.replace(/^Publicar en .* · /, "")}{c.status !== "active" && <span className="block text-l-critico-texto">{c.error ?? "Hay que volver a conectarla."}</span>}</p>)}
            {(listas.data?.[r.red]?.errores ?? []).map((e) => <p key={e} className="mt-2 text-[13px] text-l-critico-texto">{e}</p>)}
            {r.appLista
              ? <a href={`/api/integrations/oauth/start?platform=publicar_${r.red}&companyId=${companyId}`} className="mt-3 inline-flex min-h-10 items-center rounded-[10px] border border-l-linea-2 px-3 text-[13px] font-medium text-l-tinta hover:border-l-marca">{r.conexiones.length ? "Conectar otra o renovar" : "Conectar"}</a>
              : <p className="mt-3 text-[13px] text-l-tinta-2">Falta cargar la app en el servidor.</p>}
          </section>
        ))}
      </div>
      <div className="overflow-x-auto rounded-[14px] border border-l-linea bg-l-sup">
        <table className="w-full min-w-[980px] border-collapse text-left text-[13px]">
          <thead>
            <tr className="border-b border-l-linea bg-l-papel/60 text-[11.5px] font-semibold uppercase tracking-[0.06em] text-l-tinta-3">
              <th className="px-3 py-2.5">Cliente</th><th className="px-3 py-2.5">Facebook</th><th className="px-3 py-2.5">Instagram</th>
              {conectadas.map((red) => <th key={red} className="px-3 py-2.5">{NOMBRE[red]}</th>)}
              <th className="px-3 py-2.5">Quién despacha</th>
            </tr>
          </thead>
          <tbody>
            {clientes.map((c) => (
              <tr key={c.id} className="border-b border-l-linea align-top last:border-b-0">
                <td className="px-3 py-2 font-semibold"><Link to={`/clientes/${c.slug}/cuenta`} className="hover:text-l-marca">{c.nombre}</Link></td>
                <MetaCelda p={c.facebook} /><MetaCelda p={c.instagram} />
                {conectadas.map((red) => <Elegir key={red} red={red} cliente={c} destinos={listas.data?.[red]?.destinos ?? []} />)}
                <td className="px-3 py-2 text-l-tinta-2">{c.modo === "directo" ? "LMTM-OS publica" : c.modo === "make" ? "LMTM-OS le pide a Make" : "Make, como hoy"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
