import { describe, expect, it } from "vitest";
import { armarParte, esBorrador, porQueNoSalio, type Parte } from "../parte-marcos.js";
import { decidirAviso } from "../politica.js";
import { comoLlego } from "../../services/wa-embudo.js";
import { decidirDespacho, queLeFalta } from "../../services/despacho.js";
import { leerCronopost, noLlegaron, pestanaParecida } from "../../services/planilla-no-llega.js";

const copy = "☀️🎈 ¡La temporada fuerte se disfruta más cuando llegás preparado!";
const posteo = { redes: ["Facebook", "Instagram"], formato: "Post", aprobacion: "APROBADO", copy, piezaLink: "https://drive.google.com/file/d/1AbCdEfGhIjKl/view", fecha: new Date("2026-12-02T17:00:00Z") };
const si = decidirDespacho(posteo, "sombra");

describe("por qué no salió", () => {
  const despues = new Date("2026-12-03T00:00:00Z");
  it("el caso de MUNDO INFLABLE: completo, Make no lo publicó y la red ya se volvió a leer", () => {
    expect(porQueNoSalio(posteo, si, [], despues)).toMatch(/está completo y no aparece/);
    // Todavía no se leyó la red desde que tenía que salir: no se acusa.
    expect(porQueNoSalio(posteo, si, [], new Date("2026-12-02T17:30:00Z"))).toBeNull();
    expect(porQueNoSalio(posteo, si, [], null)).toBeNull();
  });
  it("si está en la red no se perdió, diga lo que diga la aprobación (lo subieron a mano)", () => {
    const enLaRed = [{ message: `${copy} y algo más`, createdTime: new Date("2026-12-02T18:00:00Z") }];
    expect(porQueNoSalio(posteo, si, enLaRed, despues)).toBeNull();
    const sinAprobar = { ...posteo, aprobacion: "PENDIENTE" };
    expect(porQueNoSalio(sinAprobar, decidirDespacho(sinAprobar, "sombra"), enLaRed, despues)).toBeNull();
    expect(porQueNoSalio(sinAprobar, decidirDespacho(sinAprobar, "sombra"), [], null)).toBe("no estaba aprobado a la hora de salir");
  });
  it("sin la decisión anotada mira qué le falta hoy; y lo que no se puede comprobar no se acusa", () => {
    expect(porQueNoSalio({ ...posteo, piezaLink: null }, null, [], null)).toBe("le faltaba pieza");
    expect(porQueNoSalio({ ...posteo, redes: ["LinkedIn"] }, null, [], despues)).toBeNull();
    expect(porQueNoSalio({ ...posteo, copy: "corto" }, si, [], despues)).toBeNull();
  });
  it("lo que falta es lo mismo que frena al despacho", () => {
    for (const p of [posteo, { ...posteo, aprobacion: null }, { ...posteo, formato: null }, { ...posteo, copy: " " }, { ...posteo, piezaLink: "No Link Found" }, { ...posteo, redes: [] }, { ...posteo, formato: "Story", copy: null }, { ...posteo, formato: "Articulo", piezaLink: null }]) {
      expect(queLeFalta(p).length > 0, JSON.stringify(p)).toBe(decidirDespacho(p, "sombra").descartes.some((d) => d.red === null));
    }
    expect(esBorrador({ ...posteo, redes: [], copy: null })).toBe(true);
    expect(esBorrador({ ...posteo, copy: null })).toBe(false);
  });
});

