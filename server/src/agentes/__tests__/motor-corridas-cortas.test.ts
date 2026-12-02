// 18/11: con el plan semanal de MiniMax daban ~25 corridas por día para 12 agentes, y una
// corrida de 30 a 56 turnos gastaba 2 a 5 M de tokens releyendo el contexto. Estos tests
// cuidan el tope por corrida y la vara de "cuota ajustada".
import { describe, expect, it } from "vitest";
import { anotarOmision, AVISOS_QUE_NO_DESPIERTAN, consignaDeTurnos, conTopeDeTurnos, CUOTA_AJUSTADA, demasiadosCortes, OMISION_VIGENTE_MS, rastroDeCorte, SEGUNDOS_MAX, sesionDeSalida, textoFrenada, TURNOS_MAX } from "../motor.js";

describe("corte por reloj", () => {
  it("el reloj acompaña al tope de turnos y no achica uno más largo", () => {
    expect(conTopeDeTurnos({ timeoutSec: 1200 }).timeoutSec).toBe(SEGUNDOS_MAX);
    expect(conTopeDeTurnos({}).timeoutSec).toBe(SEGUNDOS_MAX);
    expect(conTopeDeTurnos({ timeoutSec: 5400 }).timeoutSec).toBe(5400);
  });
  it("saca de la salida la última sesión, para retomarla", () => {
    const a = "11111111-1111-4111-8111-111111111111";
    const b = "22222222-2222-4222-8222-222222222222";
    expect(sesionDeSalida(`{"type":"system","session_id":"${a}"}\n{"type":"system","session_id":"${b}"}\n`)).toBe(b);
    expect(sesionDeSalida("sin nada")).toBeNull();
  });
});

// 24/11: el motor no decía por qué no corría; cinco controles seguidos lo anotaron como «inferencia».
describe("por qué no corre un agente", () => {
  it("«desde» es cuándo empezó el freno: no se mueve mientras el motivo sigue, sí cuando cambia o se cortó", () => {
    const m = new Map<string, { motivo: string; tarea: string | null; desde: number; visto: number }>();
    anotarOmision(m, "milo", "llm.ritmo_semanal", "LMTM-1", 1_000);
    anotarOmision(m, "milo", "llm.ritmo_semanal", "LMTM-1", 1_000 + 5 * 60_000);
    expect(m.get("milo")).toMatchObject({ desde: 1_000, visto: 1_000 + 5 * 60_000 });
    anotarOmision(m, "milo", "llm.cuota_agotada", "LMTM-1", 2_000_000);
    expect(m.get("milo")).toMatchObject({ motivo: "llm.cuota_agotada", desde: 2_000_000 });
    // Corrió en el medio y lo vuelven a frenar por lo mismo horas después: es otro freno.
    const tarde = 2_000_000 + OMISION_VIGENTE_MS + 1;
    anotarOmision(m, "milo", "llm.cuota_agotada", "LMTM-2", tarde);
    expect(m.get("milo")).toMatchObject({ desde: tarde, tarea: "LMTM-2" });
  });
});

describe("tope de cortes seguidos", () => {
  const corte = "max_turns_exhausted";
  it("frena al segundo corte seguido (el anterior también cortado)", () => {
    expect(demasiadosCortes([corte, null])).toBe(true);
  });
  it("no frena si en el medio hubo una corrida buena, otra falla o es la primera corrida", () => {
    expect(demasiadosCortes([null, corte])).toBe(false);
    expect(demasiadosCortes(["timeout", corte])).toBe(false);
    expect(demasiadosCortes([])).toBe(false);
  });
  it("las colgadas se cuentan aparte: frena a la segunda seguida y no se suman con los cortes (23/11)", () => {
    expect(demasiadosCortes(["timeout"], "timeout")).toBe(true);
    expect(demasiadosCortes([corte], "timeout")).toBe(false);
    expect(demasiadosCortes([], "timeout")).toBe(false);
  });
});

