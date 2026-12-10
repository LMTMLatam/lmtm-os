// LMTM: la pantalla de publicar en TikTok. TikTok exige que antes de cada posteo la persona vea la cuenta, edite el
// texto y elija a mano la privacidad, las interacciones y el aviso de contenido comercial: nada viene elegido.
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { api } from "../api/client";
import { useCompany } from "../context/CompanyContext";

interface Creador { apodo: string; usuario: string; avatar: string | null; privacidades: string[]; sinComentarios: boolean; sinDuo: boolean; sinStitch: boolean; maxSegundos: number }
interface Datos { clientes: Array<{ id: string; slug: string; nombre: string; propias: { tiktok?: { nombre: string } } }> }
const PRIVACIDAD: Record<string, string> = { PUBLIC_TO_EVERYONE: "Todos", MUTUAL_FOLLOW_FRIENDS: "Amigos", FOLLOWER_OF_CREATOR: "Seguidores", SELF_ONLY: "Solo yo" };
const idDeDrive = (link: string) => /\/d\/([\w-]{20,})/.exec(link)?.[1] ?? /[?&]id=([\w-]{20,})/.exec(link)?.[1] ?? null;
const campo = "min-h-10 w-full rounded-[10px] border border-l-linea-2 bg-l-sup px-3 text-[14px] text-l-tinta";

