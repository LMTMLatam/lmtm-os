// Prueba EN VIVO de la radiografía (a mano; no corre con la suite). Necesita un lmtm-redes andando.
//   REDES_URL=http://127.0.0.1:8791 REDES_TOKEN=... pnpm tsx scripts/probar-radiografia.ts <sitio>...
// Arma la radiografía de cada sitio con REM y el cliente de datos propios, sin base: Instagram queda «sin medir».
import { reverseEngineer } from "@paperclipai/rem";
import { DatosPropios, paraGuardar, resumenDe } from "../src/services/radiografia.js";

// Una base que no devuelve nada: cualquier consulta encadenada termina en [].
const sinBase: any = new Proxy(function () {}, { get: (_t, k) => (k === "then" ? (ok: (v: unknown[]) => void) => ok([]) : sinBase), apply: () => sinBase });

for (const sitio of process.argv.slice(2)) {
  const datos = new DatosPropios(sinBase);
  const t0 = Date.now();
  const corrida = await reverseEngineer(sitio, { only: ["website", "seo", "history", "paid", "social"], sc: datos });
  console.log(`\n=== ${sitio} → ${corrida.brand} · ${Math.round((Date.now() - t0) / 1000)} s · ${datos.spent} pedidos a lmtm-redes · fallas de anuncios: ${datos.fallas.join(", ") || "ninguna"}`);
  for (const c of resumenDe(corrida).canales) console.log(`  ${c.nombre.padEnd(20)} ${c.estado.padEnd(8)} ${c.fuerza}  ${c.senal}`);
  console.log("  fuentes:", corrida.sources.map((s) => `${s.source}:${s.status}`).join(" "));
  console.log("  sin dato:", corrida.unknowns.map((u) => `${u.channel} (${u.reason.slice(0, 70)})`).join(" · "));
  console.log(`  contenido: ${corrida.content.length} · se guardan ${Math.round(JSON.stringify(paraGuardar(corrida)).length / 1024)} KB`);
}
