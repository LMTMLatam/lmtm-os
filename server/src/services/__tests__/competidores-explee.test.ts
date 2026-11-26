// Los competidores que descubre el Explee propio entran directo (C2, plan 26/11): qué se carga y a quién le toca.
import { describe, expect, it, vi } from "vitest";

vi.mock("../redes.js", () => ({ consultarRedes: vi.fn(), redesConfigurado: () => null }));
const { clienteQueToca, competidoresNuevos } = await import("../competidores-explee.js");
const { diaDeCliente } = await import("../radiografia.js");

describe("competidoresNuevos", () => {
  const hallados = [
    { domain: "vecino.com.ar", name: "Vecino Propiedades", city: "Rosario", instagram: "vecino_prop", facebook: "https://facebook.com/vecino", why: "vende lo mismo en Rosario" },
    { domain: "www.yaesta.com.ar", name: "Otro nombre", instagram: null },
    { domain: "mismonombre.com", name: "Pérez Inmobiliaria" },
    { domain: "mismoig.com", name: "Distinta", instagram: "perez.prop" },
    { domain: "cliente-de-lmtm.com.ar", name: "Agencia Cliente" },
    { domain: "elpropio.com.ar", name: "El Propio" },
    { domain: "sin-nombre.com", name: null },
    { domain: "nueva.com.ar", name: "Nueva", instagram: "https://www.instagram.com/nueva.ok/" },
  ];
  const cargados = [
    { name: "Ya Está", website: "https://yaesta.com.ar/inicio", igHandle: null },
    { name: "Perez inmobiliaria", website: null, igHandle: "@Perez.Prop" },
  ];
  const deLaAgencia = [{ name: "El Propio", websiteUrl: "https://www.elpropio.com.ar" }, { name: "Otro cliente", websiteUrl: "cliente-de-lmtm.com.ar" }];

  it("entra lo nuevo con el Instagram de su sitio; fuera lo repetido, el propio cliente y los clientes de la agencia", () => {
    const n = competidoresNuevos(hallados, cargados, deLaAgencia);
    expect(n.map((x) => x.website)).toEqual(["https://vecino.com.ar", "https://nueva.com.ar"]);
    expect(n[0]).toEqual({
      name: "Vecino Propiedades", website: "https://vecino.com.ar", igHandle: "vecino_prop", fbPageUrl: "https://facebook.com/vecino",
      notes: "Descubierto por el Explee propio (Rosario): vende lo mismo en Rosario",
    });
    expect(n[1].igHandle).toBe("nueva.ok");
  });

  it("respeta el tope por semana y no repite dentro de la misma tanda", () => {
    const tanda = [1, 2, 3].map((i) => ({ domain: `a${i}.com`, name: `A ${i}` })).concat([{ domain: "a1.com", name: "A uno" }]);
    expect(competidoresNuevos(tanda, [], [], 2)).toHaveLength(2);
    expect(competidoresNuevos(tanda, [], [], 9)).toHaveLength(3);
  });
});

describe("clienteQueToca", () => {
  const ahora = Date.parse("2026-11-26T12:00:00Z"); // jueves 9:00 de Argentina
  const hoy = new Date(ahora - 3 * 3600_000).getUTCDay();
  // Un id por día de la semana.
  const idDe = (dia: number) => Array.from({ length: 200 }, (_, i) => `cliente-${i}`).find((id) => diaDeCliente(id) === dia)!;

  it("le toca al de hoy que no se analizó esta semana; el nuevo de otro día espera el suyo", () => {
    const deHoy = idDe(hoy), deManana = idDe((hoy + 1) % 7), deAyer = idDe((hoy + 6) % 7);
    expect(clienteQueToca([{ id: deManana, analizadoAt: null }], ahora)).toBeNull();
    expect(clienteQueToca([{ id: deHoy, analizadoAt: null }, { id: deManana, analizadoAt: null }], ahora)).toBe(deHoy);
    expect(clienteQueToca([{ id: deHoy, analizadoAt: new Date(ahora - 3600_000).toISOString() }], ahora)).toBeNull();
    // Al que le falló la corrida le toca de nuevo al día siguiente, no a la semana.
    expect(clienteQueToca([{ id: deHoy, analizadoAt: new Date(ahora - 3600_000).toISOString(), fallo: true }], ahora)).toBeNull();
    expect(clienteQueToca([{ id: deManana, analizadoAt: new Date(ahora - 25 * 3600_000).toISOString(), fallo: true }], ahora)).toBe(deManana);
    // El de ayer que quedó sin hacer va antes que el de hoy.
    expect(clienteQueToca([{ id: deHoy, analizadoAt: null }, { id: deAyer, analizadoAt: new Date(ahora - 5 * 86_400_000).toISOString() }], ahora)).toBe(deAyer);
  });
});
