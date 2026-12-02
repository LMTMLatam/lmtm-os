import { describe, expect, it } from "vitest";
import { leeDeClickUp, listasParaCopiar, metadataSinClickUp, sinClickUp } from "../clickup-copia.js";
import { planDeCopia, videoDeCopia } from "../clickup-sync.js";

const tarea = {
  id: "86a", nombre: "Reel oficina", estado: "in progress", cerrada: false, creada: "2026-11-01T10:00:00.000Z", actualizada: "2026-11-20T10:00:00.000Z",
  vence: "2026-12-04T03:00:00.000Z", url: "https://app.clickup.com/t/86a", texto: "x".repeat(700), etiquetas: [], campos: {},
};

describe("copia de ClickUp", () => {
  it("se lee de ClickUp salvo que se apague a propósito", () => {
    expect(leeDeClickUp(undefined)).toBe(true);
    expect(leeDeClickUp("on")).toBe(true);
    expect(leeDeClickUp("off")).toBe(false);
  });

  it("un cliente que deja ClickUp queda marcado, carga acá y recuerda de dónde venía", () => {
    const m = metadataSinClickUp({ nas: ["/x"], superRedesListId: "9", clickupTeamId: "t", despacho: "directo" }, { folderId: "f1", redes: "r1" });
    expect(m).toEqual({ nas: ["/x"], despacho: "directo", sinClickUp: true, cargaPropia: true, clickupAnterior: { folderId: "f1", redes: "r1", superRedesListId: "9", clickupTeamId: "t", clickupSpaceId: undefined } });
    expect(sinClickUp(m)).toBe(true);
    expect(sinClickUp({ sinClickUp: "si" })).toBe(false);
    expect(sinClickUp(null)).toBe(false);
  });

  it("reconoce las listas de la carpeta de un cliente", () => {
    expect(listasParaCopiar([{ id: "1", name: "Redes Sociales" }, { id: "2", name: "Super Redes Sociales" }, { id: "3", name: "Produccion de video" }, { id: "4", name: "Plan de Marketing" }]))
      .toEqual([{ fuente: "clickup-videos", id: "3" }, { fuente: "clickup-plan-marketing", id: "4" }, { fuente: "clickup-ideas", id: "2" }]);
    expect(listasParaCopiar([{ id: "1", name: "Redes Sociales" }])).toEqual([]);
  });

  it("lo copiado se devuelve con la misma forma que lo leído de ClickUp", () => {
    expect(videoDeCopia(tarea)).toEqual({ id: "86a", name: "Reel oficina", status: "in progress", dueDate: "2026-12-04", url: tarea.url, descripcion: "x".repeat(500), tieneGuion: true });
    expect(videoDeCopia({ ...tarea, texto: "" })).toMatchObject({ descripcion: null, tieneGuion: false });
    expect(planDeCopia(tarea)).toEqual({ name: "Reel oficina", status: "in progress", updatedAt: "2026-11-20", description: "x".repeat(600) });
  });
});
