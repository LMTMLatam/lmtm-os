import { describe, expect, it } from "vitest";
import { datosDeOtraEmpresa } from "../clickup-sync.js";

const pagina = (empresa: string) => `Generado automáticamente\n\n# 0\. Identificación\n\n**Nombre de la empresa**\n${empresa}\n\n**Email**\nx@y.com`;

describe("página Datos del cliente de otra empresa", () => {
  it("descarta la copia de Cliente Natural en otro cliente", () => {
    expect(datosDeOtraEmpresa("Datos del cliente (automático)", pagina("Cliente Natural"), "ULTRA FIBRA")).toBe("Cliente Natural");
  });
  it("acepta la propia, con variantes de nombre", () => {
    expect(datosDeOtraEmpresa("Datos del cliente (automático)", pagina("Cliente Natural"), "Cliente Natural")).toBeNull();
    expect(datosDeOtraEmpresa("Datos del cliente (automático)", pagina("UltraFibra SRL"), "ULTRA FIBRA")).toBeNull();
    expect(datosDeOtraEmpresa("Datos del cliente (automático)", pagina("Reno Amoblamientos"), "RENO")).toBeNull();
  });
  it("acepta la razón social que está en el alias", () => {
    expect(datosDeOtraEmpresa("Datos del cliente (automático)", pagina("Megalink SRL"), "ULTRAFIBRA")).toBeNull();
    expect(datosDeOtraEmpresa("Datos del cliente (automático)", pagina("Megalink SRL"), "Criser")).toBe("Megalink SRL");
  });
  it("no toca otras páginas ni las que no traen nombre", () => {
    expect(datosDeOtraEmpresa("Enfoque Técnico", pagina("Cliente Natural"), "Criser")).toBeNull();
    expect(datosDeOtraEmpresa("Datos del cliente (automático)", "sin nombre", "Criser")).toBeNull();
  });
});
