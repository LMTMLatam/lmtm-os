// LMTM-OS: el dashboard del link público (/public/dashboards/:slug).
//
// B3 (05/10) había puesto el informe semanal como puerta de entrada y esto como
// "detalle"; el 14/10 se volvió a abrir el dashboard (pedido: "que sean como los
// de antes") y el informe quedó en /informe. Se le sacaron los números que no se
// sostienen: visitas a la página (clics × 0,6, inventado), "personas
// alcanzadas" y frecuencia (alcances diarios sumados) y ROAS (contaba
// conversiones de Google que no son ventas).
//
// Public dashboard UI
// A read-only view of the per-client dashboard, accessible without a login
// at /public/dashboards/:slug. The slug is a server-issued token that
// resolves to a public_dashboards row; if `enabled = true`, the page
// renders.
//
// Client-facing: this is the report the agency SHARES with each client, so it
// has to sell — hero header, real charts (area/bars/donut/funnel) and deltas
// vs the previous period, built on the validated pubviz palette.
//
// Auto-refreshes every 60s so the client always sees fresh data without
// having to manually reload.

import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "@/lib/router";
import { useQuery } from "@tanstack/react-query";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { PubvizTheme, AreaChart, Donut, FunnelViz, RankedBars, Delta, PV_SLOTS, StatRow, ComboChart, CumulativeFlow, Spark, BarsVsRef } from "@/components/pubviz";
import type { OptimizacionPublica, Resultado } from "../api/trabajo";
import { ScrollLateral } from "../lmtm/ScrollLateral";
import { AprobacionesPublic } from "./AprobacionesPublic";
import { diaLocal, sumarDias } from "../lmtm/formato";
import {
  LayoutDashboard,
  ClipboardCheck,
  Wallet,
  Megaphone,
  Globe2,
  Users,
  FileText,
  TrendingUp,
  Target,
  Eye,
  MousePointerClick,
  DollarSign,
  Activity,
  AlertCircle,
  Sparkles,
  ExternalLink,
  RefreshCcw,
  Moon,
  Sun,
  BarChart3,
  Image as ImageIcon,
  MessageCircle,
  Share2,
  Heart,
} from "lucide-react";

const REFRESH_MS = 60_000;

interface PublicClient {
  id: string;
  slug: string;
  name: string;
  currency: string;
  cplObjetivo?: number | null;
  /** El calendario de posteos está prendido para este cliente (plan 30/11). */
  calendario?: boolean;
}
interface PublicHeader {
  label: string | null;
  enabled: boolean;
  createdAt: string;
  lastViewedAt: string | null;
}
interface TimeseriesPoint {
  date: string;
  impressions: number;
  clicks: number;
  spend: number;
  leads: number;
  conversions: number;
  reach: number;
  videoViews: number;
  ctr: number;
  cpc: number;
  cpm: number;
  cpl: number;
}
interface FunnelData {
  impressions: number;
  clicks: number;
  /** null = no hay consultas confiables (Google marca como conversión acciones que no lo son). */
  leads: number | null;
  /** Ventas reales (Meta con seguimiento de compras); 0 si no se miden. */
  conversions: number;
  ventas: number | null;
  spend: number;
  revenue: number;
  reach: number;
  rates: {
    ctr: number;
    clickToLead: number | null;
    leadToSale: number | null;
    clickToSale: number | null;
  };
  cpls: {
    cpc: number;
    cpl: number | null;
    cpa: number | null;
    roas: number | null;
  };
  medicion?: { plataformasSinConsultasConfiables: string[]; nota: string | null };
}
interface Campaign {
  id: string;
  name: string;
  status: string;
  objective: string | null;
  impressions: number;
  clicks: number;
  spend: number;
  leads: number;
  ctr: number;
  cpc: number;
  cpm: number;
  cpl: number;
}
interface CampaignsResponse {
  client: PublicClient;
  since: string;
  until: string;
  totals: { spend: number; impressions: number; clicks: number; leads: number; ctr: number; cpc: number; cpm: number };
  campaigns: Campaign[];
}
interface OrganicPost {
  id: string;
  pageId: string;
  message: string;
  postType: string;
  createdTime: string | null;
  permalinkUrl: string | null;
  fullPicture: string | null;
  reactions: number;
  comments: number;
  shares: number;
  clicks: number;
  videoViews: number;
  impressions: number;
  engaged: number;
  engagementRate: number;
  score: number;
}

interface Creative {
  id: string;
  name: string;
  status: string | null;
  imageUrl: string | null;
  copy: string | null;
  titulo: string | null;
  impressions: number;
  clicks: number;
  spend: number;
  leads: number;
  ctr: number;
  cpl: number;
}

type Section = "resumen" | "optimizaciones" | "presupuesto" | "campanas" | "anuncios" | "audiencia" | "organica" | "posts" | "leads";

const SECTIONS: Array<{ value: Section; label: string; icon: typeof LayoutDashboard }> = [
  { value: "resumen", label: "Resumen", icon: LayoutDashboard },
  // 15/10: que el trabajo real quede reflejado donde lo mira el cliente.
  { value: "optimizaciones", label: "Lo que hicimos", icon: ClipboardCheck },
  { value: "presupuesto", label: "Presupuesto y saldo", icon: Wallet },
  { value: "campanas", label: "Campañas", icon: Megaphone },
  { value: "anuncios", label: "Anuncios", icon: ImageIcon },
  { value: "audiencia", label: "Audiencia", icon: Users },
  { value: "organica", label: "Página orgánica", icon: Globe2 },
  { value: "posts", label: "Posts y contenido", icon: FileText },
  { value: "leads", label: "Leads / Conversiones", icon: Target },
];

// ============================================================
//   Fetch helpers
// ============================================================
async function apiPublic<T>(slug: string, path: string, params?: { since?: string; until?: string; platform?: string }): Promise<T> {
  const sp = new URLSearchParams();
  if (params?.since) sp.set("since", params.since);
  if (params?.until) sp.set("until", params.until);
  if (params?.platform && params.platform !== "all") sp.set("platform", params.platform);
  const qs = sp.toString() ? `?${sp.toString()}` : "";
  const r = await fetch(`/api/public/dashboards/${slug}${path}${qs}`, { credentials: "omit" });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    throw new Error(`HTTP ${r.status}: ${t.slice(0, 200)}`);
  }
  return r.json();
}

function useFormatters(currency: string) {
  return useMemo(() => {
    // Como se escribe la plata en Argentina ($ 1.257.643, 2,35 %): el cliente
    // leia "ARS 1,257,643" y "629.5k" (10/11).
    const fmtMoney = (n: number, max = 0) =>
      new Intl.NumberFormat("es-AR", { style: "currency", currency, minimumFractionDigits: 0, maximumFractionDigits: max }).format(n);
    const fmtInt = (n: number) => new Intl.NumberFormat("es-AR").format(Math.round(n));
    const fmtPct = (n: number, digits = 2) => `${new Intl.NumberFormat("es-AR", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n * 100)}%`;
    const fmtCompact = (n: number) => new Intl.NumberFormat("es-AR", { notation: "compact", maximumFractionDigits: 1 }).format(n);
    return { fmtMoney, fmtInt, fmtPct, fmtCompact };
  }, [currency]);
}

/** Previous window of the same length, ending the day before `since`. */
function prevRange(since: string, until: string): { since: string; until: string } {
  const days = Math.max(1, Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) / 86400000) + 1);
  const pu = sumarDias(since, -1);
  return { since: sumarDias(pu, -(days - 1)), until: pu };
}

// 20/11: las tarjetas ya no llevan color propio; la curva de cada una, con la paleta de series del panel.
const ACCENTS = { blue: {}, green: {}, amber: {}, rose: {}, violet: {} } as const;

const SPARK_COLORS: Record<keyof typeof ACCENTS, string> = {
  blue: "var(--l-serie-1)", green: "var(--pv-c3)", amber: "var(--l-serie-2)", rose: "var(--l-serie-1)", violet: "var(--l-serie-1)",
};

