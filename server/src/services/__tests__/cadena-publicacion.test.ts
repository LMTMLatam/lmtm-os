import { describe, expect, it } from "vitest";
import {
  armarAvisoCadena,
  DIAS_DESPACHO_SIN_RED,
  DIAS_SIN_DESPACHO,
  DIAS_SYNC_CONFIABLE,
  diagnosticar,
  fechaDePost,
  postsPorPerder,
  type CadenaRota,
  type EstadoCliente,
} from "../cadena-publicacion.js";

// 24/11: lo que hacía a mano la rutina «Detector diario de posts no disparados» (34 M de tokens por semana).
describe("aviso de publicación sin agente", () => {
  const ahora = Date.parse("2026-11-24T13:00:00Z");
  const post = (id: string, date: string, missing: string[]) => ({ id, name: `Post ${id}`, date, readyToPublish: missing.length === 0, missing });
  const cliente = { clientId: "c1", cliente: "COSA PROPIEDADES" };

  it("junta los posts de los próximos 7 días que no pasan las compuertas, y nada más", () => {
    const cal = [
      post("a", "2026-11-25T13:00:00Z", ["copy", "pieza"]),
      post("b", "2026-11-26T13:00:00Z", []),              // completo
      post("c", "2026-12-05T13:00:00Z", ["aprobación"]),  // a 11 días: todavía no
      post("d", "2026-11-23T13:00:00Z", ["copy"]),        // ya pasó: es otro aviso
    ];
    expect(postsPorPerder(cal, cliente, ahora)).toEqual([{ ...cliente, id: "a", nombre: "Post a", fecha: "2026-11-25T13:00:00Z", falta: ["copy", "pieza"] }]);
  });

  it("la fecha va en hora de Argentina, con el día de la semana", () => {
    expect(fechaDePost("2026-11-25T13:00:00Z")).toBe("mié 25/11 10:00");
    expect(fechaDePost("2026-11-26T01:30:00Z")).toBe("mié 25/11 22:30"); // todavía es miércoles en Argentina
  });

  const rota = (cliente: string, eslabon: CadenaRota["eslabon"], extra: Partial<CadenaRota> = {}): CadenaRota => ({ clientId: cliente, cliente, eslabon, detalle: "", diasSin: null, ...extra });

  it("ordena por fecha de pérdida y dice qué le falta a cada post", () => {
    const t = armarAvisoCadena([rota("MAERS", "despachador_mudo", { diasSin: 12 })], [
      { ...cliente, id: "z", nombre: "Reel Fisherton", fecha: "2026-11-27T13:00:00Z", falta: ["aprobación"] },
      { clientId: "c2", cliente: "IKIGAI", id: "y", nombre: "Post espacios", fecha: "2026-11-25T13:00:00Z", falta: ["copy", "pieza"] },
    ])!;
    // El resumen de las 9:00 corta cada aviso a 140 caracteres: el título solo tiene que alcanzar.
    expect(t.split("\n")[0]).toBe("*2 posts se pierden en 7 días si no se completan (el primero, mié 25/11 10:00: IKIGAI) · 1 cliente con la cadena rota*");
    expect(t.indexOf("IKIGAI")).toBeLessThan(t.indexOf("COSA PROPIEDADES"));
    expect(t).toContain("• mié 25/11 10:00 · IKIGAI — «Post espacios»: falta copy / pieza");
    expect(t).toContain("• MAERS — 12d");
    expect(t.indexOf("Se pierden")).toBeLessThan(t.indexOf("Make no despacha"));
  });

  it("un post a las 04:00 en punto no tiene horario cargado: se suma a lo que le falta", () => {
    const t = armarAvisoCadena([], [
      { ...cliente, id: "h", nombre: "POST 62", fecha: "2026-11-30T07:00:00.000Z", falta: ["copy"] }, // 04:00 de Argentina
      { ...cliente, id: "i", nombre: "POST 63", fecha: "2026-11-30T18:00:00.000Z", falta: ["aprobación"] },
    ])!;
    expect(t).toContain("«POST 62»: falta copy / horario");
    expect(t).toContain("«POST 63»: falta aprobación\n");
    expect(t).toContain("Los de las 04:00 no tienen horario");
  });

  it("sin calendario pero con publicaciones en la red no es una falla, y se dice", () => {
    const t = armarAvisoCadena([rota("TAMARINDO", "sin_calendario", { publicoEnLaSemana: 10 }), rota("HANSHI", "sin_calendario", { publicoEnLaSemana: 0 })], [])!;
    const sinCalendario = t.slice(t.indexOf("Sin calendario cargado"), t.indexOf("No es falla"));
    expect(sinCalendario).toContain("HANSHI");
    expect(sinCalendario).not.toContain("TAMARINDO");
    expect(t).toContain("• TAMARINDO — 10 publicaciones en 7 días");
  });

  it("si lo único que hay es un cliente que publica por otra vía, no se manda nada", () => {
    expect(armarAvisoCadena([rota("TAMARINDO", "sin_calendario", { publicoEnLaSemana: 4 })], [])).toBeNull();
    expect(armarAvisoCadena([], [])).toBeNull();
  });
});

