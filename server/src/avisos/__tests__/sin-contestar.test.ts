import { describe, expect, it } from "vitest";
import { enHorario, esCierre, sinContestar, type Mensaje } from "../sin-contestar.js";

// Martes 08/12/2026: 13:00 en Buenos Aires = 16:00 UTC.
const t = (horaArg: string) => new Date(`2026-12-08T${horaArg}:00-03:00`);
const m = (id: string, remitente: string, texto: string, hora: string, grupo = "g1"): Mensaje => ({ id, grupo, nombreGrupo: "SRP", remitente, nombre: remitente, texto, ts: t(hora) });
const equipo = new Set(["marcos"]);

describe("cliente sin contestar en su grupo (Marcos 08/12)", () => {
  it("avisa el primero de la tanda después de 2 horas sin que el equipo escriba", () => {
    const r = sinContestar([m("1", "marcos", "hola", "10:00"), m("2", "cliente", "¿me pasás el original?", "13:30"), m("3", "cliente", "porfa", "13:31")], equipo, t("15:31"));
    expect(r.map((x) => x.id)).toEqual(["2"]);
  });
  it("no avisa si el equipo contestó, si no pasaron 2 horas o si es muy viejo", () => {
    expect(sinContestar([m("2", "cliente", "¿y esto?", "13:30"), m("4", "marcos", "ya va", "14:00")], equipo, t("16:00"))).toEqual([]);
    expect(sinContestar([m("2", "cliente", "¿y esto?", "13:30")], equipo, t("15:00"))).toEqual([]);
    expect(sinContestar([m("2", "cliente", "¿y esto?", "09:30")], equipo, new Date("2026-12-09T13:00:00-03:00"))).toEqual([]);
  });
  it("un «gracias» o un emoji no esperan respuesta, y lo de fuera de horario no corre", () => {
    expect(["gracias!", "Ok", "dale", "👍", "jajaja"].every(esCierre)).toBe(true);
    expect(esCierre("ok, ¿y el de mañana?")).toBe(false);
    expect(sinContestar([m("2", "cliente", "gracias", "13:30")], equipo, t("16:00"))).toEqual([]);
    expect(enHorario(t("20:00"))).toBe(false);
    expect(enHorario(new Date("2026-12-12T11:00:00-03:00"))).toBe(false); // sábado
  });
  it("uno por grupo", () => {
    const r = sinContestar([m("a", "c1", "¿hay novedades?", "11:00", "g1"), m("b", "c2", "¿y el reel?", "11:10", "g2")], equipo, t("14:00"));
    expect(r.map((x) => x.id).sort()).toEqual(["a", "b"]);
  });
});