function Kpi({ title, value, sub, icon: Icon, accent = "blue", delta, big = false, alert = false, spark, sparkId }: {
  title: string;
  value: string;
  sub?: string;
  icon: typeof DollarSign;
  accent?: keyof typeof ACCENTS;
  delta?: React.ReactNode;
  big?: boolean;
  /** Semáforo: true = la métrica está fuera del objetivo del cliente. */
  alert?: boolean;
  /** Serie diaria del período → sparkline de progreso dentro de la card. */
  spark?: number[];
  sparkId?: string;
}) {
  return (
    <div className={`relative flex flex-col gap-1.5 overflow-hidden rounded-[20px] border bg-l-sup p-4 ${alert ? "border-l-critico" : "border-l-linea"}`}>
      <p className="flex items-center justify-between gap-2 text-[12px] text-l-tinta-2">
        <span className="truncate">{title}</span>
        <Icon className={`h-4 w-4 shrink-0 ${alert ? "text-l-critico" : "text-l-marca"}`} aria-hidden />
      </p>
      <div className="flex flex-wrap items-baseline gap-2">
        <p className={`${big ? "text-[19px] sm:text-[26px]" : "text-[18px] sm:text-[22px]"} truncate font-semibold leading-tight tracking-[-0.02em] tabular-nums`} title={typeof value === "string" ? value : undefined}>{value}</p>
        {delta}
      </div>
      {sub && <p className="truncate text-[11px] text-l-tinta-3">{sub}</p>}
      {spark && spark.length > 1 && <Spark points={spark} color={alert ? "var(--l-critico)" : SPARK_COLORS[accent]} id={sparkId ?? title} />}
    </div>
  );
}

// ============================================================
//   Main public page
// ============================================================
/**
 * Esta pagina scrollea el DOCUMENTO, no un contenedor. El body del app tiene
 * overflow:hidden (el panel scrollea adentro) y antes se compensaba con un
 * contenedor h-dvh + overflow-y-auto: en el celular (sobre todo iPhone) se
 * trababa y la barra del navegador no se escondia (pedido 10/11: "no se
 * puede scrollear"). Se restaura al salir.
 */
function useScrollDelDocumento() {
  useEffect(() => {
    const body = document.body;
    const html = document.documentElement;
    const antes = { overflow: body.style.overflow, alto: body.style.height, altoHtml: html.style.height };
    body.style.overflow = "auto";
    body.style.height = "auto";
    html.style.height = "auto";
    return () => {
      body.style.overflow = antes.overflow;
      body.style.height = antes.alto;
      html.style.height = antes.altoHtml;
    };
  }, []);
}

export function PublicDashboardDetalle() {
  const { slug } = useParams<{ slug: string }>();
  useScrollDelDocumento();

  const headerQuery = useQuery({
    queryKey: ["public", "dashboards", slug],
    queryFn: () => apiPublic<{ client: PublicClient; dashboard: PublicHeader }>(slug!, ""),
    enabled: !!slug,
    refetchInterval: REFRESH_MS,
    retry: false,
  });

  if (headerQuery.isLoading) {
    return (
      <div className="min-h-dvh bg-background flex items-center justify-center p-4">
        <div className="text-center space-y-3 max-w-md">
          <Skeleton className="h-8 w-48 mx-auto" />
          <Skeleton className="h-4 w-32 mx-auto" />
          <p className="text-xs text-muted-foreground">Cargando dashboard…</p>
        </div>
      </div>
    );
  }

  if (headerQuery.isError) {
    return (
      <div className="min-h-dvh bg-background flex items-center justify-center p-4">
        <Card className="p-6 max-w-md w-full">
          <div className="flex items-start gap-3">
            <AlertCircle className="h-5 w-5 text-destructive shrink-0 mt-0.5" />
            <div>
              <h3 className="font-medium text-sm">Dashboard no disponible</h3>
              <p className="text-xs text-muted-foreground mt-1">{(headerQuery.error as Error).message}</p>
              <p className="text-xs text-muted-foreground mt-2">El link puede haber sido revocado. Pedile uno nuevo a tu agencia.</p>
            </div>
          </div>
        </Card>
      </div>
    );
  }

  const { client, dashboard } = headerQuery.data!;
  return <PublicDashboardInner slug={slug!} client={client} dashboard={dashboard} />;
}

/**
 * El reporte del cliente con la estética del panel (20/11, Naza: «pasá el dashboard del cliente al tema nuevo de
 * colores y estética nueva del panel»): oscuro magenta por defecto, con un botón a claro (para imprimir). La elección
 * queda en el navegador de quien lo mira; sin almacenamiento, arranca oscuro. Se restaura el tema de la app al salir.
 */
const CLAVE_TEMA_REPORTE = "lmtm.reporte.tema";
function useTemaReporte(): ["oscuro" | "claro", () => void] {
  const [tema, setTema] = useState<"oscuro" | "claro">(() => {
    try {
      return window.localStorage.getItem(CLAVE_TEMA_REPORTE) === "claro" ? "claro" : "oscuro";
    } catch {
      return "oscuro";
    }
  });
  useEffect(() => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    const prevScheme = root.style.colorScheme;
    root.classList.toggle("dark", tema === "oscuro");
    root.style.colorScheme = tema === "oscuro" ? "dark" : "light";
    try {
      window.localStorage.setItem(CLAVE_TEMA_REPORTE, tema);
    } catch {
      /* sin almacenamiento: dura lo que la pestaña */
    }
    return () => {
      root.classList.toggle("dark", wasDark);
      root.style.colorScheme = prevScheme;
    };
  }, [tema]);
  return [tema, () => setTema((t) => (t === "oscuro" ? "claro" : "oscuro"))];
}

