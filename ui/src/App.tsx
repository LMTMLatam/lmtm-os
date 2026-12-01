import { lazy, Suspense, type ComponentType } from "react";
import { Navigate, Outlet, Route, Routes, useLocation, useParams } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { OnboardingWizard } from "./components/OnboardingWizard";
import { CloudAccessGate } from "./components/CloudAccessGate";
import { Shell } from "./app/Shell";
import { HoyApp } from "./app/HoyApp";
import { useCompany } from "./context/CompanyContext";

/**
 * Cada pantalla baja cuando se abre (auditoría 20/11: el panel entero era un solo paquete, y el cliente que
 * abría su dashboard bajaba también las pantallas de paperclip). Shell y Hoy quedan en el paquete principal:
 * son la entrada de todos los días.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function perezosa<K extends string>(carga: () => Promise<{ [k in K]: ComponentType<any> }>, nombre: K) {
  return lazy(() => carga().then((m) => ({ default: m[nombre] })));
}

// 20/11: las pantallas que quedan de paperclip van con el riel y el tema de la app, no con su menú viejo.
const Layout = perezosa(() => import("./app/LayoutSistema"), "LayoutSistema");
const ConnectAds = perezosa(() => import("./pages/ConnectAds"), "ConnectAds");
const PublicDashboard = perezosa(() => import("./pages/PublicDashboard"), "PublicDashboard");
const PublicDashboardDetalle = perezosa(() => import("./pages/PublicDashboardDetalle"), "PublicDashboardDetalle");
const CalendarioPublic = perezosa(() => import("./pages/CalendarioPublic"), "CalendarioPublic");
const AgentDetail = perezosa(() => import("./pages/AgentDetail"), "AgentDetail");
const Issues = perezosa(() => import("./pages/Issues"), "Issues");
const Search = perezosa(() => import("./pages/Search"), "Search");
const IssueDetail = perezosa(() => import("./pages/IssueDetail"), "IssueDetail");
const IssueChatLongThreadPerf = perezosa(() => import("./pages/IssueChatLongThreadPerf"), "IssueChatLongThreadPerf");
const Routines = perezosa(() => import("./pages/Routines"), "Routines");
const RoutineDetail = perezosa(() => import("./pages/RoutineDetail"), "RoutineDetail");
const UserProfile = perezosa(() => import("./pages/UserProfile"), "UserProfile");
const ExecutionWorkspaceDetail = perezosa(() => import("./pages/ExecutionWorkspaceDetail"), "ExecutionWorkspaceDetail");
const ApprovalDetail = perezosa(() => import("./pages/ApprovalDetail"), "ApprovalDetail");
const Costs = perezosa(() => import("./pages/Costs"), "Costs");
const CompanySettings = perezosa(() => import("./pages/CompanySettings"), "CompanySettings");
const CompanyEnvironments = perezosa(() => import("./pages/CompanyEnvironments"), "CompanyEnvironments");
const CompanyAccess = perezosa(() => import("./pages/CompanyAccess"), "CompanyAccess");
const CompanyInvites = perezosa(() => import("./pages/CompanyInvites"), "CompanyInvites");
const CompanySkills = perezosa(() => import("./pages/CompanySkills"), "CompanySkills");
const AdsIntegrations = perezosa(() => import("./pages/AdsIntegrations"), "AdsIntegrations");
const WhatsApp = perezosa(() => import("./pages/WhatsApp"), "WhatsApp");
const Intelligence = perezosa(() => import("./pages/Intelligence"), "Intelligence");
const Growth = perezosa(() => import("./pages/Growth"), "Growth");
const Secrets = perezosa(() => import("./pages/Secrets"), "Secrets");
const CompanyExport = perezosa(() => import("./pages/CompanyExport"), "CompanyExport");
const CompanyImport = perezosa(() => import("./pages/CompanyImport"), "CompanyImport");
const DesignGuide = perezosa(() => import("./pages/DesignGuide"), "DesignGuide");
const InstanceGeneralSettings = perezosa(() => import("./pages/InstanceGeneralSettings"), "InstanceGeneralSettings");
const InstanceAccess = perezosa(() => import("./pages/InstanceAccess"), "InstanceAccess");
const InstanceSettings = perezosa(() => import("./pages/InstanceSettings"), "InstanceSettings");
const InstanceExperimentalSettings = perezosa(() => import("./pages/InstanceExperimentalSettings"), "InstanceExperimentalSettings");
const ProfileSettings = perezosa(() => import("./pages/ProfileSettings"), "ProfileSettings");
const PluginManager = perezosa(() => import("./pages/PluginManager"), "PluginManager");
const PluginSettings = perezosa(() => import("./pages/PluginSettings"), "PluginSettings");
const AdapterManager = perezosa(() => import("./pages/AdapterManager"), "AdapterManager");
const PluginPage = perezosa(() => import("./pages/PluginPage"), "PluginPage");
const NewAgent = perezosa(() => import("./pages/NewAgent"), "NewAgent");
const AuthPage = perezosa(() => import("./pages/Auth"), "AuthPage");
const BoardClaimPage = perezosa(() => import("./pages/BoardClaim"), "BoardClaimPage");
const CliAuthPage = perezosa(() => import("./pages/CliAuth"), "CliAuthPage");
const InviteLandingPage = perezosa(() => import("./pages/InviteLanding"), "InviteLandingPage");
const JoinRequestQueue = perezosa(() => import("./pages/JoinRequestQueue"), "JoinRequestQueue");
const NoExiste = perezosa(() => import("./app/NoExiste"), "NoExiste");
const ClientesApp = perezosa(() => import("./app/ClientesApp"), "ClientesApp");
const ClienteApp = perezosa(() => import("./app/ClienteApp"), "ClienteApp");
const AgentesApp = perezosa(() => import("./app/AgentesApp"), "AgentesApp");
const ConfigApp = perezosa(() => import("./app/ConfigApp"), "ConfigApp");
const ContenidoApp = perezosa(() => import("./app/ContenidoApp"), "ContenidoApp");
const ContenidoGeneradoApp = perezosa(() => import("./app/ContenidoGeneradoApp"), "ContenidoGeneradoApp");
const TiposDeVideoApp = perezosa(() => import("./app/ProduccionApp"), "TiposDeVideoApp");
const NichosApp = perezosa(() => import("./app/NichosApp"), "NichosApp");
const LicitacionesApp = perezosa(() => import("./app/LicitacionesApp"), "LicitacionesApp");
const PautaApp = perezosa(() => import("./app/PautaApp"), "PautaApp");
const SeoApp = perezosa(() => import("./app/SeoApp"), "SeoApp");
const AvisosApp = perezosa(() => import("./app/AvisosApp"), "AvisosApp");
const FinanzasApp = perezosa(() => import("./app/FinanzasApp"), "FinanzasApp");
const TrabajoApp = perezosa(() => import("./app/Trabajo"), "TrabajoApp");
const BibliotecaApp = perezosa(() => import("./app/BibliotecaApp"), "BibliotecaApp");
const ActividadApp = perezosa(() => import("./app/ActividadApp"), "ActividadApp");
const PreparacionApp = perezosa(() => import("./app/PreparacionApp"), "PreparacionApp");
const DespachoApp = perezosa(() => import("./app/DespachoApp"), "DespachoApp");
const PendientesApp = perezosa(() => import("./app/PendientesApp"), "PendientesApp");

/** Mientras baja una pantalla: el fondo de la app, sin saltos. */
export function CargandoPantalla() {
  return <div className="min-h-dvh bg-[#0b0710] p-8 text-[14px] text-[#9c8fab]" role="status">Cargando…</div>;
}
import { useDialogActions } from "./context/DialogContext";
import { shouldRedirectCompanylessRouteToOnboarding } from "./lib/onboarding-route";

