import { beforeAll, describe, expect, it } from "vitest";
import { avisoDeDescarte, decidirDespacho, formaDe, horaDeSalida, modoDe } from "../despacho.js";
import { leerLinkDePieza, linkDePieza } from "../publicar-meta.js";

const base = { redes: ["Instagram", "Facebook"], formato: "Post", aprobacion: "APROBADO", copy: "hola", piezaLink: "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view" };

describe("despacho propio", () => {
  it("traduce el tipo de contenido a una forma de publicar", () => {
    expect(formaDe("Post")).toBe("foto");
    expect(formaDe("Photo Post")).toBe("foto");
    expect(formaDe("Carrusel")).toBe("carrusel");
    expect(formaDe("Clip corto")).toBe("video");
    expect(formaDe("Reel")).toBe("video");
    expect(formaDe("Video Largo")).toBe("video");
    expect(formaDe("Story")).toBe("story");
    expect(formaDe("Articulo")).toBe("texto");
    expect(formaDe("Guia")).toBeNull();
    expect(formaDe(null)).toBeNull();
  });

  it("cada compuerta descarta el posteo entero y dice por qué", () => {
    const motivo = (p: Partial<typeof base>) => decidirDespacho({ ...base, ...p }, "make").descartes[0]?.motivo ?? "";
    expect(motivo({ aprobacion: "PENDIENTE" })).toMatch(/aprobado/);
    expect(motivo({ copy: "  " })).toMatch(/copy/);
    expect(motivo({ piezaLink: "No Link Found" })).toMatch(/pieza/);
    expect(motivo({ redes: [] })).toMatch(/redes/);
    expect(motivo({ formato: "Guia" })).toMatch(/Guia/);
    expect(decidirDespacho({ ...base, aprobacion: null }, "make").destinos).toEqual([]);
  });

  it("un artículo sale sin pieza y una story sin copy", () => {
    expect(decidirDespacho({ ...base, formato: "Articulo", piezaLink: null, redes: ["Facebook", "LinkedIn"] }, "make").destinos.map((d) => d.red)).toEqual(["Facebook", "LinkedIn"]);
    expect(decidirDespacho({ ...base, formato: "Story", copy: null, redes: ["Instagram"] }, "directo").destinos).toEqual([{ red: "Instagram", forma: "story", via: "meta" }]);
  });

  it("en modo make todo va a Make, y lo que Make no sabe publicar se avisa red por red", () => {
    const d = decidirDespacho({ ...base, redes: ["Instagram", "Tiktok", "LinkedIn"], formato: "Carrusel" }, "make");
    expect(d.destinos).toEqual([{ red: "Instagram", forma: "carrusel", via: "make" }]);
    expect(d.descartes.map((x) => x.red)).toEqual(["Tiktok", "LinkedIn"]);
    expect(decidirDespacho({ ...base, formato: "Story", redes: ["Instagram"] }, "make").destinos).toEqual([]);
  });

  it("en modo directo Meta lo publica LMTM-OS y el resto sigue por Make", () => {
    const d = decidirDespacho({ ...base, redes: ["Instagram", "Facebook", "LinkedIn"] }, "directo");
    expect(d.destinos.map((x) => `${x.red}:${x.via}`)).toEqual(["Instagram:meta", "Facebook:meta", "LinkedIn:make"]);
  });

  it("un posteo que solo vive en LMTM-OS no va por Make: Meta directo sí, el resto se avisa", () => {
    const d = decidirDespacho({ ...base, tareaId: "os-123", redes: ["Instagram", "LinkedIn"] }, "directo");
    expect(d.destinos).toEqual([{ red: "Instagram", forma: "foto", via: "meta" }]);
    expect(d.descartes[0]).toMatchObject({ red: "LinkedIn" });
    expect(d.descartes[0]!.motivo).toMatch(/ClickUp/);
    expect(decidirDespacho({ ...base, tareaId: "os-123" }, "make").destinos).toEqual([]);
    expect(decidirDespacho({ ...base, tareaId: "86abc" }, "make").destinos).toHaveLength(2);
  });

  it("un posteo sin horario (04:00) sale a las 09:00 de Buenos Aires", () => {
    expect(horaDeSalida(new Date("2026-12-01T07:00:00Z")).toISOString()).toBe("2026-12-01T12:00:00.000Z");
    expect(horaDeSalida(new Date("2026-12-01T21:30:00Z")).toISOString()).toBe("2026-12-01T21:30:00.000Z");
  });

  it("avisa lo que no salió, con el motivo, y calla si salió todo", () => {
    const sale = new Date("2026-12-01T12:00:00Z");
    const d = decidirDespacho({ ...base, aprobacion: "PENDIENTE" }, "make");
    expect(avisoDeDescarte("DUNOD", "Placa", sale, d, null)).toBe("DUNOD: «Placa» (mar 01/12 09:00) no salió. No estaba aprobado a la hora de salir.");
    const ok = decidirDespacho(base, "directo");
    expect(avisoDeDescarte("DUNOD", "Placa", sale, ok, { Instagram: { ok: true }, Facebook: { ok: true } })).toBeNull();
    expect(avisoDeDescarte("DUNOD", "Placa", sale, ok, { Instagram: { ok: true }, Facebook: { ok: false, error: "sin permiso" } })).toMatch(/salió a medias\. Facebook: sin permiso/);
  });

  it("sin configurar nada, el cliente está en sombra", () => {
    expect(modoDe(null)).toBe("sombra");
    expect(modoDe({ despacho: "cualquiera" })).toBe("sombra");
    expect(modoDe({ despacho: "directo" })).toBe("directo");
  });
});

describe("link firmado de la pieza", () => {
  beforeAll(() => { process.env.PAPERCLIP_AGENT_JWT_SECRET = "secreto-de-prueba"; });
  const ahora = 1_800_000_000_000;

  it("vale hasta que vence y solo si nadie lo tocó", () => {
    const token = linkDePieza("1AbCdEfGhIjKlMnOpQrStUv", ahora + 3_600_000, true, "https://x").split("/pieza/")[1]!;
    expect(leerLinkDePieza(token, ahora)).toEqual({ fileId: "1AbCdEfGhIjKlMnOpQrStUv", jpg: true });
    expect(leerLinkDePieza(token, ahora + 3_600_001)).toBeNull();
    expect(leerLinkDePieza(token.replace("1AbC", "1XbC"), ahora)).toBeNull();
    expect(leerLinkDePieza(token.replace(".1.", ".0."), ahora)).toBeNull();
    expect(leerLinkDePieza("cualquier-cosa", ahora)).toBeNull();
  });
});