function PublicDashboardInner({ slug, client, dashboard }: { slug: string; client: PublicClient; dashboard: PublicHeader }) {
  const [tema, cambiarTema] = useTemaReporte();
  // El día en Buenos Aires (20/11): con toISOString, de 21 a 24 h "ayer" salía hoy y entraba el día a medio cargar.
  const hoy = useMemo(() => diaLocal(new Date()), []);
  /** Tope de lo que se puede elegir a mano: hoy. Distinto del default. */
  const maxFecha = hoy;
  // El rango por defecto TERMINA AYER, no hoy.
  //
  // ads_insights del dia en curso esta a medio sincronizar, y eso ya rompio dos
  // calculos internos (la plata parada se inflaba 2x, el aviso de saldo llegaba
  // tarde). Aca hacia dos cosas peores, porque las ve el cliente:
  //   1. el ultimo punto de TODOS los graficos caia siempre, todos los dias,
  //      y se lee como "la campana se cayo hoy";
  //   2. el delta "vs periodo anterior" comparaba un periodo con un dia a
  //      medias contra uno completo, asi que salia sistematicamente peor.
  // De paso arregla un off-by-one: [hoy-30, hoy] son 31 dias, no 30.
  // Es ademas lo que hace Meta con su preset "Ultimos 30 dias", asi que el
  // panel ahora COINCIDE con el Administrador de anuncios en vez de diferir.
  // Elegir hoy a mano sigue siendo posible.
  const defaultUntil = useMemo(() => sumarDias(hoy, -1), [hoy]);
  const defaultSince = useMemo(() => sumarDias(hoy, -30), [hoy]);

  const [range, setRange] = useState({ since: defaultSince, until: defaultUntil });
  const [platform, setPlatform] = useState<"all" | "meta" | "google">("all");
  const [activeSection, setActiveSection] = useState<Section>("resumen");
  const [now, setNow] = useState(Date.now());
  const fmt = useFormatters(client.currency);

  // Auto-refresh timestamp display
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const tsQuery = useQuery({
    queryKey: ["public", "timeseries", slug, range.since, range.until, platform],
    queryFn: () => apiPublic<{ client: PublicClient; since: string; until: string; series: TimeseriesPoint[] }>(slug, "/timeseries", { ...range, platform }),
    refetchInterval: REFRESH_MS,
    retry: false,
  });
  const funnelQuery = useQuery({
    queryKey: ["public", "funnel", slug, range.since, range.until, platform],
    queryFn: () => apiPublic<{ funnel: FunnelData }>(slug, "/funnel", { ...range, platform }),
    refetchInterval: REFRESH_MS,
    retry: false,
  });
  // Previous window of the same length — powers the "vs período anterior" deltas.
  const prev = useMemo(() => prevRange(range.since, range.until), [range.since, range.until]);
  const prevFunnelQuery = useQuery({
    queryKey: ["public", "funnel-prev", slug, prev.since, prev.until, platform],
    queryFn: () => apiPublic<{ funnel: FunnelData }>(slug, "/funnel", { ...prev, platform }),
    retry: false,
  });
  const campaignsQuery = useQuery({
    queryKey: ["public", "campaigns", slug, range.since, range.until, platform],
    queryFn: () => apiPublic<CampaignsResponse>(slug, "/campaigns", { ...range, platform }),
    refetchInterval: REFRESH_MS,
    retry: false,
  });
  const audienciaQuery = useQuery({
    queryKey: ["public", "audiencia", slug],
    queryFn: () => apiPublic<{ audiencia: Record<string, Array<{ key: string; spend: number; leads: number; impressions: number; cpl: number | null }>> }>(slug, "/audiencia"),
    staleTime: 10 * 60_000,
    retry: false,
  });
  const creativesQuery = useQuery({
    queryKey: ["public", "creatives", slug, range.since, range.until, platform],
    queryFn: () => apiPublic<{ creatives: Creative[] }>(slug, "/creatives", { ...range, platform }),
    refetchInterval: REFRESH_MS,
    retry: false,
  });
  const novedadesQuery = useQuery({
    queryKey: ["public", "novedades", slug],
    queryFn: () => apiPublic<{ novedades: Array<{ area: string; titular: string; detalle: string }> }>(slug, "/novedades"),
    staleTime: 10 * 60_000,
    retry: false,
  });
  const optimizacionesQuery = useQuery({
    queryKey: ["public", "optimizaciones", slug, range.since, range.until],
    queryFn: () => apiPublic<{ optimizaciones: OptimizacionPublica[] }>(slug, "/optimizaciones", range),
    refetchInterval: REFRESH_MS,
    retry: false,
  });
  const organicQuery = useQuery({
    queryKey: ["public", "organic", slug],
    queryFn: () => apiPublic<{ posts: OrganicPost[] }>(slug, "/organic"),
    refetchInterval: REFRESH_MS,
    retry: false,
  });

  const mainRef = useRef<HTMLElement>(null);
  /** Cambiar de seccion con la pagina bajada deja ver el principio de la nueva. */
  const irASeccion = (sec: Section) => {
    setActiveSection(sec);
    const main = mainRef.current;
    if (main && main.getBoundingClientRect().top < 0) main.scrollIntoView({ block: "start" });
  };

  const funnel = funnelQuery.data?.funnel;
  const prevFunnel = prevFunnelQuery.data?.funnel;
  const series = tsQuery.data?.series ?? [];
  const campaigns = campaignsQuery.data?.campaigns ?? [];
  const organic = organicQuery.data?.posts ?? [];

  const totalSpend = funnel?.spend ?? 0;
  const totalImpr = funnel?.impressions ?? 0;
  const totalClicks = funnel?.clicks ?? 0;
  const totalLeads = funnel?.leads ?? 0;
  const ctr = funnel?.rates.ctr ?? 0;
  const cpl = funnel?.cpls.cpl ?? 0;
  const cpc = funnel?.cpls.cpc ?? 0;
  const cpm = totalImpr > 0 ? (totalSpend / totalImpr) * 1000 : 0;
  const activeCampaigns = campaigns.filter((c) => c.spend > 0).length;

  const lastSync = useMemo(() => {
    // Antes del primer dato dataUpdatedAt es 0: salia "hace 498427 h".
    if (!tsQuery.dataUpdatedAt) return "cargando…";
    const elapsed = Math.floor((now - tsQuery.dataUpdatedAt) / 1000);
    if (elapsed < 5) return "ahora";
    if (elapsed < 60) return `hace ${elapsed}s`;
    if (elapsed < 3600) return `hace ${Math.floor(elapsed / 60)} min`;
    return `hace ${Math.floor(elapsed / 3600)} h`;
  }, [now, tsQuery.dataUpdatedAt]);

  const renderSection = () => {
    switch (activeSection) {
      case "resumen": return <ResumenPublic series={series} campaigns={campaigns} totalSpend={totalSpend} totalImpr={totalImpr} totalClicks={totalClicks} totalLeads={totalLeads} ctr={ctr} cpl={cpl} cpc={cpc} cpm={cpm} activeCampaigns={activeCampaigns} fmt={fmt} funnel={funnel} prevFunnel={prevFunnel} cplObjetivo={client.cplObjetivo ?? null} />;
      case "optimizaciones": return <OptimizacionesPublic items={optimizacionesQuery.data?.optimizaciones ?? []} loading={optimizacionesQuery.isLoading} fmt={fmt} />;
      case "presupuesto": return <PresupuestoPublic totalSpend={totalSpend} series={series} campaigns={campaigns} fmt={fmt} />;
      case "campanas": return <CampanasPublic campaigns={campaigns} fmt={fmt} />;
      case "anuncios": return <AnunciosPublic creatives={creativesQuery.data?.creatives ?? []} loading={creativesQuery.isLoading} fmt={fmt} />;
      case "audiencia": return <AudienciaPublic data={audienciaQuery.data?.audiencia ?? {}} fmt={fmt} />;
      case "organica": return <OrganicaPublic posts={organic} fmt={fmt} />;
      case "posts": return <PostsPublic posts={organic} fmt={fmt} />;
      case "leads": return <LeadsPublic funnel={funnel} prevFunnel={prevFunnel} fmt={fmt} />;
    }
  };

  const rangeLabel = useMemo(() => {
    const f = (iso: string) => new Date(iso + "T12:00:00").toLocaleDateString("es-AR", { day: "numeric", month: "short" });
    return `${f(range.since)} — ${f(range.until)}`;
  }, [range]);

  return (
    // Scrollea el documento (useScrollDelDocumento), no este contenedor.
    // 20/11: la estética del panel (oscuro magenta por defecto, claro con el botón para imprimir) y su paleta de
    // gráficos (pv-lmtm, validada con dataviz).
    <div className="lmtm min-h-dvh bg-l-papel pv pv-lmtm" data-tema={tema}>
      <PubvizTheme />
      {/* Hero header */}
      <header className="text-white" style={{ background: "radial-gradient(900px 420px at 0% 0%, rgba(240,92,245,.45), rgba(240,92,245,0) 62%), #0b0710" }}>
        <div className="max-w-7xl mx-auto px-4 sm:px-6 pt-6 pb-5">
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[11px] uppercase tracking-widest text-white/70 font-medium">
                <BarChart3 className="h-3.5 w-3.5" />
                Reporte de resultados
              </div>
              <h1 className="text-2xl sm:text-3xl font-bold truncate mt-1">{client.name}</h1>
              <p className="text-xs text-white/70 mt-1">{rangeLabel} · {dashboard.label ?? "Dashboard en vivo"}</p>
              <a href={`/public/dashboards/${encodeURIComponent(slug ?? "")}/informe`} className="mt-2 inline-block text-xs font-semibold text-white underline-offset-2 hover:underline">
                Ver el informe de la semana →
              </a>
              {client.calendario && (
                <a href={`/public/dashboards/${encodeURIComponent(slug ?? "")}/calendario`} className="ml-4 mt-2 inline-block text-xs font-semibold text-white underline-offset-2 hover:underline">
                  Ver el calendario de contenido →
                </a>
              )}
            </div>
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-2 rounded-full bg-white/10 px-3 py-1.5 text-[11px] text-white/80 backdrop-blur">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-75" style={{ background: "var(--l-bien)" }} />
                  <span className="relative inline-flex h-2 w-2 rounded-full" style={{ background: "var(--l-bien)" }} />
                </span>
                <span>En vivo · actualizado {lastSync}</span>
                <RefreshCcw className="h-3 w-3" aria-hidden />
              </div>
              <button
                type="button"
                onClick={cambiarTema}
                className="grid h-9 w-9 place-items-center rounded-full bg-white/10 text-white/80 backdrop-blur hover:text-white"
                aria-label={tema === "oscuro" ? "Ver en claro (para imprimir)" : "Ver en oscuro"}
                title={tema === "oscuro" ? "Ver en claro (para imprimir)" : "Ver en oscuro"}
              >
                {tema === "oscuro" ? <Sun className="h-4 w-4" aria-hidden /> : <Moon className="h-4 w-4" aria-hidden />}
              </button>
            </div>
          </div>
        </div>
        {/* Date range + section nav */}
        <div className="max-w-7xl mx-auto px-4 sm:px-6 pb-4 flex items-center gap-3 flex-wrap">
          <DateRangePicker since={range.since} until={range.until} defaultUntil={maxFecha} onChange={setRange} />
          <div className="flex gap-1">
            {(["all", "meta", "google"] as const).map((p) => (
              <button
                key={p}
                onClick={() => setPlatform(p)}
                className={`text-xs px-3 py-1.5 rounded-full transition-colors ${platform === p ? "bg-[image:var(--l-marca-grad)] font-semibold text-l-marca-tinta" : "text-white/80 hover:text-white hover:bg-white/10"}`}
              >
                {p === "all" ? "Todas" : p === "meta" ? "Meta" : "Google"}
              </button>
            ))}
          </div>
        </div>
      </header>

      {/* Las secciones, con su nombre tambien en el celular (antes eran solo
          iconos) y siempre a mano: la barra queda arriba al bajar. */}
      <div className="sticky top-0 z-20 border-b border-l-linea bg-l-papel/95 backdrop-blur">
        <div className="max-w-7xl mx-auto px-2 sm:px-4">
          <ScrollLateral fondo="var(--l-papel)" etiqueta="Secciones del reporte">
            {SECTIONS.map((s) => {
              const Icon = s.icon;
              const isActive = s.value === activeSection;
              return (
                <button
                  key={s.value}
                  type="button"
                  data-activo={isActive}
                  onClick={() => irASeccion(s.value)}
                  className={`-mb-px inline-flex min-h-12 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 text-[13px] transition-colors ${
                    isActive ? "border-l-marca font-semibold text-l-tinta" : "border-transparent text-l-tinta-3 hover:text-l-tinta"
                  }`}
                >
                  <Icon className={`h-4 w-4 ${isActive ? "text-l-marca" : ""}`} />
                  {s.label}
                </button>
              );
            })}
          </ScrollLateral>
        </div>
      </div>

      <main ref={mainRef} className="max-w-7xl mx-auto scroll-mt-14 px-4 sm:px-6 py-6">
        {activeSection === "resumen" && <AprobacionesPublic slug={slug ?? ""} />}
        {activeSection === "resumen" && <NovedadesPublic items={novedadesQuery.data?.novedades ?? []} />}
        {funnelQuery.isLoading && SECCIONES_CON_TOTALES.has(activeSection) ? <CargandoNumeros /> : renderSection()}
      </main>

      <footer className="border-t mt-12">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 text-[11px] text-l-tinta-3 text-center">
          Powered by LMTM-OS · {dashboard.label ?? client.name}
        </div>
      </footer>
    </div>
  );
}

