import { describe, expect, it } from "vitest";
import { cambiosDe, estadoParaCliente, filaDeTarea, idDePieza, limitesDelMes, tipadosDe, tituloParaCliente } from "../calendario-propio.js";
import { valorDeCampo } from "../clickup-sync.js";

it("las columnas de un cliente sin ClickUp son columnas de la planilla y traen lo que el despacho necesita", async () => {
  const { COLUMNAS_PROPIAS, tipadosDe } = await import("../calendario-propio.js");
  const { CAMPOS_REDES } = await import("../apps-script-config.js");
  for (const c of COLUMNAS_PROPIAS) expect(Object.keys(CAMPOS_REDES)).toContain(c.clave);
  const claves = COLUMNAS_PROPIAS.map((c) => c.clave);
  const t = tipadosDe(Object.fromEntries(claves.map((k) => [k, "x"])));
  expect([t.redes.length, t.formato, t.aprobacion, t.copy, t.piezaLink]).toEqual([1, "x", "x", "x", "x"]);
});

describe("calendario propio", () => {
  it("el estado que ve el cliente sale de la aprobación que marca el equipo", () => {
    expect(estadoParaCliente({ publicado: true, aprobacion: "APROBADO" })).toBe("publicado");
    // La etiqueta de ClickUp puesta sin aprobación no es una publicación, salvo que exista el posteo real.
    expect(estadoParaCliente({ publicado: true, aprobacion: "PENDIENTE" })).toBe("pendiente");
    expect(estadoParaCliente({ publicado: true, aprobacion: null, postId: "1_2" })).toBe("publicado");
    // No salió y lo pasaron a otra fecha: conserva la etiqueta de ClickUp, pero todavía no está publicado.
    expect(estadoParaCliente({ publicado: true, aprobacion: "APROBADO", fecha: new Date(Date.now() + 86_400_000) })).toBe("aprobado");
    expect(estadoParaCliente({ publicado: false, aprobacion: "APROBADO" })).toBe("aprobado");
    expect(estadoParaCliente({ publicado: false, aprobacion: "REVISION" })).toBe("en revisión");
    expect(estadoParaCliente({ publicado: false, aprobacion: "Revisión" })).toBe("en revisión");
    expect(estadoParaCliente({ publicado: false, aprobacion: null })).toBe("pendiente");
  });

  it("el cliente ve de qué trata el posteo, no el nombre de trabajo", () => {
    expect(tituloParaCliente("post 108", "¡Recordatorio!: invertir no es solo elegir\n#bitti")).toBe("¡Recordatorio!: invertir no es solo elegir");
    expect(tituloParaCliente("N86", null)).toBe("Publicación");
    expect(tituloParaCliente("70", "Hola a todos")).toBe("Hola a todos");
    expect(tituloParaCliente("[Caro · 2026-08-17] REEL — Cómo bajamos el CPL", null)).toBe("REEL — Cómo bajamos el CPL");
    expect(tituloParaCliente("DORREGO 200", "Departamento")).toBe("DORREGO 200");
    expect(tituloParaCliente("posteo 1", "palabra ".repeat(20))).toMatch(/^(palabra )+palabra…$/);
  });

  it("el mes va de medianoche a medianoche de Buenos Aires", () => {
    const l = limitesDelMes("2026-12")!;
    expect(l.desde.toISOString()).toBe("2026-12-01T03:00:00.000Z");
    expect(l.hasta.toISOString()).toBe("2027-01-01T03:00:00.000Z");
    expect(limitesDelMes("2026-13")).toBeNull();
    expect(limitesDelMes("2026-1")).toBeNull();
    expect(limitesDelMes("'; drop")).toBeNull();
  });

  it("reconoce archivo y carpeta de Drive, y nada más", () => {
    expect(idDePieza("https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view?usp=sharing")).toEqual({ id: "1AbCdEfGhIjKlMnOpQrStUv", carpeta: false });
    expect(idDePieza("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUv")).toEqual({ id: "1AbCdEfGhIjKlMnOpQrStUv", carpeta: true });
    expect(idDePieza("https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQrStUv")).toEqual({ id: "1AbCdEfGhIjKlMnOpQrStUv", carpeta: false });
    expect(idDePieza("No Link Found")).toBeNull();
    expect(idDePieza(null)).toBeNull();
  });

  it("la fila guarda lo de la tarea, sin lo interno", () => {
    const marca = new Date("2026-11-30T12:00:00Z");
    const f = filaDeTarea("c1", {
      id: "86abc", name: " Placa lunes ", status: "programado", published: false, sentToMake: false, date: "2026-12-07T12:00:00.000Z",
      networks: ["Instagram", "Facebook"], format: "Post", objective: "Valor", url: "https://app.clickup.com/t/86abc", readyToPublish: false,
      copyLargo: 4, copy: "hola", aprobacion: "PENDIENTE", pieza: "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view", campos: { HORARIO: "09:00" }, missing: ["aprobación"],
    }, marca);
    expect(f).toEqual({
      clientId: "c1", tareaId: "86abc", nombre: "Placa lunes", fecha: new Date("2026-12-07T12:00:00.000Z"), redes: ["Instagram", "Facebook"],
      formato: "Post", objetivo: "Valor", estado: "programado", aprobacion: "PENDIENTE", copy: "hola",
      piezaLink: "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view", publicado: false, campos: { HORARIO: "09:00" }, sincronizadoAt: marca,
    });
  });

  it("de las columnas de la planilla salen las que tienen nombre propio", () => {
    expect(tipadosDe({ PLATAFORMAS: "Instagram, Facebook", TIPO_DE_CONTENIDO: "Carrusel", APROBACION_DE_CLIENTE: "APROBADO", COPY_OY_SUBTITULO: " hola " }))
      .toEqual({ redes: ["Instagram", "Facebook"], formato: "Carrusel", objetivo: null, aprobacion: "APROBADO", copy: "hola", piezaLink: null });
  });

  it("el historial anota solo lo que cambió", () => {
    const antes = { nombre: "Placa", fecha: new Date("2026-12-07T12:00:00Z"), estado: "programado", campos: { HORARIO: "09:00", OKR: "x" } };
    expect(cambiosDe(antes, { ...antes, campos: { HORARIO: "09:00 ", OKR: "x" } })).toEqual([]);
    expect(cambiosDe(antes, { ...antes, nombre: "Placa lunes", campos: { HORARIO: "10:00" } })).toEqual([
      { campo: "NOMBRE", antes: "Placa", despues: "Placa lunes" }, { campo: "HORARIO", antes: "09:00", despues: "10:00" }, { campo: "OKR", antes: "x", despues: null },
    ]);
    expect(cambiosDe(null, antes).map((c) => c.campo)).toEqual(["NOMBRE", "FECHA", "ESTADO", "HORARIO", "OKR"]);
  });

  it("traduce el texto de la grilla al valor de ClickUp, y no escribe una opción que no existe", () => {
    const dd = { type: "drop_down", type_config: { options: [{ id: "a1", name: "PENDIENTE" }, { id: "a2", name: "APROBADO" }] } };
    const et = { type: "labels", type_config: { options: [{ id: "i", label: "Instagram" }, { id: "f", label: "Facebook" }] } };
    expect(valorDeCampo(dd, "aprobado")).toEqual({ valor: "a2" });
    expect(valorDeCampo(dd, "Listo")).toEqual({ error: "«Listo» no es una opción" });
    expect(valorDeCampo(et, "Instagram, facebook")).toEqual({ valor: ["i", "f"] });
    expect(valorDeCampo(et, "Instagram, Tiktok")).toEqual({ error: "no es una opción: Tiktok" });
    expect(valorDeCampo({ type: "date" }, "2026-12-07")).toEqual({ valor: Date.parse("2026-12-07T15:00:00Z") });
    expect(valorDeCampo({ type: "text" }, "   ")).toEqual({ valor: null });
  });
});

describe("revisión de ideas", () => {
  it("el puntaje se escribe según cómo esté armado el campo en la lista", async () => {
    const { valorDePuntaje } = await import("../clickup-sync.js");
    expect(valorDePuntaje({ type: "number" }, 4)).toEqual({ valor: 4 });
    expect(valorDePuntaje({ type: "emoji" }, 4)).toEqual({ valor: 4 });
    expect(valorDePuntaje({ type: "short_text" }, 4)).toEqual({ valor: "4" });
    expect(valorDePuntaje({ type: "drop_down", type_config: { options: [{ id: "x3", name: "3" }, { id: "x4", name: "4" }] } }, 4)).toEqual({ valor: "x4" });
    expect(valorDePuntaje({ type: "drop_down", type_config: { options: [{ id: "x3", name: "3" }] } }, 5)).toEqual({ error: "«5» no es una opción" });
  });
});
