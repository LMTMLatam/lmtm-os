import { describe, expect, it } from "vitest";
import { aplicarTarea, esLista, LISTAS } from "../listas-propias.js";
import { videoDeCopia } from "../clickup-sync.js";

describe("listas propias (video y plan de marketing sin ClickUp)", () => {
  const ahora = "2026-12-03T12:00:00.000Z";
  const nueva = (e: Parameters<typeof aplicarTarea>[1]) => aplicarTarea(null, e, LISTAS.videos, ahora, "os-1");

  it("una tarea nueva nace abierta y la leen los agentes como si viniera de ClickUp", () => {
    const t = nueva({ nombre: " Reel del taller ", vence: "2026-12-10T15:00:00Z", texto: "Escena 1: entra un auto", campos: { Gancho: "¿Sabías?" } });
    if ("motivo" in t) throw new Error(t.motivo);
    expect(t).toMatchObject({ id: "os-1", nombre: "Reel del taller", estado: "concepto", cerrada: false, creada: ahora, campos: { Gancho: "¿Sabías?" } });
    expect(videoDeCopia(t)).toMatchObject({ name: "Reel del taller", status: "concepto", dueDate: "2026-12-10", tieneGuion: true });
  });

  it("editar cambia solo lo que llega; vaciar un campo lo saca", () => {
    const t = nueva({ nombre: "Reel", texto: "guion", campos: { Gancho: "a", Canal: "Redes" } });
    if ("motivo" in t) throw new Error(t.motivo);
    const e = aplicarTarea(t, { estado: "enviado", campos: { Canal: " " } }, LISTAS.videos, "2026-12-04T00:00:00.000Z", "otro");
    expect(e).toMatchObject({ id: "os-1", nombre: "Reel", texto: "guion", estado: "enviado", cerrada: true, creada: ahora, campos: { Gancho: "a" } });
    expect(aplicarTarea(t, { vence: null }, LISTAS.videos, ahora, "x")).toMatchObject({ vence: null });
  });

  it("no guarda una sin nombre, con un estado o una columna que no existen, o con la fecha mal", () => {
    for (const e of [{ nombre: " " }, { nombre: "a", estado: "listo" }, { nombre: "a", campos: { Precio: "1" } }, { nombre: "a", vence: "mañana" }]) expect(nueva(e)).toHaveProperty("motivo");
    // Un estado viejo de ClickUp que ya no está en la lista no impide editar el resto.
    const vieja = { ...(nueva({ nombre: "a" }) as Exclude<ReturnType<typeof nueva>, { motivo: string }>), estado: "accepted" };
    expect(aplicarTarea(vieja, { nombre: "b" }, LISTAS.plan, ahora, "x")).toMatchObject({ nombre: "b", estado: "accepted" });
  });

  it("solo hay dos listas", () => {
    expect([esLista("videos"), esLista("plan"), esLista("toString"), esLista("ideas")]).toEqual([true, true, false, false]);
  });
});
