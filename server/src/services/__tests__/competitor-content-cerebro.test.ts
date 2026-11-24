// Las ideas de LMTM salían todas sobre el píxel (24/11): el contexto se cortaba en
// 2.500 caracteres, antes de las lecciones del equipo, y entraban alertas de operación.
import { describe, expect, it } from "vitest";
import { cerebroParaIdeas, destinoDeIdeas, ENCABEZADO_REVIEW, reviewVencida, type SrTask } from "../competitor-content.js";
import { memoriaEnTexto } from "../cerebro.js";

const ahora = new Date("2026-11-24T12:00:00Z");
const nota = (key: string, kind: string, content: string, pinned = false, confidence = "0.9") =>
  ({ key, kind, content, pinned, confidence, updatedAt: "2026-11-20T00:00:00Z" });

describe("cerebroParaIdeas", () => {
  const leccion = "- **Cero tracking/debugging pixel genérico**: el equipo las borró todas.";
  const feedback = `Feedback Super Redes (auto, 2026-11-24)\n${"x".repeat(3000)}\n${leccion}`;
  const texto = cerebroParaIdeas([
    nota("enfoque-tecnico", "context", "E".repeat(4000), true),
    nota("super-redes-feedback", "context", feedback, true),
    nota("content-review-posts", "context", "R".repeat(1200), true),
    nota("decisor", "fact", "Decisor: NO CARGADO. Pedí que lo carguen.", true),
    nota("competencia-nov", "fact", "LA IDEA rinde 2x con un carrusel emocional."),
    nota("quiebre-tracking", "risk", "Clics sin leads = problema de Pixel."),
    nota("script-caido", "event", "Se cayó el trigger del Cronopost."),
    nota("perfil-nicho", "preference", "Perfil derivado del nicho.", false, "0.6"),
  ], ahora);

  it("trae el feedback entero, con las lecciones del final", () => {
    expect(texto).toContain(leccion);
  });
  it("deja entrar lo que no está fijado y recorta las notas largas", () => {
    expect(texto).toContain("LA IDEA rinde 2x");
    expect(texto).toContain(`${"E".repeat(1499)}…`);
    expect(texto).not.toContain("E".repeat(1500));
    expect(texto).not.toContain("R".repeat(400));
  });
  it("no trae alertas de operación ni el decisor", () => {
    expect(texto).not.toMatch(/Pixel|Cronopost|Decisor/);
  });
  it("marca los supuestos y avisa", () => {
    expect(texto).toContain("- [preference] SUPUESTO: Perfil derivado del nicho.");
    expect(texto.startsWith("ATENCIÓN")).toBe(true);
  });
});

describe("memoriaEnTexto (lo que leen el chat y lmtmGetClientBrain)", () => {
  it("tres notas fijadas largas no dejan afuera al resto, y las alertas sí entran", () => {
    const texto = memoriaEnTexto([
      nota("enfoque-tecnico", "context", "E".repeat(4000), true),
      nota("super-redes-feedback", "context", "F".repeat(2200), true),
      nota("content-review-posts", "context", "R".repeat(1200), true),
      nota("saldo", "risk", "La cuenta se queda sin saldo el viernes."),
    ], undefined, ahora);
    expect(texto).toContain("La cuenta se queda sin saldo el viernes.");
    expect(texto).toContain("F".repeat(2200));
  });
});

describe("destinoDeIdeas", () => {
  const idea = (o: Partial<SrTask>): SrTask =>
    ({ name: "idea", ours: true, aprobacion: null, estado: null, objetivo: null, enCurso: false, cerrada: false, creada: null, vencida: false, pedida: false, score: null, devolucion: null, ...o });
  const hoy = Date.parse("2026-11-24T12:00:00Z");
  const haceDias = (d: number) => hoy - d * 86_400_000;

  it("abierta, sin tocar y de más de 30 días vence: no es pendiente ni descarte", () => {
    const d = destinoDeIdeas([idea({ creada: haceDias(45) }), idea({ creada: haceDias(10) })], hoy);
    expect(d.vencidas).toHaveLength(1);
    expect(d.pending).toBe(1);
    expect(d.cerradas).toHaveLength(0);
  });
  it("con puntuación o devolución no vence: el equipo la miró", () => {
    const d = destinoDeIdeas([idea({ creada: haceDias(45), score: 3 }), idea({ creada: haceDias(45), devolucion: "falta el dato" })], hoy);
    expect(d.vencidas).toHaveLength(0);
    expect(d.pending).toBe(2);
  });
  it("cerrada con la etiqueta de vencida sigue siendo vencida, no descarte del equipo", () => {
    const d = destinoDeIdeas([idea({ cerrada: true, vencida: true, creada: haceDias(45) })], hoy);
    expect(d.vencidas).toHaveLength(1);
    expect(d.cerradas).toHaveLength(0);
  });
  it("pedir la pieza es adoptarla aunque sea vieja", () => {
    const d = destinoDeIdeas([idea({ pedida: true, creada: haceDias(45) })], hoy);
    expect(d.taken).toHaveLength(1);
    expect(d.vencidas).toHaveLength(0);
  });

  it("cerrada sin tomar es descarte, no pendiente", () => {
    const d = destinoDeIdeas([idea({ cerrada: true }), idea({ cerrada: true }), idea({})]);
    expect(d.cerradas).toHaveLength(2);
    expect(d.pending).toBe(1);
  });
  it("en curso en ClickUp cuenta como tomada", () => {
    const d = destinoDeIdeas([idea({ enCurso: true })]);
    expect(d.taken).toHaveLength(1);
    expect(d.pending).toBe(0);
  });
  it("cerrada pero aprobada o producida no es descarte", () => {
    const d = destinoDeIdeas([idea({ cerrada: true, aprobacion: "APROBADO " }), idea({ cerrada: true, estado: "VIVO" })]);
    expect(d.approved).toHaveLength(1);
    expect(d.taken).toHaveLength(1);
    expect(d.cerradas).toHaveLength(0);
  });
});

describe("reviewVencida", () => {
  const t = (iso: string) => Date.parse(iso);
  const actual = `${ENCABEZADO_REVIEW}\n- Rubro: agencia`;
  it("rehace las armadas de otra forma aunque sean de hoy", () => {
    expect(reviewVencida("2026-11-24T15:18:00Z", "Review de contenido (de sus posteos en ClickUp):\n- Rubro: píxel", t("2026-11-24T16:00:00Z"))).toBe(true);
    expect(reviewVencida("2026-11-24T20:00:00Z", actual, t("2026-11-25T00:00:00Z"))).toBe(false);
  });
  it("después se rehace cada 30 días", () => {
    expect(reviewVencida("2026-11-24T20:00:00Z", actual, t("2026-12-20T00:00:00Z"))).toBe(false);
    expect(reviewVencida("2026-11-24T20:00:00Z", actual, t("2026-12-26T00:00:00Z"))).toBe(true);
  });
});
