// El kit de marca que el equipo arma en Drive (carpetas «Assets_<cliente>»): logos, tipografías, íconos y placas, sin salir
// de la ficha. Solo lectura: se agrega y se saca en Drive. En prueba: solo admin (regla del 01/12).
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, FileType2, Loader2, RefreshCw } from "lucide-react";
import { api } from "../../api/client";
import type { Client } from "../../api/clients";
import { useEsAdmin } from "../Shell";

interface Archivo { id: string; n: string; tipo: string; ruta: string; mb: number | null; w?: number; h?: number }
interface Kit { carpetas: Array<{ id: string; ruta: string }>; total: number; grupos: Array<{ nombre: string; archivos: Archivo[] }> }

const MUESTRA = 12;
const enDrive = (id: string) => `https://drive.google.com/file/d/${id}/view`;

function Pieza({ a, clientId }: { a: Archivo; clientId: string }) {
  const [sinVista, setSinVista] = useState(/\.(ttf|otf|woff2?)$/i.test(a.n));
  return (
    <a href={enDrive(a.id)} target="_blank" rel="noreferrer noopener" title={`${a.n}${a.w && a.h ? ` · ${a.w}×${a.h}` : ""}`} className="group block min-w-0">
      {/* Fondo a cuadros: un logo blanco y transparente tiene que verse. */}
      <span className="relative block aspect-square overflow-hidden rounded-[10px] border border-l-linea-2 bg-[repeating-conic-gradient(#8a8f99_0_25%,#a9adb5_0_50%)] bg-[length:16px_16px] group-hover:border-l-marca">
        {sinVista
          ? <span className="grid h-full w-full place-items-center bg-l-papel text-l-tinta-3"><FileType2 className="h-6 w-6" aria-hidden /></span>
          : <img src={`/api/clients/${clientId}/assets/${a.id}/miniatura${/\.(png|svg)$/i.test(a.n) && (a.mb ?? 9) <= 1 ? "?transparente=1" : ""}`} alt="" loading="lazy" onError={() => setSinVista(true)} className="absolute inset-0 h-full w-full object-contain p-1.5" />}
      </span>
      <span className="mt-1 block truncate text-[12px] text-l-tinta-2 group-hover:text-l-tinta">{a.n}</span>
    </a>
  );
}

function Grupo({ g, clientId }: { g: Kit["grupos"][number]; clientId: string }) {
  const [todo, setTodo] = useState(false);
  const lista = todo ? g.archivos : g.archivos.slice(0, MUESTRA);
  return (
    <div>
      <h4 className="text-[13px] font-semibold text-l-tinta first-letter:uppercase">{g.nombre} <span className="font-normal text-l-tinta-3">{g.archivos.length}</span></h4>
      <div className="mt-2 grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6">{lista.map((a) => <Pieza key={a.id} a={a} clientId={clientId} />)}</div>
      {g.archivos.length > MUESTRA && (
        <button type="button" onClick={() => setTodo((t) => !t)} className="mt-2 min-h-9 text-[13px] font-medium text-l-marca">{todo ? "Mostrar menos" : `Ver los ${g.archivos.length}`}</button>
      )}
    </div>
  );
}

export function KitDeMarca({ client }: { client: Client }) {
  const esAdmin = useEsAdmin();
  const qc = useQueryClient();
  const clave = ["client", client.id, "assets"];
  const q = useQuery({ queryKey: clave, queryFn: () => api.get<{ kit: Kit | null; leidoAt: string; aviso: string | null }>(`/clients/${client.id}/assets`), enabled: esAdmin, staleTime: 10 * 60_000, retry: false });
  const [releyendo, setReleyendo] = useState(false);
  const [fallo, setFallo] = useState<string | null>(null);
  if (!esAdmin) return null;
  const releer = async () => {
    setReleyendo(true);
    setFallo(null);
    try { qc.setQueryData(clave, await api.get(`/clients/${client.id}/assets?refrescar=1`)); }
    catch (e) { setFallo(e instanceof Error ? e.message : "No se pudo leer Drive."); }
    finally { setReleyendo(false); }
  };
  const kit = q.data?.kit;
  return (
    <section className="rounded-[16px] border border-l-linea bg-l-sup p-4 md:p-5" aria-label="Kit de marca">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[16px] font-semibold text-l-tinta">Kit de marca</h3>
          <p className="mt-0.5 text-[13px] text-l-tinta-3">
            {kit ? `${kit.total} archivos de la carpeta de assets en Drive. Se agregan y se sacan allá.` : "Logos, tipografías e íconos que el equipo guarda en Drive, en una carpeta «Assets_» con el nombre del cliente."}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {kit?.carpetas[0] && <a href={`https://drive.google.com/drive/folders/${kit.carpetas[0].id}`} target="_blank" rel="noreferrer noopener" className="inline-flex min-h-10 items-center gap-1.5 rounded-[10px] border border-l-linea-2 px-3 text-[13px] text-l-tinta-2 hover:text-l-tinta">Abrir en Drive <ExternalLink className="h-3.5 w-3.5" aria-hidden /></a>}
          <button type="button" onClick={() => void releer()} disabled={releyendo || q.isLoading} className="inline-flex min-h-10 items-center gap-1.5 rounded-[10px] border border-l-linea-2 px-3 text-[13px] text-l-tinta-2 hover:text-l-tinta disabled:opacity-50">
            <RefreshCw className={`h-3.5 w-3.5 ${releyendo ? "animate-spin" : ""}`} aria-hidden /> {releyendo ? "Leyendo Drive…" : "Volver a leer"}
          </button>
        </div>
      </div>
      {q.isLoading && <p className="mt-4 flex items-center gap-2 text-[13px] text-l-tinta-3"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Leyendo el material de Drive…</p>}
      {(fallo ?? (q.isError ? (q.error instanceof Error ? q.error.message : "No se pudo leer.") : null)) && <p className="mt-4 text-[13px] text-l-critico-texto" role="alert">{fallo ?? (q.error instanceof Error ? q.error.message : "No se pudo leer.")}</p>}
      {q.data && !kit && <p className="mt-4 text-[13px] text-l-tinta-2">Este cliente todavía no tiene carpeta de assets.</p>}
      {kit && <div className="mt-5 space-y-6">{kit.grupos.map((g) => <Grupo key={g.nombre} g={g} clientId={client.id} />)}</div>}
    </section>
  );
}