/** Secciones que muestran totales: mientras cargan no se pintan ceros. */
const SECCIONES_CON_TOTALES: ReadonlySet<Section> = new Set<Section>(["resumen", "presupuesto", "leads"]);

/** Mientras llegan los numeros: la forma de las tarjetas, no "ARS 0" (que se lee como que no hubo pauta). */
function CargandoNumeros() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Cargando los numeros">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-4">
        {Array.from({ length: 8 }, (_, i) => (
          <Skeleton key={i} className="h-[92px] w-full rounded-xl" />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <Skeleton className="h-72 w-full rounded-xl" />
        <Skeleton className="h-72 w-full rounded-xl" />
      </div>
    </div>
  );
}

// ============================================================
//   Date range picker (same UX as the admin dashboard)
// ============================================================
function DateRangePicker({ since, until, defaultUntil, onChange }: { since: string; until: string; defaultUntil: string; onChange: (n: { since: string; until: string }) => void }) {
  return (
    <div className="flex items-end gap-2">
      <div className="space-y-0.5">
        <label className="text-[9px] uppercase tracking-wide text-white/60">Desde</label>
        <input
          type="date"
          value={since}
          max={until}
          onChange={(e) => onChange({ since: e.target.value, until })}
          className="block h-7 px-2 text-xs rounded-md bg-white/15 text-white border border-white/20 [color-scheme:dark]"
        />
      </div>
      <div className="space-y-0.5">
        <label className="text-[9px] uppercase tracking-wide text-white/60">Hasta</label>
        <input
          type="date"
          value={until}
          min={since}
          max={defaultUntil}
          onChange={(e) => onChange({ since, until: e.target.value })}
          className="block h-7 px-2 text-xs rounded-md bg-white/15 text-white border border-white/20 [color-scheme:dark]"
        />
      </div>
    </div>
  );
}

// ============================================================
//   Sections
// ============================================================
function ResumenPublic({ series, campaigns, totalSpend, totalImpr, totalClicks, totalLeads, ctr, cpl, cpc, cpm, activeCampaigns, fmt, funnel, prevFunnel, cplObjetivo }: any) {
  const spendSeries = series.map((p: TimeseriesPoint) => ({ date: p.date, value: p.spend }));
  const leadSeries = series.map((p: TimeseriesPoint) => ({ date: p.date, value: p.leads }));
  const donutSlices = [...campaigns]
    .sort((a: Campaign, b: Campaign) => b.spend - a.spend)
    .filter((c: Campaign) => c.spend > 0)
    .map((c: Campaign) => ({ label: c.name, value: c.spend }));
  const prevCpm = (prevFunnel?.impressions ?? 0) > 0 ? (prevFunnel.spend / prevFunnel.impressions) * 1000 : 0;
  // Semáforo (review 27/7): CPL real vs objetivo del cliente (+20% de tolerancia).
  const cplAlerta = cplObjetivo != null && cplObjetivo > 0 && cpl > cplObjetivo * 1.2;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi big title="Inversión" value={fmt.fmtMoney(totalSpend)} icon={DollarSign} accent="blue"
          delta={<Delta curr={totalSpend} prev={prevFunnel?.spend ?? 0} goodWhen="up" />}
          sub="Período seleccionado" spark={series.map((p: TimeseriesPoint) => p.spend)} sparkId="s-inv" />
        <Kpi big title="Leads" value={fmt.fmtInt(totalLeads)} icon={Target} accent="green" alert={cplAlerta}
          delta={<Delta curr={totalLeads} prev={prevFunnel?.leads ?? 0} goodWhen="up" />}
          sub={cpl > 0 ? `CPL ${fmt.fmtMoney(cpl)}${cplObjetivo ? ` · objetivo ${fmt.fmtMoney(cplObjetivo)}` : ""}${cplAlerta ? " ⚠ sobre objetivo" : ""}` : undefined} spark={series.map((p: TimeseriesPoint) => p.leads)} sparkId="s-leads" />
        <Kpi big title="Conversiones" value={fmt.fmtInt(funnel?.conversions ?? 0)} icon={TrendingUp} accent="violet"
          delta={<Delta curr={funnel?.conversions ?? 0} prev={prevFunnel?.conversions ?? 0} goodWhen="up" />}
          spark={series.map((p: TimeseriesPoint) => p.conversions)} sparkId="s-conv" />
        <Kpi big title="CTR" value={fmt.fmtPct(ctr, 2)} icon={MousePointerClick} accent="amber"
          delta={<Delta curr={ctr} prev={prevFunnel?.rates?.ctr ?? 0} goodWhen="up" />}
          sub={`CPC ${fmt.fmtMoney(cpc, 2)}`} spark={series.map((p: TimeseriesPoint) => p.ctr)} sparkId="s-ctr" />
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi title="Impresiones" value={fmt.fmtCompact(totalImpr)} icon={Eye} accent="rose"
          delta={<Delta curr={totalImpr} prev={prevFunnel?.impressions ?? 0} goodWhen="up" />}
          spark={series.map((p: TimeseriesPoint) => p.impressions)} sparkId="s-impr" />
        <Kpi title="Clics" value={fmt.fmtInt(totalClicks)} icon={MousePointerClick} accent="violet"
          delta={<Delta curr={totalClicks} prev={prevFunnel?.clicks ?? 0} goodWhen="up" />} spark={series.map((p: TimeseriesPoint) => p.clicks)} sparkId="s-clicks" />
        <Kpi title="CPM" value={fmt.fmtMoney(cpm, 0)} icon={Activity} accent="amber"
          delta={<Delta curr={cpm} prev={prevCpm} goodWhen="down" />}
          spark={series.map((p: TimeseriesPoint) => p.cpm)} sparkId="s-cpm" />
        <Kpi title="Campañas con inversión" value={fmt.fmtInt(activeCampaigns)} icon={Megaphone} accent="blue" sub={`de ${campaigns.length} en la cuenta`} />
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <Card className="p-4">
          <div className="mb-3">
            <h3 className="text-sm font-semibold">Ritmo de inversión</h3>
            <p className="text-[10px] text-muted-foreground">Inversión por día · media móvil · promedio del período</p>
          </div>
          {series.length === 0 ? <Skeleton className="h-52 w-full" /> : (
            <>
              <StatRow stats={[
                { label: "Invertido", value: fmt.fmtMoney(totalSpend) },
                { label: "Promedio diario", value: fmt.fmtMoney(series.length ? totalSpend / series.length : 0) },
                { label: "Días", value: String(series.length) },
              ]} />
              <ComboChart points={spendSeries} color={PV_SLOTS[0]} fmtValue={(n) => fmt.fmtMoney(n)} labels={{ bars: "Inversión diaria", line: "Media móvil", guide: "Promedio del período" }} />
            </>
          )}
        </Card>
        <Card className="p-4">
          <div className="mb-3">
            <h3 className="text-sm font-semibold">Generación de leads</h3>
            <p className="text-[10px] text-muted-foreground">Leads por día · media móvil · promedio del período</p>
          </div>
          {series.length === 0 ? <Skeleton className="h-52 w-full" /> : (
            <>
              <StatRow stats={[
                { label: "Leads", value: fmt.fmtInt(totalLeads) },
                { label: "CPL", value: cpl > 0 ? fmt.fmtMoney(cpl) : "—" },
                { label: "Mejor día", value: fmt.fmtInt(Math.max(...leadSeries.map((p: { value: number }) => p.value), 0)) },
              ]} />
              <ComboChart points={leadSeries} color={PV_SLOTS[2]} fmtValue={(n) => fmt.fmtInt(n)} labels={{ bars: "Leads diarios", line: "Media móvil", guide: "Promedio del período" }} />
            </>
          )}
        </Card>
      </div>
      <Card className="p-4">
        <div className="mb-3">
          <h3 className="text-sm font-semibold">Flujo acumulado de resultados</h3>
          <p className="text-[10px] text-muted-foreground">Cómo se fueron sumando leads y ventas a lo largo del período</p>
        </div>
        {series.length === 0 ? <Skeleton className="h-52 w-full" /> : (
          <>
            <StatRow stats={[
              { label: "Leads totales", value: fmt.fmtInt(totalLeads) },
              { label: "Ventas", value: fmt.fmtInt(funnel?.conversions ?? 0) },
              { label: "Lead → Venta", value: funnel?.rates?.leadToSale > 0 ? fmt.fmtPct(funnel.rates.leadToSale, 1) : "—" },
            ]} />
            <CumulativeFlow
              id="flow"
              fmtValue={(n) => fmt.fmtInt(n)}
              series={[
                { label: "Leads", color: "var(--pv-c3)", points: series.map((p: TimeseriesPoint) => ({ date: p.date, value: p.leads })) },
                { label: "Ventas", color: "var(--pv-c1)", points: series.map((p: TimeseriesPoint) => ({ date: p.date, value: p.conversions })) },
              ]}
            />
          </>
        )}
      </Card>
      <Card className="p-4">
        <h3 className="text-sm font-semibold mb-4 flex items-center gap-2"><Sparkles className="h-4 w-4 text-l-marca" /> ¿A dónde fue la inversión?</h3>
        <Donut slices={donutSlices} fmtValue={(n) => fmt.fmtMoney(n)} centerLabel="invertido" />
      </Card>
    </div>
  );
}

