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
        return 1;
      }),
    },
  };
});

const { runAllAdsSync } = await import("../services/ads-autosync.js");
const { adsConnections, clients } = await import("@paperclipai/db");

/** select().from(tabla)[.where()[.limit()]] → las filas de esa tabla. */
const dbCon = (porTabla: (tabla: unknown) => unknown[]) => ({
  select: () => ({
    from: (tabla: unknown) => {
      const filas = porTabla(tabla);
      const q = Object.assign(Promise.resolve(filas), { limit: async () => filas });
      return Object.assign(Promise.resolve(filas), { where: () => q });
    },
  }),
  insert: () => ({ values: async () => undefined }),
  update: () => ({ set: () => ({ where: async () => undefined }) }),
});

describe("sync diario de pauta", () => {
  it("trae campañas, conjuntos, creativos e insights de cada cuenta", async () => {
    vi.useFakeTimers();
    const db = dbCon((tabla) =>
      tabla === adsConnections ? [{ id: "c1" }]
        : tabla === clients ? [{ id: "y", pagina: "999" }, { id: "z", pagina: "555" }]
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
  });
});