export function PublicarTiktok() {
  const { selectedCompanyId: companyId } = useCompany();
  const [cliente, setCliente] = useState("");
  const [pieza, setPieza] = useState("");
  const [copy, setCopy] = useState("");
  const [privacidad, setPrivacidad] = useState("");
  const [inter, setInter] = useState({ comentarios: false, duo: false, stitch: false });
  const [comercial, setComercial] = useState(false);
  const [marca, setMarca] = useState({ marcaPropia: false, pagado: false });
  const lista = useQuery({ queryKey: ["ops", "publicar"], queryFn: () => api.get<Datos>(`/ops/publicar?companyId=${companyId}`), enabled: !!companyId, staleTime: 10 * 60_000 });
  const conTiktok = (lista.data?.clientes ?? []).filter((c) => c.propias.tiktok);
  // Sin caché: TikTok pide leer la cuenta cada vez que se abre la pantalla.
  const creador = useQuery({ queryKey: ["ops", "tiktok", "creador", cliente], queryFn: () => api.get<Creador>(`/ops/publicar/tiktok/creador?clientId=${cliente}`), enabled: !!cliente, staleTime: 0, gcTime: 0, retry: false });
  const publicar = useMutation({ mutationFn: () => api.post<{ ok: boolean; id?: string; error?: string }>("/ops/publicar/tiktok", { clientId: cliente, piezaLink: pieza, copy, opciones: { privacidad, ...inter, ...(comercial ? marca : { marcaPropia: false, pagado: false }) } }) });
  const c = creador.data;
  const video = idDeDrive(pieza);
  const faltaMarca = comercial && !marca.marcaPropia && !marca.pagado;
  const privadoPagado = comercial && marca.pagado && privacidad === "SELF_ONLY";
  const listo = !!c && !!video && !!copy.trim() && !!privacidad && !faltaMarca && !privadoPagado && !publicar.isPending;
  const tilde = (texto: string, valor: boolean, cambiar: (v: boolean) => void, apagado = false) => (
    <label className={`flex min-h-9 items-center gap-2 text-[14px] ${apagado ? "text-l-tinta-3" : "text-l-tinta"}`}>
      <input type="checkbox" className="h-4 w-4" checked={valor && !apagado} disabled={apagado} onChange={(e) => cambiar(e.target.checked)} /> {texto}{apagado && " (apagado en la cuenta)"}
    </label>
  );
  return (
    <div className="grid gap-6 px-4 pb-10 pt-4 md:grid-cols-[minmax(0,1fr)_320px] md:px-8">
      <div className="flex max-w-[640px] flex-col gap-4">
        <label className="flex flex-col gap-1 text-[13px] font-medium text-l-tinta-2">Cliente
          <select className={campo} value={cliente} onChange={(e) => { setCliente(e.target.value); setPrivacidad(""); publicar.reset(); }}>
            <option value="">Elegir…</option>
            {conTiktok.map((x) => <option key={x.id} value={x.slug}>{x.nombre}</option>)}
          </select>
          {lista.data && conTiktok.length === 0 && <span className="font-normal text-l-tinta-3">Ningún cliente tiene TikTok elegido. Se conecta y se elige en «Dónde puede publicar cada cliente».</span>}
        </label>
        {creador.isFetching && <p className="flex items-center gap-2 text-[14px] text-l-tinta-3"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Leyendo la cuenta de TikTok…</p>}
        {creador.isError && <p className="text-[14px] text-l-critico-texto" role="alert">{creador.error instanceof Error ? creador.error.message : "No se pudo leer la cuenta."} Probá de nuevo más tarde.</p>}
        {c && <>
          <p className="flex items-center gap-3 rounded-[12px] border border-l-linea bg-l-sup p-3 text-[14px] text-l-tinta">
            {c.avatar && <img src={c.avatar} alt="" className="h-10 w-10 rounded-full" />}
            <span>Se publica en la cuenta de TikTok <b>{c.apodo}</b>{c.usuario && <span className="text-l-tinta-3"> @{c.usuario}</span>}</span>
          </p>
          <label className="flex flex-col gap-1 text-[13px] font-medium text-l-tinta-2">Link del video en Drive
            <input className={campo} value={pieza} onChange={(e) => setPieza(e.target.value)} placeholder="https://drive.google.com/file/d/…" />
            {c.maxSegundos > 0 && <span className="font-normal text-l-tinta-3">Esta cuenta acepta videos de hasta {Math.floor(c.maxSegundos / 60)} min {c.maxSegundos % 60} s.</span>}
          </label>
          <label className="flex flex-col gap-1 text-[13px] font-medium text-l-tinta-2">Texto del video
            <textarea className={`${campo} min-h-28 py-2`} maxLength={2200} value={copy} onChange={(e) => setCopy(e.target.value)} />
            <span className="font-normal text-l-tinta-3">{copy.length} de 2200</span>
          </label>
          <label className="flex flex-col gap-1 text-[13px] font-medium text-l-tinta-2">Quién puede ver este video
            <select className={campo} value={privacidad} onChange={(e) => setPrivacidad(e.target.value)}>
              <option value="">Elegir…</option>
              {c.privacidades.map((p) => <option key={p} value={p} disabled={comercial && marca.pagado && p === "SELF_ONLY"}>{PRIVACIDAD[p] ?? p}</option>)}
            </select>
            {privadoPagado && <span className="font-normal text-l-critico-texto">El contenido de marca no puede ser privado.</span>}
          </label>
          <fieldset className="flex flex-col">
            <legend className="text-[13px] font-medium text-l-tinta-2">Permitir a los usuarios</legend>
            {tilde("Comentar", inter.comentarios, (v) => setInter({ ...inter, comentarios: v }), c.sinComentarios)}
            {tilde("Hacer dúo", inter.duo, (v) => setInter({ ...inter, duo: v }), c.sinDuo)}
            {tilde("Usar Stitch", inter.stitch, (v) => setInter({ ...inter, stitch: v }), c.sinStitch)}
          </fieldset>
          <fieldset className="flex flex-col rounded-[12px] border border-l-linea p-3">
            <legend className="px-1 text-[13px] font-medium text-l-tinta-2">Contenido comercial</legend>
            {tilde("Este video promociona una marca, un producto o un servicio", comercial, setComercial)}
            {comercial && <div className="ml-6 flex flex-col">
              {tilde("Tu marca: promocionás tu propio negocio", marca.marcaPropia, (v) => setMarca({ ...marca, marcaPropia: v }))}
              {tilde("Contenido de marca: promocionás a un tercero que te paga", marca.pagado, (v) => setMarca({ ...marca, pagado: v }))}
              {faltaMarca && <span className="text-[13px] text-l-critico-texto">Marcá al menos una de las dos para poder publicar.</span>}
              {!faltaMarca && <span className="text-[13px] text-l-tinta-2">Tu video se va a etiquetar como «{marca.pagado ? "Colaboración pagada" : "Contenido promocional"}».</span>}
            </div>}
          </fieldset>
          <p className="text-[13px] text-l-tinta-2">
            Al publicar, aceptás {comercial && marca.pagado && <><a className="underline" href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noreferrer">la Política de contenido de marca</a> y </>}
            <a className="underline" href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noreferrer">la Confirmación de uso de música</a> de TikTok.
          </p>
          <button type="button" disabled={!listo} onClick={() => publicar.mutate()}
            className="inline-flex min-h-11 w-fit items-center gap-2 rounded-[10px] bg-l-marca px-5 text-[14px] font-semibold text-white disabled:opacity-40">
            {publicar.isPending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />} Publicar en TikTok
          </button>
          {publicar.isPending && <p className="text-[13px] text-l-tinta-3" role="status">TikTok está procesando el video. Puede tardar unos minutos.</p>}
          {publicar.data && <p className={`text-[14px] ${publicar.data.ok ? "text-l-bien-texto" : "text-l-critico-texto"}`} role="status">{publicar.data.ok ? "Publicado. TikTok puede tardar unos minutos en mostrarlo en el perfil." : publicar.data.error}</p>}
          {publicar.isError && <p className="text-[14px] text-l-critico-texto" role="alert">{publicar.error instanceof Error ? publicar.error.message : "No se pudo publicar."}</p>}
        </>}
      </div>
      <aside aria-label="Vista previa">
        <h3 className="mb-2 text-[13px] font-medium text-l-tinta-2">Vista previa</h3>
        {video
          ? <iframe title="Vista previa del video" src={`https://drive.google.com/file/d/${video}/preview`} className="aspect-[9/16] w-full rounded-[14px] border border-l-linea" allow="autoplay" />
          : <p className="flex aspect-[9/16] items-center justify-center rounded-[14px] border border-dashed border-l-linea-2 p-4 text-center text-[13px] text-l-tinta-3">Pegá el link del video para verlo acá.</p>}
      </aside>
    </div>
  );
}