const sano: EstadoCliente = {
  tieneDestino: true,
  destinoConEscenario: true,
  diasDesdeDespacho: 1,
  tieneSyncOrganico: true,
  diasDesdeSync: 0,
  diasDesdeUltimoPost: 1,
  postsFuturos: 5,
  postsFuturosListos: 5,
};

describe("diagnosticar — primer eslabón roto de la cadena", () => {
  it("una cadena sana no reporta nada", () => {
    expect(diagnosticar(sano)).toBeNull();
  });

  it("sin destino en Make gana sobre todo lo demás", () => {
    // Aunque además no despache y la red esté muda: el problema es uno solo, y
    // reportar los tres manda al equipo a revisar el escenario equivocado.
    expect(diagnosticar({
      ...sano, tieneDestino: false, diasDesdeDespacho: null,
      diasDesdeSync: 99, diasDesdeUltimoPost: 99,
    })).toBe("sin_destino");
  });

  it("dejar de despachar es un hecho medido", () => {
    expect(diagnosticar({ ...sano, diasDesdeDespacho: DIAS_SIN_DESPACHO + 1 })).toBe("despachador_mudo");
  });

  // Hasta el 16/9/26 estos dos casos devolvían lo mismo, y el aviso los juntaba
  // bajo "🔇 Make no despacha hace días" — un título que declara una antigüedad
  // que en el segundo caso NO tenemos. "Nunca hubo un despacho" no es una
  // medición vieja: es la falta de una medición, y se arregla en otro lado
  // (el alta del escenario, no el caño que se tapó).
  it("no tener NINGÚN despacho registrado se reporta aparte, sin inventar días", () => {
    expect(diagnosticar({ ...sano, diasDesdeDespacho: null })).toBe("despacho_sin_registro");
    expect(diagnosticar({ ...sano, diasDesdeDespacho: undefined })).toBe("despacho_sin_registro");
  });

  it("y sigue perdiendo contra sus causas: sin destino y sin contenido van antes", () => {
    // Si no hay a dónde mandar, o no hay qué mandar, que no haya despacho es
    // la consecuencia — mandar a revisar el alta del escenario es perder la tarde.
    expect(diagnosticar({ ...sano, diasDesdeDespacho: null, tieneDestino: false })).toBe("sin_destino");
    expect(diagnosticar({ ...sano, diasDesdeDespacho: null, postsFuturos: 0 })).toBe("sin_calendario");
    expect(diagnosticar({ ...sano, diasDesdeDespacho: null, postsFuturosListos: 0 })).toBe("contenido_incompleto");
  });

  it("justo en el umbral de despacho todavía no acusa", () => {
    expect(diagnosticar({ ...sano, diasDesdeDespacho: DIAS_SIN_DESPACHO })).toBeNull();
  });

  // El caso que evitó tres acusaciones falsas el 10/9/26: Ikigai, TAMARINDO y
  // HANSHI parecían "Make publicó y la red no lo muestra" y en realidad era
  // nuestro propio sync parado hacía 70, 28 y 9 días.
  it("con el sync parado dice que estamos ciegos, NO que la red esté muda", () => {
    expect(diagnosticar({
      ...sano,
      diasDesdeSync: DIAS_SYNC_CONFIABLE + 1,
      diasDesdeUltimoPost: 70,
    })).toBe("sync_ciego");
  });

  it("solo acusa a la red con el sync al día", () => {
    expect(diagnosticar({
      ...sano, diasDesdeDespacho: 1, diasDesdeSync: 0,
      diasDesdeUltimoPost: DIAS_DESPACHO_SIN_RED + 1,
    })).toBe("red_muda");
  });

  it("al cliente sin sync orgánico no se le inventa un outage", () => {
    expect(diagnosticar({
      ...sano, tieneSyncOrganico: false, diasDesdeSync: null, diasDesdeUltimoPost: null,
    })).toBeNull();
  });

  it("no acusa a la red si hace menos que el último despacho", () => {
    // Despachó hace 10 días y el último post es de hace 6: el post salió DESPUÉS
    // del despacho anterior, así que la cadena funcionó.
    expect(diagnosticar({
      ...sano, diasDesdeDespacho: 8, diasDesdeSync: 0, diasDesdeUltimoPost: 6,
    })).toBeNull();
  });
});

