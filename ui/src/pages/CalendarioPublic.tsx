// Link del cliente: su calendario de posteos (plan 30/11, etapa 1). Reemplaza a la planilla de Drive como
// lo que el cliente mira: el mes entero, cada pieza con su imagen, su copy y su estado. Solo lectura: acá no
// se aprueba ni se mueve nada (la aprobación la marca el equipo). Sale de la copia propia de LMTM-OS.
import { useEffect, useRef, useState } from "react";
import { useParams } from "@/lib/router";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, ExternalLink, Film, Image as ImageIcon, Images, X } from "lucide-react";
import { diaDe, horaDe, moverMes, nombreDelMes, porDia, semanasDelMes } from "../lmtm/calendario";

type Estado = "publicado" | "aprobado" | "en revisión" | "pendiente";

/** 04:00 es como la planilla guarda «sin horario»: no se muestra una hora que nadie eligió. */
const conHora = (iso: string) => (horaDe(iso) === "04:00" ? "" : `${horaDe(iso)} h`);
interface Posteo {
  id: string; nombre: string; fecha: string; redes: string[]; formato: string | null; estado: Estado;
  copy: string | null; postUrl: string | null; imagen: { tipo: "post"; url: string } | { tipo: "pieza" } | null;
}
interface Respuesta { activo: boolean; cliente: string; mes: string; posteos: Posteo[] }

const ESTADO: Record<Estado, { nombre: string; varias: string; punto: string; pastilla: string }> = {
  publicado: { nombre: "Publicado", varias: "publicadas", punto: "bg-l-bien", pastilla: "bg-l-bien/12 text-l-bien-texto" },
  aprobado: { nombre: "Aprobado", varias: "aprobadas", punto: "bg-l-marca", pastilla: "bg-l-marca-suave text-l-marca" },
  "en revisión": { nombre: "En revisión", varias: "en revisión", punto: "bg-l-atencion", pastilla: "bg-l-atencion/15 text-l-atencion-texto" },
  pendiente: { nombre: "Pendiente", varias: "pendientes", punto: "bg-l-neutro", pastilla: "bg-l-neutro-2/50 text-l-tinta-2" },
};
const ORDEN: Estado[] = ["publicado", "aprobado", "en revisión", "pendiente"];
const DIAS = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];

const diaLargo = (dia: string) => {
  const s = new Intl.DateTimeFormat("es-AR", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${dia}T12:00:00Z`));
  return s.charAt(0).toUpperCase() + s.slice(1);
};

function IconoFormato({ formato, className }: { formato: string | null; className?: string }) {
  if (/reel|video|clip/i.test(formato ?? "")) return <Film className={className} aria-hidden />;
  if (/carrusel|carousel/i.test(formato ?? "")) return <Images className={className} aria-hidden />;
  return <ImageIcon className={className} aria-hidden />;
}

/** La imagen de la pieza. Si no hay o no carga (los links de Meta vencen), queda el ícono del formato. */
function Miniatura({ slug, p, className }: { slug: string; p: Posteo; className: string }) {
  const [rota, setRota] = useState(false);
  const src = !p.imagen ? null : p.imagen.tipo === "post" ? p.imagen.url : `/api/public/dashboards/${slug}/calendario/${p.id}/miniatura`;
  return (
    <div className={`grid place-items-center overflow-hidden bg-l-neutro-2/40 ${className}`}>
      {src && !rota
        ? <img src={src} alt="" loading="lazy" onError={() => setRota(true)} className="h-full w-full object-cover" />
        : <IconoFormato formato={p.formato} className="h-5 w-5 text-l-tinta-3" />}
    </div>
  );
}

function Pastilla({ e }: { e: Estado }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-semibold ${ESTADO[e].pastilla}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${ESTADO[e].punto}`} aria-hidden /> {ESTADO[e].nombre}
    </span>
  );
}