function boardRoutes() {
  return (
    <>
      {/* La portada es Hoy de la app propia (fase C1). */}
      <Route index element={<Navigate to="/hoy" replace />} />
      {/* El tablero de paperclip ya no es la entrada: lo que servía está en Hoy. */}
      <Route path="dashboard" element={<Navigate to="/hoy" replace />} />
      <Route path="dashboard/live" element={<Navigate to="/agentes" replace />} />
      <Route path="onboarding" element={<OnboardingRoutePage />} />
      <Route path="companies" element={<Navigate to="/hoy" replace />} />
      <Route path="clients" element={<Navigate to="/clientes" replace />} />
      {/* Pauta, Finanzas, WhatsApp, Inteligencia, Semáforo, Licitaciones y
          Contenido viven en la app propia (fase C1): los links viejos con
          prefijo (y /videos, que está en comentarios de ClickUp) caen ahí. */}
      <Route path="paid-media" element={<Navigate to="/pauta" replace />} />
      <Route path="finance" element={<Navigate to="/finanzas" replace />} />
      <Route path="whatsapp" element={<Navigate to="/whatsapp" replace />} />
      <Route path="intelligence" element={<Navigate to="/inteligencia" replace />} />
      <Route path="growth" element={<Navigate to="/semaforo" replace />} />
      <Route path="niches" element={<Navigate to="/nichos" replace />} />
      <Route path="licitaciones" element={<Navigate to="/licitaciones" replace />} />
      <Route path="readiness" element={<Navigate to="/preparacion" replace />} />
      <Route path="contenido" element={<Navigate to="/contenido" replace />} />
      <Route path="videos" element={<Navigate to="/contenido" replace />} />
      {/* Competencia global se unificó: cliente→tab Competidores, agregado→Nichos (pedido 18/7) */}
      <Route path="competitors" element={<Navigate to="/nichos" replace />} />
      {/* También existe top-level; acá cubre los links con prefijo de company
          (ej. el redirect del OAuth de Meta a /lmtm/connect-ads). */}
      <Route path="connect-ads" element={<ConnectAds />} />
      {/* La ficha vive en la app propia: los links viejos (/LMTM/c/x) caen ahí. */}
      <Route path="c/:slug" element={<AFichaNueva />} />
      <Route path="c/:slug/:tab" element={<AFichaNueva />} />
      <Route path="company/settings" element={<CompanySettings />} />
      <Route path="company/settings/environments" element={<CompanyEnvironments />} />
      <Route path="company/settings/access" element={<CompanyAccess />} />
      <Route path="company/settings/invites" element={<CompanyInvites />} />
      <Route path="company/export/*" element={<CompanyExport />} />
      <Route path="company/import" element={<CompanyImport />} />
      <Route path="company/settings/secrets" element={<Secrets />} />
      <Route path="company/settings/integrations/ads" element={<AConexiones />} />
      <Route path="skills/*" element={<CompanySkills />} />
      <Route path="settings" element={<LegacySettingsRedirect />} />
      <Route path="settings/*" element={<LegacySettingsRedirect />} />
      <Route path="plugins/:pluginId" element={<PluginPage />} />
      {/* Plan 15/11, fase 6: pantallas de paperclip con reemplazo propio → la pantalla nueva. */}
      <Route path="org" element={<Navigate to="/agentes" replace />} />
      {/* La lista de agentes es Agentes de la app; el detalle de un agente (corridas y su registro) sigue acá. */}
      <Route path="agents" element={<Navigate to="/agentes" replace />} />
      <Route path="agents/all" element={<Navigate to="/agentes" replace />} />
      <Route path="agents/active" element={<Navigate to="/agentes" replace />} />
      <Route path="agents/paused" element={<Navigate to="/agentes" replace />} />
      <Route path="agents/error" element={<Navigate to="/agentes" replace />} />
      <Route path="agents/new" element={<NewAgent />} />
      <Route path="agents/:agentId" element={<AgentDetail />} />
      <Route path="agents/:agentId/:tab" element={<AgentDetail />} />
      <Route path="agents/:agentId/runs/:runId" element={<AgentDetail />} />
      <Route path="projects/*" element={<Navigate to="/hoy" replace />} />
      <Route path="workspaces" element={<Navigate to="/hoy" replace />} />
      <Route path="issues" element={<Issues />} />
      <Route path="search" element={<Search />} />
      <Route path="issues/all" element={<Navigate to="/issues" replace />} />
      <Route path="issues/active" element={<Navigate to="/issues" replace />} />
      <Route path="issues/backlog" element={<Navigate to="/issues" replace />} />
      <Route path="issues/done" element={<Navigate to="/issues" replace />} />
      <Route path="issues/recent" element={<Navigate to="/issues" replace />} />
      <Route path="issues/:issueId" element={<IssueDetail />} />
      {import.meta.env.DEV ? (
        <Route path="tests/perf/long-thread" element={<IssueChatLongThreadPerf />} />
      ) : null}
      <Route path="routines" element={<Routines />} />
      <Route path="routines/:routineId" element={<RoutineDetail />} />
      <Route path="execution-workspaces/:workspaceId" element={<ExecutionWorkspaceDetail />} />
      <Route path="execution-workspaces/:workspaceId/services" element={<ExecutionWorkspaceDetail />} />
      <Route path="execution-workspaces/:workspaceId/configuration" element={<ExecutionWorkspaceDetail />} />
      <Route path="execution-workspaces/:workspaceId/runtime-logs" element={<ExecutionWorkspaceDetail />} />
      <Route path="execution-workspaces/:workspaceId/issues" element={<ExecutionWorkspaceDetail />} />
      <Route path="execution-workspaces/:workspaceId/routines" element={<ExecutionWorkspaceDetail />} />
      <Route path="goals/*" element={<Navigate to="/hoy" replace />} />
      {/* Aprobaciones es la bandeja de la app; el detalle de una aprobación sigue acá. */}
      <Route path="approvals" element={<Navigate to="/decisiones?vista=aprobar" replace />} />
      <Route path="approvals/pending" element={<Navigate to="/decisiones?vista=aprobar" replace />} />
      <Route path="approvals/all" element={<Navigate to="/decisiones?vista=aprobar" replace />} />
      <Route path="approvals/:approvalId" element={<ApprovalDetail />} />
      <Route path="costs" element={<Costs />} />
      <Route path="activity" element={<Navigate to="/actividad" replace />} />
      <Route path="inbox" element={<Navigate to="/hoy" replace />} />
      <Route path="inbox/mine" element={<Navigate to="/hoy" replace />} />
      <Route path="inbox/recent" element={<Navigate to="/hoy" replace />} />
      <Route path="inbox/unread" element={<Navigate to="/hoy" replace />} />
      <Route path="inbox/all" element={<Navigate to="/hoy" replace />} />
      {/* Pedidos para sumarse al equipo: sin reemplazo propio todavía, se queda. */}
      <Route path="inbox/requests" element={<JoinRequestQueue />} />
      <Route path="inbox/new" element={<Navigate to="/hoy" replace />} />
      <Route path="u/:userSlug" element={<UserProfile />} />
      {/* La guía de componentes de Paperclip es para quien desarrolla (B4). */}
      {import.meta.env.DEV ? <Route path="design-guide" element={<DesignGuide />} /> : null}
      <Route path="instance/settings/adapters" element={<AdapterManager />} />
      <Route path=":pluginRoutePath/*" element={<PluginPage />} />
      <Route path="*" element={<NoExiste />} />
    </>
  );
}

