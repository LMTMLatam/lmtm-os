import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const access = vi.hoisted(() => ({
  isInstanceAdmin: vi.fn(),
  canUser: vi.fn(),
  getMembership: vi.fn(),
  getMemberById: vi.fn(),
  setMemberPermissions: vi.fn(),
  archiveMember: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  accessService: () => access,
  agentService: () => ({}),
  boardAuthService: () => ({}),
  logActivity: vi.fn(),
  notifyHireApproved: vi.fn(),
  deduplicateAgentName: (n: string) => n,
}));

import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";

const EMPRESA = "company-1";

function app(isInstanceAdmin: boolean) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.actor = {
      type: "board", source: "session", userId: "yo", isInstanceAdmin, companyIds: [EMPRESA],
      memberships: [{ companyId: EMPRESA, membershipRole: "owner", status: "active" }],
    } as never;
    next();
  });
  a.use("/api", accessRoutes({} as never, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [] }));
  a.use(errorHandler);
  return a;
}

const cambiar = (admin: boolean) => request(app(admin)).patch(`/api/companies/${EMPRESA}/members/m1/permissions`).send({ grants: [] });

describe("bajarle el rol a un Owner", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    access.canUser.mockResolvedValue(true);
    access.isInstanceAdmin.mockResolvedValue(false);
    access.getMembership.mockResolvedValue({ status: "active", membershipRole: "owner" });
    access.getMemberById.mockResolvedValue({ id: "m1", principalType: "user", principalId: "otro", membershipRole: "owner" });
    access.setMemberPermissions.mockResolvedValue(null);
  });

  it("otro Owner no puede", async () => {
    expect((await cambiar(false)).status).toBe(403);
    expect(access.setMemberPermissions).not.toHaveBeenCalled();
  });

  it("el admin de instancia sí", async () => {
    await cambiar(true);
    expect(access.setMemberPermissions).toHaveBeenCalledWith(EMPRESA, "m1", [], "yo");
  });

  it("ni el admin de instancia toca a otro admin de instancia ni saca a un Owner de la empresa", async () => {
    const r = await request(app(true)).post(`/api/companies/${EMPRESA}/members/m1/archive`).send({});
    expect(r.status).toBe(403);
    expect(access.archiveMember).not.toHaveBeenCalled();
    access.isInstanceAdmin.mockResolvedValue(true);
    expect((await cambiar(true)).status).toBe(403);
    expect(access.setMemberPermissions).not.toHaveBeenCalled();
  });
});
