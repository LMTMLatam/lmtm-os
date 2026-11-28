// El ciclo diario tiene que traer TODAS las partes de cada cuenta. Ya pasó dos
// veces que una quedó solo en el botón manual y se congeló sin que nadie lo
// viera: creativos (11/8) y conjuntos (06/10, estado y presupuesto de agosto).
import { describe, expect, it, vi } from "vitest";

const llamadas: string[] = [];
vi.mock("../services/ads/aggregator.js", () => {
  const parte = (nombre: string) => vi.fn(async () => {
    llamadas.push(nombre);
    return 1;
  });
  return {
    adsAggregator: {
      syncCampaigns: parte("campaigns"),
      syncAdsets: parte("adsets"),
      syncCreatives: parte("creatives"),
      syncInsights: parte("insights"),
      syncAudience: parte("audience"),
      syncOrganic: parte("organic"),
      syncOrganicDePagina: vi.fn(async (_db: unknown, o: { pageId: string }) => {
        llamadas.push(`pagina:${o.pageId}`);
        if (o.pageId === "777") throw new Error("(#10) sin permiso");
        return 1;
      }),
    },
  };
});

const { runAllAdsSync, claveSync, mensajeDe } = await import("../services/ads-autosync.js");
const { adsConnections, clients } = await import("@paperclipai/db");

/** select().from(tabla)[.where()[.limit()]] → las filas de esa tabla. */
const anotados: Array<Record<string, unknown>> = [];
const dbCon = (porTabla: (tabla: unknown) => unknown[]) => ({
  select: () => ({
    from: (tabla: unknown) => {
      const filas = porTabla(tabla);
      const limite = Object.assign(Promise.resolve(filas), { limit: async () => filas });
      const q = Object.assign(Promise.resolve(filas), { limit: async () => filas, orderBy: () => limite });
      return Object.assign(Promise.resolve(filas), { where: () => q });
    },
  }),
  insert: () => ({ values: async (v: Record<string, unknown>) => { anotados.push(v); } }),
  update: () => ({ set: () => ({ where: async () => undefined }) }),
});

describe("sync diario de pauta", () => {
  it("trae campañas, conjuntos, creativos e insights de cada cuenta", async () => {
    vi.useFakeTimers();
    const db = dbCon((tabla) =>
      tabla === adsConnections ? [{ id: "c1", companyId: "e" }]
        : tabla === clients ? [{ id: "y", pagina: "999" }, { id: "z", pagina: "555" }, { id: "w", pagina: "777" }]
          : [{ id: "m1", connectionId: "c1", companyId: "e", clientId: "x", platform: "meta", adAccountId: "act_1", pageId: "555" }]);
    const corrida = runAllAdsSync(db as never);
    await vi.runAllTimersAsync();
    const r = await corrida;
    vi.useRealTimers();
    expect(r.ok).toBe(1);
    for (const p of ["campaigns", "adsets", "creatives", "insights"]) expect(llamadas).toContain(p);
    // 27/11: la página suelta de un cliente sin cuenta se lee; la que ya está en un mapeo, no dos veces.
    expect(llamadas).toContain("pagina:999");
    expect(llamadas).not.toContain("pagina:555");
    // La falla de una página suelta queda donde la lee la salud de fuentes, no solo en la consola.
    const log = anotados.find((v) => (v.metadata as { adAccountId?: string })?.adAccountId === "pagina:777");
    expect(log).toMatchObject({ clientId: "w", status: "completed", metadata: { partesFallidas: { organico: "(#10) sin permiso" } } });
    expect(anotados.find((v) => (v.metadata as { adAccountId?: string })?.adAccountId === "pagina:999")?.metadata).not.toHaveProperty("partesFallidas");
  });

  it("28/11: el registro lleva la causa de Postgres adelante, no el SQL de drizzle", () => {
    const e = new Error(`Failed query: insert into "ads_creatives" ${"($1),".repeat(2000)}`, { cause: new Error("duplicate key value violates unique constraint") });
    expect(mensajeDe(e).slice(0, 300)).toContain("duplicate key");
    expect(mensajeDe("texto")).toBe("texto");
  });

  it("28/11: al retomar un ciclo cortado por un deploy, no repite lo ya hecho y sigue con el resto", async () => {
    llamadas.length = 0;
    vi.useFakeTimers();
    const db = dbCon((tabla) =>
      tabla === adsConnections ? [{ id: "c1", companyId: "e" }]
        : tabla === clients ? [{ id: "y", pagina: "999" }, { id: "w", pagina: "888" }]
          : [
            { id: "m1", connectionId: "c1", companyId: "e", clientId: "x", platform: "meta", adAccountId: "act_1", pageId: null },
            { id: "m2", connectionId: "c1", companyId: "e", clientId: "v", platform: "meta", adAccountId: "act_2", pageId: null },
          ]);
    const corrida = runAllAdsSync(db as never, { saltear: new Set([claveSync("x", "act_1"), claveSync("y", "pagina:999")]) });
    await vi.runAllTimersAsync();
    const r = await corrida;
    vi.useRealTimers();
    expect(r.ok).toBe(1);
    expect(llamadas.filter((l) => l === "campaigns")).toHaveLength(1);
    expect(llamadas).not.toContain("pagina:999");
    expect(llamadas).toContain("pagina:888");
  });
});
