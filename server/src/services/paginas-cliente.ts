// Las páginas de Meta de un cliente: las de sus mapeos y la suelta de su ficha (metadata.paginaMeta, 27/11: clientes
// sin cuenta de anuncios). Antes cada lugar leía solo los mapeos y a esos clientes los daba por «sin red conectada».
import type { Db } from "@paperclipai/db";
import { adsAccountMappings, clients } from "@paperclipai/db";
import { eq } from "drizzle-orm";

/** Puro: las páginas de los mapeos más la de la ficha, sin repetir ni vacías. */
export function unirPaginas(deMapeos: Array<string | null>, metadata: unknown): string[] {
  const suelta = (metadata as { paginaMeta?: unknown } | null)?.paginaMeta;
  return [...new Set([...deMapeos, typeof suelta === "string" ? suelta : null].filter((p): p is string => !!p))];
}

export async function paginasDelCliente(db: Db, clientId: string): Promise<string[]> {
  const [maps, fichas] = await Promise.all([
    db.select({ pageId: adsAccountMappings.pageId }).from(adsAccountMappings).where(eq(adsAccountMappings.clientId, clientId)),
    db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1),
  ]);
  return unirPaginas(maps.map((m) => m.pageId), fichas[0]?.metadata);
}