function LegacySettingsRedirect() {
  const location = useLocation();
  return <Navigate to={`/instance/settings/general${location.search}${location.hash}`} replace />;
}

function OnboardingRoutePage() {
  const { companies } = useCompany();
  const { openOnboarding } = useDialogActions();
  const { companyPrefix } = useParams<{ companyPrefix?: string }>();
  const matchedCompany = companyPrefix
    ? companies.find((company) => company.issuePrefix.toUpperCase() === companyPrefix.toUpperCase()) ?? null
    : null;

  const title = matchedCompany
    ? `Add another agent to ${matchedCompany.name}`
    : companies.length > 0
      ? "Create another company"
      : "Create your first company";
  const description = matchedCompany
    ? "Run onboarding again to add an agent and a starter task for this company."
    : companies.length > 0
      ? "Run onboarding again to create another company and seed its first agent."
      : "Get started by creating a company and your first agent.";

  return (
    <div className="mx-auto max-w-xl py-10">
      <div className="rounded-lg border border-border bg-card p-6">
        <h1 className="text-xl font-semibold">{title}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{description}</p>
        <div className="mt-4">
          <Button
            onClick={() =>
              matchedCompany
                ? openOnboarding({ initialStep: 2, companyId: matchedCompany.id })
                : openOnboarding()
            }
          >
            {matchedCompany ? "Add Agent" : "Start Onboarding"}
          </Button>
        </div>
      </div>
    </div>
  );
}