describe("diagnosticar — el contenido que viene", () => {
  it("sin calendario cargado avisa antes de que deje de publicar", () => {
    expect(diagnosticar({ ...sano, postsFuturos: 0, postsFuturosListos: 0 })).toBe("sin_calendario");
  });

  // El caso COSA PROPIEDADES del 11/9/26: 11 posts programados, ninguno
  // completo. Todos se iban a descartar en silencio y la tarea igual quedaba
  // etiquetada como enviada, así que ningún tablero lo mostraba.
  it("con calendario pero ningún post completo, avisa que van a fallar", () => {
    expect(diagnosticar({ ...sano, postsFuturos: 11, postsFuturosListos: 0 })).toBe("contenido_incompleto");
  });

  it("alcanza con UNO listo para no acusar: el resto se completa a tiempo", () => {
    expect(diagnosticar({ ...sano, postsFuturos: 11, postsFuturosListos: 1 })).toBeNull();
  });

  // Si el despachador está mudo Y no hay nada cargado, el problema es la carga.
  // Reportar "Make no despacha" manda a revisar el escenario y se pierde la tarde.
  it("la falta de contenido gana sobre el despachador mudo, porque es su causa", () => {
    expect(diagnosticar({
      ...sano, postsFuturos: 0, postsFuturosListos: 0, diasDesdeDespacho: 245,
    })).toBe("sin_calendario");
  });

  it("pero sin destino sigue ganando sobre todo: no hay a dónde mandar nada", () => {
    expect(diagnosticar({
      ...sano, tieneDestino: false, postsFuturos: 0, postsFuturosListos: 0,
    })).toBe("sin_destino");
  });

  // No ver no es lo mismo que no haber: si ClickUp no respondió, null.
  it("si no se pudo leer ClickUp no inventa un problema de contenido", () => {
    expect(diagnosticar({ ...sano, postsFuturos: null, postsFuturosListos: null })).toBeNull();
    expect(diagnosticar({
      ...sano, postsFuturos: null, postsFuturosListos: null, diasDesdeDespacho: 99,
    })).toBe("despachador_mudo");
  });
});

describe("destino_sin_escenario — la fila en el datastore no es un caño", () => {
  // El caso real del 20/9/26: doce clientes quedaron "arreglados" cargándoles
  // la fila del datastore sin escenario detrás, y como el verificador solo
  // miraba la fila, se reclasificaron solos como problema de carga del CM.
  const dePapel: EstadoCliente = {
    ...sano,
    destinoConEscenario: false,
    diasDesdeDespacho: null,
    diasDesdeUltimoPost: 30,
    postsFuturos: 0,
    postsFuturosListos: 0,
  };

  it("acusa al destino sin escenario ANTES que al calendario vacío", () => {
    expect(diagnosticar(dePapel)).toBe("destino_sin_escenario");
  });

  it("no acusa si hay escenario activo: ahí el calendario vacío sí es el problema", () => {
    expect(diagnosticar({ ...dePapel, destinoConEscenario: true })).toBe("sin_calendario");
  });

  it("no acusa cuando no se pudieron leer los escenarios", () => {
    // No poder mirar no habilita a acusar — misma regla que sync_ciego.
    expect(diagnosticar({ ...dePapel, destinoConEscenario: null })).toBe("sin_calendario");
  });

  it("no acusa a un cliente que YA despachó alguna vez, aunque el nombre no matchee", () => {
    // Si despachó, algo hay detrás: el que falló es el match por nombre, no el caño.
    expect(diagnosticar({ ...dePapel, diasDesdeDespacho: 2, diasDesdeUltimoPost: 1, postsFuturos: 5, postsFuturosListos: 5 })).toBeNull();
  });

  it("sin destino gana sobre destino sin escenario", () => {
    expect(diagnosticar({ ...dePapel, tieneDestino: false })).toBe("sin_destino");
  });

  it("no acusa a un cliente que publicó en la red estos días: algo publica, aunque no sea Make", () => {
    // 07/10/26: MA PROPIEDADES y Distrillantas salían "destino de papel" con un
    // post de ese mismo día en la red.
    expect(diagnosticar({ ...dePapel, diasDesdeUltimoPost: 0 })).toBe("sin_calendario");
  });
});