describe("rastro de una corrida cortada", () => {
  const ev = (content: unknown[]) => JSON.stringify({ type: "assistant", message: { content } });
  it("junta herramientas y los últimos textos, tolerando la primera línea cortada", () => {
    const salida = ['ype":"assistant","mess', ev([{ type: "text", text: "Miro las campañas" }, { type: "tool_use", name: "mcp__lmtm__lmtmCliente" }]),
      JSON.stringify({ type: "user" }), ev([{ type: "tool_use", name: "mcp__lmtm__lmtmCliente" }]), ev([{ type: "text", text: "Falta el CPL de Google" }])].join("\n");
    const r = rastroDeCorte(salida)!;
    expect(r).toContain("lmtmCliente ×2");
    expect(r).toContain("Falta el CPL de Google");
    expect(r).toContain(`${TURNOS_MAX} turnos`);
  });
  it("sin nada útil no comenta", () => {
    expect(rastroDeCorte("basura\n{}")).toBeNull();
  });
});
import { puntosAdelantado, vaAdelantado, type EstadoCuota } from "../../services/cuota-llm.js";

describe("tope de turnos por corrida", () => {
  it("baja al tope lo que lo pasa y respeta lo que ya es menor", () => {
    expect(conTopeDeTurnos({ maxTurnsPerRun: 45 }).maxTurnsPerRun).toBe(TURNOS_MAX);
    expect(conTopeDeTurnos({ maxTurnsPerRun: 12 }).maxTurnsPerRun).toBe(12);
    expect(conTopeDeTurnos({}).maxTurnsPerRun).toBe(TURNOS_MAX);
  });

  it("no toca el resto de la config del agente", () => {
    const c = conTopeDeTurnos({ maxTurnsPerRun: 45, model: "MiniMax-M3.1-Flash", env: { A: "1" } });
    expect(c.model).toBe("MiniMax-M3.1-Flash");
    expect(c.env).toEqual({ A: "1" });
  });

  it("la consigna pide dejar escrito lo hecho antes del tope, y avisa si es continuación", () => {
    expect(consignaDeTurnos(false)).toContain(`${TURNOS_MAX} turnos`);
    expect(consignaDeTurnos(false)).not.toContain("se cortó");
    expect(consignaDeTurnos(true)).toContain("se cortó por el tope de turnos");
    // 02/12: la que cortó un deploy arranca sin comentario propio: tiene que mirar qué quedó hecho antes de repetir.
    expect(consignaDeTurnos(true)).toMatch(/se reinició el servidor[^]*fijate qué quedó hecho/);
  });
});

describe("puntos adelantados de la cuota semanal", () => {
  const SEMANA = 7 * 86_400_000;
  const inicio = Date.UTC(2026, 10, 16, 0); // domingo 15/11 21:00 en Buenos Aires
  const e = (restante: number): EstadoCuota => ({ semana: { inicio, fin: inicio + SEMANA, restante }, ventana: { fin: inicio, restante: 1 } });

  it("el caso del 17/11: 33% usado con 26,5% transcurrido = 6,5 puntos (ajustada, sin freno semanal)", () => {
    const ahora = inicio + 0.265 * SEMANA;
    expect(puntosAdelantado(e(0.67), ahora)).toBeCloseTo(0.065, 3);
    expect(puntosAdelantado(e(0.67), ahora) >= CUOTA_AJUSTADA).toBe(true);
    expect(vaAdelantado(e(0.67), ahora)).toBe(false);
  });

  it("en ritmo no hay ajuste; con 10 puntos de más frena el ritmo semanal", () => {
    const ahora = inicio + 0.5 * SEMANA;
    expect(puntosAdelantado(e(0.5), ahora)).toBeCloseTo(0, 5);
    expect(vaAdelantado(e(0.39), ahora)).toBe(true);
  });
});

describe("comentarios del motor que no despiertan al agente (20/11)", () => {
  const noDespierta = (t: string) => new RegExp(AVISOS_QUE_NO_DESPIERTAN).test(t);
  it("los avisos que escribe el motor no reviven una tarea en revisión", () => {
    const rastro = rastroDeCorte(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Miro la cuenta" }] } }))!;
    expect(noDespierta(rastro)).toBe(true);
    expect(noDespierta(textoFrenada())).toBe(true);
    expect(noDespierta(textoFrenada(true))).toBe(true);
    expect(noDespierta("Pasada a «en revisión»: hoy no se puede hacer")).toBe(true);
  });
  it("el comentario de una persona sí la despierta", () => {
    expect(noDespierta("Seguí con esto, ya cargué la clave.")).toBe(false);
    expect(noDespierta("Ojo: La corrida se cortó por el tope, pero ya está")).toBe(false); // solo al principio
  });
});