describe("el parte", () => {
  const vacio: Parte = { noSalieron: [], sigueRoto: [], porPerderse: [], ademas: [], url: "https://x/hoy", ahora: new Date("2026-12-03T12:00:00Z") };
  it("dice que está todo bien en vez de callarse", () => {
    expect(armarParte(vacio)).toMatch(/jueves 3 de diciembre\*\n\n✅/);
  });
  it("cada falla en un renglón, con desde cuándo, y con tope", () => {
    const t = armarParte({
      ...vacio,
      noSalieron: [{ clave: "a", cliente: "MUNDO INFLABLE", nombre: "posteo 141", fecha: posteo.fecha, motivo: "está completo y no aparece en Facebook ni en Instagram" }],
      sigueRoto: [{ cliente: "MUNDO INFLABLE", que: "Encender el escenario", desde: new Date("2026-11-30T17:28:00Z") }],
      porPerderse: Array.from({ length: 15 }, (_, i) => ({ cliente: "BOERO", nombre: `Posteo ${i}`, fecha: new Date("2026-12-03T18:00:00Z"), falta: ["aprobación", "pieza"] })),
    });
    expect(t).toContain("• *MUNDO INFLABLE* «posteo 141» (mié 02/12 14:00): está completo");
    expect(t).toContain("Encender el escenario · avisado desde el 30/11");
    expect(t).toContain("jue 03/12 15:00 · *BOERO* «Posteo 0»: falta aprobación y pieza");
    expect(t).toContain("_y 3 más_");
    expect(t).not.toContain("Posteo 12»");
  });
  it("nombra a los que venían publicando y se quedaron sin nada cargado (Marcos 08/12)", () => {
    const t = armarParte({ ...vacio, sinCargar: [{ cliente: "GALA", ultimo: new Date("2026-11-12T13:00:00Z") }] });
    expect(t).toContain("📭 *Sin nada cargado para los próximos 7 días (1)*\n• *GALA*: el último fue el 12/11");
    expect(t).not.toContain("✅");
    expect(armarParte({ ...vacio, sinCargar: [] })).not.toContain("📭");
  });
  it("lo que falla al publicar LMTM-OS sale siempre, como lo de Make", () => {
    expect(decidirAviso({ origen: "despacho", nivel: 5, yaDicho: false, interrupcionesHoy: 9 })).toEqual({ accion: "enviar" });
  });
});

it("el registro dice si el mensaje le llegó, no solo si se mandó", () => {
  expect([0, 2, 3, 4, null].map(comoLlego)).toEqual(["WhatsApp lo rechazó", "en WhatsApp, todavía no en el teléfono", "le llegó al teléfono", "leído", "sin confirmar"]);
});

describe("planillas que no llegan", () => {
  const cab = ["Nombre", "Copy o/y Subtitulo", "Día de publicación", "Horario", "Aprobación de cliente", "Task Id"];
  const filas = leerCronopost([cab, ["Posteo 149", "hola", "3/12/2026", "14:00", "APROBADO ", "t149"], ["Posteo 150", "hola", "26/12/26", "9:30", "", ""], ["sin fecha", "x", "", "", "", ""]])!;
  it("lee las filas con fecha, y la primera columna aunque haya perdido el título", () => {
    expect(filas).toEqual([
      { nombre: "Posteo 149", dia: "2026-12-03", hora: "14:00", aprobado: true, copy: "hola", id: "t149" },
      { nombre: "Posteo 150", dia: "2026-12-26", hora: "09:30", aprobado: false, copy: "hola", id: "" },
    ]);
    expect(leerCronopost([["", ...cab.slice(1)], ["Posteo 1", "c", "3/12/2026"]])![0]!.nombre).toBe("Posteo 1");
    expect(leerCronopost([["otra", "cosa"]])).toBeNull();
  });
  it("el caso de Hotel Libertador: la planilla dice un día y ClickUp otro", () => {
    const en = (p: object) => [{ tareaId: "t149", nombre: "Posteo 149", dia: "2026-12-21", hora: "20:00", aprobado: true, ...p }];
    expect(noLlegaron(filas, en({}), "2026-12-03", "2026-12-13")).toEqual(["«Posteo 149» es el 03/12 14:00 en la planilla y el 21/12 20:00 en ClickUp"]);
    expect(noLlegaron(filas, en({ dia: "2026-12-03", hora: "14:00" }), "2026-12-03", "2026-12-13")).toEqual([]);
    expect(noLlegaron(filas, en({ dia: "2026-12-03", hora: "14:00", aprobado: false }), "2026-12-03", "2026-12-13")).toEqual(["«Posteo 149» (03/12) está aprobado en la planilla y no en ClickUp"]);
    expect(noLlegaron(filas, [], "2026-12-03", "2026-12-13")).toEqual(["«Posteo 149» (03/12) no está en ClickUp"]);
  });
  it("el caso de GALA: un espacio adelante en el nombre de la pestaña", () => {
    expect(pestanaParecida("Cronopost", ["nov", " Cronopost", "Cronopost COPIA"])).toBe(" Cronopost");
    expect(pestanaParecida("Cronopost", ["Cronopost1"])).toBe("Cronopost1");
    expect(pestanaParecida("Cronopost", ["nov"])).toBeNull();
  });
});
