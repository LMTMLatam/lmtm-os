import { describe, expect, it } from "vitest";
import { enHorario, entreEllos, esCierre, sinContestar, type Mensaje } from "../sin-contestar.js";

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

  // Casos reales de la semana del 03 al 10/12 (replay contra wa_group_messages).
  it("cierres cortos reales no esperan respuesta; preguntas y pedidos sí", () => {
    expect(["Una maravilla", "Muchas gracias", "eso seguro jajajaja", "Gracias Carooooo", "Siii perfecto", "Si", "👏🏻👏🏻👏🏻👏🏻", "dale! gracias", "geniaklll"].filter((x) => !esCierre(x))).toEqual([]);
    expect(["Me lo pasas al original ?", "Vamos a tirar 3 millones por 3 meses", "esos vamos a usar!", "+54 9 11 7673-1614", "no esta bien"].filter(esCierre)).toEqual([]);
    // El cliente promete volver (SRP 10/12, SERRAT 13/11); avisar de algo o preguntar sí espera respuesta.
    expect(["Ahí te estoy agregando las 3  de Madeleine, cuando esten te aviso", "Después te paso", "Cuando me aparezca les mando. Hay una de publicidad de", "Mañana te confirmo"].filter((x) => !esCierre(x))).toEqual([]);
    expect(["Te aviso que no anda el link", "Les aviso que se cayó la web", "¿Cuando me pasan el video? Así les aviso", "Ya te mandé el archivo, lo viste"].filter(esCierre)).toEqual([]);
  });
  it("charla entre gente del cliente no es para el equipo", () => {
    const eq = new Set(["203753416343691@lid"]);
    const lista = [m("1", "203753416343691@lid", "Lara hay alguna persona?", "15:43"), { ...m("2", "martin@lid", "Puede ser Julieta", "15:54"), nombre: "Martin Moreno" }];
    expect(entreEllos(m("3", "lara@lid", "Les avisas vos martin?", "15:56"), lista, eq)).toBe(true);
    expect(entreEllos(m("4", "lara@lid", "@137902977736858 cuando matias comparta las fotos", "10:54"), lista, eq)).toBe(true);
    expect(entreEllos(m("5", "lara@lid", "@203753416343691 y @137902977736858 lo ven?", "10:54"), lista, eq)).toBe(false);
    expect(entreEllos(m("6", "lara@lid", "¿me pasan el video?", "10:54"), lista, eq)).toBe(false);
  });
  it("un hilo se avisa una vez; una pregunta después de 8 h de silencio es un hilo nuevo", () => {
    const srp = [m("e", "marcos", "dale", "13:33"), m("1", "seba", "Vamos a tirar 3 millones por 3 meses", "13:54"), m("2", "seba", "Dar de alta pauta Agrelo 1248", "14:28"), m("3", "seba", "M2", "16:57")];
    expect(sinContestar(srp, equipo, t("16:00")).map((x) => x.id)).toEqual(["1"]);
    expect(sinContestar(srp, equipo, t("23:30"))).toEqual([]);
    const despues = [...srp, { ...m("4", "seba", "¿Qué pasó con Seba del Futuro?", "16:09"), ts: new Date("2026-12-09T16:09:00-03:00") }];
    expect(sinContestar(despues, equipo, new Date("2026-12-09T18:15:00-03:00")).map((x) => x.id)).toEqual(["4"]);
  });
});