function PresupuestoPublic({ totalSpend, series, campaigns, fmt }: any) {
  const monthlyBudget = campaigns.reduce((a: number, c: any) => a + ((c.dailyBudget ?? 0) * 30), 0);
  const consumedPct = monthlyBudget > 0 ? (totalSpend / monthlyBudget) * 100 : 0;
  const overBudget = monthlyBudget > 0 && totalSpend > monthlyBudget;
  const days = series.length || 1;
  const avgDaily = totalSpend / days;
  const today = new Date();
  const endOfMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0);
  const daysRemaining = Math.max(1, endOfMonth.getDate() - today.getDate());
  const projected = avgDaily * (daysRemaining + today.getDate());
  const spendSeries = series.map((p: TimeseriesPoint) => ({ date: p.date, value: p.spend }));
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi title="Gasto del período" value={fmt.fmtMoney(totalSpend)} icon={DollarSign} accent="blue" />
        <Kpi title="Promedio diario" value={fmt.fmtMoney(avgDaily, 2)} icon={Activity} accent="violet" />
        <Kpi title="Proyección cierre" value={fmt.fmtMoney(projected, 0)} icon={TrendingUp} accent="amber" sub={`${daysRemaining} días restantes`} />
        <Kpi title="Presupuesto mensual" value={monthlyBudget > 0 ? fmt.fmtMoney(monthlyBudget) : "—"} icon={Wallet} accent="rose" sub={monthlyBudget > 0 ? `${consumedPct.toFixed(0)}% consumido` : undefined} />
      </div>
      {monthlyBudget > 0 && (
        <Card className="p-4">
          <h3 className="text-sm font-semibold mb-3">Presupuesto consumido</h3>
          <div className="h-3 rounded-full bg-muted overflow-hidden">
            <div className={`h-full ${overBudget ? "bg-l-critico" : consumedPct > 80 ? "bg-l-atencion" : "bg-l-bien"}`} style={{ width: `${Math.min(consumedPct, 100)}%` }} />
          </div>
        </Card>
      )}
      <Card className="p-4">
        <div className="mb-3">
          <h3 className="text-sm font-semibold">Burnup de inversión</h3>
          <p className="text-[10px] text-muted-foreground">Gasto acumulado del período, día a día</p>
        </div>
        {series.length === 0 ? <Skeleton className="h-52 w-full" /> : (
          <>
            <StatRow stats={[
              { label: "Gastado", value: fmt.fmtMoney(totalSpend) },
              { label: "Promedio diario", value: fmt.fmtMoney(avgDaily, 0) },
              { label: "Proyección de cierre", value: fmt.fmtMoney(projected, 0), sub: `${daysRemaining} días restantes` },
            ]} />
            <CumulativeFlow
              id="burnup"
              fmtValue={(n) => fmt.fmtMoney(n)}
              series={[{ label: "Inversión", color: "var(--pv-c1)", points: spendSeries }]}
            />
          </>
        )}
      </Card>
    </div>
  );
}

function BarCell({ value, max, color, label }: { value: number; max: number; color: string; label: string }) {
  return (
    <div className="min-w-[110px]">
      <div className="text-right tabular-nums">{label}</div>
      <div className="h-1 rounded-full bg-muted overflow-hidden mt-0.5">
        <div className="h-full rounded-full" style={{ width: `${Math.max(max > 0 ? (value / max) * 100 : 0, 1)}%`, background: color }} />
      </div>
    </div>
  );
}

/** "15/10" en Buenos Aires. */
const ddmm = (iso: string) => new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "numeric", month: "2-digit" }).format(new Date(iso));

/**
 * El resultado de un cambio para el cliente: los números de la cuenta antes y
 * después, sin "mejoró/empeoró". El costo por consulta de la semana siguiente
 * se mueve también por otras cosas, y un rótulo se leería como causa.
 */
function resultadoPublico(r: Resultado | null, fmt: any): string | null {
  if (!r) return null;
  if (r.estado === "midiendo") return r.seMideEl ? `Medimos el resultado desde el ${ddmm(`${r.seMideEl}T15:00:00Z`)}` : "Midiendo el resultado";
  if (r.estado === "sin_datos") return "No hubo datos suficientes para medir el resultado";
  if (r.antes == null || r.despues == null) return null;
  if (r.metrica === "cpl") return `Costo por consulta de la cuenta: ${fmt.fmtMoney(r.antes)} la semana antes → ${fmt.fmtMoney(r.despues)} la semana después`;
  if (r.metrica === "ctr") return `CTR de la cuenta: ${r.antes.toLocaleString("es-AR")}% la semana antes → ${r.despues.toLocaleString("es-AR")}% la semana después`;
  return null;
}

/**
 * Las buenas noticias del cliente (15/10): mejoras medidas, con sus números.
 * Si no hay ninguna que pase los mínimos, no se muestra nada.
 */
