// LMTM-OS: agent tool-execution endpoint.
//
// The minimax_local adapter runs the model HTTP-direct (no spawned process), so
// when the model emits a tool call there is nothing to execute it. This router
// is the executor: the adapter (authenticated with the agent's local JWT) lists
// the available tools and runs them here, in-process, with full access to the
// issue service and the plugin tool dispatcher.
//
// Exposed tools:
//  - CORE: get_issue, post_comment, set_issue_status, create_child_issue — let an
//    agent read its task and CLOSE THE LOOP (comment its result + mark the issue
//    done/blocked) so runs actually progress instead of spinning.
//  - PLUGIN: every tool registered by the bundled LMTM plugins (Meta Ads, etc.).
//
// Auth: the agent JWT (req.actor.type === "agent") or a board actor.

import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { clients, competitors, accountScores, organicPosts, adsAccountMappings, adsInsights, adsAlerts, learnings, agentDeliverables, hooks, issues, agents, trends, nicheReports, webPropiedades } from "@paperclipai/db";
import { isNotNull, isNull, ne } from "drizzle-orm";
import { desc, eq, and, gte, lte, or, inArray, sql } from "drizzle-orm";
import { issueService } from "../services/issues.js";
import type { PluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import { getClientBrain, upsertMemory, type MemoryKind } from "../services/customer-brain.js";
import { memoriaEnTexto } from "../services/cerebro.js";
import { aggInsights, dayStr, sendWhatsAppToNumber } from "../services/agency-ops.js";
import { avisarAlEquipo } from "../services/wa-embudo.js";
import { fetchAccountBalances } from "../services/balance-monitor.js";
import { getRedesScheduledContent, getRedesCalendar } from "../services/clickup-sync.js";
import { createClientTask } from "../services/client-tasks.js";
import { clickupTools, googleTools } from "../services/agent-mcp-tools.js";
import { HERRAMIENTAS as HERRAMIENTAS_CLICKUP } from "@paperclipai/mcp-clickup";
import { HERRAMIENTAS as HERRAMIENTAS_GOOGLE } from "@paperclipai/mcp-google";
import { enRutinas, resolveCompanyId } from "../services/intel-common.js";
import { canonicalizeNiches, trendMatchesIndustry } from "../services/niche-slugs.js";
import {
  esDeAccion,
  mensajeDeBloqueo,
  modoDeAgente,
  puedeUsar,
  MODO_POR_DEFECTO,
  type ModoAgente,
} from "../services/agent-modo.js";
import { ejecutarHerramientaVideo, fueraDeEquipo, NOMBRES_VIDEO, VIDEO_TOOLS } from "../services/video-agente.js";
import { unauthorized } from "../errors.js";
import { assertMiembro } from "./authz.js";
import { AGENTE_EQUIPO } from "./conector-mcp.js";
import {
  grilla as grillaVideo, guardarPlantilla as guardarPlantillaVideo, guardarViral as guardarViralVideo,
  limpiarMedicion, plantillaDe as plantillaVideo, resolverNicho as resolverNichoVideo, viralesDe as viralesDeVideo,
} from "../services/video-tipos.js";
import { medirVideo } from "../services/redes.js";

type ToolDef = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

/** Con este número de tareas abiertas de agentes en un cliente, no se delegan más. */
const TOPE_TAREAS_POR_CLIENTE = 12;
/** delegate_to_agent (12/11): las tareas abiertas crecían ~44 por día. 40 es donde
 *  ya arranca el rebalanceo de issue-router; 20 deja trabajar a quien delega. */
const TOPE_COLA_DESTINO = 40;
const TOPE_DELEGADAS_POR_AGENTE = 20;

const CORE_TOOLS: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "get_issue",
      description:
        "Lee los detalles de un issue (título, descripción, estado). Pasá el id o el identificador (ej. LMTM-7).",
      parameters: {
        type: "object",
        properties: { issueId: { type: "string", description: "ID o identificador del issue (ej. LMTM-7)" } },
        required: ["issueId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "post_comment",
      description:
        "Deja un comentario en el issue con tu análisis, resultado o pregunta. Es la forma de entregar tu trabajo al equipo.",
      parameters: {
        type: "object",
        properties: {
          issueId: { type: "string", description: "ID o identificador del issue" },
          body: { type: "string", description: "Texto del comentario (markdown)" },
        },
        required: ["issueId", "body"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_issue_status",
      description:
        "Cambia el estado del issue. Usá 'done' cuando completaste la tarea (dejá antes un comentario con el resultado), 'blocked' si estás bloqueado (explicá por qué en un comentario), 'in_progress' si seguís. SIEMPRE cerrá la tarea con un estado para que no quede colgada.",
      parameters: {
        type: "object",
        properties: {
          issueId: { type: "string" },
          status: { type: "string", enum: ["done", "in_progress", "blocked", "backlog", "todo", "cancelled"] },
          reason: { type: "string", description: "Motivo breve del cambio (opcional)" },
        },
        required: ["issueId", "status"],
      },
    },
  },
  // ── Acceso a datos del cliente (lectura) ──────────────────────────────────
  {
    type: "function",
    function: {
      name: "list_clients",
      description:
        "Lista los clientes activos de la agencia (id, nombre, slug). Usalo para encontrar el clientId de un cliente por su nombre antes de pedir sus datos.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_client_brain",
      description:
        "Devuelve la MEMORIA viva del cliente: hechos, decisiones, preferencias, riesgos, performance y el Enfoque Técnico acumulado. Leelo SIEMPRE antes de trabajar sobre un cliente para tener contexto.",
      parameters: {
        type: "object",
        properties: { clientId: { type: "string", description: "UUID del cliente (de list_clients)" } },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_client_competitors",
      description: "Lista los competidores cargados del cliente (nombre, redes, web, notas, anuncios de muestra).",
      parameters: {
        type: "object",
        properties: { clientId: { type: "string" } },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_niche_report",
      description:
        "Guarda el RADAR DE NICHO semanal: informe accionable por rubro que ve el equipo en el panel de Nichos. Secciones: analisisCruzado (qué funciona entre NUESTROS clientes del rubro, orgánico y pauta por separado, con números), referentes (cuentas EXTERNAS tendencia del rubro — BsAs/otro país, TikTok/IG/Ads Library — con urlPerfil y urlEjemplo REALES), ideas (cada una con titulo + detalle + url de REFERENCIA de donde salió — si la sacaste de redes porque funciona, el link es OBLIGATORIO), planPorCliente (2-3 movidas concretas por cliente del rubro: para dónde ir, no datos). Upsert por rubro+semana.",
      parameters: {
        type: "object",
        properties: {
          niche: { type: "string", description: "Rubro canónico (slug de clients.industry)" },
          analisisCruzado: {
            type: "object",
            properties: {
              organico: { type: "string", description: "Qué está funcionando en orgánico entre nuestros clientes del rubro (formatos, ganchos, cadencia) y cómo se compara con el benchmark" },
              pauta: { type: "string", description: "Qué está funcionando en pauta (CTR/CPL reales vs benchmark, campañas ganadoras) y qué están pautando los referentes externos" },
            },
          },
          referentes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                nombre: { type: "string" },
                cuenta: { type: "string", description: "@usuario" },
                plataforma: { type: "string", description: "instagram | tiktok | meta-ads" },
                ubicacion: { type: "string", description: "ej. Buenos Aires, México, España" },
                queHacen: { type: "string", description: "Qué hacen que funciona (orgánico y/o pauta)" },
                urlPerfil: { type: "string" },
                urlEjemplo: { type: "string", description: "Link a un post/reel/anuncio concreto" },
              },
              required: ["nombre"],
            },
          },
          ideas: {
            type: "array",
            items: {
              type: "object",
              properties: {
                titulo: { type: "string" },
                detalle: { type: "string", description: "Qué es, por qué funciona, cómo lo adaptamos" },
                url: { type: "string", description: "Link de referencia (OBLIGATORIO si salió de redes)" },
                fuente: { type: "string", description: "De dónde salió (cuenta/plataforma)" },
              },
              required: ["titulo"],
            },
          },
          planPorCliente: {
            type: "array",
            items: {
              type: "object",
              properties: {
                cliente: { type: "string" },
                clientId: { type: "string" },
                movidas: { type: "array", items: { type: "string" }, description: "2-3 acciones concretas de dirección" },
              },
              required: ["cliente", "movidas"],
            },
          },
        },
        required: ["niche"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_client_competitor",
      description:
        "Carga un COMPETIDOR del cliente: un negocio REAL y EXTERNO del mismo rubro/zona (NUNCA otro cliente de la agencia — el sistema lo rechaza). El servidor COMPRUEBA la fuente antes de guardar: tiene que haber un igHandle que sea una cuenta de empresa real (Business Discovery) o un website que responda; si no, lo rechaza. Nunca adivines usuarios ni sitios: verificá con get_redes_publicas o el sitio del negocio. Dedupe automático por nombre.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          name: { type: "string", description: "Nombre del competidor" },
          igHandle: { type: "string", description: "@usuario de Instagram (sin URL)" },
          fbPageUrl: { type: "string", description: "URL de la página de Facebook o del Ads Library" },
          website: { type: "string" },
          notes: { type: "string", description: "Por qué es competidor relevante (rubro, zona, tamaño)" },
        },
        required: ["clientId", "name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_guia_contenido",
      description:
        "GUÍA DE CONTENIDO: empezá acá para cualquier pieza de un cliente (video, reel, historia, placa, carrusel). En una llamada trae la identidad de marca, lo que se sabe del producto pedido, la memoria, lo que mejor le funcionó, el material REAL de Drive (videos, fotos, logos, con link de descarga de 24 h), su web y la receta para producirla. Acepta el nombre del cliente aunque sea parcial. Solo lectura.",
      parameters: {
        type: "object",
        properties: {
          cliente: { type: "string", description: "Nombre (aunque sea parcial) o id del cliente." },
          producto: { type: "string", description: "Producto, servicio o tema de la pieza." },
          formato: { type: "string", enum: ["reel", "video", "historia", "placa", "carrusel"] },
          refrescar: { type: "boolean", description: "Rehacer el índice de Drive y la lectura de la web (solo si falta algo subido hoy)." },
          tipo: { type: "string", description: "Tipo de video (recorrido, producto, testimonio…): suma su plantilla de edición." },
        },
        required: ["cliente"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_analisis_seo",
      description:
        "ANÁLISIS SEO de la web de un cliente (o de cualquier URL, por ejemplo un competidor): título, descripción, encabezados, indexación, datos estructurados, imágenes sin texto alternativo, robots.txt, sitemap y, si Google contesta, la velocidad en celular y los Core Web Vitals reales. Devuelve los problemas ordenados por gravedad. Con clientId usa la web cargada en su Marca. Solo lectura.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          url: { type: "string", description: "Otra URL a analizar (si no, la web del cliente)." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_web_hosting",
      description:
        "AUDITORÍA TÉCNICA de la web del cliente desde su hosting (Hostinger): certificado SSL y si fuerza https, versión de PHP y si muestra errores, cache, redirecciones y, si es WordPress, versión del núcleo, actualizaciones y CADA plugin y tema con su versión, si tiene actualización y sus VULNERABILIDADES conocidas. Solo la web cargada en la Marca del cliente (o un subdominio). wordpress=null es que no es WordPress, no que esté sano. Combinala con get_analisis_seo. Solo lectura.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          dominio: { type: "string", description: "Otro dominio o subdominio del mismo cliente. Si no, su web principal." },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_web_archivos",
      description:
        "Lista una carpeta o lee un archivo de texto de la web del cliente en Hostinger (robots.txt, .htaccess, una plantilla…). Los archivos con credenciales no se devuelven. Solo lectura.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          dominio: { type: "string" },
          ruta: { type: "string", description: "Relativa a la raíz de la web. Vacío = la raíz." },
          leer: { type: "boolean", description: "true = devuelve el contenido del archivo; false = lista la carpeta." },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_web_contenido",
      description:
        "Entra al WordPress del cliente (sesión temporal de administrador que da Hostinger, sin contraseñas) y busca DÓNDE aparece un texto: páginas y entradas (con el widget de Elementor exacto) e ítems de menú. Con administradores=true lista los administradores (para revisar una web hackeada). Devuelve los postId / menuItemId que pide proponer_cambio_web y, en páginas sin Elementor (Divi, Gutenberg), `contenidoCrudo`: el texto exacto como está guardado, para copiar en `buscar` sin probar a ciegas. Solo lectura.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          dominio: { type: "string" },
          buscar: { type: "string", description: "Texto a buscar (ej. el del spam que marcó get_web_hosting)." },
          administradores: { type: "boolean" },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cambio_codigo",
      description:
        "CÓDIGO del CRM propio (repo crm, en el VPS) o de LMTM-OS (repo lmtm-os). Es el ÚNICO camino para cambiar código: no existe SSH, ni escritura en /app, ni base directa. accion=leer: muestra un archivo (ruta, desde, lineas) o busca un texto (buscar). accion=proponer: recibe un diff unificado (diff), la justificacion (qué arregla, por qué, riesgo), la prueba (comando que confirma que anda, opcional) y cómo revertir; valida que aplique y deja una aprobación: se aplica SOLO cuando una persona la aprueba. Después de proponer, pasá la tarea a in_review y pará. Nunca toca .env, llaves ni secretos.",
      parameters: {
        type: "object",
        properties: {
          accion: { type: "string", enum: ["leer", "proponer"] },
          repo: { type: "string", enum: ["crm", "lmtm-os"] },
          ruta: { type: "string" },
          buscar: { type: "string" },
          desde: { type: "number" },
          lineas: { type: "number" },
          diff: { type: "string" },
          justificacion: { type: "string" },
          prueba: { type: "string" },
          revertir: { type: "string" },
        },
        required: ["accion", "repo"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "proponer_cambio_web",
      description:
        "PROPONE un cambio en la web del cliente en Hostinger. NO lo ejecuta: deja una aprobación con el cambio exacto y se ejecuta solo cuando una persona la aprueba (actualizar un plugin puede tirar la web). Acciones: actualizar_plugins (plugins: slugs), actualizar_temas (temas: slugs), desactivar_plugin (plugin), actualizar_wordpress (soloMenor: true por defecto), instalar_ssl, forzar_https, crear_redireccion (desde, hacia), purgar_cache, version_php (version, ej. \"8.3\"); y de CONTENIDO: quitar_spam (postId o menuItemId: saca solo los bloques ocultos con enlaces ajenos; un ítem de menú se borra solo si ES el spam) y reemplazar_texto (postId, buscar: texto exacto, reemplazar: nuevo o vacío) y bajar_administrador (userId: pasa a suscriptor un administrador sospechoso, por ejemplo uno creado hace poco con un mail ajeno; nunca el único). Los slugs salen de get_web_hosting; postId/menuItemId de get_web_contenido. `justificacion` es lo que lee quien aprueba: vulnerabilidad, versión, qué se arregla y qué riesgo tiene.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          dominio: { type: "string" },
          accion: { type: "string", enum: ["actualizar_plugins", "actualizar_temas", "desactivar_plugin", "actualizar_wordpress", "instalar_ssl", "forzar_https", "crear_redireccion", "purgar_cache", "version_php", "quitar_spam", "reemplazar_texto", "bajar_administrador", "deshacer"] },
          actionId: { type: "string", description: "Para accion=deshacer: el id que devolvió el reemplazar_texto. Vuelve la página a como estaba; se niega si la tocaron después." },
          plugins: { type: "array", items: { type: "string" } },
          temas: { type: "array", items: { type: "string" } },
          plugin: { type: "string" },
          soloMenor: { type: "boolean" },
          desde: { type: "string" },
          hacia: { type: "string" },
          version: { type: "string" },
          postId: { type: "number" },
          menuItemId: { type: "number" },
          userId: { type: "number" },
          buscar: { type: "string" },
          reemplazar: { type: "string" },
          justificacion: { type: "string" },
        },
        required: ["clientId", "accion", "justificacion"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_rendimiento_web",
      description:
        "RENDIMIENTO DE LA WEB de un cliente, de Google Search Console y Google Analytics 4: clics e impresiones en Google, posición media, sesiones, usuarios, eventos clave (conversiones), interacción, los últimos N días contra los N anteriores, lo más buscado, las páginas que más traen, canales, landings con su canal, fuentes y qué eventos clave tiene configurados. Incluye OPORTUNIDADES: búsquedas donde la web aparece en posición 4 a 20 con muchas impresiones (un contenido o una mejora de esa página las sube). null = esa fuente no está vinculada (nunca 0); 'falta' dice qué hay que hacer. Las ventanas terminan donde el dato ya es final (Search Console hoy-3, Analytics hoy-2). Solo lectura.",
      parameters: {
        type: "object",
        properties: { clientId: { type: "string" }, dias: { type: "number", description: "Ventana en días (7 a 90, por defecto 28)." } },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "vincular_web_google",
      description:
        "VINCULA a un cliente su sitio de Search Console y/o su propiedad de Google Analytics 4 cuando no se emparejaron solos por la web (subdominios, varias propiedades con la misma web). Sin gscSitio ni ga4Propiedad devuelve la lista de sitios y propiedades que ven las cuentas de Google conectadas, para elegir. Lo que se vincula acá queda fijo (la búsqueda automática no lo cambia) y se sincroniza en el momento.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          web: { type: "string", description: "Cuál de las webs del cliente (dominio). Sin web, la de Marca." },
          gscSitio: { type: "string", description: "Tal cual lo lista: 'sc-domain:ejemplo.com' o 'https://www.ejemplo.com/'." },
          ga4Propiedad: { type: "string", description: "'properties/123456789'." },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "completar_marca",
      description:
        "COMPLETA la Marca de un cliente: busca su web (Enfoque Técnico o su página de Facebook, solo si responde), toma los colores principales (la paleta del Enfoque Técnico o, si no hay, los de la web) y vuelca del Enfoque Técnico el tono, las tipografías, las palabras que usa y evita, el mensaje, el público y el diferencial. Nunca pisa lo que cargó una persona. Corre solo todos los días; usala para un cliente nuevo o cuando cambió su Enfoque Técnico (forzar=true lo vuelve a leer).",
      parameters: {
        type: "object",
        properties: { clientId: { type: "string" }, forzar: { type: "boolean" } },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_redes_publicas",
      description:
        "Lee el perfil PÚBLICO de una cuenta de Instagram (usuario) o de una página de Facebook (url) que no es nuestra —un competidor, un referente del rubro— con sus últimas publicaciones: me gusta, comentarios, formato, fecha, texto y cuántas veces lo normal de ESA cuenta rindió cada una. Lector propio, sin costo. Dice si el usuario no existe o es privado: usalo para verificar un competidor ANTES de cargarlo. Si devuelve 'bloqueado', Instagram frenó al servidor: probá más tarde, no insistas.",
      parameters: {
        type: "object",
        properties: {
          red: { type: "string", enum: ["instagram", "facebook"] },
          usuario: { type: "string", description: "Instagram: usuario sin @ (o la URL del perfil)" },
          url: { type: "string", description: "Facebook: URL de la página" },
        },
        required: ["red"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_client_ads_performance",
      description:
        "Métricas REALES de Meta Ads del cliente para los últimos N días (spend, impresiones, clicks, leads, reach, CTR, CPL, CPC). Datos sincronizados, no inventes.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          sinceDays: { type: "number", description: "Ventana en días (default 30)" },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_client_campaigns",
      description:
        "Pauta del cliente CAMPAÑA POR CAMPAÑA (y conjunto por conjunto en Meta): id, estado, fecha de fin, presupuesto diario, gasto, leads, CPL, días con gasto, y ADÓNDE MANDA (WhatsApp, formulario, mensajes, perfil o una página de la web; si es la web, cómo rinde esa página en Google Analytics con tráfico pago). Da los ids para pause_ad_entity / set_budget / shift_budget. Trae el objetivo de CPL.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          sinceDays: { type: "number", description: "Ventana en días, termina ayer (default 14, máximo 90)" },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_client_scores",
      description: "Devuelve el último score de Salud de cuenta (ads) y Operativo (cumplimiento) del cliente, 0-100.",
      parameters: {
        type: "object",
        properties: { clientId: { type: "string" } },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "portfolio_snapshot",
      description:
        "Foto AGREGADA de toda la agencia (últimos 7 días): clientes activos, spend y leads totales, cuántos clientes tienen datos y cuántos tienen alertas abiertas. Usalo ANTES de escalar un problema para distinguir si algo es SISTÉMICO (afecta a toda la cartera) o SOLO de tu cliente — así no escalás un falso outage.",
      parameters: { type: "object", properties: {} },
    },
  },
  // ── Autoaprendizaje (escritura en la memoria del cliente) ─────────────────
  // ── ClickUp (in-process MCP wrapper, mismo backend que el MCP stdio) ───────
  {
    type: "function",
    function: {
      name: "clickup_list_workspaces",
      description: "Lista los workspaces (teams) de ClickUp visibles al token. Útil para arrancar la exploración.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "clickup_list_spaces",
      description: "Lista los spaces de un workspace de ClickUp.",
      parameters: {
        type: "object",
        properties: { workspaceId: { type: "string", description: "Workspace id (de clickup_list_workspaces)" } },
        required: ["workspaceId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "clickup_list_lists",
      description: "Lista las listas dentro de un folder de ClickUp.",
      parameters: {
        type: "object",
        properties: { folderId: { type: "string", description: "Folder id de ClickUp" } },
        required: ["folderId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "clickup_list_tasks",
      description: "Lista las tareas (posts, etc.) de una lista de ClickUp. Útil para cruzar contenido programado con lo publicado en redes.",
      parameters: {
        type: "object",
        properties: {
          listId: { type: "string", description: "List id de ClickUp" },
          limit: { type: "number", description: "Cantidad máxima (default 50, max 100)" },
        },
        required: ["listId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "clickup_create_task",
      description:
        "Crea una tarea en una lista de ClickUp. Útil para anotar pendientes operativos que deben vivir en la planilla del cliente. Devuelve la tarea con su id y URL.",
      parameters: {
        type: "object",
        properties: {
          listId: { type: "string", description: "List id destino" },
          name: { type: "string", description: "Título de la tarea" },
          description: { type: "string", description: "Descripción markdown (opcional)" },
          priority: { type: "number", description: "1=urgente, 2=alta, 3=normal, 4=baja" },
          dueDate: { type: "number", description: "Fecha de vencimiento en Unix ms (opcional)" },
        },
        required: ["listId", "name"],
      },
    },
  },
  // ── Google Sheets (in-process MCP wrapper) ─────────────────────────────────
  {
    type: "function",
    function: {
      name: "sheets_read",
      description:
        "Lee un rango de celdas de un Google Sheet (la planilla de planning del cliente). Devuelve filas como arrays de strings. Usalo para verificar qué está cargado en la planilla del cliente.",
      parameters: {
        type: "object",
        properties: {
          spreadsheetId: { type: "string", description: "ID del Sheet (de clients.sheetsSpreadsheetId)" },
          range: { type: "string", description: "Rango A1 notation, ej. 'Hoja1!A1:F50'" },
        },
        required: ["spreadsheetId", "range"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "sheets_append",
      description:
        "Agrega filas al final de un rango del Sheet del cliente (programar nuevos posts, registrar learnings, etc.).",
      parameters: {
        type: "object",
        properties: {
          spreadsheetId: { type: "string" },
          range: { type: "string", description: "Rango destino, ej. 'Hoja1!A:F'" },
          values: {
            type: "array",
            description: "Filas a agregar (cada fila es un array de strings)",
            items: { type: "array", items: { type: "string" } },
          },
        },
        required: ["spreadsheetId", "range", "values"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remember_about_client",
      description:
        "Guarda un aprendizaje en la MEMORIA del cliente para que el sistema lo recuerde en el futuro. Usalo cuando descubrís algo útil y durable: qué creatividad/ángulo funciona, una preferencia del cliente, un riesgo, una decisión, un resultado clave. Así el sistema autoaprende a medida que trabajamos. NO guardes ruido ni cosas obvias.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          key: { type: "string", description: "Identificador corto del aprendizaje (ej. 'angulo-ganador', 'preferencia-tono')" },
          content: { type: "string", description: "El aprendizaje, claro y autocontenido (1-3 frases)" },
          kind: {
            type: "string",
            enum: ["fact", "preference", "decision", "event", "performance", "context", "risk"],
            description: "Tipo de memoria (default 'fact')",
          },
        },
        required: ["clientId", "key", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remember_team_lesson",
      description:
        "Guarda una LECCIÓN DE EQUIPO (no de un cliente puntual): limitaciones del sistema, patrones operativos, errores que otros agentes no deberían repetir. Ej: 'el guard de permisos no deja reasignar issues — pedirlo a un humano', 'antes de escalar un outage, chequear lmtmPortfolioSnapshot'. Visible para TODOS los agentes vía get_team_lessons.",
      parameters: {
        type: "object",
        properties: {
          area: { type: "string", description: "Área corta de la lección (ej. 'harness', 'escalation', 'clickup', 'meta', 'whatsapp')" },
          lesson: { type: "string", description: "La lección, clara y autocontenida (1-3 frases). Debe servirle a un colega que no vivió el problema." },
        },
        required: ["area", "lesson"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_hook",
      description:
        "Guarda un GANCHO en el Baúl de Ganchos: una primera línea/apertura probada que vale la pena reusar. Fuentes típicas: un post propio que rindió (sourceKind='organico'), un reel de un competidor (sourceKind='competidor', con views si las sabés), una tendencia, o manual. Con clientId queda en el baúl del cliente; sin clientId queda global para todo su nicho.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "El gancho, textual (1-2 frases)" },
          clientId: { type: "string", description: "Cliente dueño (opcional — sin esto es global del nicho)" },
          niche: { type: "string", description: "Nicho/rubro al que aplica (ej. 'inmobiliaria')" },
          sourceKind: { type: "string", enum: ["manual", "organico", "competidor", "tendencia"] },
          sourceRef: { type: "string", description: "De dónde salió: @creador, URL del reel/post, etc." },
          format: { type: "string", description: "reel | carrusel | story | estatico" },
          views: { type: "number", description: "Vistas de la pieza original, si se conocen" },
        },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_hooks",
      description:
        "Busca en el Baúl de Ganchos (por cliente y/o nicho y/o texto). Devuelve los mejores primero (pineados, más usados). Usalo antes de escribir un guion/copy para arrancar de un gancho probado en vez de inventar de cero.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "Filtrar por cliente (incluye los globales de su nicho)" },
          niche: { type: "string", description: "Filtrar por nicho" },
          q: { type: "string", description: "Texto a buscar dentro del gancho" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "tipos_de_video",
      description:
        "TIPOS DE VIDEO: la grilla de tipos de video (recorrido, producto, testimonio, habla-a-camara, tutorial... y los propios que cargó el equipo) con el estado de cada plantilla de edición (sin-plantilla, borrador, lista, aprobada, vieja) y cuántos virales medidos la respaldan. Hay plantillas generales ('todos'), por rubro y por cliente: con un cliente se ven también sus tipos propios y, si no tiene plantilla propia, la que hereda (hereda.desde). Usala para saber qué plantillas hay antes de editar o planear un video.",
      parameters: { type: "object", properties: { nicho: { type: "string", description: "Rubro (ej. 'inmobiliaria'), nombre de un cliente o 'todos'. Sin esto, general y los rubros." } } },
    },
  },
  {
    type: "function",
    function: {
      name: "plantilla_video",
      description:
        "La PLANTILLA DE EDICIÓN de un tipo de video para un cliente, un rubro o general. Con un cliente usa la más específica que exista (cliente → rubro → general: 'desde' dice de cuál sale) y suma las reglas de los tres niveles. Trae objetivo, duración, estructura por segundos, fórmulas de gancho, edición (cortes, subtítulos, zoom, efectos, música, look), prompt de IA, qué no hacer, las REGLAS del equipo (obligatorias), el perfil para `vtool --perfil` (perfil) y la guía en Markdown (guia), más los virales que la respaldan. Si el estado no es 'aprobada', avisá que es un borrador. Las reglas con origen 'persona' no se discuten.",
      parameters: {
        type: "object",
        properties: {
          nicho: { type: "string", description: "Nombre o slug de un cliente (lo mejor si el video es de un cliente), un rubro (ej. 'inmobiliaria') o 'todos'" },
          tipo: { type: "string", description: "Tipo de video: habla-a-camara, recorrido, producto, testimonio, tutorial, antes-y-despues, detras-de-escena, tendencia, promo, evento" },
        },
        required: ["nicho", "tipo"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buscar_virales",
      description:
        "VIRALES ya guardados por nicho y tipo de video: los de la competencia de los clientes (me gusta + comentarios×3 contra lo normal de SU cuenta) y los de Latinoamérica en TikTok e Instagram medidos con vistas (fuente 'estudio' o 'agente', con su red y su ficha: forma medida y respuestas sí/no). Videos que hicieron 3 veces o más lo normal de SU autor, con link, veces, texto y gancho; y 'noVirales' de las mismas cuentas para comparar. veces = null = cargado a mano sin medir. Para buscar virales NUEVOS en las redes: virales_buscar.",
      parameters: {
        type: "object",
        properties: {
          nicho: { type: "string", description: "Rubro o nombre de un cliente" },
          tipo: { type: "string", description: "Tipo de video (opcional)" },
          limite: { type: "number", description: "Máximo de virales (default 20)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "guardar_viral",
      description:
        "Carga un VIRAL: link del video, cuenta que lo publicó, nicho y tipo de video. Con medir=true (TikTok o Instagram) el SERVIDOR lo mide en el momento con lmtm-redes (vistas contra la mediana de su autor) y queda como evidencia aunque no sea competencia de un cliente; los números nunca se toman de quien carga. Sin medir, la cuenta se verifica (nada de cuentas inventadas) y queda «sin medir» si no la medimos. control=true = video NORMAL del mismo autor, para comparar. Podés sumar la ficha: forma (lo que midió vtool referencia) y respuestas sí/no.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Link del video (Instagram, TikTok, YouTube o Facebook)" },
          cuenta: { type: "string", description: "Usuario que lo publicó, sin @" },
          nicho: { type: "string", description: "Rubro (ej. 'inmobiliaria') o 'todos' si funciona en cualquier rubro" },
          tipo: { type: "string", description: "Tipo de video (o 'otro')" },
          gancho: { type: "string", description: "Lo que se dice o se lee en los primeros 3 s, textual (si lo viste)" },
          notas: { type: "string", description: "Qué lo hace funcionar, en una o dos frases" },
          medir: { type: "boolean", description: "TikTok/Instagram: que el servidor lo mida con lmtm-redes (recomendado)" },
          control: { type: "boolean", description: "Es un video normal del autor (no viral), para comparar" },
          forma: { type: "object", description: "De vtool referencia: duracion, cortes, planoMedio, primerCorte, palabrasPorSegundo, lufs, brillo, saturacion" },
          respuestas: { type: "object", description: "Preguntas sí/no de la ficha del estudio (clave → true/false)" },
        },
        required: ["url", "cuenta", "nicho", "tipo"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "guardar_plantilla_video",
      description:
        "Propone una VERSIÓN NUEVA de la plantilla de edición de un tipo de video en un nicho, armada con los virales de buscar_virales. Queda como borrador (o 'lista para revisar' si hay 5 virales medidos de 3 cuentas); la aprueba una persona en el panel, nunca un agente. Las reglas del equipo se conservan solas. Cada regla, gancho y 'no hacer' tiene que salir de los virales: citá el id del viral. Sin evidencia, no inventes.",
      parameters: {
        type: "object",
        properties: {
          nicho: { type: "string" },
          tipo: { type: "string" },
          motivo: { type: "string", description: "Qué cambió y por qué, en una frase" },
          contenido: {
            type: "object",
            description: "objetivo (texto), duracion [min,max] en s, estructura [{tramo,desde,hasta,que}], ganchos [{formula,viral}], edicion {cortes,subtitulos,zoom,sfx,musica,look,planos}, promptIa (estructura: anclas → descripción exacta → SHOT con un solo protagonista → fondo, luz y cámara fijos → LOOK → RULES), noHacer [texto], reglas [{texto,viral}], perfil {reel:{pausa (0.35-2),estilo (reel|caja|simple),zoom (0 o 1-1.3),sfx (bool),vol_musica,vol_sfx},duracion:[min,max]}",
          },
        },
        required: ["nicho", "tipo", "contenido"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_trend",
      description:
        "Guarda una TENDENCIA en el panel del nicho del cliente. Priorizá dos tipos y EVITÁ noticias genéricas de IA/marketing: (1) del RUBRO del cliente (inmobiliario, gastronomía, retail, salud, etc.) — una noticia/dato/movimiento del sector que dé para contenido; (2) de CONTENIDO — un formato/ángulo/tema que está rindiendo en ESE rubro (ej. 'reels de recorrido de propiedad', 'carruseles de 5 errores', 'antes/después de reforma'). Etiquetá honesto: 'potencial-de-gancho' solo si de verdad da para un posteo; 'explicativo' si es contexto; 'ignorar' si no. CLAVE: en `niches` poné SIEMPRE el/los rubro(s) específico(s) — un trend sin nicho aparece en TODOS los clientes, así que reservá `[]` SOLO para cambios universales de plataforma (ej. cambio de algoritmo de Instagram), nunca para noticias de sector o de IA/marketing.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Título corto de la tendencia" },
          url: { type: "string", description: "Link a la fuente" },
          source: { type: "string", description: "Fuente (ej. 'blog Anthropic', 'X')" },
          tag: { type: "string", enum: ["potencial-de-gancho", "explicativo", "ignorar"] },
          niches: { type: "array", items: { type: "string" }, description: "Rubro(s) específico(s) a los que aplica, ej. ['inmobiliario']. [] = universal, SOLO para cambios de plataforma — evitá [] en noticias de sector o de contenido." },
          summary: { type: "string", description: "Resumen de 1-2 frases: qué es y por qué sirve para contenido" },
        },
        required: ["title"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_aprendizaje",
      description:
        "LO QUE APRENDIÓ EL EQUIPO de los resultados medidos: por tipo de acción (presupuesto, negativas, sumar keywords, SEO…) y por rubro, cuántas veces mejoró, quedó igual o empeoró, con ejemplos; lo TUYO (cómo te viene saliendo a vos); y la competencia del cliente (REM: qué sitios cambiaron desde la última lectura). Consultalo ANTES de proponer o ejecutar en pauta, Google Ads o SEO: repetí lo que rinde en ese rubro y no repitas lo que viene saliendo mal.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "UUID del cliente (usa su rubro y su competencia)" },
          area: { type: "string", enum: ["pauta", "google_ads", "seo"], description: "Filtrar por área (opcional)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "registrar_seo",
      description:
        "Anotá en la BITÁCORA DE SEO Y GOOGLE ADS del cliente (la sección «SEO y Google Ads» del panel) lo que encontraste o hiciste en SEO, Google Ads, GEO o la web, con el PORQUÉ y los números. Los análisis SEO y las acciones de Google Ads y web ya se anotan solos: usala para lo que encontrás vos (una keyword que la competencia gana, un contenido que falta, un cambio que hiciste a mano). Mismo título = se actualiza la misma entrada.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          area: { type: "string", enum: ["seo", "google_ads", "geo", "web"] },
          tipo: { type: "string", enum: ["hallazgo", "accion"], description: "hallazgo = lo que encontraste; accion = lo que hiciste" },
          titulo: { type: "string", description: "Qué se encontró o qué se hizo, en una línea" },
          porque: { type: "string", description: "El motivo con los números que lo sostienen (mínimo una frase)" },
          keywords: { type: "array", items: { type: "string" }, description: "Las palabras clave o búsquedas involucradas" },
          url: { type: "string" },
          gravedad: { type: "string", enum: ["alta", "media", "baja"] },
          estado: { type: "string", enum: ["pendiente", "hecho", "descartado"] },
        },
        required: ["clientId", "area", "tipo", "titulo", "porque"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_deliverable",
      description:
        "Guardá un ENTREGABLE terminado como artefacto reutilizable (no un comentario): un copy final, un spec de campaña listo para lanzar, un reporte, una investigación o un plan. Queda ligado al issue y al cliente, buscable y reutilizable. Usalo cuando termines algo concreto, en vez de dejarlo enterrado en un comentario.",
      parameters: {
        type: "object",
        properties: {
          issueId: { type: "string", description: "ID o identificador del issue (ej. LMTM-7)" },
          clientId: { type: "string", description: "ID del cliente (opcional)" },
          kind: { type: "string", enum: ["copy", "campaign_spec", "report", "research", "plan", "other"], description: "Tipo de entregable" },
          title: { type: "string", description: "Título corto del entregable" },
          content: { type: "string", description: "El entregable completo en markdown, autocontenido" },
          url: { type: "string", description: "Link relacionado (tarea ClickUp, Sheet, etc.) — opcional" },
        },
        required: ["kind", "title", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_deliverables",
      description: "Lista los entregables guardados. CON clientId/issueId: los de ese cliente o issue, para reutilizar trabajo hecho. SIN filtros: devuelve la COBERTURA — qué clientes tienen el entregable más viejo (o nunca), para saber por quién empezar en una tanda rotativa.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "Filtrar por cliente (opcional)" },
          issueId: { type: "string", description: "Filtrar por issue (opcional)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "crm_request",
      description:
        "Operar el CRM PROPIO de LMTM (app FastAPI en crm.lmtmas.com) vía su API. El servidor maneja login y token; vos pasás método + path (relativo a /api, ej. '/users/', '/admin/overview') + body. Reglas en código: los GET y dry-runs (test-chat, channels test) son libres; las escrituras (crear usuario/cliente, conectar canal, editar agente IA) requieren OK humano — proponé en el issue y recién con aprobación pasá approved=true; DELETE, envío de mensajes, cambios de plan/suscripción y credenciales están PROHIBIDOS. Leé la skill lmtm-crm-propio antes de operar.",
      parameters: {
        type: "object",
        properties: {
          method: { type: "string", enum: ["GET", "POST", "PUT"], description: "Método HTTP" },
          path: { type: "string", description: "Path relativo a /api (ej. '/users/', '/pipeline/board', '/admin/companies')" },
          body: { type: "object", description: "Body JSON para POST/PUT (opcional)" },
          approved: { type: "boolean", description: "true SOLO si un humano ya aprobó explícitamente esta escritura en el issue" },
        },
        required: ["method", "path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_team_status",
      description:
        "Qué está haciendo AHORA el resto del equipo: issues en progreso o en review por agente (últimas 24h). Consultalo antes de arrancar un trabajo grande para no duplicar lo que otro colega ya está haciendo, o para saber a quién mencionar. Opcional 'clientId' para ver solo lo de un cliente.",
      parameters: {
        type: "object",
        properties: { clientId: { type: "string", description: "Filtrar por cliente (opcional)" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "pause_ad_entity",
      description:
        "PAUSAR una campaña o conjunto de anuncios (adset) de un cliente. En Meta sirve para campaña y adset; en Google SOLO para campaña. Usala cuando detectes gasto sin conversiones, CTR muy bajo o un aviso quemando presupuesto. MUEVE plata real: proponé la pausa en el issue con la justificación (números concretos) y esperá OK humano; recién con aprobación pasá approved=true. El servidor verifica que la entidad sea de ESE cliente. Para MOVER presupuesto usá set_budget o shift_budget; reanudar, crear y borrar siguen siendo cosa de un humano.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          entityType: { type: "string", enum: ["campaign", "adset"], description: "Tipo de entidad a pausar" },
          entityId: { type: "string", description: "ID de la campaña o adset (tal cual aparece en la data de la plataforma)" },
          approved: { type: "boolean", description: "true SOLO si un humano ya aprobó explícitamente esta pausa en el issue" },
          justificacion: { type: "string", description: "Los numeros que sostienen la propuesta (gasto, leads, CPL vs el rubro). Es lo que lee la persona que aprueba, y sin esto la propuesta no se arma." },
        },
        required: ["clientId", "entityType", "entityId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_budget",
      description:
        "SUBIR o BAJAR el presupuesto diario de una campaña (Meta y Google) o de un conjunto (solo Meta). Es la palanca para EMPUJAR lo que rinde, no solo frenar lo que no: si un conjunto trae leads por debajo del CPL del rubro, subirle el presupuesto hace más que pausar al vecino. El monto va en PESOS (unidades de la moneda), el servidor convierte a la unidad de cada plataforma. Límites que aplica el servidor y no se pueden saltar: como máximo 30% de cambio por vez, una vez cada 24h por entidad, y nunca por debajo de $1.000 (si querés apagarla, usá pause_ad_entity). Queda propuesto y el departamento de pauta lo EJECUTA SOLO dentro de la hora si los números del día lo sostienen (20/11: subir, bajar y mover no esperan a una persona; a las 72 h se deshace si empeoró). La justificacion tiene que ser exacta: entidad, período, gasto, leads, CPL y objetivo. Pasá ensayo=true primero para validar sin guardar.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          entityType: { type: "string", enum: ["campaign", "adset"], description: "En Google solo campaign" },
          entityId: { type: "string", description: "ID de la campaña o adset" },
          nuevoDiario: { type: "number", description: "Nuevo presupuesto diario EN PESOS (no centavos ni micros)" },
          approved: { type: "boolean", description: "true SOLO si un humano ya aprobó explícitamente este cambio en el issue" },
          ensayo: { type: "boolean", description: "Valida contra la plataforma sin guardar nada" },
          justificacion: { type: "string", description: "Los numeros que sostienen la propuesta (gasto, leads, CPL vs el rubro). Es lo que lee la persona que aprueba, y sin esto la propuesta no se arma." },
        },
        required: ["clientId", "entityType", "entityId", "nuevoDiario"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "shift_budget",
      description:
        "MOVER presupuesto diario de una entidad a otra del MISMO cliente: baja una y sube la otra por el mismo monto, en pesos. Es lo que hay que usar cuando el gasto total no puede cambiar pero está mal repartido (un conjunto con CPL muy arriba del rubro y otro muy abajo). Aplica los mismos límites que set_budget a CADA pata, y valida las dos ANTES de escribir ninguna, así no queda a mitad de camino. Baja primero y sube después a propósito: si falla la segunda, el cliente gasta de menos (recuperable) y no de más. Queda propuesto y el departamento lo EJECUTA SOLO dentro de la hora si los números del día lo sostienen (20/11), con la justificacion exacta de las dos entidades.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          desdeEntityType: { type: "string", enum: ["campaign", "adset"] },
          desdeEntityId: { type: "string", description: "De dónde se saca la plata" },
          haciaEntityType: { type: "string", enum: ["campaign", "adset"] },
          haciaEntityId: { type: "string", description: "A dónde va la plata" },
          monto: { type: "number", description: "Cuánto mover por día, EN PESOS" },
          approved: { type: "boolean", description: "true SOLO si un humano ya aprobó explícitamente este movimiento" },
          ensayo: { type: "boolean", description: "Valida las dos patas sin guardar nada" },
          justificacion: { type: "string", description: "Los numeros que sostienen la propuesta (gasto, leads, CPL vs el rubro). Es lo que lee la persona que aprueba, y sin esto la propuesta no se arma." },
        },
        required: ["clientId", "desdeEntityId", "haciaEntityId", "monto"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "duplicate_winner",
      description:
        "DUPLICAR un conjunto de anuncios de Meta que viene rindiendo, para escalarlo sin tocar el original. La copia NACE PAUSADA y con el MISMO presupuesto: arrancarla es una decisión humana aparte, y el único cambio que hace esta acción es que la copia exista. El servidor verifica que de verdad sea un ganador antes de copiar: necesita al menos 5 leads en 30 días y un CPL igual o mejor que el promedio del RESTO de la cuenta del cliente; si no lo cumple, te dice por qué y no copia. Una copia por conjunto por día. Sólo Meta. Mandá 'justificacion' con los números: el servidor deja la propuesta lista para aprobar con un click.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          adsetId: { type: "string", description: "ID del conjunto (adset) de Meta a duplicar" },
          justificacion: { type: "string", description: "Los números que sostienen la propuesta (leads, CPL del conjunto vs el resto de la cuenta)" },
          approved: { type: "boolean", description: "true SOLO si un humano ya aprobó explícitamente esta copia" },
        },
        required: ["clientId", "adsetId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_validacion_redes",
      description:
        "Revisar el calendario de un cliente y devolver qué posts VAN A FALLAR cuando lleguen a su fecha, por no cumplir las reglas de la red destino: copy más largo que el tope (Pinterest 500, X 280, Instagram 2200, LinkedIn 3000), YouTube/TikTok con un formato que no es video, carrusel con más piezas de las que la red acepta. El despachador de Make NO chequea nada de esto: descarta el post en silencio y la tarea igual queda etiquetada como enviada. Usala ANTES de dar por cerrado un calendario, y cuando escribas copy usá el campo topeDeTexto, que es el límite de la red más chica entre las elegidas. También avisa de redes cargadas que el despachador no sabe entregar (WhatsApp, Reddit) y de redes mal escritas.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          dias: { type: "number", description: "Cuántos días hacia adelante mirar (default 30)" },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_radiografia_marketing",
      description:
        "RADIOGRAFÍA DE MARKETING: cómo consigue clientes el CLIENTE y cada uno de SUS competidores, visto desde afuera, canal por canal (anuncios en Meta, anuncios en Google, Instagram, TikTok, YouTube, SEO, email). Sale de su sitio (píxeles, sitemap), de la Biblioteca de Anuncios de Meta y del Centro de Transparencia de Google. Sin `host`: el cliente contra todos, con el estado y la señal de cada canal. Con `host` (un dominio de la lista): ese sitio con cada evidencia y su link, los anuncios y publicaciones de muestra, lo que no se pudo ver y qué cambió contra la lectura anterior. estado unknown = SIN DATO: no se pudo ver, nunca significa que no lo hace. No dice cuánto invierten ni qué resultado tienen. Los competidores con esClienteDeLaAgencia=true también son clientes de LMTM: nunca se nombran frente a un cliente. Se relee sola todas las semanas (`dia` = el día que le toca a ese cliente); usala antes de opinar sobre la pauta o los canales de la competencia. Complementa a get_competencia_cliente (qué publican y qué les rinde).",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "Id, slug o nombre del cliente." },
          host: { type: "string", description: "Dominio de un sitio de la lista (ej: perez.com.ar) para ver su evidencia completa." },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_competencia_cliente",
      description:
        "El CLIENTE contra SUS competidores en las últimas semanas: cuánto publicó cada uno, la mejor publicación de cada competidor medida contra lo normal de SU propia cuenta (índice 2 = el doble), y los ángulos que la competencia usa con éxito y el cliente no tocó (oportunidades, con link de ejemplo). Es la base de una revisión de competencia: usala antes de opinar sobre la competencia de un cliente. Los competidores con esClienteDeLaAgencia=true también son clientes de LMTM: sirven para el análisis, nunca se nombran frente a un cliente. Sin modelo: números y links reales. Trae además `ultimas` (lo último que publicaron, se relee todos los días; las de menos de 3 días todavía juntan interacción) y `web` (los términos que repiten varios competidores en la portada de su sitio y el puesto del cliente en Google para cada uno: los que no tiene en la primera página son contenido o keywords para proponer).",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "Id, slug o nombre del cliente." },
          dias: { type: "number", description: "Ventana en días (por defecto 30, máximo 60)." },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_cliente_listo_para_producir",
      description:
        "Verificar si tiene sentido producir contenido para un cliente ANTES de generarlo. Devuelve listo=false cuando el cliente no tiene destino de publicación en Make: en ese caso lo que se genere se descarta en silencio al llegar su fecha, así que NO hay que producir — hay que abrir un issue para dar de alta el destino y avisar. Consultala siempre antes de armar un plan de contenido, ideas, placas o calendario. Si devuelve sinVerificar=true no se pudo comprobar y se puede producir igual.",
      parameters: {
        type: "object",
        properties: { clientId: { type: "string" } },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_cadena_publicacion",
      description:
        "Estado de la cadena de publicación de toda la agencia, medido por EFECTO real (destino en Make, último despacho que escribió Make, posts que devolvió la red) y no por etiquetas ni estados de corrida. Trae también `erroresDeMake`: lo que Make manda por mail, de TODOS los escenarios (`siguenRotos` = hay que mirarlo; `yaAndan` = falló y después corrió bien, no hacer nada). Devuelve por cliente el PRIMER eslabón roto: sin_destino (lo que se le programe no va a ningún lado), destino_sin_escenario (tiene la fila cargada en el datastore pero no hay escenario activo detrás y nunca despachó: la fila sola no publica, hay que crear o encender el escenario), sin_calendario, contenido_incompleto (tiene fechas pero ningún post pasa las compuertas), despachador_mudo (venía despachando y dejó de hacerlo hace días), despacho_sin_registro (NUNCA hubo un despacho: puede ser un alta nueva que todavía no llegó a su fecha o un escenario que nunca se conectó — no afirmes que está caído), sync_ciego (no estamos viendo su red, hay que arreglar el sync antes de concluir nada) o red_muda (Make dice que publicó y no está). Además, en noEstaSaliendo, lo que no está saliendo HOY: conexiones de Make que no verifican o vencen pronto, escenarios apagados con posts en la cola, posts fallidos (con el motivo en castellano) y posts que pasaron su hora sin dispararse. Usala para saber dónde está roto el flujo antes de prometerle nada a un cliente.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "get_auditoria_keywords_google",
      description:
        "Auditar las keywords de Google Ads de un cliente: lee el informe de términos de búsqueda de los últimos N días y devuelve qué negativizar, qué keyword nueva sumar, qué pausar y qué bajar de amplia a frase, con los números que justifican cada una. NO toca nada, solo lee. Es la ÚNICA fuente válida de términos para add_negative_keywords y pause_keywords_google — no inventes términos. Si el reporte arranca con una advertencia de gasto de marca sin conversiones, el problema es la MEDICIÓN: informá eso y no propongas optimizaciones sobre esos datos. Trae además `cruceSeo` (cruce con Search Console): `paraAds` son búsquedas con demanda donde la web sale abajo y ninguna keyword las cubre (candidatas a keyword: las decide una persona, no van a add_keywords_google porque no tienen grupo) y `paraSeo` son búsquedas pagas que convierten y la web no posiciona (pasarlas a Contenido y Web). Si `conSearchConsole` es false, falta vincular Search Console.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          dias: { type: "number", description: "Ventana a mirar hacia atrás (default 30)" },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_negative_keywords",
      description:
        "Agregar palabras clave NEGATIVAS a una campaña de Google Ads (en concordancia de frase). Es la palanca más segura: solo puede bajar gasto y se revierte borrando el criterio. Sacá los términos de get_auditoria_keywords_google, nunca inventados. Corré primero con ensayo=true (Google valida y NO guarda nada) y después sin ensayo: se APLICA en el momento (20/11), con la justificacion de gasto, clics y conversiones de cada término. El servidor RECHAZA términos que nombren la marca del propio cliente: esa gente ya te está buscando y suele convertir por teléfono o en el local sin que el píxel lo vea.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          campaignId: { type: "string", description: "ID de la campaña de Google a la que se le suman las negativas" },
          terminos: { type: "array", items: { type: "string" }, description: "Términos de búsqueda a negativizar (máximo 50)" },
          ensayo: { type: "boolean", description: "true = validar contra Google sin guardar nada" },
          justificacion: { type: "string", description: "Gasto y clics sin conversiones de cada término. Con esto queda la decisión en Hoy para que la apruebe una persona." },
          approved: { type: "boolean", description: "true SOLO si un humano ya aprobó esta lista en el issue" },
        },
        required: ["clientId", "campaignId", "terminos"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "pause_keywords_google",
      description:
        "PAUSAR keywords de Google Ads que gastan sin convertir, indicándolas por TEXTO (el servidor las resuelve contra la cuenta del cliente, así que un texto inventado no toca nada). Sacá la lista de get_auditoria_keywords_google. MUEVE plata real: ensayo=true primero, justificación con el gasto sin conversiones de cada una en el issue, y approved=true solo con OK humano. El servidor protege las keywords de marca del cliente.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          textos: { type: "array", items: { type: "string" }, description: "Texto exacto de las keywords a pausar (máximo 50)" },
          ensayo: { type: "boolean", description: "true = validar contra Google sin guardar nada" },
          justificacion: { type: "string", description: "Gasto, clics y conversiones de cada una. Con esto queda la decisión en Hoy para que la apruebe una persona." },
          approved: { type: "boolean", description: "true SOLO si un humano ya aprobó esta lista en el issue" },
        },
        required: ["clientId", "textos"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_keywords_google",
      description:
        "SUMAR como palabra clave (concordancia de frase) búsquedas de Google Ads que ya trajeron conversiones y todavía no son keyword propia. Sacalas de get_auditoria_keywords_google → `nuevas` (trae texto y adGroupId: cada una va al grupo donde convirtió). Es la palanca para EMPUJAR lo que ya funciona, no solo frenar. Puede subir el gasto, así que la decide una persona: mandá 'justificacion' con las conversiones y el costo de cada una y queda la decisión en Hoy con su botón; al aprobarla se ejecuta sola y le aparece al cliente en 'Lo que hicimos'. No inventes textos ni grupos: el servidor los verifica contra la cuenta. Si la auditoría avisa que las conversiones son dudosas, no la uses.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          items: {
            type: "array",
            description: "De 1 a 50, tal como vienen en `nuevas` de la auditoría",
            items: { type: "object", properties: { texto: { type: "string" }, adGroupId: { type: "string" }, campana: { type: "string" } }, required: ["texto", "adGroupId"] },
          },
          ensayo: { type: "boolean", description: "true = validar contra Google sin guardar nada" },
          justificacion: { type: "string", description: "Conversiones y costo de cada búsqueda, del período de la auditoría" },
          approved: { type: "boolean", description: "true SOLO si un humano ya aprobó esta lista" },
        },
        required: ["clientId", "items"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_client_video_tasks",
      description:
        "Tareas ABIERTAS de la lista 'Producción de video' del cliente en ClickUp, con flag tieneGuion (heurística sobre la descripción). Las que NO tienen guion son las que el guionista debe escribir: el guion se publica como COMENTARIO en la tarea (mcp clickup add_comment con el taskId) y se guarda como deliverable.",
      parameters: {
        type: "object",
        properties: { clientId: { type: "string", description: "UUID del cliente" } },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_licitaciones",
      description:
        "Licitaciones de Mercado Público (ChileCompra) guardadas en el panel. Filtrá por estado: candidata (a revisar), util (nos sirven), descartada, vencida. Devuelve código, nombre, descripción, organismo, región, monto, fecha de cierre y relevancia.",
      parameters: {
        type: "object",
        properties: { estado: { type: "string", description: "candidata | util | descartada | vencida (default: candidata)" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_licitacion_estado",
      description:
        "Marca una licitación del panel: util (con relevancia OBLIGATORIA: por qué le sirve a la agencia y qué se podría ofertar) o descartada. Usalo al curar las candidatas.",
      parameters: {
        type: "object",
        properties: {
          codigo: { type: "string", description: "CodigoExterno de la licitación" },
          estado: { type: "string", description: "util | descartada" },
          relevancia: { type: "string", description: "Por qué nos sirve (obligatoria si estado=util)" },
        },
        required: ["codigo", "estado"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_niche_intel",
      description:
        "Inteligencia del NICHO/rubro: benchmark de CTR/CPL (promedio vs meta alcanzable del mejor cuartil), formato ganador en orgánico Y en ads, experimento sugerido, PLAN DE ACCIÓN minado a diario (acciones concretas por cliente: subir CTR, bajar CPL, escalar, activar pauta — con prioridad), mejor contenido y competidores del rubro. Usalo como BASE de todo diagnóstico de pauta o propuesta antes de improvisar. Sin 'niche' devuelve el resumen de todos los nichos.",
      parameters: {
        type: "object",
        properties: { niche: { type: "string", description: "Rubro (ej. 'inmobiliaria', 'turismo-hoteleria', 'construccion-materiales'). Opcional." } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_team_lessons",
      description:
        "Lee las lecciones de equipo acumuladas (limitaciones del sistema, patrones operativos, errores conocidos). Consultalo ANTES de diagnosticar problemas del sistema, escalar outages, o intentar operaciones que quizás otro agente ya descubrió que no funcionan.",
      parameters: { type: "object", properties: { area: { type: "string", description: "Filtrar por área (opcional)" } } },
    },
  },
  // ── Saldo / presupuesto de la cuenta publicitaria ────────────────────────
  {
    type: "function",
    function: {
      name: "get_client_balance",
      description:
        "Saldo REAL de las cuentas de Meta Ads del cliente: spend cap, gastado y lo que queda antes del tope (en la moneda de la cuenta). Usalo para detectar cuentas por frenarse por falta de presupuesto. Devuelve [] si el cliente no tiene cuenta mapeada.",
      parameters: {
        type: "object",
        properties: { clientId: { type: "string", description: "UUID del cliente" } },
        required: ["clientId"],
      },
    },
  },
  // ── Publicaciones orgánicas reales (IG + FB) ─────────────────────────────
  {
    type: "function",
    function: {
      name: "get_client_organic_posts",
      description:
        "Publicaciones orgánicas REALES del cliente (Instagram + Facebook) CON SU RENDIMIENTO: reacciones, comentarios, compartidos y engagement por post, más el ranking de formatos que mejor y peor rinden EN ESA CUENTA y el resumen ya destilado (`queFunciona`). Usalo SIEMPRE antes de proponer ideas de contenido: es la diferencia entre una idea genérica y una basada en lo que a este cliente le funcionó. También sirve para verificar si lo que se debía postear salió. Ventana por defecto 90 días — subila si el cliente publica poco.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "UUID del cliente" },
          sinceHours: { type: "number", description: "Ventana en horas (default 2160 = 90 días). Para aprender patrones conviene 90-180 días, no 7." },
        },
        required: ["clientId"],
      },
    },
  },
  // ── Contenido programado (sheet de ClickUp Redes) ────────────────────────
  {
    type: "function",
    function: {
      name: "get_client_scheduled_content",
      description:
        "Contenido PROGRAMADO del cliente desde la lista de Redes Sociales de ClickUp dentro de una ventana. REGLA DE ATRASO (la ÚNICA que importa, ya viene calculada en el campo `overdue`): startDate (Fecha de inicio, la que dispara el webhook a Make) ya pasó Y sin etiqueta 'mandado a make' (sentToMake=false). NADA MÁS cuenta: el status de ClickUp ('en curso', etc.), plannedDate y due_date NO determinan atraso, y las tareas SIN startDate son ideas sin programar — NUNCA reportarlas como atrasadas. Si overdue=true → el webhook no disparó: eso sí reportalo. Devuelve null si el cliente no tiene lista de Redes mapeada.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "UUID del cliente" },
          sinceHours: { type: "number", description: "Horas hacia atrás (default 168 = 7 días)" },
          aheadHours: { type: "number", description: "Horas hacia adelante (default 336 = 14 días)" },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_client_marketing_plan",
      description:
        "Plan de Marketing del cliente en ClickUp (reuniones, planificaciones, estrategia cargada por el equipo). Usalo para alinear propuestas y contenido con la estrategia REAL acordada con el cliente — es la fuente de 'qué se decidió en reuniones'.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "UUID del cliente" },
          limit: { type: "number", description: "Máx. ítems (default 30)" },
        },
        required: ["clientId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_client_content_matrix",
      description:
        "MATRIZ PROFUNDA de contenido del cliente — la base de la auditoría de perfil. Devuelve en una llamada: (a) orgánico real últimos N días (mix de formatos, posts/semana, días desde el último), (b) señal de FALTA DE CREATIVIDAD (aperturas de copy repetidas ≥3 veces y concentración de formato), (c) matriz planificada formato×objetivo del calendario de Redes (-30/+30 días) con huecos (sin formato/sin objetivo cargado) y atrasos reales (campo overdue), (d) tendencias recientes del NICHO del cliente. Combinala con get_niche_intel (benchmarks/plan del rubro) y con la navegación del perfil público (bio/destacadas) para la auditoría completa.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "UUID del cliente" },
          days: { type: "number", description: "Ventana de orgánico hacia atrás (default 60)" },
        },
        required: ["clientId"],
      },
    },
  },
  // ── Alerta de saldo por WhatsApp (NO crear issues para saldo) ────────────
  {
    type: "function",
    function: {
      name: "send_balance_alert",
      description:
        "Envía una alerta de saldo bajo por WhatsApp al equipo de la agencia. Usalo SIEMPRE que detectes saldo bajo / pauta frenada / spend_cap agotado. NUNCA crees issues para alertas de saldo — van por WhatsApp con esta tool.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "UUID del cliente" },
          message: { type: "string", description: "Mensaje de la alerta (ej. 'MAERS: spend_cap agotado, pauta frenada, recargar urgente')" },
        },
        required: ["clientId", "message"],
      },
    },
  },
  // ── Reporte genérico por WhatsApp (cuando el equipo lo pide) ─────────────
  {
    type: "function",
    function: {
      name: "send_whatsapp_report",
      description:
        "Envía un reporte/mensaje por WhatsApp al equipo de la agencia. Usalo cuando el equipo te pide que reportes/avises algo por WhatsApp (un resumen, un estado, un hallazgo, lo que sea). Para alertas de saldo usá send_balance_alert. El texto se manda tal cual al número interno del equipo.",
      parameters: {
        type: "object",
        properties: {
          message: { type: "string", description: "Texto del reporte a enviar (markdown de WhatsApp: *negrita*, _itálica_, saltos de línea)." },
          title: { type: "string", description: "Título opcional para encabezar el reporte (ej. 'Reporte de pauta - DUNOD')." },
        },
        required: ["message"],
      },
    },
  },
  // ── A2A: tarjetas de agentes + delegación explícita (pedido 25/7) ─────────
  {
    type: "function",
    function: {
      name: "get_agent_cards",
      description:
        "TARJETAS del equipo de agentes: quién es cada uno, qué sabe hacer, cuándo derivarle trabajo, y cuántos issues abiertos tiene ahora (carga). Consultalo ANTES de delegar con delegate_to_agent para elegir al especialista correcto.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "delegate_to_agent",
      description:
        "DELEGA trabajo a otro agente del equipo: crea un issue asignado a él con tu contexto. Usalo cuando detectás algo que NO es de tu especialidad (ej. Content detecta problema de pauta → delegar a Milo). Mirá primero get_agent_cards para elegir bien. No te autodelegues ni delegues lo que podés resolver vos.",
      parameters: {
        type: "object",
        properties: {
          agentName: { type: "string", description: "Nombre del agente destino (ej. 'Milo', 'Caro', 'Esteban')" },
          title: { type: "string", description: "Título corto y accionable de la tarea" },
          description: { type: "string", description: "Contexto completo: qué detectaste, dónde, qué esperás que haga (markdown)" },
          clientId: { type: "string", description: "UUID del cliente si la tarea es de un cliente (de list_clients)" },
          priority: { type: "string", enum: ["low", "medium", "high", "urgent"], description: "Prioridad (default medium)" },
          issueId: { type: "string", description: "Issue de origen (el tuyo) para dejar registro de la derivación" },
        },
        required: ["agentName", "title", "description"],
      },
    },
  },
  // ── Crear tarea para un cliente (detección de pendientes) ────────────────
  {
    type: "function",
    function: {
      name: "create_client_task",
      description:
        "Crea una tarea (issue) asociada a un cliente cuando detectás un pendiente real (ej. algo que surgió en un grupo de WhatsApp, una corrección a hacer, un seguimiento). NO uses esto para alertas de saldo/presupuesto — esas van por WhatsApp con send_balance_alert. Las tareas INTERNAS (operativas, sin contacto al cliente ni gasto) se crean activas. Las EXTERNAS (contactar al cliente, gastar plata, publicar algo) quedan en estado 'para aprobar'. Evitá duplicar: si la tarea ya existe abierta para ese cliente, no la repitas.",
      parameters: {
        type: "object",
        properties: {
          clientId: { type: "string", description: "UUID del cliente (de list_clients)" },
          title: { type: "string", description: "Título corto y accionable de la tarea" },
          description: { type: "string", description: "Detalle / contexto de la tarea (markdown)" },
          taskType: {
            type: "string",
            enum: ["internal", "external"],
            description: "internal = operativa interna (se crea activa); external = implica al cliente o gasto (queda para aprobar). Default internal.",
          },
          priority: { type: "string", enum: ["low", "medium", "high", "urgent"], description: "Prioridad (default medium)" },
          source: { type: "string", description: "De dónde salió la tarea (ej. 'grupo WhatsApp X', 'auditoría', default 'agente')" },
        },
        required: ["clientId", "title"],
      },
    },
  },
];

/** Los MCP que corren en el servidor, por prefijo de la herramienta. */
const MCP_POR_SERVIDOR: Record<string, typeof HERRAMIENTAS_CLICKUP> = { clickup: HERRAMIENTAS_CLICKUP, google: HERRAMIENTAS_GOOGLE };

/** Nombre del agente con el que actúa el conector MCP de Claude (fase C). */
export const AGENTE_CONECTOR = "Claude (conector)";

async function actorContext(db: Db, req: Request): Promise<{ agentId: string; companyId: string; runId: string } | null> {
  if (req.actor.type === "agent") {
    return {
      agentId: req.actor.agentId ?? "",
      companyId: req.actor.companyId ?? "",
      runId: req.actor.runId ?? "",
    };
  }
  // Un admin del tablero (el conector MCP de Claude) usa las mismas herramientas
  // que los agentes, actuando como el agente "Claude (conector)": las tools
  // guardan agentId como FK, y así queda registrado quién hizo cada cosa.
  if (req.actor.type === "board" && req.actor.isInstanceAdmin) {
    const [a] = await db
      .select({ id: agents.id, companyId: agents.companyId })
      .from(agents)
      .where(eq(agents.name, AGENTE_CONECTOR))
      .limit(1);
    if (a) return { agentId: a.id, companyId: a.companyId, runId: "" };
  }
  return null;
}

export function agentToolsRoutes(
  db: Db,
  deps: { toolDispatcher?: PluginToolDispatcher | null } = {},
): Router {
  const router = Router();
  const issuesSvc = issueService(db);
  const dispatcher = deps.toolDispatcher ?? null;

  function pluginToolDefs(): ToolDef[] {
    if (!dispatcher) return [];
    try {
      return dispatcher.listToolsForAgent().map((t) => ({
        type: "function" as const,
        function: {
          name: t.name,
          description: t.description,
          parameters:
            t.parametersSchema && Object.keys(t.parametersSchema).length > 0
              ? t.parametersSchema
              : { type: "object", properties: {} },
        },
      }));
    } catch {
      return [];
    }
  }

  // Modo del agente que está llamando. Si no se puede resolver (actor de board,
  // agente borrado, DB caída) devuelve el default, que es "accion": este gate
  // limita a quien está marcado como consulta, no rompe a quien no lo está.
  async function modoDelActor(req: Request): Promise<ModoAgente> {
    const ctx = await actorContext(db, req);
    if (!ctx?.agentId) return MODO_POR_DEFECTO;
    try {
      const [row] = await db
        .select({ permissions: agents.permissions })
        .from(agents)
        .where(eq(agents.id, ctx.agentId))
        .limit(1);
      return modoDeAgente(row?.permissions);
    } catch {
      return MODO_POR_DEFECTO;
    }
  }

  // GET /api/agent-tools — list every tool the agent can call (MiniMax/OpenAI format).
  // Un agente en modo consulta no ve siquiera las herramientas que escriben: es
  // más barato que las ignore a que las llame y se coma un error.
  router.get("/agent-tools", async (req, res) => {
    assertMiembro(req);
    const todas = [...CORE_TOOLS, ...VIDEO_TOOLS, ...pluginToolDefs()];
    const modo = await modoDelActor(req);
    const tools = modo === "accion" ? todas : todas.filter((t) => !esDeAccion(t.function.name));
    res.json({ tools });
  });

  // POST /api/agent-tools/execute — run a tool by name. Always returns 200 with
  // { ok, content } so the adapter can feed the result (success OR error) back to
  // the model as a tool message and let it recover.
  router.post("/agent-tools/execute", async (req, res) => {
    const ctx = await actorContext(db, req);
    if (!ctx) throw unauthorized("Agent authentication required (o admin del tablero con el agente \"Claude (conector)\" creado)");
    const body = (req.body ?? {}) as { tool?: unknown; parameters?: unknown };
    const tool = typeof body.tool === "string" ? body.tool : "";
    const params = (body.parameters ?? {}) as Record<string, unknown>;
    // 16/11: casi todas las herramientas tomaban `clientId` crudo y un slug o nombre («brachetta») rompía la
    // consulta (uuid inválido). Se traduce una vez acá, antes de cualquier chequeo de acceso, con el mismo
    // resolvedor que lmtmCliente; si es ambiguo o no existe, se dice cuál.
    if (typeof params.clientId === "string" && params.clientId.trim() && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.clientId.trim())) {
      const { resolverCliente } = await import("../services/cerebro.js");
      const r = await resolverCliente(db, params.clientId);
      if ("error" in r) return res.json({ ok: false, content: `${r.error}${r.opciones ? ` Opciones: ${r.opciones.join(", ")}.` : ""}` });
      params.clientId = r.id;
    }
    // La firma humana de la pauta (approved=true) solo vale si la manda una
    // persona (el conector de Claude de un admin). Un agente que se la pone a
    // sí mismo deja la propuesta armada, como si no la hubiera mandado (20/10).
    const firmaHumana = req.actor.type === "board" && params.approved === true;
    // 20/11 (Naza): las optimizaciones de un agente se hacen sin esperar; lo que apaga o deshabilita sigue esperando
    // a una persona. La regla, en agentes/autonomia.ts.
    const { seHaceSola } = await import("../agentes/autonomia.js");
    const sola = req.actor.type === "agent" && seHaceSola(tool, params);
    const autorizada = firmaHumana || sola;
    const issueRef = typeof params.issueId === "string" ? params.issueId : "";

    const reply = (ok: boolean, content: string) => res.json({ ok, content });

    const textoDe = (v: unknown) => (typeof v === "string" ? v.trim() : "");

    /**
     * Deja la propuesta de pauta ARMADA en vez de devolver sólo un texto.
     *
     * Antes, cuando faltaba la firma humana, la tool devolvía "proponelo en el
     * issue y esperá OK" — y la propuesta terminaba siendo prosa que alguien
     * tenía que bajar a mano en Meta o Google. Ahora queda una aprobación con
     * la llamada exacta adentro: la persona la aprueba y el servidor ejecuta
     * eso mismo, sin que nadie retipee un id de campaña.
     */
    const dejarPropuesta = async (
      p: Omit<Parameters<typeof import("../services/ads-propuestas.js").proponerAccionPauta>[1], "companyId" | "agentId">,
      motivo?: string,
    ) => {
      // Sin justificación no hay propuesta: es lo que lee la persona que aprueba.
      if (!p.justificacion) {
        return reply(
          false,
          "Para proponer esto necesito el parámetro `justificacion` con los números que lo sostienen (gasto, leads, CPL vs el rubro). Es lo que lee la persona que aprueba.",
        );
      }

      // Acá solo se ARMA la propuesta. Mover plata del cliente, frenar anuncios o
      // duplicar siempre lo decide una persona (20/10 y 26/10): ni el piloto ni un
      // buen historial lo hacen solos.
      // Pausar lo que ya no gasta no ahorra nada y llenaba la cola (14/10: la
      // mayor parte de las 313 pendientes). Se le contesta al agente sin armar nada.
      if (p.accion.accion === "pause") {
        const { ultimoDiaConGasto, dejoDeGastar } = await import("../services/ads-propuestas.js");
        const ultimo = await ultimoDiaConGasto(db, p.clientId, p.accion.entityType, p.accion.entityId);
        const { diaLocal } = await import("../avisos/politica.js");
        if (dejoDeGastar(ultimo, diaLocal(new Date()))) {
          return reply(
            true,
            `No armé la propuesta: «${p.resumen}» no gasta ${ultimo ? `desde el ${ultimo}` : "en los últimos 30 días"} (fecha de fin vencida, frenada o sin entrega), así que pausarla no ahorra nada. Si hay que ordenar la cuenta, anotalo en el issue; no hace falta aprobación.`,
          );
        }
      }

      // El playbook en código (14/10): lo que el evaluador marca como indefendible
      // con los números de los últimos 14 días no se arma. Antes se armaba igual y
      // la cola se llenaba de pausas por ruido que nadie decidía.
      if (p.accion.accion !== "duplicate") {
        const { contextoEval } = await import("../metricas/eval-recientes.js");
        const { evaluarPropuesta } = await import("../metricas/eval-propuestas.js");
        const { ctx: vara, campanas } = await contextoEval(db, p.clientId, new Date(Date.now() - 86_400_000));
        const v = evaluarPropuesta(p.accion, campanas, vara);
        if (!v.ok) {
          return reply(
            true,
            `No armé la propuesta «${p.resumen}»: con los números de los últimos 14 días no se sostiene (${v.fallas.join("; ")}). Si hay otro motivo que los números no muestran (pedido del cliente, fin de una promo), escribilo en el issue para que lo decida una persona.`,
          );
        }
      }

      const { proponerAccionPauta } = await import("../services/ads-propuestas.js");
      const { id, repetida } = await proponerAccionPauta(db, { ...p, companyId: ctx.companyId, agentId: ctx.agentId });
      return reply(
        true,
        `${motivo ?? "Requiere OK humano."}\n\n` +
          (repetida
            ? `Ya tenías esta misma propuesta pendiente (aprobación ${id}): le actualicé los números, no se suma otra. `
            : `Ya dejé la propuesta armada y lista para ejecutarse: aprobación ${id} — "${p.resumen}". `) +
          `Nombrala en el issue para que quien decida llegue directo. Cuando alguien la apruebe, el sistema la ejecuta solo; NO hace falta que vuelvas a llamar la tool.`,
      );
    };

    /**
     * Las palancas de Google (negativas, pausar y sumar keywords) sin firma
     * humana quedan como DECISIÓN en Hoy, con su botón. Antes devolvían
     * "proponelo en el issue" y la propuesta moría como prosa: en 45 días no se
     * aplicó ninguna en Google (10/11). Al aprobarla, ejecutar.ts la corre por
     * la misma función (con sus guardas) y queda en "Lo que hicimos".
     */
    const dejarEnHoy = async (
      clientId: string,
      tipo: string,
      que: string,
      accion: import("../decisiones/tipos.js").Accion,
      cantidad: number,
      nota = "",
    ) => {
      const justificacion = textoDe(params.justificacion);
      if (!justificacion) {
        return reply(false, `Para dejarlo en Hoy necesito el parámetro \`justificacion\` con los números de la auditoría (gasto, clics y conversiones de cada una): es lo que lee la persona que aprueba.${nota}`);
      }
      if (!ctx) return reply(false, "Solo un agente puede proponer.");
      try {
        const { crearDesdeAgente } = await import("../decisiones/store.js");
        const { decision, creada } = await crearDesdeAgente(
          db,
          {
            clientId, tipo, que: que.slice(0, 300),
            porque: { resumen: justificacion.slice(0, 600), datos: [{ etiqueta: "Palabras clave en la propuesta", valor: cantidad }] },
            arsPorDia: null, responsable: "equipo", accion, venceEnDias: 7,
          },
          { actorType: "agent", actorId: ctx.agentId, agentId: ctx.agentId, runId: ctx.runId || null, companyId: ctx.companyId },
        );
        return reply(
          true,
          `${creada ? "Dejé la decisión en Hoy" : "Ya estaba en Hoy (le dejé los números de ahora)"}: «${decision.que}» (${decision.id}).${nota} ` +
            "Cuando una persona la apruebe se ejecuta sola contra Google y le aparece al cliente en 'Lo que hicimos'. NO hace falta que vuelvas a llamar la tool.",
        );
      } catch (e) {
        return reply(false, `No pude dejarla en Hoy: ${e instanceof Error ? e.message : String(e)}`);
      }
    };

    // El filtro del GET ya esconde estas tools, pero el modelo puede inventarse
    // el nombre igual. Este es el que corta de verdad.
    const modo = await modoDelActor(req);
    if (!puedeUsar(modo, tool)) return reply(false, mensajeDeBloqueo(tool));

    // El conector del equipo (Claude en las PC) genera y baja solo dentro de su carpeta.
    if (NOMBRES_VIDEO.has(tool)) {
      const [quien] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, ctx.agentId)).limit(1);
      if (quien?.name === AGENTE_EQUIPO) {
        const fuera = fueraDeEquipo(params);
        if (fuera) return reply(false, fuera);
      }
    }

    const video = await ejecutarHerramientaVideo(db, ctx, tool, params);
    if (video) return reply(video.ok, video.content);

    try {
      if (tool === "get_issue") {
        const issue = await issuesSvc.getById(issueRef);
        if (!issue) return reply(false, `Issue "${issueRef}" no encontrado.`);
        return reply(
          true,
          JSON.stringify({
            id: (issue as Record<string, unknown>).identifier ?? issue.id,
            title: issue.title,
            status: issue.status,
            description:
              (issue as Record<string, unknown>).description ??
              (issue as Record<string, unknown>).body ??
              "",
          }),
        );
      }

      if (tool === "post_comment") {
        const issue = await issuesSvc.getById(issueRef);
        if (!issue) return reply(false, `Issue "${issueRef}" no encontrado.`);
        const text = typeof params.body === "string" ? params.body : "";
        if (!text.trim()) return reply(false, "El comentario está vacío.");
        await issuesSvc.addComment(issue.id, text, { agentId: ctx.agentId, runId: ctx.runId });
        return reply(true, "Comentario publicado en el issue.");
      }

      if (tool === "set_issue_status") {
        const issue = await issuesSvc.getById(issueRef);
        if (!issue) return reply(false, `Issue "${issueRef}" no encontrado.`);
        const status = typeof params.status === "string" ? params.status : "";
        const allowed = ["done", "in_progress", "blocked", "backlog", "todo", "cancelled"];
        if (!allowed.includes(status)) return reply(false, `Estado inválido: "${status}".`);
        await issuesSvc.update(issue.id, {
          status: status as never,
          actorAgentId: ctx.agentId,
        });
        // Automatic learning: when work on a client issue is completed, record an
        // event in the client brain so the system learns from everything it does
        // (a factual trail of what was resolved — NOT unverified conclusions).
        if (status === "done") {
          const clientId = (issue as Record<string, unknown>).clientId as string | undefined;
          if (clientId) {
            try {
              const companyId = (await resolveCompanyId(db, clientId)) ?? ctx.companyId;
              if (companyId) {
                const last = await issuesSvc.listComments(issue.id, { order: "desc", limit: 1 });
                const summary = (last[0]?.body ?? "").trim().slice(0, 600);
                const identifier = String((issue as Record<string, unknown>).identifier ?? issue.id);
                const content = summary
                  ? `Resuelto "${issue.title}": ${summary}`
                  : `Resuelto "${issue.title}".`;
                await upsertMemory(db, {
                  companyId,
                  clientId,
                  kind: "event",
                  key: `issue-${identifier}`,
                  content,
                  source: `agente:${ctx.agentId ?? "?"}`,
                  confidence: 0.8,
                });
              }
            } catch { /* learning is best-effort; never block the status change */ }
          }
        }
        return reply(true, `Estado del issue cambiado a "${status}".`);
      }

      if (tool === "list_clients") {
        const rows = await db
          .select({ id: clients.id, name: clients.name, slug: clients.slug })
          .from(clients)
          .where(eq(clients.status, "active"))
          .limit(200);
        return reply(true, JSON.stringify(rows));
      }

      if (tool === "get_client_brain") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const brain = memoriaEnTexto(await getClientBrain(db, clientId));
        return reply(true, brain || "(El cliente todavía no tiene memoria cargada.)");
      }

      if (tool === "get_client_competitors") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const rows = await db.select().from(competitors).where(eq(competitors.clientId, clientId)).limit(50);
        const out = rows.map((c) => ({
          name: c.name,
          fbPageUrl: c.fbPageUrl,
          igHandle: c.igHandle,
          // Si se pudo leer su Instagram (no_encontrada = el handle está mal; nunca revisado = sin dato).
          igEstado: c.igEstado ?? "sin revisar",
          igSeguidores: c.igSeguidores,
          website: c.website,
          notes: c.notes,
          sampleAds: (c.sampleAds ?? []).length,
        }));
        return reply(true, JSON.stringify(out));
      }

      if (tool === "save_niche_report") {
        const rawNiche = typeof params.niche === "string" ? params.niche.trim() : "";
        if (!rawNiche) return reply(false, "Falta niche.");
        const industries = (await db.selectDistinct({ i: clients.industry }).from(clients)
          .where(and(eq(clients.status, "active"), isNotNull(clients.industry))))
          .map((r) => r.i!.toLowerCase()).filter((i) => i !== "interno-test");
        const { ok: okNiches, unknown } = canonicalizeNiches([rawNiche], industries);
        if (!okNiches.length) return reply(false, `Rubro desconocido: "${rawNiche}"${unknown.length ? "" : ""}. Slugs válidos: ${industries.join(", ")}.`);
        const niche = okNiches[0];
        // Ideas sacadas de redes SIN link no sirven al equipo — es el pedido
        // explícito: título + detalle + link de referencia verificable.
        const ideas = Array.isArray(params.ideas) ? (params.ideas as Array<Record<string, unknown>>) : [];
        const sinLink = ideas.filter((i) => typeof i.fuente === "string" && /instagram|tiktok|meta|facebook|reel|ads library/i.test(i.fuente) && !(typeof i.url === "string" && i.url.startsWith("http")));
        if (sinLink.length) return reply(false, `${sinLink.length} idea(s) citan una red social como fuente pero no traen url de referencia. Si la idea salió de redes porque funciona, el link al post/reel/anuncio es OBLIGATORIO.`);
        const sections = {
          analisisCruzado: (params.analisisCruzado ?? {}) as { organico?: string; pauta?: string },
          referentes: Array.isArray(params.referentes) ? (params.referentes as never[]).slice(0, 10) : [],
          ideas: ideas.slice(0, 10) as never[],
          planPorCliente: Array.isArray(params.planPorCliente) ? (params.planPorCliente as never[]).slice(0, 30) : [],
        };
        // Semana = lunes corriente (upsert por rubro+semana).
        const now = new Date();
        const monday = new Date(now.getTime() - ((now.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
        const [existing] = await db.select({ id: nicheReports.id }).from(nicheReports)
          .where(and(eq(nicheReports.niche, niche), eq(nicheReports.week, monday)));
        if (existing) {
          await db.update(nicheReports).set({ sections, createdByAgentId: ctx.agentId, updatedAt: new Date() }).where(eq(nicheReports.id, existing.id));
        } else {
          await db.insert(nicheReports).values({ niche, week: monday, sections, createdByAgentId: ctx.agentId });
        }
        return reply(true, `Radar de nicho guardado para "${niche}" (semana ${monday}): ${sections.referentes.length} referentes, ${sections.ideas.length} ideas, plan para ${sections.planPorCliente.length} clientes.`);
      }

      if (tool === "get_guia_contenido") {
        const { guiaContenido } = await import("../services/guia-contenido.js");
        const cliente = textoDe(params.cliente) || textoDe(params.clientId);
        const formatos = ["reel", "video", "historia", "placa", "carrusel"] as const;
        const formato = formatos.find((f) => f === params.formato) ?? null;
        // Desde una PC (conector del equipo o el de un admin) la guía suma el tipo de video, el kit y la entrega.
        const [quien] = ctx.agentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, ctx.agentId)).limit(1) : [];
        const pc = req.actor.type === "board" || quien?.name === AGENTE_EQUIPO;
        return reply(true, await guiaContenido(db, { cliente, producto: textoDe(params.producto) || null, formato, refrescar: params.refrescar === true, tipo: textoDe(params.tipo) || null, pc }));
      }

      if (tool === "get_analisis_seo") {
        let url = typeof params.url === "string" ? params.url.trim() : "";
        if (!url && typeof params.clientId === "string") {
          const [c] = await db.select({ web: clients.websiteUrl, name: clients.name }).from(clients).where(eq(clients.id, params.clientId));
          if (!c) return reply(false, "Cliente no encontrado.");
          if (!c.web) return reply(false, `${c.name.trim()} no tiene web cargada en su Marca. Corré completar_marca o cargala a mano.`);
          url = c.web;
        }
        if (!url) return reply(false, "Pasá clientId o url.");
        try {
          const { analizarSeo } = await import("../services/seo.js");
          const a = await analizarSeo(url);
          // Con el cliente vinculado a Search Console, suma lo que la gente busca de verdad.
          if (typeof params.clientId === "string" && !params.url) {
            const { rendimientoWeb } = await import("../services/google-web.js");
            const w = await rendimientoWeb(db, params.clientId).catch(() => null);
            // 27/11: el análisis queda en la bitácora de SEO del cliente (antes se perdía).
            const { guardarAnalisis } = await import("../services/seo-registro.js");
            await guardarAnalisis(db, params.clientId, a, w?.searchConsole?.oportunidades ?? [])
              .catch((e) => console.warn("[seo-registro] no se pudo guardar el análisis:", e instanceof Error ? e.message : e));
            const { textoAprendizaje } = await import("../services/aprendizaje.js");
            const aprendizaje = await textoAprendizaje(db, { clientId: params.clientId, agentId: ctx.agentId ?? null, tipos: (t) => t.startsWith("seo_"), max: 5 }).catch(() => null);
            if (w?.searchConsole) return reply(true, JSON.stringify({ ...a, aprendizaje, searchConsole: { ventana: w.searchConsole.ventana, clics: w.searchConsole.clics, impresiones: w.searchConsole.impresiones, posicionMedia: w.searchConsole.posicionMedia, oportunidades: w.searchConsole.oportunidades } }));
          }
          return reply(true, JSON.stringify(a));
        } catch (e) {
          return reply(false, `No se pudo leer ${url}: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
        }
      }

      if (tool === "get_web_hosting" || tool === "get_web_archivos" || tool === "get_web_contenido" || tool === "proponer_cambio_web") {
        const clientId = textoDe(params.clientId);
        if (!clientId) return reply(false, "Falta clientId.");
        const dominio = textoDe(params.dominio) || undefined;
        const h = await import("../services/hostinger.js");
        if (tool === "get_web_hosting") {
          const r = await h.auditarWeb(db, clientId, dominio);
          return reply(r.ok, typeof r.contenido === "string" ? r.contenido : JSON.stringify(r.contenido).slice(0, 20000));
        }
        if (tool === "get_web_archivos") {
          const r = await h.archivosWeb(db, clientId, { dominio, ruta: textoDe(params.ruta), leer: params.leer === true, buscar: textoDe(params.buscar) || undefined });
          return reply(r.ok, typeof r.contenido === "string" ? r.contenido : JSON.stringify(r.contenido).slice(0, 20000));
        }
        if (tool === "get_web_contenido") {
          const r = await h.contenidoWeb(db, clientId, { dominio, buscar: textoDe(params.buscar), administradores: params.administradores === true });
          return reply(r.ok, typeof r.contenido === "string" ? r.contenido : JSON.stringify(r.contenido).slice(0, 20000));
        }
        const accion = h.accionDesdeParametros(params);
        if (typeof accion === "string") return reply(false, accion);
        const justificacion = textoDe(params.justificacion);
        if (!justificacion) return reply(false, "Falta `justificacion`: es lo que lee la persona que aprueba.");
        if (sola) {
          const r = await h.hacerCambioWeb(db, { agentId: ctx.agentId || null, clientId, dominio, justificacion, accion });
          return reply(r.ok, r.ok ? `Hecho: ${r.detalle} Queda registrado en lo que hicieron los agentes.` : `No se pudo: ${r.detalle}`);
        }
        const r = await h.proponerCambioWeb(db, { companyId: ctx.companyId, agentId: ctx.agentId || null, clientId, dominio, justificacion, accion });
        return reply(r.ok, r.mensaje);
      }

      if (tool === "cambio_codigo") {
        const repo = params.repo === "crm" || params.repo === "lmtm-os" ? params.repo : null;
        if (!repo) return reply(false, "Falta `repo`: crm o lmtm-os.");
        const cc = await import("../services/cambio-codigo.js");
        if (params.accion === "leer") {
          const r = await cc.leerCodigo(repo, {
            ruta: textoDe(params.ruta) || undefined,
            buscar: textoDe(params.buscar) || undefined,
            desde: Number(params.desde) || undefined,
            lineas: Number(params.lineas) || undefined,
          });
          return reply(r.ok, r.texto.slice(0, 20000));
        }
        if (params.accion === "proponer") {
          const r = await cc.proponerCambioCodigo(db, {
            companyId: ctx.companyId,
            agentId: ctx.agentId || null,
            issueId: issueRef || null,
            repo,
            diff: typeof params.diff === "string" ? params.diff : "",
            justificacion: textoDe(params.justificacion),
            prueba: textoDe(params.prueba) || undefined,
            revertir: textoDe(params.revertir) || undefined,
          });
          return reply(r.ok, r.mensaje);
        }
        return reply(false, "`accion` tiene que ser leer o proponer.");
      }

      if (tool === "get_rendimiento_web") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const { rendimientoWeb } = await import("../services/google-web.js");
        const dias = Math.min(90, Math.max(7, Number(params.dias) || 28));
        const w = await rendimientoWeb(db, clientId, dias);
        return w ? reply(true, JSON.stringify(w)) : reply(false, "Cliente no encontrado.");
      }

      if (tool === "vincular_web_google") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const { inventario, sincronizarWeb, rendimientoWeb } = await import("../services/google-web.js");
        const inv = await inventario(db);
        const gscSitio = typeof params.gscSitio === "string" ? params.gscSitio.trim() : "";
        const ga4Propiedad = typeof params.ga4Propiedad === "string" ? params.ga4Propiedad.trim() : "";
        if (!gscSitio && !ga4Propiedad) {
          return reply(true, JSON.stringify({
            sitios: inv.sitios.filter((s) => s.permiso !== "siteUnverifiedUser").map((s) => s.sitio),
            propiedades: inv.propiedades.map((p) => ({ id: p.propiedad, nombre: p.nombre, cuenta: p.cuenta, webs: p.hosts })),
            errores: inv.errores,
          }));
        }
        if (gscSitio && !inv.sitios.some((s) => s.sitio === gscSitio)) return reply(false, `Ninguna cuenta conectada ve el sitio ${gscSitio}. Llamá sin gscSitio para ver la lista.`);
        const prop = ga4Propiedad ? inv.propiedades.find((p) => p.propiedad === ga4Propiedad) : null;
        if (ga4Propiedad && !prop) return reply(false, `Ninguna cuenta conectada ve ${ga4Propiedad}. Llamá sin ga4Propiedad para ver la lista.`);
        // Un cliente puede tener varias webs: se vincula la que se pide (sin web, la de Marca).
        const [cli] = await db.select({ name: clients.name, web: clients.websiteUrl, metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId));
        if (!cli) return reply(false, "Cliente no encontrado.");
        const { dominiosDelCliente } = await import("../services/hostinger.js");
        const { hostDe } = await import("../services/google-web.js");
        const propias = dominiosDelCliente(cli.web, cli.metadata);
        const web = typeof params.web === "string" && params.web.trim() ? hostDe(params.web.trim()) : propias[0] ?? "";
        if (typeof params.web === "string" && params.web.trim() && (!web || !propias.includes(web))) {
          return reply(false, `${params.web} no es una web de ${cli.name.trim()}. Sus webs: ${propias.join(", ") || "ninguna"}.`);
        }
        const [actual] = await db.select().from(webPropiedades).where(and(eq(webPropiedades.clientId, clientId), eq(webPropiedades.web, web ?? "")));
        const valores = {
          gscSitio: gscSitio || actual?.gscSitio || null,
          ga4Propiedad: ga4Propiedad || actual?.ga4Propiedad || null,
          ga4Nombre: prop?.nombre ?? actual?.ga4Nombre ?? null,
          fijadaPor: `agente:${ctx.agentId ?? "?"}`, ultimoError: null, updatedAt: new Date(),
        };
        await db.insert(webPropiedades).values({ clientId, web: web ?? "", ...valores }).onConflictDoUpdate({ target: [webPropiedades.clientId, webPropiedades.web], set: valores });
        const r = await sincronizarWeb(db, { clientId });
        const w = await rendimientoWeb(db, clientId);
        return reply(r.errores.length === 0, JSON.stringify({ vinculado: valores, error: r.errores[0]?.error ?? null, searchConsole: w?.searchConsole ? { clics: w.searchConsole.clics, impresiones: w.searchConsole.impresiones } : null, analytics: w?.analytics ? { sesiones: w.analytics.sesiones, eventosClave: w.analytics.eventosClave } : null }));
      }

      if (tool === "completar_marca") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const { completarMarca } = await import("../services/marca-completa.js");
        return reply(true, JSON.stringify(await completarMarca(db, clientId, { forzar: params.forzar === true })));
      }

      if (tool === "get_redes_publicas") {
        const { perfilInstagram, paginaFacebook, idDePaginaFacebook, tokenDeMeta, resumenParaAgente, Bloqueado, SinPermiso } = await import("../services/redes-publicas.js");
        const { usuarioDeInstagram } = await import("../services/competencia-ig.js");
        try {
          if (params.red === "facebook") {
            const id = idDePaginaFacebook(typeof params.url === "string" ? params.url : "");
            if (!id) return reply(false, "Pasá la URL de la página de Facebook (facebook.com/<pagina> o profile.php?id=…).");
            const meta = await tokenDeMeta(db);
            if (!meta) return reply(false, "No hay ninguna conexión de Meta activa para leer Facebook.");
            const p = await paginaFacebook(meta.token, id);
            return reply(true, JSON.stringify(p ? resumenParaAgente(p) : { existe: false, pagina: id }));
          }
          const u = usuarioDeInstagram(typeof params.usuario === "string" ? params.usuario : "");
          if (!u) return reply(false, "Pasá el usuario de Instagram (sin @) o la URL del perfil.");
          const p = await perfilInstagram(u);
          return reply(true, JSON.stringify(p ? resumenParaAgente(p) : { existe: false, usuario: u }));
        } catch (e) {
          if (e instanceof Bloqueado) return reply(false, `bloqueado: ${e.message}. Probá más tarde.`);
          if (e instanceof SinPermiso) return reply(false, `La app de Meta no tiene permiso para leer páginas ajenas (Page Public Content Access): ${e.message}`);
          return reply(false, (e instanceof Error ? e.message : String(e)).slice(0, 300));
        }
      }

      if (tool === "add_client_competitor") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const name = typeof params.name === "string" ? params.name.trim().slice(0, 200) : "";
        if (!clientId || !name) return reply(false, "Faltan clientId o name.");
        const igHandle = typeof params.igHandle === "string" ? params.igHandle.trim().replace(/^@/, "").slice(0, 120) || null : null;
        const fbPageUrl = typeof params.fbPageUrl === "string" ? params.fbPageUrl.trim().slice(0, 500) || null : null;
        const website = typeof params.website === "string" ? params.website.trim().slice(0, 500) || null : null;
        if (!igHandle && !fbPageUrl && !website) return reply(false, "Pasá al menos una fuente verificable: igHandle, fbPageUrl o website.");
        const [client] = await db.select({ id: clients.id }).from(clients).where(eq(clients.id, clientId));
        if (!client) return reply(false, "Cliente no encontrado.");
        const compCompanyId = (await resolveCompanyId(db, clientId)) ?? ctx.companyId;
        // Un competidor tiene que ser EXTERNO: los clientes de la agencia no
        // compiten entre sí en este panel (ese fue el reclamo del equipo).
        const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
        const agencyClients = await db.select({ name: clients.name }).from(clients).where(eq(clients.status, "active"));
        if (agencyClients.some((c) => norm(c.name) === norm(name))) {
          return reply(false, `"${name}" es un CLIENTE de la agencia, no un competidor externo. Buscá negocios reales del rubro/zona que NO trabajen con nosotros.`);
        }
        const existing = await db.select({ id: competitors.id, name: competitors.name }).from(competitors).where(eq(competitors.clientId, clientId)).limit(50);
        if (existing.some((c) => norm(c.name) === norm(name))) return reply(true, `"${name}" ya estaba cargado como competidor de este cliente.`);
        // Fuente COMPROBABLE antes de guardar (11/10): de 145 competidores que
        // Instagram no encontraba, 79 eran negocios inventados por un agente
        // (nombre genérico, usuario adivinado, web que no existe). Vale un
        // Instagram de empresa que Business Discovery encuentre o un sitio que
        // responda. Facebook solo no alcanza: sin permiso no se puede comprobar.
        {
          const { existeEnInstagram, webResponde } = await import("../services/redes-publicas.js");
          const { usuarioDeInstagram } = await import("../services/competencia-ig.js");
          const u = igHandle ? usuarioDeInstagram(igHandle) : null;
          if (igHandle && !u) return reply(false, `"${igHandle}" no es un usuario de Instagram válido (letras, números, punto y guion bajo).`);
          const enIg = u ? await existeEnInstagram(db, u) : null;
          const web = website ? await webResponde(website) : null;
          if (enIg !== true && web !== true) {
            const porQue = [
              u && enIg === false && `Instagram no tiene ninguna cuenta de empresa "@${u}"`,
              website && web === false && `el sitio ${website} no responde`,
              !u && !website && "no pasaste Instagram ni sitio web",
            ].filter(Boolean).join("; ");
            return reply(false, `No se cargó "${name}": ninguna fuente se pudo comprobar (${porQue || "no se pudo consultar Instagram"}). No inventes competidores ni usuarios: buscá el negocio real y pasá su Instagram de empresa o su sitio web.`);
          }
        }
        await db.insert(competitors).values({
          companyId: compCompanyId, clientId, name,
          igHandle, fbPageUrl, website,
          notes: typeof params.notes === "string" ? params.notes.slice(0, 1000) : null,
          sampleAds: [],
        });
        return reply(true, `Competidor "${name}" cargado (${[igHandle && "IG", fbPageUrl && "FB", website && "web"].filter(Boolean).join("/")}).`);
      }

      if (tool === "get_client_ads_performance") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const days =
          typeof params.sinceDays === "number" && params.sinceDays > 0 ? Math.min(365, params.sinceDays) : 30;
        // Los números salen de metricasCliente(), el mismo módulo que usan las
        // pantallas. Antes este tool sumaba por su cuenta: incluía el día de hoy
        // a medio sincronizar y sumaba el alcance diario (la misma persona
        // contada muchas veces). La ventana termina AYER.
        const { metricasCliente } = await import("../metricas/index.js");
        const ayer = new Date(Date.now() - 86_400_000);
        const hasta = ayer.toISOString().slice(0, 10);
        const desde = new Date(ayer.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
        const [total, meta, google] = await Promise.all([
          metricasCliente(db, clientId, { desde, hasta }),
          metricasCliente(db, clientId, { desde, hasta, plataforma: "meta" }),
          metricasCliente(db, clientId, { desde, hasta, plataforma: "google" }),
        ]);
        const r2 = (n: number | null) => (n == null ? null : Number(n.toFixed(2)));
        const ctrPct = (m: typeof total) => (m.impresiones ? r2((m.clics! / m.impresiones) * 100) : null);
        const resumen = (platform: string, m: typeof total) => ({
          platform, spend: m.inversion == null ? null : Math.round(m.inversion), impressions: m.impresiones,
          clicks: m.clics, leads: m.leads, ventas: m.ventas, ctrPct: ctrPct(m), cpl: r2(m.cpl),
        });
        // Desglose por plataforma (30/7): sus CPL no son comparables entre sí —
        // Google captura demanda, Meta la genera. Solo las conectadas.
        const plataformas = [
          ...(meta.inversion != null ? [resumen("meta", meta)] : []),
          ...(google.inversion != null ? [resumen("google", google)] : []),
        ];
        // Análisis profundo (23/7): benchmark del rubro, formatos, edades —
        // el mismo que ve el equipo en la card de análisis estratégico.
        const [cl] = await db.select({ industry: clients.industry }).from(clients).where(eq(clients.id, clientId));
        const { analisisProfundo } = await import("../services/ads-deep-analysis.js");
        const profundo = await analisisProfundo(db, { id: clientId, industry: cl?.industry ?? null }).catch(() => null);
        // Sin la moneda, USD 20 se lee como $20 y parece el mejor CPL del rubro (GALA, 05/11).
        const cuentas = await db.select({ currency: adsAccountMappings.currency }).from(adsAccountMappings).where(eq(adsAccountMappings.clientId, clientId));
        const monedas = [...new Set(cuentas.map((c) => c.currency).filter(Boolean))];
        return reply(
          true,
          JSON.stringify({
            windowDays: days, desde, hasta,
            moneda: monedas.length === 1 ? monedas[0] : monedas.length ? monedas : null,
            notaMoneda: monedas.some((m) => m !== "ARS")
              ? `Hay gasto en ${monedas.join(" y ")}. No compares gasto ni CPL contra el benchmark del rubro, que está en ARS, sin convertir. Con más de una moneda, el total las mezcla.`
              : undefined,
            notaDatos: "null = no se puede medir (cuenta sin conectar, sin seguimiento de ventas, o dato que todavía no traemos). NUNCA lo tomes como cero ni lo inventes. Mirá 'frescura' antes de afirmar algo: si una fuente está 'fallando' o 'atrasada', los números de esa plataforma pueden estar incompletos.",
            objetivo: total.objetivo,
            notaObjetivo: total.objetivo.tcplFuente === "historial"
              ? "El objetivo es una propuesta nuestra (CPL de 30 días × 0,8), no lo pidió el cliente. Decilo así."
              : undefined,
            frescura: total.frescura,
            notaLeadsDudosos: total.leadsDudosos.length
              ? "Los leads de Google de este cliente NO son confiables: la cuenta cuenta como conversión acciones que no son leads (más de un tercio de los clics 'convierten'). Están en el total tal cual los da Google; no los uses para el CPL ni para comparar plataformas, y avisá que hay que corregir las conversiones en la cuenta de Google Ads. El objetivo ya se calculó sin ellos."
              : undefined,
            plataformas,
            notaPlataformas: plataformas.length > 1
              ? "Este cliente tiene MÁS DE UNA plataforma: analizá y recomendá sobre cada una por separado. No compares sus CPL entre sí (Google capta demanda existente, Meta la genera)."
              : undefined,
            analisis: profundo?.resumen ?? [],
            porEdad: profundo?.porEdad ?? [],
            formatos: profundo?.formatos ?? null,
            benchmarkRubro: profundo?.benchmark ?? null,
            ...resumen("total", total),
            reach: null,
            cpc: total.clics ? r2(total.inversion! / total.clics) : null,
          }),
        );
      }

      if (tool === "get_client_campaigns") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const days =
          typeof params.sinceDays === "number" && params.sinceDays > 0 ? Math.min(90, params.sinceDays) : 14;
        const { metricasCliente } = await import("../metricas/index.js");
        const { metricasCampanas } = await import("../metricas/campanas.js");
        const ayer = new Date(Date.now() - 86_400_000);
        const hasta = ayer.toISOString().slice(0, 10);
        const desde = new Date(ayer.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
        const { noSeMidePorCpl } = await import("../metricas/eval-propuestas.js");
        const { esCampanaDeMarca } = await import("../services/ads-keywords.js");
        // El objetivo es POR PLATAFORMA, la misma vara que el evaluador del piloto
        // y el informe del cliente. Con el total (que mezcla Google), el 06/10 Milo
        // propuso escalar dos campañas de Distrillantas que estaban arriba del
        // objetivo de Meta y no vio una que había que pausar.
        const { destinosDeCampanas, landingsPagas, destinoParaAgente } = await import("../services/ads-destinos.js");
        const { propuestasDelCliente, propuestasDeCampana } = await import("../services/ads-propuestas.js");
        const [total, meta, google, campanas, [cl], destinos, landings, propuestas] = await Promise.all([
          metricasCliente(db, clientId, { desde, hasta }),
          metricasCliente(db, clientId, { desde, hasta, plataforma: "meta" }),
          metricasCliente(db, clientId, { desde, hasta, plataforma: "google" }),
          metricasCampanas(db, clientId, { desde, hasta }),
          db.select({ name: clients.name }).from(clients).where(eq(clients.id, clientId)),
          destinosDeCampanas(db, clientId).catch(() => new Map()),
          landingsPagas(db, clientId).catch(() => new Map()),
          propuestasDelCliente(db, clientId).catch(() => []),
        ]);
        if (campanas == null) {
          return reply(true, "(Este cliente no tiene cuenta de pauta conectada: no se puede saber qué campañas tiene. No es que no tenga.)");
        }
        const vara = {
          tcpl: { meta: meta.objetivo.tcpl, google: google.objetivo.tcpl },
          esMarca: (n: string) => esCampanaDeMarca(cl?.name ?? "", n),
        };
        const r2 = (n: number | null) => (n == null ? null : Number(n.toFixed(2)));
        const numerosDe = (x: { inversion: number; impresiones: number; clics: number; leads: number; cpl: number | null }) => ({
          gasto: Math.round(x.inversion), impresiones: x.impresiones, clics: x.clics, leads: x.leads, cpl: r2(x.cpl),
        });
        return reply(
          true,
          JSON.stringify({
            desde, hasta,
            objetivos: { meta: meta.objetivo, google: google.objetivo },
            notaObjetivo: "Cada campaña se mide contra el objetivo de SU plataforma (objetivoCpl de la campaña), nunca contra el de la otra. Fuente 'historial' = propuesta nuestra (CPL de 30 días × 0,8), no lo pidió el cliente.",
            frescura: total.frescura,
            notas: [
              "Entran las campañas que gastaron en la ventana y las activas aunque no hayan gastado (activa con gasto 0 = prendida sin entregar: es un hallazgo).",
              "cpl null = 0 leads: no hay CPL, mirá el gasto. gastoSobreObjetivo = gasto / objetivoCpl (cuántos leads 'deberías' tener).",
              "noSeMidePorCpl con texto = esa campaña NO se juzga por CPL (objetivo que no es leads, marca, Google dudoso o sin objetivo): no la pauses ni la escales por su CPL.",
              "Las consultas (leads) solo miden lo que OPTIMIZA consultas: en Meta, conjuntos de CONVERSATIONS, LEAD_GENERATION o QUALITY_LEAD; en Google, campañas cuyas conversiones principales son consultas. Un conjunto que optimiza LINK_CLICKS, PROFILE_VISIT, REACH o compras, o una campaña de Google que optimiza visitas o compras o no registra ninguna conversión, trae noSeMidePorCpl: con 0 consultas NO está fallando, persigue otra cosa o no se mide. Ahí no propongas pausar; si no registra conversiones, lo que hay que arreglar es la medición. En una campaña mezclada, el conjunto que sí optimiza consultas se juzga solo.",
              "presupuestoDiario null: en Google vive fuera de la campaña; en Meta, si la campaña no lo tiene, lo tienen sus conjuntos.",
              "destino = adónde manda la campaña (whatsapp, formulario de Meta, mensajes, perfil, llamada, web, o publicacion = posteo promocionado que no lleva a ningún lado: se juzga por interacción, no por CPL). Si es web, landing trae lo que dice Google Analytics de ESA página con tráfico pago en 28 días: visitas, % que interactúa y eventos clave. Con CPL alto y destino web: si la landing tiene interacción baja (compará con el resto del sitio en lmtmRendimientoWeb) o 0 eventos clave, el problema está después del clic: decilo y proponé arreglar la página antes de (o además de) pausar. landing null con destino web = Analytics no vinculado o esa página no recibió tráfico pago medido: no es cero.",
              "categoriasEspeciales (Meta): con HOUSING no se puede segmentar ni excluir por edad, género ni código postal — no propongas cortes por edad en esas campañas. En Argentina declararla no es obligatorio (sí en EE. UU., Canadá y parte de Europa). Si el campo no está, no se sabe todavía.",
              "propuestas30d = lo que ya se propuso sobre esa campaña o sus conjuntos en 30 días. Si dice pending, ya espera decisión. Si una pausa dice approved y la campaña volvió a gastar, alguien o algo la prendió: no la propongas otra vez, preguntá por qué.",
              ...(total.leadsDudosos.length
                ? ["leadsDudosos=true: Google cuenta como lead acciones que no lo son (convierte más de un tercio de los clics). NO uses ese CPL para comparar, escalar ni mover plata: avisá que la cuenta tiene mal configuradas las conversiones."]
                : []),
            ],
            campanas: campanas.map((c) => {
              const tcpl = vara.tcpl[c.plataforma];
              const motivo = noSeMidePorCpl(c, vara);
              const yaPropuesto = propuestasDeCampana(propuestas, [c.campaignId, ...c.conjuntos.map((a) => a.adsetId)]);
              return {
              plataforma: c.plataforma, campaignId: c.campaignId, nombre: c.nombre, estado: c.estado,
              fin: c.fin, presupuestoDiario: c.presupuestoDiario, objetivoCampana: c.objetivoCampana,
              ...numerosDe(c),
              objetivoCpl: tcpl,
              ...(motivo ? { noSeMidePorCpl: motivo } : {}),
              gastoSobreObjetivo: tcpl && !motivo ? Number((c.inversion / tcpl).toFixed(1)) : null,
              diasConGasto: c.diasConGasto, ultimoDiaConGasto: c.ultimoDiaConGasto,
              ...(c.leadsDudosos ? { leadsDudosos: true } : {}),
              ...(c.categoriasEspeciales ? { categoriasEspeciales: c.categoriasEspeciales } : {}),
              ...(yaPropuesto.length ? { propuestas30d: yaPropuesto } : {}),
              destino: destinoParaAgente(destinos.get(c.campaignId), landings),
              conjuntos: c.conjuntos.map((a) => ({
                adsetId: a.adsetId, nombre: a.nombre, estado: a.estado, presupuestoDiario: a.presupuestoDiario, ...numerosDe(a),
                ...(a.optimizacion ? { optimizacion: a.optimizacion } : {}),
                ...(a.noSeMide ? { noSeMidePorCpl: a.noSeMide } : {}),
              })),
              };
            }),
          }),
        );
      }

      if (tool === "get_client_balance") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const balances = await fetchAccountBalances(db, undefined, { clientId });
        if (balances.length === 0) {
          return reply(true, "(Sin cuentas de Meta mapeadas a este cliente — no se puede leer saldo. Mapear la cuenta en 'Conectar ad account'.)");
        }
        const out = balances.map((b) => ({
          account: b.account,
          currency: b.currency,
          spendCap: b.spendCap,
          amountSpent: b.amountSpent,
          remaining: b.remaining, // null = sin tope (uncapped/prepago)
          low: b.low,
          accountStatus: b.accountStatus,
        }));
        return reply(true, JSON.stringify(out));
      }

      if (tool === "get_client_organic_posts") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const hours = typeof params.sinceHours === "number" && params.sinceHours > 0 ? Math.min(24 * 180, params.sinceHours) : 24 * 90;
        const since = new Date(Date.now() - hours * 3_600_000);
        const { paginasDelCliente } = await import("../services/paginas-cliente.js");
        const pageIds = await paginasDelCliente(db, clientId);
        const match = pageIds.length
          ? or(eq(organicPosts.clientId, clientId), inArray(organicPosts.pageId, pageIds))
          : eq(organicPosts.clientId, clientId);
        // Antes esto devolvía SOLO el texto de cada post: el agente veía qué
        // publicó el cliente pero no qué le funcionó, así que las ideas salían
        // genéricas con 3.301 posts en la base (14/8). Ahora viene el
        // rendimiento y, arriba, el resumen de qué formato rinde en la cuenta.
        const { rendimientoOrganico, memoriaOrganica } = await import("../services/organico-aprendizaje.js");
        const r = await rendimientoOrganico(db, clientId, {
          dias: Math.ceil(hours / 24), limite: 50, pageIds,
        });
        if (r.totalPosts === 0) {
          return reply(true, "(Sin publicaciones orgánicas sincronizadas en la ventana. Si el cliente publica pero no aparece, falta reconectar la página de Meta o no se sincronizó todavía.)");
        }
        const aprendido = await memoriaOrganica(db, clientId);
        return reply(true, JSON.stringify({
          ventanaDias: Math.ceil(hours / 24),
          totalPosts: r.totalPosts,
          conMetricas: r.conMetricas,
          engagementPromedio: r.promedio,
          nota: r.conMetricas === 0
            ? "Meta no devolvió métricas de estos posts — usalos como referencia de temas, no de rendimiento."
            : "engagement = reacciones + comentarios×3 + compartidos×5.",
          queFunciona: aprendido,
          porFormato: r.porTipo,
          mejores: r.top.map((p) => ({ tipo: p.tipo, engagement: p.engagement, texto: p.texto.slice(0, 200), permalink: p.permalink })),
          peores: r.flojos.map((p) => ({ tipo: p.tipo, engagement: p.engagement, texto: p.texto.slice(0, 120) })),
          posts: r.posts.map((p) => ({
            tipo: p.tipo, texto: p.texto.slice(0, 240), fecha: p.fecha,
            engagement: p.engagement, reacciones: p.reacciones, comentarios: p.comentarios, compartidos: p.compartidos,
            permalink: p.permalink,
          })),
        }));
      }

      if (tool === "get_client_scheduled_content") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const back = typeof params.sinceHours === "number" && params.sinceHours > 0 ? params.sinceHours : 168;
        const ahead = typeof params.aheadHours === "number" && params.aheadHours > 0 ? params.aheadHours : 336;
        const now = Date.now();
        const items = await getRedesScheduledContent(db, clientId, now - back * 3_600_000, now + ahead * 3_600_000);
        if (items === null) {
          return reply(true, "(El cliente no tiene la lista de Redes Sociales de ClickUp mapeada — sincronizar ClickUp del cliente.)");
        }
        return reply(true, JSON.stringify({ count: items.length, items }));
      }

      if (tool === "get_client_marketing_plan") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const limit = typeof params.limit === "number" && params.limit > 0 ? Math.min(params.limit, 60) : 30;
        try {
          const { getPlanMarketing } = await import("../services/clickup-sync.js");
          const items = await getPlanMarketing(db, clientId, limit);
          if (items === null) return reply(false, "El cliente no tiene lista 'Plan de Marketing' en su folder de ClickUp (o no tiene folder mapeado).");
          return reply(true, JSON.stringify({ items }));
        } catch (e) {
          return reply(false, `get_client_marketing_plan: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "get_client_content_matrix") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const days = typeof params.days === "number" && params.days > 0 ? Math.min(params.days, 180) : 60;
        const now = Date.now();
        const since = new Date(now - days * 86_400_000);

        // (a) orgánico real + (b) señal de creatividad
        const posts = await db
          .select({ createdTime: organicPosts.createdTime, postType: organicPosts.postType, message: organicPosts.message })
          .from(organicPosts)
          .where(and(eq(organicPosts.clientId, clientId), gte(organicPosts.createdTime, since)));
        const formatMix: Record<string, number> = {};
        for (const p of posts) formatMix[p.postType ?? "otro"] = (formatMix[p.postType ?? "otro"] ?? 0) + 1;
        const lastPost = posts.reduce<Date | null>((m, p) => (p.createdTime && (!m || p.createdTime > m) ? p.createdTime : m), null);
        // aperturas de copy repetidas: primeras ~7 palabras normalizadas
        const openings = new Map<string, number>();
        for (const p of posts) {
          const open = (p.message ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
            .split(/\s+/).slice(0, 7).join(" ").trim();
          if (open.length >= 15) openings.set(open, (openings.get(open) ?? 0) + 1);
        }
        const repeated = [...openings.entries()].filter(([, n]) => n >= 3)
          .sort((a, b) => b[1] - a[1]).slice(0, 8).map(([o, n]) => ({ apertura: o, veces: n }));
        const total = posts.length || 1;
        const topFormatShare = Math.max(0, ...Object.values(formatMix)) / total;

        // (c) matriz planificada formato×objetivo (con huecos y atrasos reales)
        const cal = (await getRedesCalendar(db, clientId, now - 30 * 86_400_000, now + 30 * 86_400_000).catch(() => null)) ?? [];
        const matriz: Record<string, number> = {};
        let sinFormato = 0, sinObjetivo = 0, overdue = 0;
        for (const it of cal) {
          if (!it.format) sinFormato++;
          if (!it.objective) sinObjetivo++;
          if (new Date(it.date).getTime() < now && !it.sentToMake) overdue++;
          matriz[`${it.format ?? "?"} × ${it.objective ?? "?"}`] = (matriz[`${it.format ?? "?"} × ${it.objective ?? "?"}`] ?? 0) + 1;
        }

        // (d) tendencias del nicho (14 días; incluye las universales sin nicho)
        const [c] = await db.select({ industry: clients.industry }).from(clients).where(eq(clients.id, clientId));
        const cutoffDay = new Date(now - 14 * 86_400_000).toISOString().slice(0, 10);
        const recentTrends = await db.select({ day: trends.day, title: trends.title, niches: trends.niches, summary: trends.summary })
          .from(trends).where(and(gte(trends.day, cutoffDay), ne(trends.tag, "ignorar"))).orderBy(desc(trends.day)).limit(120);
        const nicheTrends = recentTrends
          .filter((t) => trendMatchesIndustry(t.niches, c?.industry))
          .slice(0, 10).map((t) => ({ day: t.day, title: t.title, resumen: t.summary?.slice(0, 160) ?? null }));
        // (e) efemérides próximas del rubro (21 días adelante — pedido 18/7:
        // odesur/primavera/congresos entran acá; nunca se planifica hacia atrás)
        const { efemeridesProximasPorRubro } = await import("../services/efemerides.js");
        const efemerides = efemeridesProximasPorRubro(c?.industry, 21);

        return reply(true, JSON.stringify({
          nicho: c?.industry ?? null,
          organico: {
            ventanaDias: days, posts: posts.length,
            postsPorSemana: Math.round((posts.length / (days / 7)) * 10) / 10,
            diasDesdeUltimoPost: lastPost ? Math.floor((now - lastPost.getTime()) / 86_400_000) : null,
            mixFormatos: formatMix,
          },
          creatividad: {
            aperturasRepetidas: repeated,
            concentracionFormatoTop: Math.round(topFormatShare * 100) + "%",
            señal: repeated.length >= 2 || topFormatShare >= 0.7
              ? "POSIBLE FATIGA CREATIVA: copys que arrancan igual y/o un solo formato dominante — proponer ángulos/formatos nuevos"
              : "sin señal fuerte de repetición",
          },
          planificacion: { piezasCalendario60d: cal.length, matrizFormatoObjetivo: matriz, sinFormato, sinObjetivo, atrasosReales: overdue },
          tendenciasNicho: nicheTrends,
          efemeridesProximas: efemerides,
        }));
      }

      if (tool === "send_balance_alert") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const message = typeof params.message === "string" ? params.message : "";
        if (!clientId || !message) return reply(false, "Falta clientId o message.");
        const [client] = await db.select({ name: clients.name }).from(clients).where(eq(clients.id, clientId));
        const clientName = client?.name ?? "Cliente";
        const text = `*⚠️ Alerta de saldo — ${clientName}*\n\n${message}\n\n_Recargá el presupuesto / subí el spend cap para que no se frene la pauta._\n_LMTM-OS · agente_`;
        // Pide nivel 5, pero desde B2 solo interrumpen los incidentes del motor
        // (avisos/politica.ts): esto va al resumen de las 9:00. Una cuenta frenada
        // con pauta activa llega como incidente por el motor, no por acá.
        const r = await avisarAlEquipo(db, {
          origen: "agente:saldo",
          nivel: 5,
          clave: `agente-saldo:${clientId}`,
          clientId,
          texto: text,
        });
        if (r.estado === "descartado") return reply(true, `Ya se avisó lo mismo hace poco, no lo repito: ${r.motivo}`);
        if (r.estado === "error") return reply(false, `No se pudo enviar: ${r.motivo ?? "error desconocido"}`);
        // Decirle al agente lo que pasó de verdad: si cree que interrumpió, no insiste por otro lado.
        if (r.estado === "pendiente") return reply(true, `Alerta de saldo de ${clientName} registrada: sale en el resumen de las 9:00. Si la cuenta está frenada con pauta activa, ya aparece como incidente en Hoy.`);
        return reply(true, `Alerta de saldo enviada por WhatsApp al equipo para ${clientName}.`);
      }

      if (tool === "send_whatsapp_report") {
        const message = typeof params.message === "string" ? params.message.trim() : "";
        const title = typeof params.title === "string" ? params.title.trim() : "";
        if (!message) return reply(false, "Falta message.");
        const text = `${title ? `*${title}*\n\n` : ""}${message}\n\n_LMTM-OS · reporte de agente_`;
        // Nivel 3: un reporte de agente no interrumpe. Va en el resumen de las
        // 9:00 — esto era la mitad del "mensaje, mensaje, mensaje".
        const r = await avisarAlEquipo(db, {
          origen: "agente:reporte",
          nivel: 3,
          clave: `agente-reporte:${title || message.slice(0, 60)}`,
          texto: text,
        });
        if (r.estado === "descartado") return reply(true, `Ya se mandó lo mismo hace poco, no lo repito: ${r.motivo}`);
        if (r.estado === "error") return reply(false, `No se pudo enviar: ${r.motivo ?? "error desconocido"}`);
        return reply(true, "Reporte encolado para el resumen del equipo de las 9:00.");
      }

      // Los MCP `clickup` y `google` de los agentes ya no tienen las claves (05/11):
      // cada acción llega acá como `clickup.<nombre>` o `google.<nombre>` y corre
      // con las del servidor y sus frenos.
      const punto = tool.indexOf(".");
      const registro = punto > 0 && Object.hasOwn(MCP_POR_SERVIDOR, tool.slice(0, punto))
        ? MCP_POR_SERVIDOR[tool.slice(0, punto)]
        : undefined;
      if (registro) {
        const nombre = tool.slice(punto + 1);
        const h = Object.hasOwn(registro, nombre) ? registro[nombre] : undefined;
        if (!h) return reply(false, `No existe la herramienta "${tool}".`);
        const entrada = h.schema.safeParse(params);
        if (!entrada.success) {
          const detalle = entrada.error.issues.map((i) => `${i.path.join(".") || "?"}: ${i.message}`).join("; ");
          return reply(false, `Parámetros inválidos para ${tool}: ${detalle}`);
        }
        if (tool === "clickup.create_task") {
          const { motivoListaProtegida } = await import("../services/planillas-protegidas.js");
          const motivo = await motivoListaProtegida(db, String(entrada.data.listId ?? ""));
          if (motivo) return reply(false, motivo);
        }
        if (tool === "google.sheets_append" || tool === "google.sheets_update") {
          const { motivoPlanillaProtegida } = await import("../services/planillas-protegidas.js");
          const motivo = await motivoPlanillaProtegida(db, String(entrada.data.spreadsheetId ?? ""));
          if (motivo) return reply(false, motivo);
        }
        try {
          return reply(true, JSON.stringify(await h.correr(entrada.data as never), null, 2));
        } catch (e) {
          return reply(false, `${tool}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      // ClickUp tools (in-process MCP wrapper).
      if (tool === "clickup_list_workspaces") {
        if (!process.env.CLICKUP_API_TOKEN) {
          return reply(false, "CLICKUP_API_TOKEN no configurado en el server.");
        }
        try {
          const r = await clickupTools.listWorkspaces();
          return reply(true, JSON.stringify(r));
        } catch (e) {
          return reply(false, `clickup_list_workspaces: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "clickup_list_spaces") {
        if (!process.env.CLICKUP_API_TOKEN) {
          return reply(false, "CLICKUP_API_TOKEN no configurado en el server.");
        }
        const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : "";
        if (!workspaceId) return reply(false, "Falta workspaceId.");
        try {
          const r = await clickupTools.listSpaces({ workspaceId });
          return reply(true, JSON.stringify(r));
        } catch (e) {
          return reply(false, `clickup_list_spaces: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "clickup_list_lists") {
        if (!process.env.CLICKUP_API_TOKEN) {
          return reply(false, "CLICKUP_API_TOKEN no configurado en el server.");
        }
        const folderId = typeof params.folderId === "string" ? params.folderId : "";
        if (!folderId) return reply(false, "Falta folderId.");
        try {
          const r = await clickupTools.listLists({ folderId });
          return reply(true, JSON.stringify(r));
        } catch (e) {
          return reply(false, `clickup_list_lists: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "clickup_list_tasks") {
        if (!process.env.CLICKUP_API_TOKEN) {
          return reply(false, "CLICKUP_API_TOKEN no configurado en el server.");
        }
        const listId = typeof params.listId === "string" ? params.listId : "";
        if (!listId) return reply(false, "Falta listId.");
        const limit = typeof params.limit === "number" && params.limit > 0 ? Math.min(100, params.limit) : 50;
        try {
          const r = await clickupTools.listTasks({ listId, limit });
          return reply(true, JSON.stringify(r));
        } catch (e) {
          return reply(false, `clickup_list_tasks: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "clickup_create_task") {
        if (!process.env.CLICKUP_API_TOKEN) {
          return reply(false, "CLICKUP_API_TOKEN no configurado en el server.");
        }
        const listId = typeof params.listId === "string" ? params.listId : "";
        const name = typeof params.name === "string" ? params.name.trim() : "";
        if (!listId || !name) return reply(false, "Faltan listId o name.");
        {
          const { motivoListaProtegida } = await import("../services/planillas-protegidas.js");
          const motivo = await motivoListaProtegida(db, listId);
          if (motivo) return reply(false, motivo);
        }
        try {
          const r = await clickupTools.createTask({
            listId,
            name,
            description: typeof params.description === "string" ? params.description : undefined,
            priority: typeof params.priority === "number" ? params.priority : undefined,
            dueDate: typeof params.dueDate === "number" ? params.dueDate : undefined,
          });
          return reply(true, JSON.stringify(r));
        } catch (e) {
          return reply(false, `clickup_create_task: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      // Google Sheets tools (in-process MCP wrapper).
      if (tool === "sheets_read") {
        if (!process.env.GOOGLE_OAUTH_REFRESH_TOKEN) {
          return reply(false, "Google OAuth no configurado en el server (GOOGLE_OAUTH_REFRESH_TOKEN).");
        }
        const spreadsheetId = typeof params.spreadsheetId === "string" ? params.spreadsheetId : "";
        const range = typeof params.range === "string" ? params.range : "";
        if (!spreadsheetId || !range) return reply(false, "Faltan spreadsheetId o range.");
        try {
          const r = await googleTools.sheetsRead({ spreadsheetId, range });
          return reply(true, JSON.stringify(r));
        } catch (e) {
          return reply(false, `sheets_read: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "sheets_append") {
        if (!process.env.GOOGLE_OAUTH_REFRESH_TOKEN) {
          return reply(false, "Google OAuth no configurado en el server (GOOGLE_OAUTH_REFRESH_TOKEN).");
        }
        const spreadsheetId = typeof params.spreadsheetId === "string" ? params.spreadsheetId : "";
        const range = typeof params.range === "string" ? params.range : "";
        const values = Array.isArray(params.values) ? (params.values as unknown[][]) : null;
        if (!spreadsheetId || !range || !values) return reply(false, "Faltan spreadsheetId, range o values.");
        const { motivoPlanillaProtegida } = await import("../services/planillas-protegidas.js");
        const bloqueo = await motivoPlanillaProtegida(db, spreadsheetId);
        if (bloqueo) return reply(false, bloqueo);
        try {
          const r = await googleTools.sheetsAppend({ spreadsheetId, range, values });
          return reply(true, JSON.stringify(r));
        } catch (e) {
          return reply(false, `sheets_append: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "create_client_task") {
        // Cupo semanal de propuestas por agente (30/7): el backlog tenía 188
        // items agent_proposed sin ejecutar. Proponer más no ayuda: satura la
        // cola y tapa lo accionable.
        const [prop] = await db
          .select({ n: sql<number>`count(*)::int` })
          .from(issues)
          .where(and(
            eq(issues.createdByAgentId, ctx.agentId),
            gte(issues.createdAt, new Date(Date.now() - 7 * 86_400_000)),
            sql`${issues.status} in ('backlog','todo')`,
          ));
        if ((prop?.n ?? 0) >= 15) {
          return reply(false, `Cupo alcanzado: ya tenés ${prop.n} tareas propuestas esta semana sin ejecutar. Cerrá o hacé avanzar las que están pendientes antes de proponer más (mirá tu cola con get_team_status).`);
        }
        const r = await createClientTask(db, {
          clientId: typeof params.clientId === "string" ? params.clientId : "",
          title: typeof params.title === "string" ? params.title : "",
          description: typeof params.description === "string" ? params.description : undefined,
          taskType: params.taskType === "external" ? "external" : "internal",
          priority: typeof params.priority === "string" ? (params.priority as never) : undefined,
          source: typeof params.source === "string" ? params.source : undefined,
          createdByAgentId: ctx.agentId || null,
          fallbackCompanyId: ctx.companyId,
        });
        if (!r.created && !r.duplicate) return reply(false, r.message);
        if (r.duplicate) return reply(true, `${r.message} (${r.identifier ?? "sin id"}) No se duplicó.`);
        return reply(true, `${r.message} ${r.identifier ?? ""}`.trim());
      }

      if (tool === "get_client_scores") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const [row] = await db
          .select()
          .from(accountScores)
          .where(eq(accountScores.clientId, clientId))
          .orderBy(desc(accountScores.date))
          .limit(1);
        if (!row) return reply(true, "(Sin scores calculados todavía para este cliente.)");
        // null = no medido (sin pauta corriendo / sin fechas en ClickUp), no 0.
        const { scoreVisible } = await import("../services/account-scoring.js");
        const v = scoreVisible(row);
        return reply(true, JSON.stringify({ date: v.date, healthScore: v.healthScore, opsScore: v.opsScore, nota: "null = no se pudo medir; no afirmar nada sobre ese componente" }));
      }

      if (tool === "portfolio_snapshot") {
        // 12/11: daba 5.342 leads en 7 días y el 82% eran conversiones de Google que
        // no eran consultas; además sumaba dólares con pesos e incluía el día de hoy.
        const { conversionesDudosas, cuentaEnPesos, clientesEnOtraMoneda } = await import("../metricas/index.js");
        const since7 = dayStr(new Date(Date.now() - 7 * 86_400_000));
        const hasta = dayStr(new Date(Date.now() - 86_400_000));
        const porCliente = await db.select({
          clientId: adsInsights.clientId,
          platform: adsInsights.platform,
          spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0)`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}), 0)::int`,
          clicks: sql<number>`coalesce(sum(${adsInsights.clicks}), 0)::int`,
        }).from(adsInsights)
          .where(and(gte(adsInsights.date, since7), lte(adsInsights.date, hasta), cuentaEnPesos(adsInsights.adAccountId)))
          .groupBy(adsInsights.clientId, adsInsights.platform);
        const dudosos = porCliente.filter((p) => conversionesDudosas(p.platform, Number(p.leads), Number(p.clicks)));
        const nombres = new Map((await db.select({ id: clients.id, name: clients.name }).from(clients)).map((c) => [c.id, c.name]));
        const otraMoneda = await clientesEnOtraMoneda(db);
        const totals = {
          spend: porCliente.reduce((s, p) => s + Number(p.spend), 0),
          leads: porCliente.filter((p) => !dudosos.includes(p)).reduce((s, p) => s + Number(p.leads), 0),
          clientsWithData: new Set(porCliente.map((p) => p.clientId)).size,
        };
        const [active] = await db.select({ n: sql<number>`count(*)::int` })
          .from(clients).where(eq(clients.status, "active"));
        const [alerting] = await db.select({ n: sql<number>`count(distinct ${adsAlerts.clientId})::int` })
          .from(adsAlerts).where(inArray(adsAlerts.status, ["pending", "acknowledged"]));
        return reply(true, JSON.stringify({
          windowDays: 7,
          hasta,
          activeClients: Number(active?.n ?? 0),
          clientsWithAdsData: totals.clientsWithData,
          totalSpend: Math.round(totals.spend),
          totalLeads: totals.leads,
          leadsFueraDelTotal: dudosos.map((p) => `${nombres.get(p.clientId ?? "") ?? p.clientId} (${p.platform}: ${p.leads} conversiones que no son consultas)`),
          clientesEnOtraMoneda: [...otraMoneda.keys()].map((id) => `${nombres.get(id) ?? id} (${otraMoneda.get(id)}, fuera del total)`),
          clientsWithOpenAlerts: Number(alerting?.n ?? 0),
          note: "Si tu cliente cayó pero el agregado está estable, el problema es de ESE cliente. Si cayó todo, es sistémico (verificá antes de escalar por cliente).",
        }));
      }

      if (tool === "remember_about_client") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const key = typeof params.key === "string" ? params.key.slice(0, 120) : "";
        const content = typeof params.content === "string" ? params.content : "";
        if (!clientId || !key || !content.trim()) return reply(false, "Faltan clientId, key o content.");
        {
          const { NON_LATIN_RE, ENSENA_ACCESO_RE, MENSAJE_ACCESO } = await import("../services/entrega-checks.js");
          if (NON_LATIN_RE.test(`${key}\n${content}`)) return reply(false, "NO se guardó: tiene caracteres de otro alfabeto. Reescribilo en español y volvé a guardarlo.");
          if (ENSENA_ACCESO_RE.test(`${key}\n${content}`)) return reply(false, MENSAJE_ACCESO);
        }
        const kind = (typeof params.kind === "string" ? params.kind : "fact") as MemoryKind;
        const companyId = (await resolveCompanyId(db, clientId)) ?? ctx.companyId;
        await upsertMemory(db, { companyId, clientId, kind, key, content, source: `agent:${ctx.agentId}` });
        return reply(true, "Aprendizaje guardado en la memoria del cliente.");
      }

      // Team-level lessons live in `learnings` (scope "team"), NOT client_memory:
      // its unique index treats NULL client_id as distinct, so a client-less
      // memory row could never upsert. learnings' (scope, scopeKey, pattern) key
      // works and the table already feeds reports/agents.
      if (tool === "remember_team_lesson") {
        const area = typeof params.area === "string" ? params.area.trim().toLowerCase().slice(0, 60) : "";
        const lesson = typeof params.lesson === "string" ? params.lesson.trim().slice(0, 1200) : "";
        if (!area || !lesson) return reply(false, "Faltan area o lesson.");
        {
          const { NON_LATIN_RE, ENSENA_ACCESO_RE, MENSAJE_ACCESO } = await import("../services/entrega-checks.js");
          if (NON_LATIN_RE.test(lesson)) return reply(false, "NO se guardó: tiene caracteres de otro alfabeto. Reescribila en español y volvé a guardarla.");
          if (ENSENA_ACCESO_RE.test(lesson)) return reply(false, MENSAJE_ACCESO);
        }
        // Solo lecciones de NEGOCIO (30/7): 76 de 136 lecciones eran sobre el
        // harness/paperclip — infra que no es trabajo de los agentes y que
        // ademas ya tienen prohibido tocar.
        if (/^(paperclip|harness|sistema|system|infra|paperclip-recovery)/.test(area) || /\b(harness|paperclip|detector|dispatcher|heartbeat|wakeup)\b/i.test(lesson)) {
          return reply(false, "Esa lección es sobre el sistema/harness, no sobre el trabajo de la agencia — no se guarda. Guardá lecciones de marketing, clientes, pauta, contenido o herramientas del cliente (ej. area='meta', 'clickup', 'contenido').");
        }
        await db.insert(learnings).values({
          companyId: ctx.companyId, scope: "team", scopeKey: area, pattern: lesson,
          evidence: { agentId: ctx.agentId }, metricImpact: "team_ops",
          confidence: "0.7", occurrences: 1, lastSeenAt: new Date(),
        }).onConflictDoUpdate({
          target: [learnings.scope, learnings.scopeKey, learnings.pattern],
          set: { occurrences: sql`${learnings.occurrences} + 1`, lastSeenAt: new Date() },
        });
        return reply(true, "Lección de equipo guardada — visible para todos los agentes.");
      }

      if (tool === "save_hook") {
        const text = typeof params.text === "string" ? params.text.trim().slice(0, 600) : "";
        if (!text) return reply(false, "Falta text (el gancho).");
        const clientId = typeof params.clientId === "string" && params.clientId ? params.clientId : null;
        let niche = typeof params.niche === "string" && params.niche.trim() ? params.niche.trim() : null;
        if (!niche && clientId) {
          const [c] = await db.select({ industry: clients.industry }).from(clients).where(eq(clients.id, clientId));
          niche = c?.industry ?? null;
        }
        // Anti-duplicados (pedido 18/7: "todos tienen el mismo gancho"): si la
        // APERTURA (primeras 4 palabras) ya está en el baúl del mismo ámbito,
        // rechazar y pedir variar — un baúl de 5 "Lo que nadie te..." no sirve.
        const apertura = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/\s+/).slice(0, 4).join(" ");
        const nueva = apertura(text);
        if (nueva.split(" ").length >= 3 && niche) {
          const existentes = await db.select({ text: hooks.text, clientId: hooks.clientId }).from(hooks)
            .where(eq(hooks.niche, niche)).limit(300);
          const mismos = existentes.filter((h) => apertura(h.text) === nueva);
          const enMiAmbito = mismos.some((h) => h.clientId === clientId);
          if (enMiAmbito || mismos.length >= 2) {
            return reply(false, `Esa apertura ya está ${enMiAmbito ? "en este baúl" : `usada en ${mismos.length} baúl(es) del rubro "${niche}"`} ("${mismos[0].text.slice(0, 60)}…"). El equipo pidió ITERAR los ganchos, no repetirlos entre clientes: buscá otro ángulo del mismo reel o reformulá la apertura.`);
          }
        }
        const [row] = await db.insert(hooks).values({
          clientId, niche, text,
          sourceKind: typeof params.sourceKind === "string" ? params.sourceKind : "manual",
          sourceRef: typeof params.sourceRef === "string" ? params.sourceRef.slice(0, 300) : null,
          format: typeof params.format === "string" ? params.format.slice(0, 40) : null,
          views: Number.isFinite(Number(params.views)) && params.views != null ? Number(params.views) : null,
        }).returning({ id: hooks.id });
        return reply(true, `Gancho guardado en el baúl [id ${row?.id ?? "?"}]${clientId ? "" : " (global del nicho)"}.`);
      }

      if (tool === "search_hooks") {
        const conds = [];
        const clientId = typeof params.clientId === "string" && params.clientId ? params.clientId : null;
        if (clientId) {
          const [c] = await db.select({ industry: clients.industry }).from(clients).where(eq(clients.id, clientId));
          conds.push(c?.industry
            ? or(eq(hooks.clientId, clientId), and(isNull(hooks.clientId), eq(hooks.niche, c.industry)))
            : eq(hooks.clientId, clientId));
        }
        if (typeof params.niche === "string" && params.niche.trim()) conds.push(eq(hooks.niche, params.niche.trim()));
        if (typeof params.q === "string" && params.q.trim()) conds.push(sql`${hooks.text} ILIKE ${"%" + params.q.trim() + "%"}`);
        const rows = await db.select().from(hooks).where(conds.length ? and(...conds) : undefined)
          .orderBy(desc(hooks.pinned), desc(hooks.timesUsed), desc(hooks.createdAt)).limit(40);
        if (rows.length === 0) return reply(true, "Baúl vacío para ese filtro. Podés cosechar ganchos de posts top o competidores con save_hook.");
        return reply(true, JSON.stringify(rows.map((h) => ({
          id: h.id, text: h.text, niche: h.niche, source: h.sourceKind, ref: h.sourceRef,
          format: h.format, views: h.views, usado: h.timesUsed, pin: h.pinned,
        }))));
      }

      if (tool === "tipos_de_video") {
        const g = await grillaVideo(db, textoDe(params.nicho) || null);
        return reply(true, JSON.stringify({
          reglas: g.reglas, tipos: g.tipos.map((t) => `${t.slug}: ${t.descripcion}`),
          nichos: g.nichos, celdas: g.celdas.filter((c) => c.estado !== "sin-plantilla" || c.virales > 0),
        }));
      }

      if (tool === "plantilla_video") {
        if (!textoDe(params.nicho) || !textoDe(params.tipo)) return reply(false, "Faltan nicho y tipo.");
        const p = await plantillaVideo(db, textoDe(params.nicho), textoDe(params.tipo));
        if (!p.contenido) return reply(true, JSON.stringify({ alcance: p.alcance, nicho: p.nicho, cliente: p.cliente, tipo: p.tipo, estado: p.estado, evidencia: p.evidencia, virales: p.virales.slice(0, 5), mensaje: "Todavía no hay plantilla para este tipo de video (ni del cliente, ni del rubro, ni general). Usá el perfil local del nicho y avisalo." }));
        return reply(true, JSON.stringify({
          alcance: p.alcance, desde: p.desde, cliente: p.cliente, archivo: p.archivo,
          nicho: p.nicho, tipo: p.tipo, estado: p.estado, version: p.version, evidencia: p.evidencia,
          // Fase 4.3: cómo le fue a esta plantilla en la validación del equipo y qué motivo se repite.
          ...(p.validacion?.piezas ? { validacion: p.validacion } : {}),
          ...(p.estado === "aprobada" ? {} : { aviso: "No está aprobada: es un borrador del equipo de agentes. Usala como referencia y avisalo." }),
          reglas: p.contenido.reglas ?? [], contenido: { ...p.contenido, reglas: undefined, perfil: undefined },
          perfil: p.contenido.perfil, guia: p.guia,
          ejemplos: p.virales.slice(0, 3).map((v) => ({ id: v.id, url: v.url, cuenta: v.cuenta, veces: v.veces })),
        }));
      }

      if (tool === "buscar_virales") {
        const nicho = textoDe(params.nicho) ? await resolverNichoVideo(db, textoDe(params.nicho)) : null;
        const r = await viralesDeVideo(db, { nicho, tipo: textoDe(params.tipo) || null, limite: Number(params.limite) || 20 });
        if (!r.virales.length) return reply(true, "No hay virales medidos para ese filtro todavía. Los videos de la competencia se miden solos cada 3 horas; podés cargar uno que encontraste con guardar_viral.");
        return reply(true, JSON.stringify(r));
      }

      if (tool === "guardar_viral") {
        const [ag] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, ctx.agentId)).limit(1);
        const esAdmin = req.actor.type === "board";
        const deEquipo = esAdmin || ag?.name === AGENTE_EQUIPO;
        // Lote del estudio base (17/11): solo una persona del tablero, con la medición de lmtm-redes ya hecha.
        const lote = esAdmin && Array.isArray(params.virales) ? params.virales.slice(0, 200) : [params];
        const objeto = (x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, any> : undefined);
        const salida: string[] = [];
        let fallas = 0;
        for (const v of lote as Array<Record<string, unknown>>) {
          let medicion = esAdmin ? limpiarMedicion(v.medicion) : null;
          let cuenta = textoDe(v.cuenta);
          if (!medicion && v.medir === true) {
            // Lo mide el servidor: los números de un viral nunca se toman de quien lo carga.
            const m = await medirVideo(textoDe(v.url));
            if (!m.ok) { fallas++; salida.push(`${textoDe(v.url)}: ${m.mensaje}`); continue; }
            medicion = m.medicion;
            cuenta = m.autor;
          }
          if (medicion && v.control === true) medicion.control = true;
          const r = await guardarViralVideo(db, {
            url: textoDe(v.url), cuenta, nicho: textoDe(v.nicho), tipo: textoDe(v.tipo),
            fuente: esAdmin && params.fuente === "estudio" ? "estudio" : deEquipo ? "equipo" : "agente",
            // El lote del estudio dice quién respondió cada fila (estudio:persona = la vara del examen, estudio:modelo).
            autor: esAdmin && textoDe(v.autor) ? textoDe(v.autor) : `${deEquipo ? "equipo" : "agente"}:${ag?.name ?? ctx.agentId}`,
            gancho: textoDe(v.gancho) || undefined, notas: textoDe(v.notas) || undefined,
            forma: objeto(v.forma), respuestas: objeto(v.respuestas), medicion,
          });
          if (!r.ok) fallas++;
          salida.push(r.ok ? `${r.mensaje} [id ${r.id}]${medicion?.veces != null ? ` ${medicion.veces}× su autor` : ""}` : `${textoDe(v.url)}: ${r.mensaje}`);
        }
        if (lote.length === 1) return reply(fallas === 0, salida[0]);
        return reply(fallas < lote.length, `${lote.length - fallas} de ${lote.length} guardados.${fallas ? `\n${salida.filter((s) => !s.includes("[id ")).slice(0, 20).join("\n")}` : ""}`);
      }

      if (tool === "guardar_plantilla_video") {
        if (!textoDe(params.nicho) || !textoDe(params.tipo)) return reply(false, "Faltan nicho y tipo.");
        const [ag] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, ctx.agentId)).limit(1);
        // Los agentes proponen por rubro (la evidencia es del rubro); lo de un cliente lo escribe una persona.
        const r = await guardarPlantillaVideo(db, {
          nicho: await resolverNichoVideo(db, textoDe(params.nicho)), tipo: textoDe(params.tipo), contenido: params.contenido,
          autor: `agente:${ag?.name ?? ctx.agentId}`, esPersona: false, motivo: textoDe(params.motivo) || undefined,
        });
        if (!r.ok) return reply(false, r.mensaje);
        return reply(true, `Versión ${r.version} guardada como «${r.estado}» (${r.evidencia.virales} virales medidos de ${r.evidencia.cuentas} cuentas). La aprueba una persona en Producción → Tipos de video.`);
      }

      if (tool === "get_aprendizaje") {
        const clientId = typeof params.clientId === "string" ? params.clientId : undefined;
        const area = typeof params.area === "string" ? params.area : "";
        const { textoAprendizaje, movimientosCompetencia, TIPOS_DE_AREA } = await import("../services/aprendizaje.js");
        const tipos = TIPOS_DE_AREA[area];
        const texto = await textoAprendizaje(db, { clientId, agentId: ctx.agentId ?? null, tipos: tipos ? (t) => tipos(t) : undefined });
        const competencia = clientId ? await movimientosCompetencia(db, clientId).catch(() => []) : [];
        return reply(true, JSON.stringify({ aprendizaje: texto, competencia, nota: competencia.length ? "El detalle de cada sitio de la competencia: get_radiografia_marketing con host." : undefined }));
      }

      if (tool === "registrar_seo") {
        const { validarEntrada, registrar } = await import("../services/seo-registro.js");
        const v = validarEntrada(params);
        if (!v.ok) return reply(false, v.motivo);
        const id = await registrar(db, v.e, ctx.agentId ?? null);
        return id ? reply(true, `Anotado en la bitácora de SEO y Google Ads (${id}).`) : reply(false, "Cliente no encontrado.");
      }

      if (tool === "save_trend") {
        const title = typeof params.title === "string" ? params.title.trim().slice(0, 300) : "";
        if (!title) return reply(false, "Falta title.");
        const summary = typeof params.summary === "string" ? params.summary.slice(0, 1000) : null;
        const { NON_LATIN_RE } = await import("../services/entrega-checks.js");
        if (NON_LATIN_RE.test(`${title}\n${summary ?? ""}`)) return reply(false, "NO se guardó: tiene caracteres de otro alfabeto. Reescribila en español y volvé a guardarla.");
        // Los tags de nicho DEBEN ser rubros reales de clientes: el panel de
        // cada cliente filtra por su industry, y un slug libre no matchea a
        // nadie (la tendencia queda invisible) mientras que [] aparece en
        // TODOS. Validar acá corta el problema en origen.
        const industries = (await db.selectDistinct({ i: clients.industry }).from(clients)
          .where(and(eq(clients.status, "active"), isNotNull(clients.industry))))
          .map((r) => r.i!.toLowerCase()).filter((i) => i !== "interno-test");
        const rawNiches = Array.isArray(params.niches) ? (params.niches as unknown[]).map(String).slice(0, 20) : [];
        const { ok: nicheTags, unknown } = canonicalizeNiches(rawNiches, industries);
        if (unknown.length) {
          return reply(false, `Rubro(s) desconocido(s): ${unknown.join(", ")}. Usá EXACTAMENTE estos slugs (rubros reales de los clientes): ${industries.join(", ")}. Si es un cambio universal de PLATAFORMA (algoritmo/feature de IG, Meta, TikTok, WhatsApp) mandá niches=[].`);
        }
        if (nicheTags.length === 0 && /\b(ia|ai|chatgpt|claude|gemini|openai|anthropic|copilot|bing|cloudflare|product ?hunt|saas|seo|llm)\b/i.test(`${title} ${summary ?? ""}`)) {
          return reply(false, "Esto parece noticia de IA/herramientas/marketing, no un cambio universal de plataforma. Etiquetala niches=['agencia-marketing'] (o el rubro específico si de verdad aplica). niches=[] queda RESERVADO a cambios de plataforma (algoritmo de IG, features de Meta/TikTok/WhatsApp).");
        }
        // La tendencia se reenvía a clientes: sin la nota de donde sale el dato no
        // se guarda. El 07/10 había links a portadas (infobae.com/economia/) y uno
        // de Reuters que no existe.
        const url = typeof params.url === "string" ? params.url.trim().slice(0, 500) : "";
        const { esUrlDeNota, deAnioAnterior } = await import("../avisos/resumen.js");
        if (!esUrlDeNota(url)) {
          return reply(false, "Falta el link a la NOTA puntual de donde sale el dato (no la portada ni una sección del medio). Si no la tenés, no guardes la tendencia.");
        }
        if (deAnioAnterior(`${title} ${url}`)) {
          return reply(false, `Esa nota es de un año anterior. Hoy es ${new Date().toLocaleDateString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })}: una tendencia tiene que ser de este año. Buscá lo último.`);
        }
        const { linkResponde } = await import("../services/entrega-checks.js");
        if (!(await linkResponde(url).catch(() => false))) {
          return reply(false, `El link ${url} no responde: verificá que la nota exista. No inventes links.`);
        }
        await db.insert(trends).values({
          day: dayStr(new Date()),
          title,
          url,
          source: typeof params.source === "string" ? params.source.slice(0, 120) : null,
          tag: ["potencial-de-gancho", "explicativo", "ignorar"].includes(params.tag as string) ? (params.tag as string) : "potencial-de-gancho",
          niches: nicheTags,
          summary,
        });
        return reply(true, `Tendencia guardada en el panel${nicheTags.length ? ` para: ${nicheTags.join(", ")}` : " (universal)"}.`);
      }

      if (tool === "save_deliverable") {
        const kind = typeof params.kind === "string" ? params.kind : "other";
        const title = typeof params.title === "string" ? params.title.slice(0, 200) : "";
        const content = typeof params.content === "string" ? params.content : "";
        if (!title.trim() || !content.trim()) return reply(false, "Faltan title o content.");
        // Resolve optional issue (accepts id or LMTM-N identifier) and client.
        let issueId: string | null = null;
        if (typeof params.issueId === "string" && params.issueId) {
          const iss = await issuesSvc.getById(params.issueId).catch(() => null);
          issueId = iss ? String((iss as Record<string, unknown>).id) : null;
        }
        const clientId = typeof params.clientId === "string" && params.clientId ? params.clientId : null;
        // Un plan sin cliente no aparece en el panel: el 04/11 los de BITTI se
        // guardaron así, y además afirmando que el cliente no tenía memoria.
        if (/^plan de acción/i.test(title) && !clientId) {
          return reply(false, "El plan NO se guardó: falta clientId. Verificá que los datos que leíste sean de ese cliente y volvé a guardarlo.");
        }
        // Un plan por cliente por semana (12/11: 218 planes de Luna en 30 días y
        // 132 sin tarea; solo 14 de 66 en una semana terminaron usados). Un plan
        // nuevo antes de 7 días tiene que decir qué cambió.
        if (kind === "plan" && clientId) {
          const [previo] = await db.select({ createdAt: agentDeliverables.createdAt, title: agentDeliverables.title })
            .from(agentDeliverables)
            .where(and(eq(agentDeliverables.clientId, clientId), eq(agentDeliverables.kind, "plan"), gte(agentDeliverables.createdAt, new Date(Date.now() - 7 * 86_400_000))))
            .orderBy(desc(agentDeliverables.createdAt)).limit(1);
          const cambio = typeof params.cambio === "string" ? params.cambio.trim() : "";
          if (previo && cambio.length < 20) {
            return reply(false, `El plan NO se guardó: ya hay uno de este cliente del ${previo.createdAt.toISOString().slice(0, 10)} («${previo.title.slice(0, 80)}»). Un plan nuevo antes de 7 días solo si cambió algo: pasá \`cambio\` con qué cambió (gasto, CPL, alertas, pedido del cliente). Si no cambió nada, no hace falta otro plan.`);
          }
        }
        if (/^nota blog:/i.test(title)) {
          const previas = await db.select({ title: agentDeliverables.title }).from(agentDeliverables)
            .where(and(eq(agentDeliverables.companyId, ctx.companyId), sql`${agentDeliverables.title} ilike 'Nota blog:%'`))
            .orderBy(desc(agentDeliverables.createdAt)).limit(300);
          const { notaBlogRepetida } = await import("../services/entrega-checks.js");
          const choca = notaBlogRepetida(title, previas.map((p) => p.title));
          if (choca) {
            const recientes = [...new Set(previas.map((p) => p.title.replace(/^nota blog:\s*/i, "")))].slice(0, 15);
            return reply(false, `La nota NO se guardó: repite el tema de "${choca}". Elegí un tema nuevo, sin reescribir este. Últimas notas:\n` + recientes.map((t) => `- ${t}`).join("\n"));
          }
        }
        // Checks deterministas (curso reliable-agents 26/7): links muertos,
        // caracteres no latinos, mención de otro cliente. Si falla, el error
        // vuelve al agente para que corrija y reintente — no lo pesca un humano.
        try {
          const { verificarEntrega } = await import("../services/entrega-checks.js");
          const check = await verificarEntrega(db, `${title}\n${content}`, { clientId });
          if (!check.ok) {
            return reply(false, "El entregable NO se guardó — corregí estos problemas y volvé a llamar save_deliverable:\n" + check.problemas.map((p) => `- ${p}`).join("\n"));
          }
        } catch { /* checks best-effort: nunca bloquear por un fallo del verificador */ }
        const companyId = clientId ? ((await resolveCompanyId(db, clientId)) ?? ctx.companyId) : ctx.companyId;
        const [row] = await db.insert(agentDeliverables).values({
          companyId, issueId, clientId, agentId: ctx.agentId,
          kind, title, content: content.slice(0, 20000),
          url: typeof params.url === "string" ? params.url.slice(0, 500) : null,
        }).returning({ id: agentDeliverables.id });
        return reply(true, `Entregable guardado (${kind}): "${title}" [id ${row?.id ?? "?"}].`);
      }

      if (tool === "list_deliverables") {
        // Sin filtros: además del listado, devolvemos qué clientes tienen el
        // entregable de ese tipo MÁS VIEJO (10/8). La rutina del plan de acción
        // pedía "acordate a quién cubriste" y la memoria del agente fallaba:
        // había clientes con plan de hace 3 semanas. Con el dato objetivo el
        // agente empieza siempre por los más atrasados.
        const sinFiltro = !params.clientId && !params.issueId;
        const tipo = typeof params.tipoCobertura === "string" ? params.tipoCobertura : "Plan de acción";
        if (sinFiltro) {
          const cob = await db
            .select({ name: clients.name, id: clients.id, ultimo: sql<string | null>`max(${agentDeliverables.createdAt})` })
            .from(clients)
            .leftJoin(agentDeliverables, and(eq(agentDeliverables.clientId, clients.id), sql`${agentDeliverables.title} ilike ${tipo + "%"}`))
            .where(enRutinas())
            .groupBy(clients.id, clients.name)
            .orderBy(sql`max(${agentDeliverables.createdAt}) asc nulls first`)
            .limit(15);
          const lineas = cob.map((c) => `- ${c.name}: ${c.ultimo ? String(c.ultimo).slice(0, 10) : "NUNCA"}`);
          return reply(true,
            `COBERTURA de "${tipo}" — clientes MÁS ATRASADOS primero (empezá por estos):\n` + lineas.join("\n") +
            `\n\n(Para ver los entregables de un cliente puntual, llamá de nuevo con clientId.)`);
        }
        const conds = [eq(agentDeliverables.companyId, ctx.companyId)];
        if (typeof params.clientId === "string" && params.clientId) conds.push(eq(agentDeliverables.clientId, params.clientId));
        if (typeof params.issueId === "string" && params.issueId) {
          const iss = await issuesSvc.getById(params.issueId).catch(() => null);
          if (iss) conds.push(eq(agentDeliverables.issueId, String((iss as Record<string, unknown>).id)));
        }
        const rows = await db.select({ id: agentDeliverables.id, kind: agentDeliverables.kind, title: agentDeliverables.title, url: agentDeliverables.url, createdAt: agentDeliverables.createdAt })
          .from(agentDeliverables).where(and(...conds)).orderBy(desc(agentDeliverables.createdAt)).limit(30);
        if (rows.length === 0) return reply(true, "Sin entregables guardados todavía.");
        return reply(true, rows.map((r) => `[${r.kind}] ${r.title}${r.url ? ` — ${r.url}` : ""} (${r.createdAt.toISOString().slice(0, 10)}, id ${r.id})`).join("\n"));
      }

      if (tool === "crm_request") {
        const m = typeof params.method === "string" ? params.method : "GET";
        const path = typeof params.path === "string" ? params.path : "";
        if (!path) return reply(false, "Falta 'path'.");
        const { crmRequest } = await import("../services/crm-client.js");
        const r = await crmRequest(m, path, params.body, { approved: params.approved === true });
        if (r.approvalRequired) return reply(false, r.error ?? "Requiere aprobación humana.");
        if (!r.ok) return reply(false, r.error ?? `CRM error ${r.status}`);
        return reply(true, JSON.stringify(r.data).slice(0, 7000));
      }

      if (tool === "get_team_status") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const conds = [inArray(issues.status, ["in_progress", "in_review"] as never)];
        if (clientId) conds.push(eq(issues.clientId, clientId));
        const rows = await db.select({
          identifier: issues.identifier, title: issues.title, status: issues.status,
          agent: agents.name, updatedAt: issues.updatedAt, clientId: issues.clientId,
        }).from(issues).leftJoin(agents, eq(agents.id, issues.assigneeAgentId))
          .where(and(...conds)).orderBy(desc(issues.updatedAt)).limit(40);
        if (rows.length === 0) return reply(true, "Nadie tiene issues en progreso/review ahora mismo.");
        const lines = rows.map((r) => `${r.agent ?? "(sin asignar)"} — ${r.identifier ?? ""} [${r.status}]: ${(r.title ?? "").slice(0, 60)}`);
        return reply(true, "Trabajo en curso del equipo:\n" + lines.join("\n"));
      }

      if (tool === "pause_ad_entity") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const entityType = params.entityType === "adset" ? "adset" : "campaign";
        const entityId = typeof params.entityId === "string" ? params.entityId : "";
        if (!clientId || !entityId) return reply(false, "Faltan clientId o entityId.");
        // 27/11 (Naza): los agentes no pausan ni proponen pausas. Una persona sí puede (firma humana).
        if (!firmaHumana) { const { SIN_PAUSAS } = await import("../decisiones/store.js"); return reply(false, SIN_PAUSAS); }
        const { pauseAdEntity } = await import("../services/ads-actions.js");
        const r = await pauseAdEntity(db, { clientId, entityType, entityId, agentId: ctx.agentId, approved: firmaHumana });
        if (r.approvalRequired) {
          return dejarPropuesta(
            { clientId, justificacion: textoDe(params.justificacion), resumen: `Pausar ${entityType} "${r.entity?.name ?? entityId}"`, accion: { accion: "pause", entityType, entityId } },
            r.error,
          );
        }
        if (!r.ok) return reply(false, r.error ?? "No se pudo pausar.");
        return reply(true, `Pausado: ${r.entity?.type} "${r.entity?.name}" (${r.entity?.id}). Acción registrada.`);
      }

      if (tool === "set_budget") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const entityType = params.entityType === "adset" ? "adset" : "campaign";
        const entityId = typeof params.entityId === "string" ? params.entityId : "";
        const nuevoDiario = typeof params.nuevoDiario === "number" ? params.nuevoDiario : NaN;
        if (!clientId || !entityId) return reply(false, "Faltan clientId o entityId.");
        const { setBudget } = await import("../services/ads-budget.js");
        const r = await setBudget(db, {
          clientId, entityType, entityId, nuevoDiario,
          agentId: ctx.agentId,
          approved: firmaHumana,
          ensayo: params.ensayo === true,
        });
        if (r.approvalRequired) {
          return dejarPropuesta(
            {
              clientId,
              justificacion: textoDe(params.justificacion),
              resumen: `Presupuesto de "${r.entidad?.nombre ?? entityId}": $${Math.round(r.anterior ?? 0)} → $${Math.round(nuevoDiario)} por día`,
              accion: { accion: "set_budget", entityType, entityId, nuevoDiario },
            },
            r.error,
          );
        }
        if (!r.ok) return reply(false, r.error ?? "No se pudo cambiar el presupuesto.");
        if (r.ensayo) return reply(true, `Ensayo OK: el cambio de $${Math.round(r.anterior ?? 0)} a $${Math.round(r.nuevo ?? 0)} es válido. Volvé a llamar sin ensayo con la justificacion: queda propuesto y el departamento lo ejecuta solo en la hora si los números de hoy lo sostienen.`);
        return reply(true, `Presupuesto de "${r.entidad?.nombre}" movido de $${Math.round(r.anterior ?? 0)} a $${Math.round(r.nuevo ?? 0)} por día. Acción registrada; no se puede volver a tocar por 24h.`);
      }

      if (tool === "shift_budget") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const desdeEntityId = typeof params.desdeEntityId === "string" ? params.desdeEntityId : "";
        const haciaEntityId = typeof params.haciaEntityId === "string" ? params.haciaEntityId : "";
        const monto = typeof params.monto === "number" ? params.monto : NaN;
        if (!clientId || !desdeEntityId || !haciaEntityId) return reply(false, "Faltan clientId, desdeEntityId o haciaEntityId.");
        const { shiftBudget } = await import("../services/ads-budget.js");
        const r = await shiftBudget(db, {
          clientId,
          desde: { entityType: params.desdeEntityType === "adset" ? "adset" : "campaign", entityId: desdeEntityId },
          hacia: { entityType: params.haciaEntityType === "adset" ? "adset" : "campaign", entityId: haciaEntityId },
          monto,
          agentId: ctx.agentId,
          approved: firmaHumana,
          ensayo: params.ensayo === true,
        });
        if (r.approvalRequired) {
          const desde = { entityType: (params.desdeEntityType === "adset" ? "adset" : "campaign") as "campaign" | "adset", entityId: desdeEntityId };
          const hacia = { entityType: (params.haciaEntityType === "adset" ? "adset" : "campaign") as "campaign" | "adset", entityId: haciaEntityId };
          return dejarPropuesta(
            {
              clientId,
              justificacion: textoDe(params.justificacion),
              resumen: `Mover $${Math.round(monto)} por día de ${desdeEntityId} a ${haciaEntityId}`,
              accion: { accion: "shift_budget", desde, hacia, monto },
            },
            r.error,
          );
        }
        if (!r.ok) return reply(false, r.error ?? "No se pudo mover el presupuesto.");
        if (r.ensayo) return reply(true, `Ensayo OK: las dos patas del movimiento son válidas. Volvé a llamar sin ensayo con la justificacion: queda propuesto y el departamento lo ejecuta solo en la hora si los números de hoy lo sostienen.`);
        return reply(true, `Movidos $${Math.round(monto)} por día: "${r.desde?.entidad?.nombre}" bajó a $${Math.round(r.desde?.nuevo ?? 0)} y "${r.hacia?.entidad?.nombre}" subió a $${Math.round(r.hacia?.nuevo ?? 0)}.`);
      }

      if (tool === "duplicate_winner") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const adsetId = typeof params.adsetId === "string" ? params.adsetId : "";
        if (!clientId || !adsetId) return reply(false, "Faltan clientId o adsetId.");
        const { duplicateWinner } = await import("../services/ads-duplicar.js");
        const r = await duplicateWinner(db, { clientId, adsetId, agentId: ctx.agentId, approved: firmaHumana });
        if (r.approvalRequired) {
          return dejarPropuesta(
            {
              clientId,
              justificacion: textoDe(params.justificacion),
              resumen: `Duplicar el conjunto ${adsetId} (nace pausada, mismo presupuesto)`,
              accion: { accion: "duplicate", entityId: adsetId },
            },
            r.error,
          );
        }
        if (!r.ok) return reply(false, r.error ?? "No se pudo duplicar.");
        return reply(
          true,
          r.nacioPausada
            ? `Conjunto duplicado: la copia ${r.copiaId} quedó PAUSADA con el mismo presupuesto. Arrancarla es una decisión humana.`
            : `Conjunto duplicado (copia ${r.copiaId}) PERO no pude confirmar que haya quedado pausada. Avisá al equipo para que la revise YA: una entidad activa que nadie decidió activar gasta plata del cliente.`,
        );
      }

      if (tool === "get_validacion_redes") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const dias = typeof params.dias === "number" && params.dias > 0 ? Math.min(params.dias, 90) : 30;
        try {
          const { getRedesCalendar } = await import("../services/clickup-sync.js");
          const { validarPieza, topeDeTexto } = await import("../services/redes-reglas.js");
          const ahora = Date.now();
          const cal = await getRedesCalendar(db, clientId, ahora, ahora + dias * 86_400_000);
          if (cal === null) return reply(false, "El cliente no tiene lista de Redes Sociales mapeada en ClickUp.");

          const conProblemas = [];
          const sinRuta = new Set<string>();
          const desconocidas = new Set<string>();
          for (const p of cal) {
            const v = validarPieza({ redes: p.networks, largoTexto: p.copyLargo, formato: p.format });
            v.redesSinRuta.forEach((r) => sinRuta.add(r));
            v.redesDesconocidas.forEach((r) => desconocidas.add(r));
            if (v.problemas.length === 0) continue;
            conProblemas.push({
              tarea: p.name, fecha: p.date.slice(0, 10), url: p.url,
              redes: p.networks, problemas: v.problemas.map((x) => x.problema),
              topeDeTexto: topeDeTexto(p.networks),
            });
          }
          return reply(true, JSON.stringify({
            revisados: cal.length, conProblemas: conProblemas.length,
            posts: conProblemas.slice(0, 25),
            redesSinRutaEnMake: [...sinRuta],
            redesMalEscritas: [...desconocidas],
          }));
        } catch (e) {
          return reply(false, `get_validacion_redes: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "get_radiografia_marketing") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        try {
          const { radiografiaDeCliente, radiografiaDeSitio, sitioDe, sitioParaMostrar, sitiosDeCliente } = await import("../services/radiografia.js");
          const host = typeof params.host === "string" ? sitioDe(params.host)?.[0] : undefined;
          if (!host) return reply(true, JSON.stringify(await radiografiaDeCliente(db, clientId)));
          if (!(await sitiosDeCliente(db, clientId)).has(host)) return reply(false, `${host} no es el sitio del cliente ni de uno de sus competidores. Pedí la lista sin host.`);
          const sitio = await radiografiaDeSitio(db, host);
          return reply(true, sitio ? JSON.stringify(sitioParaMostrar(sitio)) : `${host} todavía no se leyó: se lee un sitio por hora. Se puede adelantar con «Analizar ahora» en la ficha del cliente.`);
        } catch (e) {
          return reply(false, `get_radiografia_marketing: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "get_competencia_cliente") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        // 30 por defecto: la competencia de muchos rubros publica 1-4 veces por mes; en 14 días no hay con qué comparar.
        const dias = Math.min(60, Math.max(7, Number(params.dias) || 30));
        try {
          const { competenciaDeCliente } = await import("../services/competencia-cliente.js");
          return reply(true, JSON.stringify(await competenciaDeCliente(db, clientId, dias)));
        } catch (e) {
          return reply(false, `get_competencia_cliente: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "get_cliente_listo_para_producir") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        try {
          const { puedeProducir } = await import("../services/cadena-publicacion.js");
          const p = await puedeProducir(db, clientId);
          return reply(true, JSON.stringify(p));
        } catch (e) {
          return reply(false, `get_cliente_listo_para_producir: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "get_cadena_publicacion") {
        try {
          const { revisarCadena } = await import("../services/cadena-publicacion.js");
          const { revisarPosteos } = await import("../services/salud-posteos.js");
          const { erroresDeMake } = await import("../services/make-errores.js");
          const [r, salud, errores] = await Promise.all([revisarCadena(db), revisarPosteos(db).catch(() => null), erroresDeMake().catch(() => null)]);
          if (r.ciego) return reply(false, "No se pudo leer Make, así que no se puede afirmar nada del estado de la cadena. No asumas que está sana.");
          return reply(true, JSON.stringify({
            // Lo que no está saliendo HOY (15/10): conexiones de Make, escenarios apagados con posts
            // en cola, posts fallidos (incompletas y comentarios de falla) y posts que pasaron su hora.
            noEstaSaliendo: salud && !salud.ciego ? salud.hallazgos.map((h) => ({ cliente: h.cliente, clientId: h.clientId, tipo: h.tipo, grave: h.grave, que: h.que, detalle: h.detalle })) : null,
            // Lo que Make manda por mail (22/11): TODOS los escenarios del equipo, separando lo que sigue roto de lo
            // que falló y después corrió bien. null = hoy no se pudo leer.
            erroresDeMake: errores,
            revisados: r.revisados,
            rotos: r.rotas.length,
            porEslabon: r.rotas.reduce<Record<string, number>>((a, x) => { a[x.eslabon] = (a[x.eslabon] ?? 0) + 1; return a; }, {}),
            clientes: r.rotas.map((x) => ({ cliente: x.cliente, clientId: x.clientId, eslabon: x.eslabon, diasSin: x.diasSin, detalle: x.detalle, ...(x.publicoEnLaSemana != null ? { publicoEnLaSemana: x.publicoEnLaSemana } : {}) })),
            // Posts de los próximos 7 días que hoy no pasan las compuertas (aprobación, copy, pieza), por fecha (24/11).
            porPerder: r.porPerder.slice(0, 60).map((p) => ({ cliente: p.cliente, clientId: p.clientId, nombre: p.nombre, fecha: p.fecha, falta: p.falta })),
          }));
        } catch (e) {
          return reply(false, `get_cadena_publicacion: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "get_auditoria_keywords_google") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const dias = typeof params.dias === "number" && params.dias > 0 ? Math.min(params.dias, 90) : 30;
        try {
          const { auditarKeywords, auditoriaAPasos } = await import("../services/ads-keywords.js");
          const { conversionesDudosas } = await import("../metricas/index.js");
          const a = await auditarKeywords(db, clientId, dias);
          if (!a) return reply(false, "El cliente no tiene Google Ads mapeado.");
          // Se devuelve la guía redactada Y los ids que hacen falta para actuar:
          // sin campaignId el agente no puede llamar a add_negative_keywords.
          return reply(true, JSON.stringify({
            guia: auditoriaAPasos(a).cuerpo,
            cuenta: a.cuenta,
            gastoMarcaSinConversion: a.gastoMarcaSinConversion,
            // campaignId y adGroupId: sin ellos no se puede llamar a
            // add_negative_keywords ni a add_keywords_google (10/11: faltaban).
            negativas: a.negativas.map((t) => ({ termino: t.termino, costo: t.costo, clics: t.clics, campana: t.campana, campaignId: t.campaignId })),
            nuevas: a.nuevas.map((t) => ({ texto: t.termino, adGroupId: t.adGroupId, campana: t.campana, conversiones: Math.round(t.conversiones * 10) / 10, costo: Math.round(t.costo) })),
            pausar: a.pausar.map((k) => ({ texto: k.texto, costo: k.costo, clics: k.clics, campana: k.campana })),
            cruceSeo: a.cruceSeo,
            conversionesDudosas: conversionesDudosas("google", a.conversionesTotal, a.clicsTotal),
            // 27/11 (F5): lo que salió bien y mal en Google Ads, antes de decidir.
            aprendizaje: await (await import("../services/aprendizaje.js")).textoAprendizaje(db, { clientId, agentId: ctx.agentId ?? null, tipos: (t) => t === "add_keywords" || t === "add_negative_keywords" || t === "pause_keywords", max: 5 }).catch(() => null),
          }));
        } catch (e) {
          return reply(false, `get_auditoria_keywords_google: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "add_negative_keywords") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const campaignId = typeof params.campaignId === "string" ? params.campaignId : "";
        const terminos = Array.isArray(params.terminos) ? params.terminos.filter((t): t is string => typeof t === "string") : [];
        if (!clientId || !campaignId) return reply(false, "Faltan clientId o campaignId.");
        if (terminos.length === 0) return reply(false, "Falta la lista de términos.");
        const { agregarNegativas } = await import("../services/ads-actions.js");
        const r = await agregarNegativas(db, {
          clientId, campaignId, terminos, agentId: ctx.agentId,
          approved: autorizada, ensayo: params.ensayo === true, firmaHumana,
        });
        // Lo que se sacó se informa SIEMPRE, salga bien o mal: es el dato que
        // evita que el agente vuelva a proponer lo mismo en el próximo ciclo.
        const nota = [
          r.rechazadosPorMarca?.length ? ` No se incluyeron por ser de la marca: ${r.rechazadosPorMarca.join(", ")}.` : "",
          r.yaEstaban?.length ? ` Ya eran negativas: ${r.yaEstaban.join(", ")}.` : "",
          r.frenados?.length ? ` No se agregaron: ${r.frenados.map((f) => `«${f.termino}» (${f.motivo})`).join("; ")}.` : "",
        ].join("");
        if (r.approvalRequired) {
          const ts = r.aplicados ?? terminos;
          return dejarEnHoy(clientId, "pauta:negativas", `Agregar ${ts.length} ${ts.length === 1 ? "negativa" : "negativas"} en Google: ${ts.slice(0, 3).join(", ")}${ts.length > 3 ? "…" : ""}`,
            { tipo: "negativas", campaignId, terminos: ts }, ts.length, nota);
        }
        if (!r.ok) return reply(false, r.error ?? "No se pudieron agregar las negativas.");
        if (r.ensayo) return reply(true, `Ensayo OK: Google validó ${r.aplicados?.length ?? 0} negativa(s) y NO guardó nada.${nota} ${sola ? "Volvé a llamar sin ensayo y se aplican." : "Pedí OK humano y volvé a llamar con approved=true."}`);
        return reply(true, `Agregadas ${r.aplicados?.length ?? 0} negativa(s) en concordancia de frase.${nota} Acción registrada.`);
      }

      if (tool === "pause_keywords_google") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        const textos = Array.isArray(params.textos) ? params.textos.filter((t): t is string => typeof t === "string") : [];
        if (!clientId) return reply(false, "Falta clientId.");
        if (textos.length === 0) return reply(false, "Falta la lista de keywords.");
        if (!firmaHumana) { const { SIN_PAUSAS } = await import("../decisiones/store.js"); return reply(false, SIN_PAUSAS); }
        const { pausarKeywords } = await import("../services/ads-actions.js");
        const r = await pausarKeywords(db, {
          clientId, textos, agentId: ctx.agentId,
          approved: firmaHumana, ensayo: params.ensayo === true,
        });
        const partes: string[] = [];
        if (r.protegidasPorMarca?.length) partes.push(`protegidas por ser de la marca: ${r.protegidasPorMarca.join(", ")}`);
        if (r.noEncontradas?.length) partes.push(`no están activas en la cuenta: ${r.noEncontradas.join(", ")}`);
        const nota = partes.length ? ` (${partes.join("; ")})` : "";
        if (r.approvalRequired) {
          const marca = new Set((r.protegidasPorMarca ?? []).map((t) => t.toLowerCase()));
          const ts = textos.filter((t) => !marca.has(t.trim().toLowerCase()));
          return dejarEnHoy(clientId, "pauta:pausar_keywords", `Pausar ${ts.length} ${ts.length === 1 ? "palabra clave" : "palabras clave"} en Google: ${ts.slice(0, 3).join(", ")}${ts.length > 3 ? "…" : ""}`,
            { tipo: "pausar_keywords", textos: ts }, ts.length, nota);
        }
        if (!r.ok) return reply(false, (r.error ?? "No se pudieron pausar.") + nota);
        if (r.ensayo) return reply(true, `Ensayo OK: Google validó la pausa de ${r.pausadas?.length ?? 0} keyword(s) y NO guardó nada.${nota} Pedí OK humano y volvé a llamar con approved=true.`);
        return reply(true, `Pausadas ${r.pausadas?.length ?? 0} keyword(s).${nota} Acción registrada.`);
      }

      if (tool === "add_keywords_google") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        const { validarAccion } = await import("../decisiones/store.js");
        const accion = validarAccion({ tipo: "sumar_keywords", items: params.items });
        if (!accion || "motivo" in accion || accion.tipo !== "sumar_keywords") {
          return reply(false, accion && "motivo" in accion ? accion.motivo : "Falta la lista de items.");
        }
        const { agregarKeywords } = await import("../services/ads-actions.js");
        const r = await agregarKeywords(db, {
          clientId, items: accion.items, agentId: ctx.agentId,
          approved: autorizada, ensayo: params.ensayo === true,
        });
        const partes: string[] = [];
        if (r.yaEstaban?.length) partes.push(`ya eran keyword: ${r.yaEstaban.join(", ")}`);
        if (r.gruposAjenos?.length) partes.push(`su grupo no es de esta cuenta: ${r.gruposAjenos.join(", ")}`);
        const nota = partes.length ? ` (${partes.join("; ")})` : "";
        if (r.approvalRequired) {
          return dejarEnHoy(clientId, "pauta:sumar_keywords", `Sumar ${accion.items.length} ${accion.items.length === 1 ? "búsqueda que ya trae" : "búsquedas que ya traen"} consultas como palabra clave en Google: ${accion.items.slice(0, 3).map((i) => i.texto).join(", ")}${accion.items.length > 3 ? "…" : ""}`,
            accion, accion.items.length, nota);
        }
        if (!r.ok) return reply(false, (r.error ?? "No se pudieron sumar.") + nota);
        if (r.ensayo) return reply(true, `Ensayo OK: Google validó ${r.agregadas?.length ?? 0} keyword(s) y NO guardó nada.${nota} ${sola ? "Volvé a llamar sin ensayo y se suman." : "Mandá 'justificacion' para dejar la decisión en Hoy."}`);
        return reply(true, `Sumadas ${r.agregadas?.length ?? 0} keyword(s) en concordancia de frase.${nota} Acción registrada.`);
      }

      if (tool === "get_client_video_tasks") {
        const clientId = typeof params.clientId === "string" ? params.clientId : "";
        if (!clientId) return reply(false, "Falta clientId.");
        try {
          const { getVideoTasks } = await import("../services/clickup-sync.js");
          const tasks = await getVideoTasks(db, clientId);
          if (tasks === null) return reply(false, "El cliente no tiene lista 'Producción de video' mapeada en ClickUp.");
          return reply(true, JSON.stringify({ tasks }));
        } catch (e) {
          return reply(false, `get_client_video_tasks: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "list_licitaciones") {
        const estado = typeof params.estado === "string" && params.estado ? params.estado : "candidata";
        try {
          const { listarLicitaciones } = await import("../services/licitaciones.js");
          const rows = await listarLicitaciones(db, [estado]);
          const out = rows.map((r) => ({
            codigo: r.codigo, nombre: r.nombre, descripcion: r.descripcion?.slice(0, 400) ?? null,
            organismo: r.organismo, region: r.region, moneda: r.moneda, montoEstimado: r.montoEstimado,
            fechaCierre: r.fechaCierre, relevancia: r.relevancia, url: r.url,
          }));
          return reply(true, JSON.stringify({ licitaciones: out }));
        } catch (e) {
          return reply(false, `list_licitaciones: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "set_licitacion_estado") {
        const codigo = typeof params.codigo === "string" ? params.codigo : "";
        const estado = typeof params.estado === "string" ? params.estado : "";
        const relevancia = typeof params.relevancia === "string" ? params.relevancia.trim() : "";
        if (!codigo || !["util", "descartada"].includes(estado)) return reply(false, "Faltan codigo o estado (util|descartada).");
        if (estado === "util" && relevancia.length < 15) return reply(false, "Para marcar util la relevancia es obligatoria: explicá en 1-2 frases por qué nos sirve y qué podríamos ofertar.");
        try {
          const { marcarLicitacion } = await import("../services/licitaciones.js");
          const ok = await marcarLicitacion(db, codigo, estado as "util" | "descartada", relevancia || undefined);
          return ok ? reply(true, `Licitación ${codigo} → ${estado}.`) : reply(false, `No existe la licitación ${codigo}.`);
        } catch (e) {
          return reply(false, `set_licitacion_estado: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      if (tool === "get_niche_intel") {
        const niche = typeof params.niche === "string" ? params.niche.trim().toLowerCase() : "";
        // Sin niche_benchmark (12/11, Naza): es el promedio de otros clientes nuestros y los clientes no se comparan entre si.
        const scopes = ["niche", "niche_experiment", "niche_ads_format", "niche_actions"];
        const conds = [inArray(learnings.scope, scopes)];
        if (niche) conds.push(eq(learnings.scopeKey, niche));
        const rows = await db.select().from(learnings).where(and(...conds)).orderBy(learnings.scopeKey);
        if (rows.length === 0 && !niche) return reply(true, "Sin inteligencia de nichos minada todavía.");
        const lines: string[] = [];
        // Sin benchmarks igual sigue: el análisis de contenido de abajo no depende de la pauta.
        if (rows.length === 0) lines.push(`Sin benchmarks de pauta minados para "${niche}" todavía (se minan cada 24h; necesitan >=2 clientes con pauta).`);
        const label: Record<string, string> = { niche: "Formato ganador orgánico", niche_benchmark: "Benchmark", niche_experiment: "Experimento sugerido", niche_ads_format: "Formato ganador en ads", niche_actions: "Plan de acción" };
        for (const r of rows) {
          lines.push(`[${r.scopeKey}] ${label[r.scope] ?? r.scope}: ${r.pattern}`);
          // El plan de acción vive estructurado en evidence.actions — expandirlo
          // para que el agente reciba las acciones concretas, no solo el titular.
          if (r.scope === "niche_actions") {
            const acts = ((r.evidence as { actions?: Array<{ priority?: number; action?: string; kind?: string }> } | null)?.actions ?? []);
            for (const a of acts) lines.push(`  ${a.priority === 1 ? "[URGENTE]" : a.priority === 2 ? "[mejora]" : a.kind === "idea" ? "[idea]" : "[sumar]"} ${a.action}`);
          }
        }
        if (niche) {
          // Qué funciona en orgánico, comparando cuentas contra lo normal de
          // cada una. Reemplaza al "mejor contenido del nicho" por score, que
          // mezclaba anuncios (leads/CTR) con orgánico y premiaba a la cuenta
          // más grande (7/10).
          try {
            const { analisisContenido, textoParaAgente } = await import("../services/contenido-analisis.js");
            lines.push("", textoParaAgente(await analisisContenido(db, 180), { nicho: niche }));
            const { analisisCompetencia, textoCompetencia } = await import("../services/competencia-ig.js");
            const comp = textoCompetencia(await analisisCompetencia(db), niche);
            if (comp) lines.push("", comp);
          } catch (e) {
            lines.push("", `(No se pudo leer el análisis de contenido: ${e instanceof Error ? e.message : String(e)})`);
          }
          const comps = await db.select({ name: competitors.name, clientName: clients.name })
            .from(competitors).innerJoin(clients, eq(competitors.clientId, clients.id))
            .where(and(eq(clients.status, "active"), eq(clients.industry, niche))).limit(15);
          if (comps.length) {
            lines.push("", "Competidores del nicho (cargados por los clientes):");
            for (const c of comps) lines.push(`- ${c.name} (competidor de ${c.clientName})`);
          }
          // Último RADAR del rubro (informe de Carlos): referentes externos con
          // links, ideas con referencia y análisis cruzado — el "qué funciona
          // afuera" que un plan personalizado tiene que contrastar.
          const [radar] = await db.select().from(nicheReports)
            .where(eq(nicheReports.niche, niche))
            .orderBy(desc(nicheReports.week), desc(nicheReports.updatedAt)).limit(1);
          const s = radar?.sections;
          if (s) {
            lines.push("", `RADAR del rubro (semana ${radar.week}):`);
            if (s.analisisCruzado?.organico) lines.push(`Orgánico: ${s.analisisCruzado.organico}`);
            if (s.analisisCruzado?.pauta) lines.push(`Pauta: ${s.analisisCruzado.pauta}`);
            for (const ref of s.referentes ?? []) {
              lines.push(`- Referente externo: ${ref.nombre}${ref.cuenta ? ` (${ref.cuenta})` : ""}${ref.ubicacion ? `, ${ref.ubicacion}` : ""} — ${ref.queHacen ?? ""}${ref.urlEjemplo ? ` · ejemplo: ${ref.urlEjemplo}` : ref.urlPerfil ? ` · ${ref.urlPerfil}` : ""}`);
            }
            for (const idea of s.ideas ?? []) {
              lines.push(`- Idea con referencia: ${idea.titulo}${idea.detalle ? ` — ${idea.detalle}` : ""}${idea.url ? ` · ${idea.url}` : ""}`);
            }
          }
        }
        return reply(true, lines.join("\n").slice(0, 12000));
      }

      if (tool === "get_team_lessons") {
        const area = typeof params.area === "string" ? params.area.trim().toLowerCase() : "";
        const conds = [eq(learnings.scope, "team")];
        if (area) conds.push(eq(learnings.scopeKey, area));
        const rows = await db.select({ area: learnings.scopeKey, lesson: learnings.pattern, occurrences: learnings.occurrences, lastSeenAt: learnings.lastSeenAt })
          .from(learnings).where(and(...conds)).orderBy(desc(learnings.lastSeenAt)).limit(30);
        const lines = rows.map((r) => `[${r.area}] ${r.lesson} (visto ${r.occurrences}x)`);
        // 27/11 (F5): las reglas que salen de los resultados medidos, por rubro.
        const resultados = await db.select({ rubro: learnings.scopeKey, lesson: learnings.pattern }).from(learnings)
          .where(eq(learnings.scope, "resultado")).orderBy(desc(learnings.confidence)).limit(15);
        if (resultados.length) lines.push("", "LO QUE DICEN LOS RESULTADOS MEDIDOS (qué rinde y qué no, por rubro):", ...resultados.map((r) => `- ${r.lesson}`));
        // Lecciones de la evaluación semanal del PROPIO agente (agent-eval):
        // se entregan acá para cerrar el loop coleccionar → evaluar → mejorar.
        if (ctx.agentId) {
          const own = await db.select({ lesson: learnings.pattern })
            .from(learnings)
            .where(and(eq(learnings.scope, "agent"), eq(learnings.scopeKey, ctx.agentId)))
            .orderBy(desc(learnings.lastSeenAt)).limit(3);
          if (own.length > 0) {
            lines.push("", "TU EVALUACIÓN SEMANAL (aplicá estas lecciones en tu trabajo):");
            for (const o of own) lines.push(`- ${o.lesson}`);
          }
        }
        if (lines.length === 0) return reply(true, "Sin lecciones de equipo registradas todavía.");
        return reply(true, lines.join("\n"));
      }

      if (tool === "get_agent_cards") {
        const roster = await db
          .select({ id: agents.id, name: agents.name, title: agents.title, capabilities: agents.capabilities })
          .from(agents)
          .where(and(eq(agents.companyId, ctx.companyId), eq(agents.adapterType, "claude_local")));
        if (roster.length === 0) return reply(true, "No hay agentes en el roster.");
        const loads = await db
          .select({ agentId: issues.assigneeAgentId, c: sql<number>`count(*)::int` })
          .from(issues)
          .where(and(
            eq(issues.companyId, ctx.companyId),
            inArray(issues.status, ["todo", "in_progress", "in_review", "blocked"] as never),
            isNotNull(issues.assigneeAgentId),
          ))
          .groupBy(issues.assigneeAgentId);
        const loadMap = new Map(loads.map((l) => [l.agentId, l.c]));
        const lines = roster
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((a) => {
            const me = a.id === ctx.agentId ? " ← VOS" : "";
            const card = (a.capabilities ?? "").trim() || "(sin tarjeta cargada)";
            return `${a.name}${a.title ? ` — ${a.title}` : ""} · carga: ${loadMap.get(a.id) ?? 0} issues abiertos${me}\n  ${card}`;
          });
        return reply(true, lines.join("\n\n"));
      }

      if (tool === "delegate_to_agent") {
        const agentName = typeof params.agentName === "string" ? params.agentName.trim() : "";
        const title = typeof params.title === "string" ? params.title.trim().slice(0, 200) : "";
        const detail = typeof params.description === "string" ? params.description.trim() : "";
        if (!agentName || !title || !detail) return reply(false, "Faltan agentName, title o description.");
        const roster = await db
          .select({ id: agents.id, name: agents.name, status: agents.status })
          .from(agents)
          .where(and(eq(agents.companyId, ctx.companyId), eq(agents.adapterType, "claude_local")));
        const q = agentName.toLowerCase();
        const matches = roster.filter((a) => a.name.toLowerCase().includes(q) || a.name.toLowerCase().split(/[\s(]+/)[0] === q);
        if (matches.length === 0) return reply(false, `No encontré al agente "${agentName}". Roster: ${roster.map((a) => a.name).join(", ")}.`);
        if (matches.length > 1) return reply(false, `"${agentName}" es ambiguo: ${matches.map((a) => a.name).join(", ")}. Usá el nombre completo.`);
        let target = matches[0];
        // Pablo es el dueño del triage: el barrido de issue-router le saca cada 30 min
        // lo que recibe y se lo pasa al especialista. 35 de 37 delegaciones a Pablo
        // terminaron en Milo/Esteban mientras el comentario decía «Delegué a Pablo»
        // (control 12/11). Se resuelve acá, y el comentario nombra al que queda.
        const { resolveTriageOwnerId } = await import("../services/client-tasks.js");
        if (target.id === (await resolveTriageOwnerId(db, ctx.companyId))) {
          const { routeNewIssue } = await import("../services/issue-router.js");
          const ruteado = await routeNewIssue(db, ctx.companyId, `${title}\n${detail}`);
          const real = ruteado ? roster.find((a) => a.id === ruteado) : undefined;
          if (real) target = real;
        }
        // Un agente pausado no corre nada (17/11): se le pasa al especialista activo que corresponda.
        const { NO_TRABAJAN } = await import("../services/issue-router.js");
        if (NO_TRABAJAN.includes(String(target.status))) {
          const { routeNewIssue } = await import("../services/issue-router.js");
          const ruteado = await routeNewIssue(db, ctx.companyId, `${title}\n${detail}`);
          const real = ruteado ? roster.find((a) => a.id === ruteado && !NO_TRABAJAN.includes(String(a.status))) : undefined;
          if (!real) return reply(false, `${target.name} está pausado y no corre tareas. Elegí a otro especialista.`);
          target = real;
        }
        if (target.id === ctx.agentId) return reply(false, "No podés delegarte trabajo a vos mismo — resolvelo o elegí a otro especialista.");
        const [me] = ctx.agentId
          ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, ctx.agentId)).limit(1)
          : [];
        // Dedup: same open title already assigned to the target.
        const dup = await db.select({ identifier: issues.identifier }).from(issues)
          .where(and(
            eq(issues.assigneeAgentId, target.id),
            eq(issues.title, title),
            sql`${issues.status} not in ('done','cancelled')`,
          )).limit(1);
        if (dup.length > 0) return reply(false, `Ya existe una tarea abierta igual para ${target.name}: ${dup[0].identifier ?? "s/n"}. No dupliques.`);
        const clientId = typeof params.clientId === "string" && params.clientId ? params.clientId : null;
        // El 04/11, DUNOD y Hiper tenían más de 30 tareas abiertas cada uno, muchas
        // recordando lo mismo. Con la cola llena, otra tarea no destraba nada.
        // Sin cliente el tope de arriba no aplicaba: 68 de 200 delegaciones lo
        // esquivaban (control 12/11). Tope por quien delega y por quien recibe.
        const abiertasDe = async (cond: ReturnType<typeof eq>) => {
          const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(issues)
            .where(and(cond, sql`${issues.status} in ('todo','in_progress','blocked','backlog')`, sql`${issues.title} not like '[HUMANO]%'`));
          return r?.n ?? 0;
        };
        if (ctx.agentId) {
          const mias = await abiertasDe(and(eq(issues.createdByAgentId, ctx.agentId), eq(issues.originKind, "agent_delegated")) as never);
          if (mias >= TOPE_DELEGADAS_POR_AGENTE) {
            return reply(false, `No se creó: ya tenés ${mias} delegaciones abiertas. Esperá a que se resuelvan o dejalo escrito en tu tarea.`);
          }
        }
        const carga = await abiertasDe(eq(issues.assigneeAgentId, target.id) as never);
        if (carga >= TOPE_COLA_DESTINO) {
          return reply(false, `No se creó: ${target.name} ya tiene ${carga} tareas abiertas. Otra tarea no destraba nada: resolvelo con lo que tengas o dejalo escrito en tu tarea.`);
        }
        if (clientId) {
          const abiertas = await db.select({ identifier: issues.identifier, title: issues.title }).from(issues)
            .where(and(
              eq(issues.clientId, clientId),
              sql`${issues.status} in ('todo','in_progress','blocked')`,
              sql`${issues.originKind} in ('agent_delegated','agent_detected','agent_proposed')`,
              sql`${issues.title} not like '[HUMANO]%'`,
            ))
            .orderBy(desc(issues.updatedAt)).limit(TOPE_TAREAS_POR_CLIENTE);
          if (abiertas.length >= TOPE_TAREAS_POR_CLIENTE) {
            return reply(false, `No se creó: este cliente ya tiene ${abiertas.length} o más tareas abiertas de agentes. Resolvé con lo que tengas o dejalo escrito en tu tarea. Abiertas:\n` + abiertas.slice(0, 6).map((a) => `- ${a.identifier}: ${a.title.slice(0, 90)}`).join("\n"));
          }
        }
        const priority = (["low", "medium", "high", "urgent"] as const).includes(params.priority as never) ? (params.priority as string) : "medium";
        const created = await issuesSvc.create(ctx.companyId, {
          title,
          description: `${detail}\n\n_Delegado por ${me?.name ?? "otro agente"} · vía delegate_to_agent_`,
          status: "todo" as never,
          priority: priority as never,
          ...(clientId ? { clientId } : {}),
          originKind: "agent_delegated",
          createdByAgentId: ctx.agentId || null,
          assigneeAgentId: target.id,
        } as never);
        const identifier = ((created as Record<string, unknown>).identifier ?? (created as Record<string, unknown>).id ?? "") as string;
        // Leave a trace on the origin issue so the delegation is auditable.
        if (issueRef) {
          const origin = await issuesSvc.getById(issueRef);
          if (origin) {
            await issuesSvc.addComment(origin.id, `🤝 Delegué a **${target.name}**: "${title}" (${identifier}).`, { agentId: ctx.agentId, runId: ctx.runId }).catch(() => {});
          }
        }
        return reply(true, `Delegado a ${target.name}: ${identifier} — "${title}". Va a aparecer en su cola de trabajo.`);
      }

      // Plugin tool.
      if (dispatcher && dispatcher.getTool(tool)) {
        let projectId = ctx.companyId;
        if (issueRef) {
          const issue = await issuesSvc.getById(issueRef);
          const pid = issue ? (issue as Record<string, unknown>).projectId : null;
          if (typeof pid === "string" && pid) projectId = pid;
        }
        const result = await dispatcher.executeTool(tool, params, {
          agentId: ctx.agentId,
          runId: ctx.runId,
          companyId: ctx.companyId,
          projectId,
        });
        const content = typeof result === "string" ? result : JSON.stringify(result);
        return reply(true, content.slice(0, 8000));
      }

      return reply(false, `Tool "${tool}" no encontrada.`);
    } catch (err) {
      return reply(false, `Error ejecutando "${tool}": ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // POST /api/ops/agent-eval/run — manual trigger of the weekly agent evals.
  router.post("/ops/agent-eval/run", async (req, res) => {
    assertMiembro(req);
    const { runAgentEvals } = await import("../services/agent-eval.js");
    const result = await runAgentEvals(db);
    res.json(result);
  });

  // POST /api/ops/organico/destilar { clientId? } — recalcula "qué funciona en
  // el orgánico". Sin clientId corre toda la cartera. Lo dispara solo el brain
  // cada 12h; esto es para verlo al toque.
  router.post("/ops/organico/destilar", async (req, res) => {
    assertMiembro(req);
    const { destilarOrganico, destilarTodos, rendimientoOrganico } = await import("../services/organico-aprendizaje.js");
    const clientId = typeof req.body?.clientId === "string" ? req.body.clientId : null;
    if (clientId) {
      const [texto, detalle] = await Promise.all([
        destilarOrganico(db, clientId),
        rendimientoOrganico(db, clientId),
      ]);
      return res.json({
        aprendido: texto,
        conMetricas: detalle.conMetricas,
        promedio: detalle.promedio,
        porFormato: detalle.porTipo,
      });
    }
    res.json(await destilarTodos(db));
  });

  // POST /api/ops/keywords/auditar { clientId | clientSlug, dias?, derivar? }
  // Audita las keywords de Google Ads de una cuenta. Sin `derivar` solo devuelve
  // el análisis; con `derivar:true` deja la guía como tarea del equipo.
  router.post("/ops/keywords/auditar", async (req, res) => {
    assertMiembro(req);
    const { auditarKeywords, auditoriaAPasos, auditarYDerivar } = await import("../services/ads-keywords.js");
    const { clientId, clientSlug, dias, derivar } = (req.body ?? {}) as {
      clientId?: string; clientSlug?: string; dias?: number; derivar?: boolean;
    };
    let id = clientId;
    if (!id && clientSlug) {
      const { clients } = await import("@paperclipai/db");
      const [c] = await db.select({ id: clients.id }).from(clients).where(eq(clients.slug, clientSlug));
      id = c?.id;
    }
    if (!id) return res.status(400).json({ error: "falta clientId o clientSlug" });
    if (derivar) return res.json(await auditarYDerivar(db, id, dias ?? 30));
    const a = await auditarKeywords(db, id, dias ?? 30);
    if (!a) return res.status(404).json({ error: "el cliente no tiene Google Ads mapeado" });
    res.json({ ...a, guia: auditoriaAPasos(a).cuerpo });
  });

  return router;
}