function UnprefixedBoardRedirect() {
  const location = useLocation();
  const { companies, selectedCompany, loading } = useCompany();

  if (loading) {
    return <div className="mx-auto max-w-xl py-10 text-sm text-muted-foreground">Loading...</div>;
  }

  const targetCompany = selectedCompany ?? companies[0] ?? null;
  if (!targetCompany) {
    if (
      shouldRedirectCompanylessRouteToOnboarding({
        pathname: location.pathname,
        hasCompanies: false,
      })
    ) {
      return <Navigate to="/onboarding" replace />;
    }
    return <NoCompaniesStartPage />;
  }

  return (
    <Navigate
      to={`/${targetCompany.issuePrefix}${location.pathname}${location.search}${location.hash}`}
      replace
    />
  );
}

function NoCompaniesStartPage() {
  const { openOnboarding } = useDialogActions();

  return (
    <div className="mx-auto max-w-xl py-10">
      <div className="rounded-lg border border-border bg-card p-6">
        <h1 className="text-xl font-semibold">Create your first company</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Get started by creating a company.
        </p>
        <div className="mt-4">
          <Button onClick={() => openOnboarding()}>New Company</Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Las conexiones de pauta se abren adentro de la app. La vuelta del OAuth de
 * Meta/Google sigue llegando a la ruta vieja con ?meta_error=… o ?connected=…:
 * se reenvía con la búsqueda intacta para que la pantalla lo muestre.
 */
function AConexiones() {
  const { search, hash } = useLocation();
  return <Navigate to={`/conexiones${search}${hash}`} replace />;
}

/** Los links viejos a la ficha (/c/x/tab, con o sin prefijo) abren la ficha nueva. */
function AFichaNueva() {
  const { slug, tab } = useParams<{ slug: string; tab?: string }>();
  return <Navigate to={`/clientes/${slug}${tab ? `/${tab}` : ""}`} replace />;
}

function PublicDashboardPrefixRedirect() {
  const { slug } = useParams<{ slug: string }>();
  return <Navigate to={`/public/dashboards/${slug}`} replace />;
}

export function App() {
  return (
    <Suspense fallback={<CargandoPantalla />}>
      <Routes>
        <Route path="auth" element={<AuthPage />} />
        <Route path="board-claim/:token" element={<BoardClaimPage />} />
        <Route path="cli-auth/:id" element={<CliAuthPage />} />
        <Route path="invite/:token" element={<InviteLandingPage />} />
        {/* Fixture de performance: solo en desarrollo (B4). Antes se abría en
            producción sin login, antes de la compuerta de acceso. */}
        {import.meta.env.DEV ? <Route path="tests/perf/long-thread" element={<IssueChatLongThreadPerf />} /> : null}
        <Route path="connect-ads" element={<ConnectAds />} />
        {/* El link del cliente abre el dashboard de siempre (pedido 14/10: "que sean
            como los de antes"); el informe semanal de B3 queda en /informe. /detalle
            sigue andando para los links que ya se mandaron. */}
        <Route path="public/dashboards/:slug" element={<PublicDashboardDetalle />} />
        <Route path="public/dashboards/:slug/detalle" element={<PublicDashboardDetalle />} />
        <Route path="public/dashboards/:slug/informe" element={<PublicDashboard />} />
        <Route path="public/dashboards/:slug/calendario" element={<CalendarioPublic />} />
        {/* Links públicos pegados/abiertos con el prefijo de empresa adelante
            (/LMTM/public/dashboards/x) daban Page-not-found — redirigir. */}
        <Route path=":prefix/public/dashboards/:slug" element={<PublicDashboardPrefixRedirect />} />

        <Route element={<CloudAccessGate />}>
          <Route index element={<Navigate to="/hoy" replace />} />
          <Route path="login" element={<Navigate to="/hoy" replace />} />
          <Route path="signin" element={<Navigate to="/hoy" replace />} />
          <Route path="onboarding" element={<OnboardingRoutePage />} />
          <Route path="instance" element={<Navigate to="/instance/settings/general" replace />} />
          <Route path="instance/settings" element={<Layout />}>
            <Route index element={<Navigate to="general" replace />} />
            <Route path="profile" element={<ProfileSettings />} />
            <Route path="general" element={<InstanceGeneralSettings />} />
            <Route path="access" element={<InstanceAccess />} />
            <Route path="heartbeats" element={<InstanceSettings />} />
            <Route path="experimental" element={<InstanceExperimentalSettings />} />
            <Route path="plugins" element={<PluginManager />} />
            <Route path="plugins/:pluginId" element={<PluginSettings />} />
            <Route path="adapters" element={<AdapterManager />} />
          </Route>
          {/* Unprefixed → company-prefixed redirects. INVARIANT: every top-level
              board page in boardRoutes() that a link or the Sidebar can point at
              without a company prefix must have a matching entry here, or it
              falls through to the ":companyPrefix" catch-all below and renders
              "Company not found" (the segment gets read as a company prefix).
              When you add a board page, add it here AND in the Sidebar. */}
          <Route path="companies" element={<UnprefixedBoardRedirect />} />
          {/* La app propia de LMTM (fase C1): shell y pantallas nuestras. */}
          <Route element={<Shell />}>
            <Route path="hoy" element={<HoyApp />} />
            {/* 20/11: Aprobaciones y Pendientes son una sola sección. */}
            <Route path="aprobaciones" element={<Navigate to="/decisiones?vista=aprobar" replace />} />
            <Route path="decisiones" element={<PendientesApp />} />
            <Route path="clientes" element={<ClientesApp />} />
            <Route path="clientes/:slug" element={<ClienteApp />} />
            <Route path="clientes/:slug/:seccion" element={<ClienteApp />} />
            <Route path="trabajo" element={<TrabajoApp />} />
            <Route path="biblioteca" element={<BibliotecaApp />} />
            <Route path="actividad" element={<ActividadApp />} />
            <Route path="agentes" element={<AgentesApp />} />
            <Route path="agentes/:id" element={<AgentesApp />} />
            <Route path="config" element={<ConfigApp />} />
            <Route path="semaforo" element={<Growth />} />
            <Route path="pauta" element={<PautaApp />} />
            <Route path="seo" element={<SeoApp />} />
            <Route path="avisos" element={<AvisosApp />} />
            {/* 20/11 (Naza): Contenido es producción y edición; el calendario de todos los clientes quedó aparte. */}
            <Route path="contenido" element={<ContenidoGeneradoApp />} />
            <Route path="contenido/calendario" element={<ContenidoApp />} />
            <Route path="contenido/despacho" element={<DespachoApp />} />
            <Route path="contenido/generado" element={<Navigate to="/contenido" replace />} />
            <Route path="produccion" element={<Navigate to="/contenido" replace />} />
            <Route path="produccion/tipos" element={<TiposDeVideoApp />} />
            <Route path="produccion/generado" element={<Navigate to="/contenido" replace />} />
            <Route path="nichos" element={<NichosApp />} />
            <Route path="inteligencia" element={<Intelligence />} />
            <Route path="licitaciones" element={<LicitacionesApp />} />
            <Route path="finanzas" element={<FinanzasApp />} />
            <Route path="whatsapp" element={<WhatsApp />} />
            {/* Ajustes que se abrían en el layout de paperclip: ahora adentro de la app. */}
            <Route path="conexiones" element={<AdsIntegrations />} />
            <Route path="preparacion" element={<PreparacionApp />} />
          </Route>
          <Route path="cartera" element={<Navigate to="/clientes" replace />} />
          <Route path="dashboard" element={<Navigate to="/hoy" replace />} />
          <Route path="dashboard/live" element={<Navigate to="/agentes" replace />} />
          <Route path="clients" element={<Navigate to="/clientes" replace />} />
          <Route path="finance" element={<Navigate to="/finanzas" replace />} />
          <Route path="intelligence" element={<Navigate to="/inteligencia" replace />} />
          <Route path="growth" element={<Navigate to="/semaforo" replace />} />
          <Route path="niches" element={<Navigate to="/nichos" replace />} />
          <Route path="readiness" element={<UnprefixedBoardRedirect />} />
          <Route path="videos" element={<Navigate to="/contenido" replace />} />
          <Route path="competitors" element={<UnprefixedBoardRedirect />} />
          <Route path="c/:slug" element={<AFichaNueva />} />
          <Route path="c/:slug/:tab" element={<AFichaNueva />} />
          <Route path="company/settings" element={<UnprefixedBoardRedirect />} />
          <Route path="company/settings/integrations/ads" element={<AConexiones />} />
          <Route path="company/settings/*" element={<UnprefixedBoardRedirect />} />
          <Route path="company/export" element={<UnprefixedBoardRedirect />} />
          <Route path="company/export/*" element={<UnprefixedBoardRedirect />} />
          <Route path="company/import" element={<UnprefixedBoardRedirect />} />
          <Route path="org" element={<UnprefixedBoardRedirect />} />
          <Route path="search" element={<UnprefixedBoardRedirect />} />
          <Route path="goals" element={<UnprefixedBoardRedirect />} />
          <Route path="goals/:goalId" element={<UnprefixedBoardRedirect />} />
          <Route path="approvals" element={<UnprefixedBoardRedirect />} />
          <Route path="approvals/pending" element={<UnprefixedBoardRedirect />} />
          <Route path="approvals/all" element={<UnprefixedBoardRedirect />} />
          <Route path="approvals/:approvalId" element={<UnprefixedBoardRedirect />} />
          <Route path="costs" element={<UnprefixedBoardRedirect />} />
          <Route path="activity" element={<UnprefixedBoardRedirect />} />
          <Route path="inbox" element={<UnprefixedBoardRedirect />} />
          <Route path="inbox/:tab" element={<UnprefixedBoardRedirect />} />
          <Route path="design-guide" element={<UnprefixedBoardRedirect />} />
          <Route path="plugins/:pluginId" element={<UnprefixedBoardRedirect />} />
          <Route path="issues" element={<UnprefixedBoardRedirect />} />
          <Route path="issues/:issueId" element={<UnprefixedBoardRedirect />} />
          <Route path="routines" element={<UnprefixedBoardRedirect />} />
          <Route path="routines/:routineId" element={<UnprefixedBoardRedirect />} />
          <Route path="u/:userSlug" element={<UnprefixedBoardRedirect />} />
          <Route path="skills/*" element={<UnprefixedBoardRedirect />} />
          <Route path="settings" element={<LegacySettingsRedirect />} />
          <Route path="settings/*" element={<LegacySettingsRedirect />} />
          <Route path="agents" element={<UnprefixedBoardRedirect />} />
          <Route path="agents/all" element={<UnprefixedBoardRedirect />} />
          <Route path="agents/active" element={<UnprefixedBoardRedirect />} />
          <Route path="agents/paused" element={<UnprefixedBoardRedirect />} />
          <Route path="agents/error" element={<UnprefixedBoardRedirect />} />
          <Route path="agents/new" element={<UnprefixedBoardRedirect />} />
          <Route path="agents/:agentId" element={<UnprefixedBoardRedirect />} />
          <Route path="agents/:agentId/:tab" element={<UnprefixedBoardRedirect />} />
          <Route path="agents/:agentId/runs/:runId" element={<UnprefixedBoardRedirect />} />
          <Route path="projects" element={<UnprefixedBoardRedirect />} />
          <Route path="projects/:projectId" element={<UnprefixedBoardRedirect />} />
          <Route path="projects/:projectId/overview" element={<UnprefixedBoardRedirect />} />
          <Route path="projects/:projectId/issues" element={<UnprefixedBoardRedirect />} />
          <Route path="projects/:projectId/issues/:filter" element={<UnprefixedBoardRedirect />} />
          <Route path="projects/:projectId/workspaces" element={<UnprefixedBoardRedirect />} />
          <Route path="projects/:projectId/workspaces/:workspaceId" element={<UnprefixedBoardRedirect />} />
          <Route path="projects/:projectId/configuration" element={<UnprefixedBoardRedirect />} />
          <Route path="workspaces" element={<UnprefixedBoardRedirect />} />
          <Route path="execution-workspaces/:workspaceId" element={<UnprefixedBoardRedirect />} />
          <Route path="execution-workspaces/:workspaceId/services" element={<UnprefixedBoardRedirect />} />
          <Route path="execution-workspaces/:workspaceId/configuration" element={<UnprefixedBoardRedirect />} />
          <Route path="execution-workspaces/:workspaceId/runtime-logs" element={<UnprefixedBoardRedirect />} />
          <Route path="execution-workspaces/:workspaceId/issues" element={<UnprefixedBoardRedirect />} />
          <Route path="execution-workspaces/:workspaceId/routines" element={<UnprefixedBoardRedirect />} />
          {/* Hoy va sin la barra de paperclip: es una pantalla para el
              celular, con el sistema de diseño de LMTM (skill lmtm-diseno). */}
          <Route path=":companyPrefix/hoy" element={<Navigate to="/hoy" replace />} />
          <Route path=":companyPrefix/cartera" element={<Navigate to="/clientes" replace />} />
          <Route path=":companyPrefix" element={<Layout />}>
            {boardRoutes()}
          </Route>
          <Route path="*" element={<Shell><NoExiste /></Shell>} />
        </Route>
      </Routes>
      <OnboardingWizard />
    </Suspense>
  );
}