function NovedadesPublic({ items }: { items: Array<{ area: string; titular: string; detalle: string }> }) {
  if (items.length === 0) return null;
  return (
    <Card className="mb-4 p-4">
      <h3 className="mb-3 flex items-center gap-1.5 text-sm font-semibold">
        <Sparkles className="h-4 w-4 text-l-marca" aria-hidden /> Novedades
      </h3>
      <ul className="grid gap-3 md:grid-cols-2">
        {items.map((n, i) => (
          <li key={i} className="flex gap-2">
            <TrendingUp className="mt-0.5 h-4 w-4 shrink-0 text-l-bien-texto" aria-hidden />
            <div className="min-w-0">
              <p className="text-sm font-semibold leading-snug">{n.titular}</p>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{n.detalle}</p>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function OptimizacionesPublic({ items, loading, fmt }: { items: OptimizacionPublica[]; loading: boolean; fmt: any }) {
  if (loading) return <Skeleton className="h-40 w-full" />;
  return (
    <Card className="p-4">
      <h3 className="text-sm font-semibold">Lo que hicimos en tus campañas</h3>
      <p className="mb-3 mt-1 text-xs text-muted-foreground">
        Cada cambio que hicimos en el período. A la semana medimos qué pasó con el costo por consulta de toda la cuenta.
      </p>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Todavía no hay cambios registrados en este período.</p>
      ) : (
        <ul className="divide-y">
          {items.map((o, i) => {
            const r = resultadoPublico(o.resultado, fmt);
            return (
              <li key={i} className="flex flex-col gap-0.5 py-2.5">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 text-sm">{o.que}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {ddmm(o.fecha)}
                    {o.plataforma === "meta" ? " · Meta" : o.plataforma === "google" ? " · Google" : ""}
                  </span>
                </div>
                {r && <span className="text-xs tabular-nums text-muted-foreground">{r}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function CampanasPublic({ campaigns, fmt }: { campaigns: Campaign[]; fmt: any }) {
  const totalSpend = campaigns.reduce((a, c) => a + c.spend, 0);
  const sorted = [...campaigns].sort((a, b) => b.spend - a.spend);
  const maxClicks = Math.max(...campaigns.map((c) => c.clicks), 1);
  const maxLeads = Math.max(...campaigns.map((c) => c.leads), 1);
  const topLeads = sorted.filter((c) => c.leads > 0).sort((a, b) => b.leads - a.leads).slice(0, 6)
    .map((c) => ({ label: c.name, value: c.leads, sub: c.cpl > 0 ? `CPL ${fmt.fmtMoney(c.cpl)}` : undefined }));
  // CPL por campaña vs promedio de la cuenta (barras con línea de referencia).
  const conCpl = sorted.filter((c) => c.cpl > 0 && c.leads > 0).slice(0, 8);
  const totalLeadsCamp = conCpl.reduce((a, c) => a + c.leads, 0);
  const cplRef = totalLeadsCamp > 0 ? conCpl.reduce((a, c) => a + c.spend, 0) / totalLeadsCamp : 0;
  return (
    <div className="space-y-4">
    {topLeads.length > 0 && (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <Card className="p-4">
          <h3 className="text-sm font-semibold mb-4">¿Qué campañas traen los leads?</h3>
          <RankedBars rows={topLeads} color={PV_SLOTS[2]} fmtValue={(n: number) => fmt.fmtInt(n)} />
        </Card>
        {cplRef > 0 && (
          <Card className="p-4">
            <h3 className="text-sm font-semibold mb-1">Costo por consulta vs promedio</h3>
            <p className="text-[10px] text-muted-foreground mb-4">Verde = por debajo del promedio de la cuenta</p>
            <BarsVsRef
              rows={conCpl.map((c) => ({ label: c.name, value: c.cpl }))}
              ref={cplRef}
              refLabel="Promedio de la cuenta"
              fmtValue={(n: number) => fmt.fmtMoney(n)}
            />
          </Card>
        )}
      </div>
    )}
    <Card className="p-4">
      <h3 className="text-sm font-semibold mb-3">Campañas ({campaigns.length})</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-muted-foreground border-b">
              <th className="py-2 px-2 font-medium">Campaña</th>
              <th className="py-2 px-2 font-medium">Estado</th>
              <th className="py-2 px-2 font-medium text-right">Inversión</th>
              <th className="py-2 px-2 font-medium min-w-[90px]">% del total</th>
              <th className="py-2 px-2 font-medium text-right">Clics</th>
              <th className="py-2 px-2 font-medium text-right">CTR</th>
              <th className="py-2 px-2 font-medium text-right">CPL</th>
              <th className="py-2 px-2 font-medium text-right">Leads</th>
            </tr>
          </thead>
          <tbody>
            {sorted.length === 0 ? (
              <tr><td colSpan={8} className="text-center py-8 text-muted-foreground">Sin campañas</td></tr>
            ) : sorted.map((c) => {
              const active = c.status?.toLowerCase() === "active";
              const share = totalSpend > 0 ? (c.spend / totalSpend) * 100 : 0;
              return (
                <tr key={c.id} className="border-b">
                  <td className="py-2 px-2 font-medium max-w-[220px] truncate" title={c.name}>{c.name}</td>
                  <td className="py-2 px-2">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-1.5 w-1.5 rounded-full" style={{ background: active ? "var(--l-bien)" : "var(--pv-muted)" }} />
                      <span className={active ? "font-medium" : "text-muted-foreground"}>{active ? "Activa" : c.status}</span>
                    </span>
                  </td>
                  <td className="py-2 px-2 text-right tabular-nums font-medium">{fmt.fmtMoney(c.spend)}</td>
                  <td className="py-2 px-2">
                    <div className="flex items-center gap-1.5">
                      <div className="h-1.5 flex-1 rounded-full bg-muted overflow-hidden">
                        <div className="h-full rounded-full" style={{ width: `${Math.max(share, 1)}%`, background: "var(--pv-c1)" }} />
                      </div>
                      <span className="tabular-nums text-muted-foreground w-8 text-right">{share.toFixed(0)}%</span>
                    </div>
                  </td>
                  <td className="py-2 px-2"><BarCell value={c.clicks} max={maxClicks} color="var(--pv-c5)" label={fmt.fmtInt(c.clicks)} /></td>
                  <td className="py-2 px-2 text-right tabular-nums">{fmt.fmtPct(c.ctr)}</td>
                  <td className="py-2 px-2 text-right tabular-nums">{c.cpl > 0 ? fmt.fmtMoney(c.cpl) : "—"}</td>
                  <td className="py-2 px-2"><BarCell value={c.leads} max={maxLeads} color="var(--pv-c3)" label={fmt.fmtInt(c.leads)} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
    </div>
  );
}

/**
 * Miniatura con fallback: las URLs de fbcdn están firmadas y pueden vencer
 * entre syncs. Si la imagen no carga se muestra el placeholder en vez de un
 * ícono roto — este reporte lo ve el cliente.
 */
function Thumb({ src, alt, className = "" }: { src: string | null; alt: string; className?: string }) {
  const [roto, setRoto] = useState(false);
  if (!src || roto) {
    return (
      <div className={`flex items-center justify-center bg-muted ${className}`}>
        <ImageIcon className="h-5 w-5 text-muted-foreground/40" />
      </div>
    );
  }
  return <img src={src} alt={alt} loading="lazy" onError={() => setRoto(true)} className={`object-cover ${className}`} />;
}

const MEDALLA = ["#eda100", "#9aa4b2", "#c07a3e"];

function AnunciosPublic({ creatives, loading, fmt }: { creatives: Creative[]; loading: boolean; fmt: any }) {
  if (loading) return <Skeleton className="h-64 w-full" />;
  if (creatives.length === 0) {
    return <Card className="p-8 text-center text-sm text-muted-foreground">Todavía no hay anuncios con inversión en este período.</Card>;
  }
  const conLeads = creatives.filter((c) => c.leads > 0);
  const podio = creatives.slice(0, 3);
  const resto = creatives.slice(3);
  const maxLeads = Math.max(...creatives.map((c) => c.leads), 1);
  const maxSpend = Math.max(...creatives.map((c) => c.spend), 1);
  // CPL de cada anuncio contra el promedio de todos — muestra de un vistazo
  // cuáles compran barato las consultas.
  const totalLeads = conLeads.reduce((a, c) => a + c.leads, 0);
  const cplRef = totalLeads > 0 ? conLeads.reduce((a, c) => a + c.spend, 0) / totalLeads : 0;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {podio.map((c, i) => (
          <Card key={c.id} className="overflow-hidden flex flex-col">
            <div className="relative aspect-[4/3] bg-muted">
              <Thumb src={c.imageUrl} alt={c.name} className="w-full h-full" />
              <span
                className="absolute top-2 left-2 h-6 w-6 rounded-full text-[11px] font-bold text-white flex items-center justify-center shadow"
                style={{ background: MEDALLA[i] }}
              >
                {i + 1}
              </span>
            </div>
            <div className="p-3 flex-1 flex flex-col gap-2">
              {/* El NOMBRE del anuncio manda sobre el titular. El titular es copy
                  comercial y se repite entre anuncios distintos: el 21/9/26 el
                  panel mostraba dos anuncios como "Repará 4 llantas y pagá 3",
                  imposibles de distinguir. El nombre es el que los identifica
                  —es el que usa el equipo y el que muestra el panel interno—,
                  así que el titular pasa al hover. */}
              <p className="text-xs font-medium line-clamp-2" title={c.titulo || c.name}>{c.name || c.titulo}</p>
              <div className="mt-auto grid grid-cols-3 gap-2 text-center pt-2 border-t">
                <div>
                  <p className="text-lg font-bold leading-none tabular-nums" style={{ color: "var(--pv-c3)" }}>{fmt.fmtInt(c.leads)}</p>
                  <p className="text-[10px] text-muted-foreground mt-0.5">consultas</p>
                </div>
                <div>
                  <p className="text-sm font-semibold leading-none tabular-nums pt-1">{c.cpl > 0 ? fmt.fmtMoney(c.cpl) : "—"}</p>
                  <p className="text-[10px] text-muted-foreground mt-0.5">costo c/u</p>
                </div>
                <div>
                  <p className="text-sm font-semibold leading-none tabular-nums pt-1">{fmt.fmtPct(c.ctr)}</p>
                  <p className="text-[10px] text-muted-foreground mt-0.5">CTR</p>
                </div>
              </div>
            </div>
          </Card>
        ))}
      </div>

      {cplRef > 0 && conLeads.length > 1 && (
        <Card className="p-4">
          <h3 className="text-sm font-semibold mb-1">Costo por consulta de cada anuncio</h3>
          <p className="text-[10px] text-muted-foreground mb-4">Verde = compra consultas más baratas que el promedio</p>
          <BarsVsRef
            rows={conLeads.slice(0, 8).map((c) => ({ label: c.name || c.titulo || "Anuncio", value: c.cpl }))}
            ref={cplRef}
            refLabel="Promedio de la cuenta"
            fmtValue={(n: number) => fmt.fmtMoney(n)}
          />
        </Card>
      )}

      {resto.length > 0 && (
        <Card className="p-4">
          <h3 className="text-sm font-semibold mb-3">Resto de los anuncios</h3>
          <div className="space-y-2">
            {resto.map((c) => (
              <div key={c.id} className="flex items-center gap-3">
                <Thumb src={c.imageUrl} alt={c.name} className="h-11 w-11 rounded-md shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium truncate" title={c.titulo || c.name}>{c.name || c.titulo}</p>
                  <div className="flex items-center gap-1.5 mt-1">
                    <div className="h-1.5 flex-1 rounded-full bg-muted overflow-hidden">
                      <div className="h-full rounded-full" style={{ width: `${Math.max((c.leads / maxLeads) * 100, 1)}%`, background: "var(--pv-c3)" }} />
                    </div>
                    <span className="text-[10px] text-muted-foreground tabular-nums w-20 text-right">{fmt.fmtInt(c.leads)} consultas</span>
                  </div>
                  <div className="flex items-center gap-1.5 mt-1">
                    <div className="h-1.5 flex-1 rounded-full bg-muted overflow-hidden">
                      <div className="h-full rounded-full" style={{ width: `${Math.max((c.spend / maxSpend) * 100, 1)}%`, background: "var(--pv-c1)" }} />
                    </div>
                    <span className="text-[10px] text-muted-foreground tabular-nums w-20 text-right">{fmt.fmtMoney(c.spend)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}

/** Grilla visual de posts ordenada por interacción (no por fecha). */
function PostGrid({ posts, fmt, cols = "md:grid-cols-3" }: { posts: OrganicPost[]; fmt: any; cols?: string }) {
  return (
    <div className={`grid grid-cols-2 ${cols} gap-3`}>
      {posts.map((p, i) => {
        const inter = p.reactions + p.comments + p.shares;
        return (
          <a
            key={p.id}
            href={p.permalinkUrl ?? undefined}
            target="_blank"
            rel="noreferrer noopener"
            className="group relative block aspect-square rounded-lg overflow-hidden border"
          >
            <Thumb src={p.fullPicture} alt="" className="w-full h-full transition-transform duration-300 group-hover:scale-105" />
            {i < 3 && (
              <span
                className="absolute top-2 left-2 h-6 w-6 rounded-full text-[11px] font-bold text-white flex items-center justify-center shadow"
                style={{ background: MEDALLA[i] }}
              >
                {i + 1}
              </span>
            )}
            <div
              className="absolute inset-x-0 bottom-0 p-2 text-white"
              style={{ background: "linear-gradient(to top, rgba(0,0,0,.82), rgba(0,0,0,.45) 55%, transparent)" }}
            >
              <p className="text-[15px] font-bold leading-none tabular-nums">{fmt.fmtInt(inter)}</p>
              <p className="text-[9px] opacity-80 mb-1">interacciones</p>
              <div className="flex items-center gap-2 text-[9px] opacity-90">
                <span className="inline-flex items-center gap-0.5"><Heart className="h-2.5 w-2.5" />{fmt.fmtInt(p.reactions)}</span>
                <span className="inline-flex items-center gap-0.5"><MessageCircle className="h-2.5 w-2.5" />{fmt.fmtInt(p.comments)}</span>
                <span className="inline-flex items-center gap-0.5"><Share2 className="h-2.5 w-2.5" />{fmt.fmtInt(p.shares)}</span>
              </div>
            </div>
          </a>
        );
      })}
    </div>
  );
}

type AudFila = { key: string; spend: number; leads: number; impressions: number; cpl: number | null };

const DIM_LABEL: Record<string, string> = {
  age: "Por edad", gender: "Por género", device: "Por dispositivo", publisher_platform: "Por red",
};
const KEY_LABEL: Record<string, string> = {
  female: "Mujeres", male: "Hombres", unknown: "Sin dato",
  android_smartphone: "Android", iphone: "iPhone", ipad: "iPad", android_tablet: "Tablet Android",
  desktop: "Computadora", other: "Otros",
  facebook: "Facebook", instagram: "Instagram", audience_network: "Audience Network", messenger: "Messenger",
};
const lindo = (k: string) => KEY_LABEL[k.toLowerCase()] ?? k;

function AudienciaPublic({ data, fmt }: { data: Record<string, AudFila[]>; fmt: any }) {
  const dims = ["age", "gender", "device", "publisher_platform"].filter((d) => (data[d] ?? []).length > 0);
  if (dims.length === 0) {
    return <Card className="p-8 text-center text-sm text-muted-foreground">Todavía no hay datos de audiencia para este período.</Card>;
  }
  // Titular: el segmento que mejor convierte (más leads con CPL más bajo).
  const edades = (data.age ?? []).filter((a) => a.leads > 0);
  // "El mas eficiente" es una comparacion, y una comparacion necesita contra
  // que. Con un solo rango con consultas, el ganador lo es por default; y con
  // dos o tres consultas el CPL es ruido —una sola consulta mas lo mueve a la
  // mitad—, pero sale impreso en negrita en el panel del cliente. Si no hay
  // con que comparar, no se afirma nada: la frase de genero (que es un conteo
  // crudo, no una inferencia) se muestra igual.
  const MIN_LEADS_EDAD = 5;
  const ordenEdades = [...edades].sort((a, b) => (a.cpl ?? 9e9) - (b.cpl ?? 9e9));
  const candidata = ordenEdades[0];
  const mejorEdad = edades.length >= 2 && candidata && candidata.cpl != null && candidata.leads >= MIN_LEADS_EDAD
    ? candidata
    : null;
  const genero = (data.gender ?? []).filter((g) => g.leads > 0);
  const mejorGenero = [...genero].sort((a, b) => b.leads - a.leads)[0];

  return (
    <div className="space-y-4">
      {(mejorEdad || mejorGenero) && (
        <Card className="p-4 border-l-4" style={{ borderLeftColor: "var(--l-bien)" }}>
          <h3 className="text-sm font-semibold mb-1">¿A quién le está hablando tu pauta?</h3>
          <p className="text-sm text-muted-foreground">
            {mejorGenero && <>El público que más responde es <strong className="text-foreground">{lindo(mejorGenero.key).toLowerCase()}</strong>{" "}({fmt.fmtInt(mejorGenero.leads)} consultas). </>}
            {mejorEdad && <>El rango <strong className="text-foreground">{mejorEdad.key}</strong> es el más eficiente, con un costo por consulta de <strong className="text-foreground">{fmt.fmtMoney(mejorEdad.cpl!)}</strong> sobre {fmt.fmtInt(mejorEdad.leads)} consultas.</>}
          </p>
        </Card>
      )}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {dims.map((d) => {
          const filas = (data[d] ?? []).filter((f) => f.spend > 0).slice(0, 8);
          const usarDonut = d === "gender" || d === "publisher_platform";
          return (
            <Card key={d} className="p-4">
              <h3 className="text-sm font-semibold mb-1">{DIM_LABEL[d] ?? d}</h3>
              <p className="text-[10px] text-muted-foreground mb-3">Inversión y consultas del período</p>
              {usarDonut ? (
                <Donut
                  slices={filas.map((f) => ({ label: `${lindo(f.key)} · ${fmt.fmtInt(f.leads)} consultas`, value: f.spend }))}
                  fmtValue={(n: number) => fmt.fmtMoney(n)}
                  centerLabel="invertido"
                />
              ) : (
                <RankedBars
                  rows={filas.map((f) => ({
                    label: lindo(f.key),
                    value: f.spend,
                    sub: f.cpl != null ? `${fmt.fmtInt(f.leads)} consultas · ${fmt.fmtMoney(f.cpl)} c/u` : `${fmt.fmtInt(f.leads)} consultas`,
                  }))}
                  color={d === "age" ? PV_SLOTS[0] : PV_SLOTS[4]}
                  fmtValue={(n: number) => fmt.fmtMoney(n)}
                />
              )}
            </Card>
          );
        })}
      </div>
    </div>
  );
}

function OrganicaPublic({ posts, fmt }: { posts: OrganicPost[]; fmt: any }) {
  const t = posts.reduce((a, p) => ({ impressions: a.impressions + p.impressions, engaged: a.engaged + p.engaged, reactions: a.reactions + p.reactions, comments: a.comments + p.comments, shares: a.shares + p.shares }), { impressions: 0, engaged: 0, reactions: 0, comments: 0, shares: 0 });
  // Meta no reporta impresiones orgánicas para todas las páginas — sin ese
  // dato, mostrar "0" o "ER 0.00%" es mentir (review 27/7): se muestra "—".
  const sinImpresiones = t.impressions === 0 && posts.length > 0;
  const er = t.impressions > 0 ? t.engaged / t.impressions : 0;
  const porInteraccion = [...posts]
    .sort((a, b) => (b.reactions + b.comments + b.shares) - (a.reactions + a.comments + a.shares));
  const topConImagen = porInteraccion.filter((p) => p.fullPicture).slice(0, 6);
  const top = porInteraccion
    .slice(0, 6)
    .map((p) => ({
      label: (p.message || "(sin texto)").slice(0, 70),
      value: p.reactions + p.comments + p.shares,
      sub: p.impressions > 0 ? `ER ${fmt.fmtPct(p.engagementRate)}` : "interacciones",
    }));
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi title="Publicaciones" value={fmt.fmtInt(posts.length)} icon={FileText} accent="blue" />
        <Kpi title="Impresiones" value={sinImpresiones ? "—" : fmt.fmtCompact(t.impressions)} icon={Eye} accent="violet" sub={sinImpresiones ? "Meta no reporta este dato para la página" : undefined} />
        <Kpi title="Engagement Rate" value={sinImpresiones ? "—" : fmt.fmtPct(er, 2)} icon={Activity} accent="green" sub={sinImpresiones ? "Sin impresiones no se puede calcular" : undefined} />
        <Kpi title="Interacciones" value={fmt.fmtCompact(t.reactions + t.comments + t.shares)} icon={Sparkles} accent="rose" />
      </div>
      {topConImagen.length > 0 && (
        <Card className="p-4">
          <h3 className="text-sm font-semibold mb-1">Las publicaciones que más funcionaron</h3>
          <p className="text-[10px] text-muted-foreground mb-4">Tocá cualquiera para verla en la red</p>
          <PostGrid posts={topConImagen} fmt={fmt} />
        </Card>
      )}
      <Card className="p-4">
        <h3 className="text-sm font-semibold mb-4">Publicaciones con más interacción</h3>
        <RankedBars rows={top} color={PV_SLOTS[2]} fmtValue={(n) => fmt.fmtInt(n)} />
      </Card>
    </div>
  );
}

function PostsPublic({ posts, fmt }: { posts: OrganicPost[]; fmt: any }) {
  // Dos vistas: la grilla visual (lo que el cliente quiere ver) y el detalle
  // con el texto de cada publicación.
  const [vista, setVista] = useState<"grilla" | "detalle">("grilla");
  const ordenados = useMemo(
    () => [...posts].sort((a, b) => (b.reactions + b.comments + b.shares) - (a.reactions + a.comments + a.shares)),
    [posts],
  );
  const conImagen = ordenados.filter((p) => p.fullPicture);
  return (
    <Card className="p-4">
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <h3 className="text-sm font-semibold">Publicaciones ({posts.length})</h3>
        <div className="inline-flex rounded-md border overflow-hidden text-[11px]">
          {(["grilla", "detalle"] as const).map((v) => (
            <button
              key={v}
              onClick={() => setVista(v)}
              className={`px-2.5 py-1 ${vista === v ? "bg-foreground text-background font-medium" : "hover:bg-muted"}`}
            >
              {v === "grilla" ? "Grilla" : "Detalle"}
            </button>
          ))}
        </div>
      </div>
      {posts.length === 0 ? (
        <p className="text-xs text-muted-foreground text-center py-8">Sin publicaciones</p>
      ) : vista === "grilla" ? (
        <PostGrid posts={conImagen.slice(0, 24)} fmt={fmt} cols="md:grid-cols-4" />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {ordenados.slice(0, 12).map((p) => (
            <div key={p.id} className="border rounded-lg overflow-hidden">
              {p.fullPicture && (
                <div className="aspect-video">
                  <Thumb src={p.fullPicture} alt="" className="w-full h-full" />
                </div>
              )}
              <div className="p-3 space-y-1">
                <p className="text-xs line-clamp-3">{p.message || "(sin texto)"}</p>
                <div className="grid grid-cols-4 gap-2 text-[10px] pt-2 border-t">
                  <div><p className="text-muted-foreground">Reacs</p><p className="font-medium">{fmt.fmtInt(p.reactions)}</p></div>
                  <div><p className="text-muted-foreground">Com.</p><p className="font-medium">{fmt.fmtInt(p.comments)}</p></div>
                  <div><p className="text-muted-foreground">Shares</p><p className="font-medium">{fmt.fmtInt(p.shares)}</p></div>
                  <div><p className="text-muted-foreground">ER</p><p className="font-medium">{p.impressions > 0 ? fmt.fmtPct(p.engagementRate) : "—"}</p></div>
                </div>
                {p.permalinkUrl && (
                  <a href={p.permalinkUrl} target="_blank" rel="noreferrer noopener" className="text-[10px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1">
                    Ver en Meta <ExternalLink className="h-2.5 w-2.5" />
                  </a>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function LeadsPublic({ funnel, prevFunnel, fmt }: { funnel?: FunnelData; prevFunnel?: FunnelData; fmt: any }) {
  if (!funnel) return <Skeleton className="h-64 w-full" />;
  // null = no se puede medir: no va al embudo ni se muestra como 0.
  const stages = [
    { label: "Impresiones", value: funnel.impressions },
    { label: "Clics", value: funnel.clicks },
    { label: "Leads", value: funnel.leads },
    { label: "Ventas", value: funnel.ventas },
  ].filter((s): s is { label: string; value: number } => s.value != null && (s.value > 0 || s.label !== "Ventas"));
  const pct = (v: number | null) => (v == null ? "—" : fmt.fmtPct(v, 2));
  return (
    <div className="space-y-4">
      <Card className="p-4">
        <h3 className="text-sm font-semibold mb-4">Embudo de conversión</h3>
        <FunnelViz stages={stages} fmtValue={(n) => fmt.fmtInt(n)} />
        {funnel.medicion?.nota && <p className="mt-3 text-xs text-muted-foreground">{funnel.medicion.nota}</p>}
      </Card>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi title="CTR" value={fmt.fmtPct(funnel.rates.ctr, 2)} icon={MousePointerClick} accent="blue"
          delta={<Delta curr={funnel.rates.ctr} prev={prevFunnel?.rates?.ctr ?? 0} goodWhen="up" />} />
        <Kpi title="Clic → Lead" value={pct(funnel.rates.clickToLead)} icon={Target} accent="violet" />
        <Kpi title="Lead → Venta" value={pct(funnel.rates.leadToSale)} icon={Target} accent="green" />
        <Kpi title="CPL" value={funnel.cpls.cpl ? fmt.fmtMoney(funnel.cpls.cpl) : "—"} icon={DollarSign} accent="amber"
          delta={funnel.cpls.cpl != null && prevFunnel?.cpls?.cpl != null ? <Delta curr={funnel.cpls.cpl} prev={prevFunnel.cpls.cpl} goodWhen="down" /> : undefined}
          sub={funnel.cpls.cpa ? `CPA ${fmt.fmtMoney(funnel.cpls.cpa)}` : undefined} />
      </div>
    </div>
  );
}
