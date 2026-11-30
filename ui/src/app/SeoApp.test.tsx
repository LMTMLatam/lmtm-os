// @vitest-environment jsdom
// La sección «SEO y Google Ads» (30/11): una fila de GEO medida guarda { nombrado, posicion } sin clics y dejaba la
// pantalla entera en blanco.

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const geo = {
  id: "g1", clientId: "c1", cliente: "SERRAT", area: "geo", tipo: "hallazgo", estado: "hecho", fuente: "geo",
  titulo: "«¿Qué distribuidor de autopartes en Rosario tiene fuelles?» en ChatGPT: te nombra en el lugar 1",
  porque: "ChatGPT nombra a SERRAT.", keywords: [], url: null, gravedad: "baja", resueltoAt: null,
  datos: { inicial: { nombrado: true, posicion: 1 }, ultimo: { nombrado: true, posicion: 1 } },
  medicion: { veredicto: "sin_datos" }, createdAt: "2026-11-30T04:58:00Z", updatedAt: "2026-11-30T04:58:00Z",
};

vi.mock("../api/client", () => ({
  api: {
    get: vi.fn(async (path: string) =>
      path.startsWith("/seo/registro") ? { filas: [geo], clientes: [{ id: "c1", nombre: "SERRAT" }] } : { semanas: [], conteos: [] }),
  },
}));

import { SeoApp } from "./SeoApp";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("SEO y Google Ads", () => {
  let container: HTMLDivElement;
  beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); });
  afterEach(() => { container.remove(); });

  it("dibuja una fila de GEO medida, que no tiene clics", async () => {
    const root = createRoot(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => { root.render(<QueryClientProvider client={qc}><SeoApp /></QueryClientProvider>); });
    for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    const t = container.textContent ?? "";
    expect(t).toContain("te nombra en el lugar 1");
    expect(t).toContain("Lugar en la respuesta 1 → 1");
    expect(t).not.toContain("clics");
    root.unmount();
  });
});
