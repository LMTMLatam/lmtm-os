import { describe, expect, it } from "vitest";
import { estadoParaCliente, filaDeTarea, idDePieza, limitesDelMes } from "../calendario-propio.js";

describe("calendario propio", () => {
  it("el estado que ve el cliente sale de la aprobación que marca el equipo", () => {
    expect(estadoParaCliente({ publicado: true, aprobacion: "PENDIENTE" })).toBe("publicado");
    expect(estadoParaCliente({ publicado: false, aprobacion: "APROBADO" })).toBe("aprobado");
    expect(estadoParaCliente({ publicado: false, aprobacion: "REVISION" })).toBe("en revisión");
    expect(estadoParaCliente({ publicado: false, aprobacion: "Revisión" })).toBe("en revisión");
    expect(estadoParaCliente({ publicado: false, aprobacion: null })).toBe("pendiente");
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
      copyLargo: 4, copy: "hola", aprobacion: "PENDIENTE", pieza: "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view", missing: ["aprobación"],
    }, marca);
    expect(f).toEqual({
      clientId: "c1", tareaId: "86abc", nombre: "Placa lunes", fecha: new Date("2026-12-07T12:00:00.000Z"), redes: ["Instagram", "Facebook"],
      formato: "Post", objetivo: "Valor", estado: "programado", aprobacion: "PENDIENTE", copy: "hola",
      piezaLink: "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view", publicado: false, sincronizadoAt: marca,
    });
  });
});
