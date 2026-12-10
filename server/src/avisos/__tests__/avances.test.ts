import { describe, expect, it } from "vitest";
import { armarAvances, avancesPorCliente, informesSinPublicar, queToca, resuelto, type Filas } from "../avances.js";

const gala = { clientId: "g", cliente: "GALA " };
const boero = { clientId: "b", cliente: "BOERO" };
const vacio: Filas = { posts: [], acciones: [], piezas: [], informes: [], resueltas: [], abiertas: [], destacados: [] };

describe("avances por cliente", () => {
  it("el mismo post en Instagram y Facebook cuenta una vez, con el formato de Instagram", () => {
    const [a] = avancesPorCliente({ ...vacio, posts: [
      { ...gala, tipo: "status", texto: "Departamentos en Montevideo 🏙️ con vista" },
      { ...gala, tipo: "carousel", texto: "Departamentos en Montevideo con vista" },
      { ...gala, tipo: "reel", texto: "Otro" },
      { ...gala, tipo: "carousel", texto: "Un tercero" },
    ] });
    expect(a.cliente).toBe("GALA");
    expect(a.lineas).toEqual(["📣 Se publicaron 2 carruseles y 1 reel"]);
  });

  it("de la web y la pauta solo cuenta lo que salió bien, y la caché no", () => {
    const [a] = avancesPorCliente({ ...vacio, acciones: [
      { ...boero, kind: "web_reemplazar_texto", detail: { ok: true } },
      { ...boero, kind: "web_reemplazar_texto", detail: { ok: false } },
      { ...boero, kind: "web_seo_alt", detail: { ok: true, respaldo: [{}, {}] } },
      { ...boero, kind: "web_actualizar_plugins", detail: { accion: {} } },
      { ...boero, kind: "web_purgar_cache", detail: {} },
      { ...boero, kind: "seo_solo", detail: { error: "no está en Hostinger" } },
      { ...boero, kind: "add_negative_keywords", detail: { terminos: ["disco"] } },
      { ...boero, kind: "set_budget", detail: { anterior: 6000, nuevo: 7200, nombre: "Mensajes" } },
      { ...boero, kind: "set_budget", detail: { anterior: 8000, nuevo: 8000, nombre: "Igual" } },
    ] });
    expect(a.lineas).toEqual([
      "🌐 En la web: se mejoraron textos (1 cambio), se describieron 2 imágenes para Google y se puso al día la seguridad",
      "🎯 En la pauta: se sacó 1 búsqueda que gastaba sin traer consultas y se ajustó el presupuesto por día: «Mensajes» de $6.000 a $7.200",
    ]);
  });

  it("las piezas: guiones por el título, sin planes ni lo que no sirvió", () => {
    const [a] = avancesPorCliente({ ...vacio, piezas: [
      { ...gala, kind: "copy", titulo: "Guion: recorrido del depto", sirve: null, apto: null },
      { ...gala, kind: "copy", titulo: "Guion: recorrido del depto (v2 corregido)", sirve: null, apto: null },
      { ...gala, kind: "other", titulo: "Guión: amenities", sirve: null, apto: null },
      { ...gala, kind: "placa", titulo: "Carrusel: financiación", sirve: null, apto: "true" },
      { ...gala, kind: "video", titulo: "Video: fachada", sirve: "false", apto: null },
      { ...gala, kind: "plan", titulo: "Plan de diciembre", sirve: null, apto: null },
    ] });
    expect(a.lineas).toEqual(["🎬 Se prepararon 2 guiones de video y 1 pieza gráfica"]);
  });

  it("lo pendiente solo acompaña a un cliente con avances, y lo resuelto sale en palabras", () => {
    const r = avancesPorCliente({ ...vacio,
      informes: [gala],
      resueltas: [{ ...gala, tipo: "cadena:red_muda" }, { ...gala, tipo: "cadena:posts_fallidos" }, { ...gala, tipo: "contenido:angulo" }],
      abiertas: [
        { ...gala, tipo: "saldo:bajo", que: "Cargar saldo en la cuenta de Meta: se frena en 6 días", responsable: "cliente" },
        { ...gala, tipo: "cola:esperando_persona", que: "Destrabar la tarea", responsable: "equipo" },
        { ...boero, tipo: "saldo:bajo", que: "Cargar saldo", responsable: "cliente" },
      ],
    });
    expect(r).toHaveLength(1);
    expect(r[0].lineas).toEqual(["📊 Se publicó el informe semanal", "🔧 Se resolvió: se destrabó la publicación automática"]);
    expect(r[0].pendientes).toEqual(["⏳ Espera al cliente: cargar saldo en la cuenta de Meta: se frena en 6 días"]);
    expect(informesSinPublicar({ ...vacio, abiertas: [{ ...gala, tipo: "informe:publicar", que: "Leer", responsable: "equipo" }, { ...boero, tipo: "informe:publicar", que: "Leer", responsable: "equipo" }] })).toBe(2);
    expect(resuelto("contenido:reutilizar")).toBeNull();
  });

  it("ordena por cuánto se hizo", () => {
    const r = avancesPorCliente({ ...vacio, informes: [gala, boero], posts: [{ ...boero, tipo: "reel", texto: "x" }] });
    expect(r.map((a) => a.cliente)).toEqual(["BOERO", "GALA"]);
  });
});

describe("el mensaje", () => {
  const desde = new Date("2026-12-09T21:00:00Z");
  const hasta = new Date("2026-12-10T21:00:00Z");
  it("sin avances lo dice", () => {
    const t = armarAvances({ semanal: false, desde, hasta, avances: [], url: "https://x/actividad", informesSinPublicar: 21 });
    expect(t).toContain("*Avances del día · jueves 10 de diciembre*");
    expect(t).toContain("Lo nuevo desde el miércoles 9 de diciembre a las 18:00");
    expect(t).toContain("No hubo avances");
    expect(t).toContain("⏳ 21 informes semanales esperan que alguien los lea y publique.");
  });
  it("con avances: un bloque por cliente y el link", () => {
    const t = armarAvances({ semanal: true, desde: new Date("2026-11-30T03:00:00Z"), hasta: new Date("2026-12-07T03:00:00Z"),
      avances: [{ clientId: "g", cliente: "GALA", lineas: ["📣 Se publicó 1 reel"], pendientes: ["⏳ Espera al cliente: cargar saldo"] }], url: "https://x/actividad" });
    expect(t).toContain("del lunes 30 de noviembre al domingo 6 de diciembre");
    expect(t).toContain("*GALA*\n📣 Se publicó 1 reel\n⏳ Espera al cliente: cargar saldo");
    expect(t.endsWith("Detalle por cliente: https://x/actividad")).toBe(true);
  });
});

describe("cuándo", () => {
  it("lunes 9:30 el semanal; de lunes a viernes 18 a 21 el diario; el fin de semana nada", () => {
    expect(queToca(1, 929)).toBeNull();
    expect(queToca(1, 930)).toBe("semanal");
    expect(queToca(1, 1800)).toBe("diario");
    expect(queToca(5, 2059)).toBe("diario");
    expect(queToca(5, 2100)).toBeNull();
    expect(queToca(6, 1800)).toBeNull();
  });
});
