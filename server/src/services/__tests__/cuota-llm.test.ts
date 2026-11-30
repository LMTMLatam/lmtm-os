import { afterEach, describe, expect, it, vi } from "vitest";
const resolver = vi.fn(async (_companyId: string, cfg: Record<string, unknown>) => ({
  config: { ...cfg, env: { ...(cfg.env as Record<string, unknown>), ANTHROPIC_API_KEY: "clave-del-secreto" } }, secretKeys: new Set<string>(), manifest: [],
}));
vi.mock("../secrets.js", () => ({ secretService: () => ({ resolveAdapterConfigForRuntime: resolver }) }));

import {
  anotarArranque, arrancadasUltimaHora, asegurarClaveDelPlan, olvidarClavesDelPlan, corteParaDespertar, cuotaPausadaHasta, estadoCuota, leerEstado, motivoDeCorte, olvidarArranques, olvidarPausas, pausarPorCuota,
  proveedorDe, resetDe, SONDEO_MS, vaAdelantado,
  type EstadoCuota,
} from "../cuota-llm.js";

const MINIMAX = "https://api.minimax.io/anthropic";
const DIA = 24 * 3600_000;
// Semana real del plan: domingo 18/10 21:00 → domingo 25/10 21:00 (hora argentina).
const INICIO = 1792368000000;
const FIN = 1792972800000;
const estado = (restante: number, ventana = 1): EstadoCuota => ({
  semana: { inicio: INICIO, fin: FIN, restante },
  ventana: { fin: INICIO + 5 * 3600_000, restante: ventana },
});

describe("cuota del proveedor de los agentes (22/10)", () => {
  afterEach(() => { olvidarPausas(); olvidarArranques(); });

  it("el proveedor sale del ANTHROPIC_BASE_URL del agente", () => {
    expect(proveedorDe({ env: { ANTHROPIC_BASE_URL: `${MINIMAX}/` } })).toBe(MINIMAX);
    expect(proveedorDe({ env: {} })).toBe("anthropic");
    expect(proveedorDe(null)).toBe("anthropic");
  });

  it("sin hora de reset corta hasta el próximo sondeo; con hora, hasta esa hora", () => {
    const ahora = Date.UTC(2026, 9, 22, 12);
    expect(pausarPorCuota(MINIMAX, null, ahora).getTime()).toBe(ahora + SONDEO_MS);
    expect(pausarPorCuota(MINIMAX, FIN, ahora).getTime()).toBe(FIN);
    expect(cuotaPausadaHasta(MINIMAX, ahora + DIA)).not.toBeNull();
    expect(cuotaPausadaHasta(MINIMAX, FIN + 1)).toBeNull();
    expect(cuotaPausadaHasta("http://127.0.0.1:4000", ahora)).toBeNull();
  });

  it("lee la respuesta real de /coding_plan/remains", () => {
    const e = leerEstado({ model_remains: [
      { model_name: "video", weekly_start_time: 1, weekly_end_time: 2, current_weekly_remaining_percent: 100, end_time: 3, current_interval_remaining_percent: 100 },
      { model_name: "general", start_time: 1792699200000, end_time: 1792713600000, weekly_start_time: INICIO, weekly_end_time: FIN,
        current_interval_remaining_percent: 100, current_weekly_remaining_percent: 0 },
    ] })!;
    expect(e.semana).toEqual({ inicio: INICIO, fin: FIN, restante: 0 });
    expect(resetDe(e)).toBe(FIN);
    expect(leerEstado({})).toBeNull();
  });

  it("la ventana de 5 h en cero también corta, hasta su fin", () => {
    expect(resetDe(estado(0.5, 0))).toBe(INICIO + 5 * 3600_000);
    expect(resetDe(estado(0.5, 0.3))).toBeNull();
  });

  it("ritmo: lo gastado no puede adelantarse a lo transcurrido de la semana (+10 %)", () => {
    const martes = INICIO + 1.5 * DIA; // ~21 % de la semana
    expect(vaAdelantado(estado(0.25), martes)).toBe(true); // gastó 75 %
    expect(vaAdelantado(estado(0.75), martes)).toBe(false); // gastó 25 %
    expect(vaAdelantado(estado(0.1), FIN - 1000)).toBe(false); // gastó 90 % casi al final
  });

  it("decisión: corte, ritmo, tope diario sin datos; lo pedido a mano pasa ritmo y tope", () => {
    const martes = INICIO + 1.5 * DIA;
    const base = { corridasHoy: 0, tope: 80, ahora: martes };
    expect(motivoDeCorte({ ...base, pausadaHasta: new Date(), fuente: "on_demand", estado: null })).toBe("llm.cuota_agotada");
    expect(motivoDeCorte({ ...base, pausadaHasta: null, fuente: "automation", estado: estado(0.25) })).toBe("llm.ritmo_semanal");
    expect(motivoDeCorte({ ...base, pausadaHasta: null, fuente: "on_demand", estado: estado(0.25) })).toBeNull();
    expect(motivoDeCorte({ ...base, pausadaHasta: null, fuente: "timer", estado: null, corridasHoy: 80 })).toBe("llm.tope_diario");
    expect(motivoDeCorte({ ...base, pausadaHasta: null, fuente: "timer", estado: null, corridasHoy: 79 })).toBeNull();
  });

  it("26/10: al abrirse la ventana, una pila de despertares no sale junta (tope por hora)", () => {
    const lunes = INICIO + 60_000; // la semana recién empieza: el ritmo deja pasar todo
    const base = { pausadaHasta: null, fuente: "automation", estado: estado(1), corridasHoy: 0, tope: 80, topeHora: 4, ahora: lunes };
    const pasan = [];
    for (let i = 0; i < 40; i++) {
      const m = motivoDeCorte({ ...base, arrancadasHora: arrancadasUltimaHora(MINIMAX, lunes) });
      if (!m) { anotarArranque(MINIMAX, lunes); pasan.push(i); }
      else expect(m).toBe("llm.tope_hora");
    }
    expect(pasan).toHaveLength(4);
    // Lo pedido a mano pasa igual; otro proveedor lleva su propia cuenta.
    expect(motivoDeCorte({ ...base, fuente: "on_demand", arrancadasHora: 4 })).toBeNull();
    expect(arrancadasUltimaHora("http://127.0.0.1:4000", lunes)).toBe(0);
    // Pasada la hora, vuelve a dejar arrancar.
    expect(arrancadasUltimaHora(MINIMAX, lunes + 60 * 60_000)).toBe(0);
  });

  it("17/11: preguntar sin arrancar no ocupa lugar del tope por hora", async () => {
    // El recovery preguntaba «¿hay cuota?» por cada tarea y cada «sí» gastaba un
    // lugar: con 4 por hora, el motor propio no consiguió arrancar en 21 h.
    const db = { execute: async () => ({ rows: [{ n: 0 }] }) } as never;
    for (let i = 0; i < 10; i++) expect(await corteParaDespertar(db, null, "automation", { anotar: false })).toBeNull();
    expect(arrancadasUltimaHora("anthropic")).toBe(0);
    // Los que sí arrancan siguen contando, y el quinto de la hora se frena.
    for (let i = 0; i < 4; i++) expect(await corteParaDespertar(db, null, "automation")).toBeNull();
    expect(await corteParaDespertar(db, null, "automation")).toBe("llm.tope_hora");
  });
});

