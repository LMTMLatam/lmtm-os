import { describe, expect, it } from "vitest";
import { cambiosDelCrono, mensajeCronopost, type Foto } from "../cronopost-cliente.js";

const hoy = new Date("2026-12-08T12:00:00-03:00");
const antes: Foto = {
  t1: { nombre: "Posteo 166", fecha: "2026-12-05T13:00:00-03:00", copy: "ya salió" },
  t2: { nombre: "Posteo 167", fecha: "2026-12-09T12:00:00-03:00", copy: "hola" },
  t3: { nombre: "Posteo 168", fecha: "2026-12-11T12:00:00-03:00", copy: "texto viejo" },
  t4: { nombre: "Posteo 169", fecha: "2026-12-12T12:00:00-03:00", copy: "x" },
  t5: { nombre: "Posteo 170", fecha: "2026-12-13T12:00:00-03:00", copy: "se va" },
};

describe("cronopost al cliente: solo lo que cambió (Marcos 08/12)", () => {
  it("nuevos, movidos, copy cambiado y sacados; lo ya publicado no cuenta", () => {
    const ahora: Foto = {
      t1: { ...antes.t1!, copy: "otro texto de algo ya publicado" },
      t2: { ...antes.t2!, copy: " hola " },
      t3: { ...antes.t3!, copy: "texto nuevo" },
      t4: { ...antes.t4!, fecha: "2026-12-15T12:00:00-03:00" },
      t6: { nombre: "Posteo 171", fecha: "2026-12-16T12:00:00-03:00", copy: "nuevo" },
    };
    const c = cambiosDelCrono(antes, ahora, hoy);
    expect(c.nuevos.map((p) => p.nombre)).toEqual(["Posteo 171"]);
    expect(c.movidos).toEqual([{ nombre: "Posteo 169", de: "2026-12-12T12:00:00-03:00", a: "2026-12-15T12:00:00-03:00" }]);
    expect(c.copy.map((p) => p.nombre)).toEqual(["Posteo 168"]);
    expect(c.sacados.map((p) => p.nombre)).toEqual(["Posteo 170"]);
    const t = mensajeCronopost("https://docs.google.com/x", c)!;
    expect(t).toContain("https://docs.google.com/x");
    expect(t).toContain("• Nuevo: «Posteo 171»");
    expect(t).toContain("• Cambió de fecha: «Posteo 169»");
    expect(t).not.toContain("Posteo 166");
    expect(t).not.toContain("Posteo 167");
  });
  it("si no cambió nada no hay mensaje", () => {
    expect(mensajeCronopost("l", cambiosDelCrono(antes, antes, hoy))).toBeNull();
  });
  it("sin foto anterior, lo que viene es nuevo", () => {
    expect(cambiosDelCrono(null, antes, hoy).nuevos.map((p) => p.nombre)).toEqual(["Posteo 167", "Posteo 168", "Posteo 169", "Posteo 170"]);
  });
  it("el primero lista lo que viene; formato y día sin la hora 04:00 (sin horario en la planilla)", () => {
    const foto: Foto = {
      a: { nombre: "75", fecha: "2026-12-14T16:00:00-03:00", copy: "x", formato: "Clip corto" },
      b: { nombre: "LA PIEZA CORRECTA", fecha: "2026-12-21T04:00:00-03:00", copy: "y" },
    };
    const t = mensajeCronopost("https://docs.google.com/spreadsheets/d/x", cambiosDelCrono(null, foto, hoy), true)!;
    expect(t).toContain("Lo que viene:");
    expect(t).not.toContain("Novedades desde el último");
    expect(t).toContain("• clip corto «75» para el lun 14/12 16:00");
    expect(t).toMatch(/• «LA PIEZA CORRECTA» para el lun 21\/12$/m);
  });
});

