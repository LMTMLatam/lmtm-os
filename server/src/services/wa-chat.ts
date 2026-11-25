// LMTM-OS: el chat privado del bot de WhatsApp (pedido de Naza 25/11: «que Marcos
// pueda hablar con el agente y preguntarle cosas, que el agente le responda»).
//
// Quien está en WA_CHAT_PERMITIDOS le escribe por privado al número del bot y le
// contesta un modelo que SOLO LEE el cerebro (services/cerebro.ts): la agencia,
// los clientes, la ficha de uno y lo que se hizo. No ejecuta nada. A cualquier
// otro número no se le contesta.
//
// WA_CHAT_PERMITIDOS: ids separados por coma. WhatsApp ya no entrega el teléfono
// de quien escribe sino su LID (el `sender_jid` de wa_group_messages), así que
// cada id puede ser un LID o un teléfono; se comparan solo los dígitos.

import { timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { sendWhatsAppToNumber } from "./agency-ops.js";
import { actividad, cliente, empresa, resolverCliente } from "./cerebro.js";

interface Llamada { id: string; type: "function"; function: { name: string; arguments: string } }
export interface Mensaje { role: "system" | "user" | "assistant" | "tool"; content?: string | null; tool_calls?: Llamada[]; tool_call_id?: string }

const VUELTAS = 6;
const TOPE_HERRAMIENTA = 40_000; // la ficha de un cliente ronda los 30.000 caracteres
const TOPE_HISTORIAL = 12;
const TOPE_RESPUESTA = 3500;

const soloDigitos = (v: unknown) => String(v ?? "").split("@")[0]!.split(":")[0]!.replace(/\D/g, "");

/** ¿Alguno de estos ids (LID o teléfono, con o sin @dominio) puede chatear? Pura. */
export function estaPermitido(ids: unknown[], lista = process.env.WA_CHAT_PERMITIDOS ?? ""): boolean {
  const permitidos = new Set(lista.split(",").map(soloDigitos).filter(Boolean));
  return ids.some((id) => permitidos.has(soloDigitos(id)));
}

/**
 * ¿Este webhook lo mandó el gateway? `/wa-bot/webhook` es público: sin esta clave
 * cualquiera podría mandar un «mensaje privado» diciendo ser alguien de la lista
 * y recibir la respuesta en su propio número. Pura.
 */
export function claveDelGateway(dada: string | undefined, esperada = process.env.OPENWA_API_KEY ?? ""): boolean {
  const a = Buffer.from(dada ?? "");
  const b = Buffer.from(esperada);
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

const sinParametros = { type: "object", properties: {} };
const HERRAMIENTAS = [
  { type: "function", function: { name: "empresa", description: "Cómo trabaja la agencia: procesos, reglas, equipo, agentes, rutinas y lecciones.", parameters: sinParametros } },
  { type: "function", function: { name: "clientes", description: "Lista de clientes activos con su rubro.", parameters: sinParametros } },
  {
    type: "function",
    function: {
      name: "cliente",
      description: "La ficha completa de un cliente: marca, productos, web, pauta de 30 días, competidores, decisiones abiertas, memoria y lo que se hizo en 14 días.",
      parameters: { type: "object", properties: { cliente: { type: "string", description: "Nombre (aunque sea parcial) o slug." } }, required: ["cliente"] },
    },
  },
  {
    type: "function",
    function: {
      name: "actividad",
      description: "Todo lo que se hizo en un período: piezas, decisiones, acciones de pauta, tareas, informes y publicaciones. Sin cliente: toda la agencia.",
      parameters: {
        type: "object",
        properties: {
          cliente: { type: "string", description: "Nombre o slug. Vacío: toda la agencia." },
          dias: { type: "integer", description: "Días hacia atrás, de 1 a 90 (por defecto 7)." },
          tipo: { type: "string", description: "pieza | decision | accion | tarea | informe | publicacion" },
        },
      },
    },
  },
];

async function ejecutar(db: Db, nombre: string, args: Record<string, unknown>): Promise<unknown> {
  if (!HERRAMIENTAS.some((h) => h.function.name === nombre)) return { error: `No existe la herramienta «${nombre}».` };
  if (nombre === "empresa") return empresa(db);
  if (nombre === "clientes") return db.execute(sql`select name, industry from clients where status = 'active' order by name`);
  const q = typeof args.cliente === "string" ? args.cliente.trim() : "";
  const r = q ? await resolverCliente(db, q) : null;
  if (r && "error" in r) return r;
  if (nombre === "cliente") return r ? cliente(db, r.id) : { error: "Falta el cliente." };
  return actividad(db, {
    clientId: r?.id ?? null,
    dias: Math.min(90, Math.max(1, Number(args.dias) || 7)),
    tipo: typeof args.tipo === "string" && args.tipo ? args.tipo : null,
    limite: 60,
  });
}

function sistema(ahora = new Date()): string {
  const hoy = ahora.toLocaleDateString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", weekday: "long", day: "numeric", month: "long", year: "numeric" });
  return [
    "Sos el asistente de LMTM, una agencia de marketing, y contestás por WhatsApp a una persona del equipo.",
    `Hoy es ${hoy} (Buenos Aires).`,
    "- Antes de afirmar algo de un cliente o de lo que se hizo, consultá las herramientas. Nunca inventes números, fechas ni nombres: si el dato no está, decí que no lo tenés.",
    "- Solo leés. No podés publicar, pausar, crear tareas ni cambiar nada: si te lo piden, decí que eso se hace desde el panel.",
    "- Respondé corto y en español rioplatense, como un mensaje de WhatsApp: sin títulos ni tablas; *negrita* con un solo asterisco y guiones para las listas.",
  ].join("\n");
}

async function modelo(mensajes: Mensaje[]): Promise<Mensaje> {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY ?? ""}` },
    // El modelo se lee de env en cada llamada, como ANTHROPIC_CHAT_MODEL: cambiarlo no pide deploy.
    body: JSON.stringify({ model: process.env.WA_CHAT_MODEL || "gpt-4o-mini", messages: mensajes, tools: HERRAMIENTAS, max_tokens: 900 }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const m = ((await r.json()) as { choices?: Array<{ message?: Mensaje }> }).choices?.[0]?.message;
  if (!m) throw new Error("El modelo no devolvió ningún mensaje.");
  return m;
}

/**
 * Una vuelta de conversación: pregunta → herramientas → respuesta. Al historial
 * solo van la pregunta y la respuesta (lo que devuelven las herramientas es
 * grande y se vuelve a pedir si hace falta).
 */
export async function responder(db: Db, historial: Mensaje[], pregunta: string, llamar: typeof modelo = modelo): Promise<string> {
  const conv: Mensaje[] = [{ role: "system", content: sistema() }, ...historial, { role: "user", content: pregunta }];
  for (let i = 0; i < VUELTAS; i++) {
    const m = await llamar(conv);
    conv.push(m);
    if (!m.tool_calls?.length) {
      const texto = (m.content ?? "").trim() || "No tengo una respuesta para eso.";
      historial.push({ role: "user", content: pregunta }, { role: "assistant", content: texto });
      historial.splice(0, Math.max(0, historial.length - TOPE_HISTORIAL));
      return texto;
    }
    for (const c of m.tool_calls) {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(c.function.arguments || "{}") as Record<string, unknown>; } catch { /* sin argumentos */ }
      const res = await ejecutar(db, c.function.name, args).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
      conv.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(res).slice(0, TOPE_HERRAMIENTA) });
    }
  }
  return "No llegué a una respuesta. Probá con una pregunta más puntual.";
}

// shortcut: el historial vive en memoria y un deploy lo borra; pasarlo a agent_chat_sessions si eso molesta.
const historiales = new Map<string, Mensaje[]>();
const colas = new Map<string, Promise<void>>(); // un mensaje por vez por persona
const vistos = new Set<string>(); // WhatsApp puede entregar dos veces el mismo mensaje

/** Entra un mensaje privado al bot. No espera: la respuesta sale cuando está. */
export function atenderPrivado(db: Db, d: Record<string, unknown>): void {
  const de = typeof d.from === "string" ? d.from : "";
  if (!de) return;
  if (!estaPermitido([de, d.senderPn, d.senderLid])) {
    // Queda en el log con qué id llega, para poder sumar a la persona a WA_CHAT_PERMITIDOS.
    console.log(`[wa-chat] privado de ${soloDigitos(de)} sin contestar: no está en WA_CHAT_PERMITIDOS`);
    return;
  }
  const id = typeof d.id === "string" ? d.id : "";
  if (id) {
    if (vistos.has(id)) return;
    if (vistos.size > 500) vistos.clear();
    vistos.add(id);
  }
  const pregunta = typeof d.body === "string" ? d.body.trim() : "";
  const turno = (colas.get(de) ?? Promise.resolve()).then(async () => {
    let texto = "Por ahora solo leo texto: escribime la pregunta.";
    if (pregunta) {
      const historial = historiales.get(de) ?? [];
      historiales.set(de, historial);
      try {
        texto = await responder(db, historial, pregunta);
      } catch (e) {
        console.warn("[wa-chat] no pude responder:", e instanceof Error ? e.message : e);
        texto = "No pude responder ahora. Probá de nuevo en un rato.";
      }
    }
    const r = await sendWhatsAppToNumber(de, texto.slice(0, TOPE_RESPUESTA));
    if (!r.ok) console.warn("[wa-chat] no salió la respuesta:", r.error);
  });
  colas.set(de, turno.catch(() => undefined));
}
