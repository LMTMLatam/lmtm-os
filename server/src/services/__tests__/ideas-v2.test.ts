import { describe, expect, it } from "vitest";
import { copyDelPosteo, jsonConSaltosEscapados, loQueSePublica, fallasDeIdea, familiaDeFormato, formatoQueToca, ideasV2Para, repetidaDe, sinRevisar, soloDeForma, topeDePendientes } from "../ideas-v2.js";

describe("ideas v2", () => {
  it("apagado si no se prende, y se prende por cliente", () => {
    expect(ideasV2Para("sustenta", undefined)).toBe(false);
    expect(ideasV2Para("sustenta", "off")).toBe(false);
    expect(ideasV2Para("sustenta", "todos")).toBe(true);
    expect(ideasV2Para("sustenta", "brachetta, SUSTENTA")).toBe(true);
    expect(ideasV2Para("dunod", "brachetta,sustenta")).toBe(false);
  });

  it("reconoce el mismo tema dicho con otras palabras, que es lo que el equipo marca como repetitivo", () => {
    const previos = [
      "Lo que un técnico con 30 años de experiencia ve en tu batería (y vos no)",
      "Caso industrial: cómo una nave logística de Rosario optimizó su control térmico con burletes a medida",
    ];
    expect(repetidaDe("POV: el técnico con experiencia te muestra lo que ve en tu batería", previos)).toBe(previos[0]);
    expect(repetidaDe("Caso industrial: una nave logística optimizó el control térmico con burletes", previos)).toBe(previos[1]);
    expect(repetidaDe("Cómo guardar el auto en vacaciones sin que se descargue", previos)).toBeNull();
    expect(repetidaDe("Posteo 138", ["Posteo 137"])).toBeNull();
  });

  it("el formato que toca sigue la mezcla de lo que el cliente publica", () => {
    expect(familiaDeFormato("Photo Post")).toBe("placa");
    expect(familiaDeFormato("Clip corto")).toBe("video");
    expect(familiaDeFormato("Tips y Trucos")).toBe("carrusel");
    // Publica sobre todo placas y el agente venía proponiendo reels: toca placa.
    expect(formatoQueToca({ placa: 20, carrusel: 15, video: 5 }, { placa: 0, carrusel: 4, video: 6 })).toBe("placa");
    expect(formatoQueToca({ placa: 20, carrusel: 15, video: 5 }, { placa: 6, carrusel: 0, video: 1 })).toBe("carrusel");
    expect(formatoQueToca({ placa: 2, carrusel: 1, video: 0 }, { placa: 0, carrusel: 0, video: 0 })).toBeNull();
  });

  it("frena por lo que el equipo no revisó de esta versión, no por lo viejo", () => {
    const ahora = 1_800_000_000_000;
    const i = (source: string, dias: number, r: { aprobacion?: string; puntaje?: number } = {}) => ({ source, at: new Date(ahora - dias * 86_400_000), aprobacion: r.aprobacion ?? null, puntaje: r.puntaje ?? null });
    const ideas = [...Array.from({ length: 56 }, () => i("ai-daily", 3)), i("ai-daily-v2", 1), i("ai-daily-v2", 2), i("ai-daily-v2", 2, { aprobacion: "APROBADO" }), i("ai-daily-v2", 2, { puntaje: 3 }), i("ai-daily-v2", 45)];
    expect(sinRevisar(ideas, ahora)).toBe(2);
  });

  it("separa el caption listo para publicar del resto de la idea", () => {
    const copy = "IDEA: mostrar el control de la batería.\nCOPY DEL POSTEO: ¿Tu batería avisa antes de dejarte? Pasá y la medimos gratis.\n#baterias\nPLACA: Texto: La medimos gratis / Visual: foto del taller\nCTA: Escribinos";
    expect(copyDelPosteo(copy)).toBe("¿Tu batería avisa antes de dejarte? Pasá y la medimos gratis.\n#baterias");
    expect(copyDelPosteo("IDEA: algo sin caption")).toBeNull();
  });

  it("el control de datos mira lo que se publica, no la explicación para el equipo", () => {
    const copy = "IDEA: ángulo que a un competidor le rindió 2×.\nCOPY DEL POSTEO: Guardia de 7 a 23.\nSLIDES:\nSLIDE 1 — Texto: Hola\nANGULO: emocion";
    expect(loQueSePublica(copy)).toBe("COPY DEL POSTEO: Guardia de 7 a 23.\nSLIDES:\nSLIDE 1 — Texto: Hola");
  });

  it("lee la respuesta del modelo aunque traiga saltos de línea crudos dentro del texto", () => {
    const crudo = '[{"kind":"posteo","title":"Hola","copy":"IDEA: uno\nCOPY DEL POSTEO: dos\\n tres"}]';
    expect(() => JSON.parse(crudo)).toThrow();
    expect(JSON.parse(jsonConSaltosEscapados(crudo))[0].copy).toBe("IDEA: uno\nCOPY DEL POSTEO: dos\n tres");
  });

  it("y aunque cite la ficha con comillas sin escapar", () => {
    const crudo = '[{"copy":"DATOS USADOS:\n- "desde la matriz" y "hasta la pieza"","format":"Carrusel"}]';
    expect(JSON.parse(jsonConSaltosEscapados(crudo))[0]).toEqual({ copy: 'DATOS USADOS:\n- "desde la matriz" y "hasta la pieza"', format: "Carrusel" });
  });

  it("en un video, el copy termina donde empieza el guion", () => {
    const copy = "Un caption corto y listo para publicar en la cuenta.";
    for (const sigue of ["ESCENA 1 — El asesor mira a cámara", "HOOK:\n«¿Norte o sur?»", "DURACIÓN OBJETIVO: 40 segundos", "GUION: uno", "TIPO: Comercial"]) {
      expect(copyDelPosteo(`IDEA: x\nCOPY DEL POSTEO: ${copy}\n${sigue}`)).toBe(copy);
    }
  });

  it("distingue lo que se arregla completando la idea de lo que pide otra", () => {
    const c = { previos: ["Cómo elegir el fuelle de dirección"], publicado: [], ideas: [], formato: null, tope: 8, sinRevisar: 0 };
    const copy = "COPY DEL POSTEO: Un caption corto y listo para publicar en la cuenta.";
    expect(soloDeForma(fallasDeIdea({ title: "Tres sistemas, una misión", format: "Carrusel", copy }, c))).toBe(true);
    expect(soloDeForma(fallasDeIdea({ title: "Cómo elegir el fuelle de dirección", format: "Carrusel", copy }, c))).toBe(false);
    expect(soloDeForma([])).toBe(false);
  });

  it("un carrusel sin el texto de las placas no pasa", () => {
    const c = { previos: [], publicado: [], ideas: [], formato: null, tope: 8, sinRevisar: 0 };
    const copy = "COPY DEL POSTEO: Un caption corto y listo para publicar en la cuenta.";
    expect(fallasDeIdea({ title: "Tres pasos para ordenar el patrimonio", format: "Carrusel", copy }, c)).toHaveLength(1);
    expect(fallasDeIdea({ title: "Tres pasos para ordenar el patrimonio", format: "Carrusel", copy: copy + "\nSLIDES:\nSLIDE 1 — Texto: Hola" }, c)).toEqual([]);
  });

  it("dice qué incumple una idea, sin llamar a ningún modelo", () => {
    const c = { previos: ["5 señales de que tu batería está por fallar"], publicado: [], ideas: [], formato: "placa" as const, tope: 8, sinRevisar: 0 };
    const buena = { title: "Cómo guardar el auto en vacaciones sin que se descargue", format: "Post", copy: "COPY DEL POSTEO: Antes de irte, desconectá el borne negativo y avisanos si querés que la revisemos.\nCTA: Escribinos" };
    expect(fallasDeIdea(buena, c)).toEqual([]);
    const mala = { title: "Las 5 señales de que tu batería va a fallar", format: "Reel", copy: "IDEA: sin caption" };
    expect(fallasDeIdea(mala, c)).toHaveLength(3);
  });
});