describe("env del agente en el modo estricto de secretos (18/11)", () => {
  afterEach(() => { olvidarPausas(); olvidarClavesDelPlan(); resolver.mockClear(); vi.unstubAllGlobals(); });

  it("lee la URL guardada como {type: plain} (si no, Carlos dejaba de contar como MiniMax)", () => {
    expect(proveedorDe({ env: { ANTHROPIC_BASE_URL: { type: "plain", value: `${MINIMAX}/` } } })).toBe(MINIMAX);
  });

  it("con la clave en secret_ref no sondea: usa lo último que sondeó otro agente del mismo plan", async () => {
    const respuesta = { model_remains: [{ model_name: "MiniMax-M2", weekly_start_time: INICIO, weekly_end_time: FIN, current_weekly_remaining_percent: 40, end_time: INICIO + 5 * 3600_000, current_interval_remaining_percent: 80 }] };
    const llamadas: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => { llamadas.push(url); return new Response(JSON.stringify(respuesta), { status: 200 }); });
    const conClave = { env: { ANTHROPIC_BASE_URL: MINIMAX, ANTHROPIC_API_KEY: "clave-del-plan" } };
    const conRef = { env: { ANTHROPIC_BASE_URL: { type: "plain", value: MINIMAX }, ANTHROPIC_API_KEY: { type: "secret_ref", secretId: "x", version: "latest" } } };
    const sondeado = await estadoCuota(conClave, true);
    expect(await estadoCuota(conRef)).toEqual(sondeado);
    expect(llamadas.length).toBe(1);
  });

  it("con todos en secret_ref resuelve la clave del secreto UNA vez y sondea con ella (30/11)", async () => {
    const respuesta = { model_remains: [{ model_name: "MiniMax-M3.1-Flash", weekly_start_time: INICIO, weekly_end_time: FIN, current_weekly_remaining_percent: 70, end_time: INICIO + 5 * 3600_000, current_interval_remaining_percent: 90 }] };
    const auth: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => { auth.push(String((init?.headers as Record<string, string>)?.authorization)); return new Response(JSON.stringify(respuesta), { status: 200 }); });
    const conRef = { env: { ANTHROPIC_BASE_URL: MINIMAX, ANTHROPIC_API_KEY: { type: "secret_ref", secretId: "x", version: "latest" } } };
    expect(await estadoCuota(conRef, true)).toBeNull();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = {} as any;
    await asegurarClaveDelPlan(db, "empresa", conRef);
    await asegurarClaveDelPlan(db, "empresa", conRef);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect((await estadoCuota(conRef, true))?.semana.restante).toBeCloseTo(0.7);
    expect(auth).toEqual(["Bearer clave-del-secreto"]);
  });
});
