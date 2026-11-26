// Ficha del cliente → Competencia: cómo consigue clientes el cliente y cada competidor, canal por canal (plan 26/11).
// Lo arma el servidor con REM (services/radiografia.ts): acá solo se muestra.
import { Fragment, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { clientsApi, type CanalMedido, type Client, type SitioRadiografiado } from "../../api/clients";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { MarkdownBody } from "@/components/MarkdownBody";

const CANALES: Array<[CanalMedido["canal"], string]> = [
  ["paid_meta", "Meta Ads"], ["paid_google", "Google Ads"], ["paid_tiktok", "TikTok Ads"], ["organic_instagram", "Instagram"],
  ["organic_tiktok", "TikTok"], ["organic_youtube", "YouTube"], ["seo", "SEO"], ["lifecycle", "Email"],
];

/** Lo que va en la celda. «—» es sin dato: no se pudo ver, no significa que no lo haga. */
function celda(c: CanalMedido | undefined): { texto: string; clase: string } {
  if (!c || c.estado === "unknown") return { texto: "—", clase: "text-muted-foreground" };
  if (c.estado === "none") return { texto: "No", clase: "text-muted-foreground" };
  if (c.estado === "dormant") return { texto: "Pausado", clase: "text-muted-foreground" };
  if (c.estado === "likely") return { texto: "Señal", clase: "" };
  return { texto: c.fuerza >= 3 ? "Fuerte" : c.fuerza === 2 ? "Medio" : c.fuerza === 1 ? "Leve" : "Sí", clase: "font-medium" };
}

const fecha = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("es-AR", { day: "numeric", month: "numeric" }) : null);
const RED: Record<string, string> = { meta_ads: "Anuncio de Meta", google_ads: "Anuncio de Google", instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };

function Sitio({ client, sitio }: { client: Client; sitio: SitioRadiografiado }) {
  const qc = useQueryClient();
  const actualizar = () => qc.invalidateQueries({ queryKey: ["client", client.slug, "radiografia"] });
  // La fecha de lectura va en la clave: cuando termina un «Analizar ahora», la lista cambia y esto se vuelve a pedir.
  const q = useQuery({
    queryKey: ["client", client.slug, "radiografia", sitio.host, sitio.revisadoAt],
    queryFn: () => clientsApi.radiografiaSitio(client.slug, sitio.host),
    enabled: !!sitio.revisadoAt,
  });
  const analizar = useMutation({ mutationFn: () => clientsApi.analizarRadiografia(client.slug, sitio.host), onSuccess: actualizar });
  const informe = useMutation({ mutationFn: () => clientsApi.informeRadiografia(client.slug, sitio.host), onSuccess: actualizar });
  const d = q.data?.sitio;
  const error = analizar.error ?? informe.error ?? q.error;

  return (
    <div className="space-y-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <a href={`https://${sitio.host}`} target="_blank" rel="noreferrer" className="underline underline-offset-2">{sitio.host}</a>
        <span className="text-xs text-muted-foreground">
          {sitio.revisadoAt ? `leído el ${fecha(sitio.revisadoAt)}` : "todavía no se leyó"}
          {sitio.estado && sitio.estado !== "ok" ? ` · la última lectura falló: ${sitio.estado}` : ""}
          {sitio.parcial ? " · los anuncios no se pudieron leer esa vez; se reintenta solo" : ""}
        </span>
        <span className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" disabled={analizar.isPending || analizar.isSuccess} onClick={() => analizar.mutate()}>Analizar ahora</Button>
          {d && (
            <Button size="sm" variant="outline" disabled={informe.isPending}
              onClick={() => { if (window.confirm(`¿Escribir el informe de ${sitio.nombre}? Es una llamada al modelo y tarda cerca de un minuto.`)) informe.mutate(); }}>
              {informe.isPending ? "Escribiendo…" : d.informe ? "Reescribir informe" : "Escribir informe"}
            </Button>
          )}
        </span>
      </div>
      {analizar.isSuccess && <p className="text-xs text-muted-foreground" role="status">Analizando: tarda de segundos a unos minutos. Se actualiza solo.</p>}
      {error && <p className="text-xs text-destructive" role="alert">{error instanceof Error ? error.message : "No se pudo."}</p>}

      {sitio.resumen && (
        <ul className="space-y-0.5">
          {sitio.resumen.canales.filter((c) => c.estado !== "unknown").map((c) => (
            <li key={c.canal}><span className="font-medium">{c.nombre}:</span> {c.senal}</li>
          ))}
        </ul>
      )}

      {q.isLoading && <p className="text-xs text-muted-foreground">Leyendo la evidencia…</p>}
      {d && (
        <>
          {d.cambios && (d.cambios.cambios.length > 0 || d.cambios.nuevos.length > 0) && (
            <div>
              <p className="text-xs font-medium">Qué cambió desde el {fecha(d.cambios.desde)}</p>
              <ul className="mt-1 space-y-0.5">
                {d.cambios.cambios.map((c) => <li key={c.que}>{c.que}: {c.antes ?? "sin dato"} → {c.ahora ?? "sin dato"}</li>)}
                {d.cambios.nuevos.map((n) => <li key={n.url}><a href={n.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">Nuevo · {RED[n.red] ?? n.red}</a> <span className="text-muted-foreground">{n.texto}</span></li>)}
              </ul>
            </div>
          )}
          {d.contenido.length > 0 && (
            <div>
              <p className="text-xs font-medium">Muestra de lo que publica y pauta</p>
              <ul className="mt-1 space-y-0.5">
                {d.contenido.slice(0, 8).map((c) => (
                  <li key={c.url} className="truncate">
                    <a href={c.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">{RED[c.red] ?? c.red}{c.estado === "active" ? " · activo" : c.estado === "inactive" ? " · pausado" : ""}{c.fecha ? ` · ${c.fecha.split("-").reverse().slice(0, 2).join("/")}` : ""}</a>{" "}
                    <span className="text-muted-foreground">{c.texto || "sin texto"}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {d.informe && (
            <details open>
              <summary className="cursor-pointer text-xs font-medium">Informe escrito{d.informeAt ? ` · ${fecha(d.informeAt)}` : ""}</summary>
              <MarkdownBody className="mt-2 text-sm">{d.informe}</MarkdownBody>
            </details>
          )}
          <details>
            <summary className="cursor-pointer text-xs font-medium">Evidencia ({d.evidencia.length}) y lo que no se pudo ver ({d.sinDato.length}) <span className="font-normal text-muted-foreground">· los títulos vienen en inglés</span></summary>
            <ul className="mt-1 space-y-0.5 text-xs">
              {d.evidencia.map((e) => (
                <li key={e.id}><span className="tabular-nums text-muted-foreground">{e.id}</span> {e.url ? <a href={e.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">{e.titulo}</a> : e.titulo}</li>
              ))}
              {d.sinDato.map((u) => (
                <li key={`${u.canal}-${u.motivo}`} className="text-muted-foreground">Sin dato · {u.canal}: {u.motivo}{u.mirarAMano && <> · <a href={u.mirarAMano} target="_blank" rel="noreferrer" className="underline underline-offset-2">mirar a mano</a></>}</li>
              ))}
            </ul>
          </details>
        </>
      )}
    </div>
  );
}

/** El cliente contra sus competidores por canal. Cada fila se abre con su evidencia. */
export function Radiografia({ client }: { client: Client }) {
  const [abierto, setAbierto] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ["client", client.slug, "radiografia"],
    queryFn: () => clientsApi.radiografia(client.slug),
    staleTime: 60_000,
    // Mientras hay un «Analizar ahora» corriendo, se vuelve a preguntar.
    refetchInterval: (query) => (query.state.data?.corriendo ? 15_000 : false),
  });
  if (q.isLoading) return <p className="text-sm text-muted-foreground">Leyendo la radiografía de marketing…</p>;
  if (q.error || !q.data) return <p className="text-sm text-destructive" role="alert">No se pudo leer la radiografía de marketing: {q.error instanceof Error ? q.error.message : "error"}</p>;
  const d = q.data;
  const filas = [...(d.cliente ? [d.cliente] : []), ...d.competidores];
  const sinLeer = filas.filter((f) => !f.resumen).length;

  return (
    <Card className="p-3 space-y-2">
      <p className="text-sm font-medium">Cómo consigue clientes cada uno <span className="font-normal text-muted-foreground">· visto desde afuera: su sitio, sus anuncios y sus redes</span></p>
      {filas.length === 0 ? (
        <p className="text-sm text-muted-foreground">Ni {client.name} ni sus competidores tienen el sitio web cargado: sin sitio no hay de dónde leer.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th scope="col" className="py-1 pr-3 font-normal">Empresa</th>
                {CANALES.map(([k, n]) => <th key={k} scope="col" className="px-2 py-1 font-normal whitespace-nowrap">{n}</th>)}
              </tr>
            </thead>
            <tbody className="divide-y">
              {filas.map((f) => (
                <Fragment key={f.host}>
                  <tr className={f.host === d.cliente?.host ? "bg-muted/40" : undefined}>
                    <th scope="row" className="py-1.5 pr-3 text-left font-normal">
                      <button type="button" className="text-left underline-offset-2 hover:underline" aria-expanded={abierto === f.host} onClick={() => setAbierto(abierto === f.host ? null : f.host)}>
                        <span className="font-medium">{f.nombre}</span>
                        {f.host === d.cliente?.host && <span className="text-xs text-muted-foreground"> · el cliente</span>}
                        {f.esClienteDeLaAgencia && <span className="text-xs text-muted-foreground"> · también cliente de LMTM</span>}
                      </button>
                    </th>
                    {f.resumen ? CANALES.map(([k]) => {
                      const c = f.resumen!.canales.find((x) => x.canal === k);
                      const v = celda(c);
                      return <td key={k} className={`px-2 py-1.5 whitespace-nowrap ${v.clase}`} title={c?.senal}>{v.texto}</td>;
                    }) : (
                      <td colSpan={CANALES.length} className="px-2 py-1.5 text-xs text-muted-foreground">{f.estado && f.estado !== "ok" ? `No se pudo leer: ${f.estado}` : "Todavía no se leyó"}</td>
                    )}
                  </tr>
                  {abierto === f.host && <tr><td colSpan={CANALES.length + 1} className="px-1"><Sitio client={client} sitio={f} /></td></tr>}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        «—» es sin dato: no se pudo ver, no significa que no lo haga. «Señal» es un píxel en el sitio sin anuncios confirmados. No dice cuánto invierten.
        {" "}Se relee todas las semanas: a {client.name} y sus competidores les toca los {d.dia}{sinLeer > 0 ? `; faltan leer ${sinLeer}` : ""}.
        {d.sinSitio > 0 ? ` ${d.sinSitio} ${d.sinSitio === 1 ? "competidor no tiene" : "competidores no tienen"} el sitio cargado.` : ""}
      </p>
    </Card>
  );
}