/** El posteo abierto: la pieza, el copy completo, cuándo sale y dónde. */
function Detalle({ slug, p, onCerrar }: { slug: string; p: Posteo; onCerrar: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} onClose={onCerrar} onClick={(e) => { if (e.target === ref.current) ref.current?.close(); }} aria-labelledby="posteo-titulo"
      className="m-auto w-[min(880px,calc(100vw-24px))] max-w-none rounded-[20px] border border-l-linea bg-l-sup p-0 text-l-tinta shadow-[0_24px_80px_rgba(22,25,34,0.28)] backdrop:bg-[rgba(22,25,34,0.55)]">
      <div className="grid max-h-[calc(100dvh-32px)] md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
        <Miniatura slug={slug} p={p} className="aspect-[4/5] max-h-[42dvh] w-full md:aspect-auto md:h-full md:max-h-none md:min-h-[460px]" />
        <div className="flex min-h-0 flex-col overflow-y-auto p-5 md:p-7">
          <div className="flex items-start justify-between gap-3">
            <Pastilla e={p.estado} />
            <button type="button" onClick={() => ref.current?.close()} aria-label="Cerrar" className="-mr-2 -mt-2 grid h-11 w-11 shrink-0 place-items-center rounded-full text-l-tinta-2 hover:bg-l-papel">
              <X className="h-5 w-5" aria-hidden />
            </button>
          </div>
          <h2 id="posteo-titulo" className="mt-3 text-[22px] font-semibold leading-tight tracking-[-0.02em]">{p.nombre}</h2>
          <p className="mt-1.5 text-[14px] text-l-tinta-2">{[diaLargo(diaDe(p.fecha)), conHora(p.fecha)].filter(Boolean).join(" · ")}</p>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {p.formato && <span className="inline-flex items-center gap-1.5 rounded-full border border-l-linea-2 px-2.5 py-1 text-[12px] font-medium text-l-tinta-2"><IconoFormato formato={p.formato} className="h-3.5 w-3.5" /> {p.formato}</span>}
            {p.redes.map((r) => <span key={r} className="rounded-full border border-l-linea-2 px-2.5 py-1 text-[12px] font-medium text-l-tinta-2">{r}</span>)}
          </div>
          <div className="mt-5 border-t border-l-linea pt-4">
            <div className="text-[12px] font-semibold uppercase tracking-[0.08em] text-l-tinta-3">Texto de la publicación</div>
            {p.copy
              ? <p className="mt-2 whitespace-pre-wrap text-[15px] leading-[1.6] text-l-tinta">{p.copy}</p>
              : <p className="mt-2 text-[14px] text-l-tinta-3">El texto todavía no está cargado.</p>}
          </div>
          {p.postUrl && (
            <a href={p.postUrl} target="_blank" rel="noreferrer" className="mt-5 inline-flex min-h-11 items-center gap-2 self-start rounded-[12px] bg-[image:var(--l-marca-grad)] px-5 text-[14px] font-semibold text-l-marca-tinta">
              Ver la publicación <ExternalLink className="h-4 w-4" aria-hidden />
            </a>
          )}
        </div>
      </div>
    </dialog>
  );
}

