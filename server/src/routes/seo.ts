// LMTM-OS: la sección «SEO y Google Ads» del panel (plan 27/11). Ver services/seo-registro.ts.

import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { assertMiembro } from "./authz.js";
import { clientesConRegistro, listar } from "../services/seo-registro.js";

export function seoRoutes(db: Db): Router {
  const router = Router();
  router.use("/seo", (req, _res, next) => { assertMiembro(req); next(); });

  // GET /api/seo/registro?clientId=&area=&estado=&tipo=&dias= — la bitácora, la más nueva primero.
  router.get("/seo/registro", async (req, res) => {
    const q = (k: string) => (typeof req.query[k] === "string" ? (req.query[k] as string) : undefined);
    const dias = Number(q("dias"));
    const [filas, clientes] = await Promise.all([
      listar(db, { clientId: q("clientId"), area: q("area"), estado: q("estado"), tipo: q("tipo"), dias: Number.isFinite(dias) && dias > 0 ? dias : undefined }),
      clientesConRegistro(db),
    ]);
    res.json({ filas, clientes });
  });

  return router;
}