export function CalendarioPublic() {
  const { slug = "" } = useParams<{ slug: string }>();
  const hoy = diaDe(new Date());
  const [mes, setMes] = useState(hoy.slice(0, 7));
  const [abiertoId, setAbiertoId] = useState(() => window.location.hash.slice(1));
  // El posteo abierto queda en el link (#id): sirve para mandarle al cliente una pieza puntual.
  const abrir = (p: Posteo | null) => {
    setAbiertoId(p?.id ?? "");
    window.history.replaceState(null, "", p ? `#${p.id}` : window.location.pathname + window.location.search);
  };
  const { data, error, isLoading } = useQuery({
    queryKey: ["public", slug, "calendario", mes],
    queryFn: async () => {
      const r = await fetch(`/api/public/dashboards/${slug}/calendario?mes=${mes}`, { credentials: "omit" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((j as { error?: string }).error ?? "No se pudo cargar el calendario.");
      return j as Respuesta;
    },
    staleTime: 5 * 60_000,
    placeholderData: (previo) => previo,
  });
  const posteos = data?.mes === mes ? data.posteos : [];
  const dias = porDia(posteos);
  const cuenta = (e: Estado) => posteos.filter((p) => p.estado === e).length;
  const abierto = posteos.find((p) => p.id === abiertoId) ?? null;
  const base = `/public/dashboards/${encodeURIComponent(slug)}`;

  return (
    <div className="lmtm min-h-dvh" data-tema="claro">
      <div className="mx-auto max-w-[1180px] px-4 pb-16 pt-5 sm:px-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-[15px] font-semibold tracking-[-0.01em]"><span className="text-l-marca">LMTM</span> · {data?.cliente ?? "Calendario"}</div>
          <nav className="flex gap-4 text-[13px] font-medium text-l-tinta-2" aria-label="Otras páginas">
            <a href={base} className="underline-offset-4 hover:underline">Resultados</a>
            <a href={`${base}/informe`} className="underline-offset-4 hover:underline">Informe de la semana</a>
          </nav>
        </header>

        <div className="mt-8 flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="text-[13px] font-medium text-l-tinta-3">Calendario de contenido</div>
            <h1 className="mt-1 text-[34px] font-semibold leading-none tracking-[-0.03em] sm:text-[44px]" aria-live="polite">{nombreDelMes(mes)}</h1>
          </div>
          <div className="flex items-center gap-2">
            {mes !== hoy.slice(0, 7) && (
              <button type="button" onClick={() => setMes(hoy.slice(0, 7))} className="min-h-11 rounded-[12px] border border-l-linea-2 bg-l-sup px-4 text-[14px] font-medium text-l-tinta-2">Este mes</button>
            )}
            <button type="button" onClick={() => setMes(moverMes(mes, -1))} aria-label="Mes anterior" className="grid h-11 w-11 place-items-center rounded-[12px] border border-l-linea-2 bg-l-sup text-l-tinta-2"><ChevronLeft className="h-5 w-5" aria-hidden /></button>
            <button type="button" onClick={() => setMes(moverMes(mes, 1))} aria-label="Mes siguiente" className="grid h-11 w-11 place-items-center rounded-[12px] border border-l-linea-2 bg-l-sup text-l-tinta-2"><ChevronRight className="h-5 w-5" aria-hidden /></button>
          </div>
        </div>

        {error && <p className="mt-8 text-[14px] text-l-critico-texto" role="alert">{error instanceof Error ? error.message : "No se pudo cargar."}</p>}
        {isLoading && <p className="mt-8 text-[14px] text-l-tinta-3">Cargando el calendario…</p>}
        {data && !data.activo && <p className="mt-8 max-w-[52ch] text-[15px] text-l-tinta-2">Este calendario todavía no está disponible. Tu equipo de LMTM te avisa cuando lo esté.</p>}

        {data?.activo && (
          <>
            <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-[13px] text-l-tinta-2">
              <span className="font-semibold text-l-tinta">{posteos.length === 1 ? "1 publicación" : `${posteos.length} publicaciones`}</span>
              {ORDEN.filter((e) => cuenta(e) > 0).map((e) => (
                <span key={e} className="inline-flex items-center gap-1.5"><span className={`h-2 w-2 rounded-full ${ESTADO[e].punto}`} aria-hidden /> {cuenta(e)} {ESTADO[e].varias}</span>
              ))}
            </div>

            {posteos.length === 0 && <p className="mt-10 text-[15px] text-l-tinta-3">No hay publicaciones cargadas para este mes.</p>}

            {/* Pantalla ancha: el mes en grilla. */}
            <div className="mt-6 hidden overflow-hidden rounded-[18px] border border-l-linea bg-l-sup lg:block">
              <div className="grid grid-cols-7 border-b border-l-linea bg-l-papel/60">
                {DIAS.map((d) => <div key={d} className="px-3 py-2.5 text-[12px] font-semibold uppercase tracking-[0.08em] text-l-tinta-3">{d}</div>)}
              </div>
              {semanasDelMes(mes).map((semana, i) => (
                <div key={i} className="grid grid-cols-7 border-b border-l-linea last:border-b-0">
                  {semana.map((dia, j) => (
                    <div key={j} className={`min-h-[120px] border-r border-l-linea p-2 last:border-r-0 ${dia ? "" : "bg-l-papel/50"}`}>
                      {dia && (
                        <>
                          <div className={`mb-1.5 grid h-7 w-7 place-items-center rounded-full text-[13px] font-semibold ${dia === hoy ? "bg-l-marca text-l-marca-tinta" : "text-l-tinta-2"}`}>{Number(dia.slice(8))}</div>
                          <div className="space-y-1.5">
                            {(dias.get(dia) ?? []).map((p) => (
                              <button key={p.id} type="button" onClick={() => abrir(p)} className="block w-full overflow-hidden rounded-[12px] border border-l-linea bg-l-sup text-left transition-[border-color,box-shadow] hover:border-l-marca hover:shadow-[0_6px_18px_rgba(22,25,34,0.10)] focus-visible:border-l-marca">
                                <Miniatura slug={slug} p={p} className="aspect-[4/3] w-full" />
                                <span className="block px-2.5 pb-2.5 pt-2">
                                  <span className="line-clamp-2 text-[12.5px] font-semibold leading-[1.3] text-l-tinta">{p.nombre}</span>
                                  <span className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-l-tinta-3">
                                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${ESTADO[p.estado].punto}`} aria-hidden />
                                    <span className="truncate">{[conHora(p.fecha), ESTADO[p.estado].nombre].filter(Boolean).join(" · ")}</span>
                                  </span>
                                </span>
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              ))}
            </div>

            {/* Teléfono: el mes como agenda, día por día. */}
            <ol className="mt-6 space-y-6 lg:hidden">
              {[...dias.entries()].map(([dia, lista]) => (
                <li key={dia}>
                  <div className={`mb-2 text-[13px] font-semibold ${dia === hoy ? "text-l-marca" : "text-l-tinta-2"}`}>{diaLargo(dia)}{dia === hoy ? " · hoy" : ""}</div>
                  <ul className="space-y-2">
                    {lista.map((p) => (
                      <li key={p.id}>
                        <button type="button" onClick={() => abrir(p)} className="flex w-full items-center gap-3 rounded-[14px] border border-l-linea bg-l-sup p-2 text-left">
                          <Miniatura slug={slug} p={p} className="h-[72px] w-[72px] shrink-0 rounded-[10px]" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[15px] font-semibold text-l-tinta">{p.nombre}</span>
                            <span className="mt-0.5 block truncate text-[13px] text-l-tinta-3">{[conHora(p.fecha), p.formato, ...p.redes].filter(Boolean).join(" · ")}</span>
                            <span className="mt-1.5 block"><Pastilla e={p.estado} /></span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
      {abierto && <Detalle key={abierto.id} slug={slug} p={abierto} onCerrar={() => abrir(null)} />}
    </div>
  );
}
