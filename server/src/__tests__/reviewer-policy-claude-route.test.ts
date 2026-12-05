import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, authUsers, companies, companyMemberships, projects, principalPermissionGrants, agentReviewerPolicies, type Db } from "@paperclipai/db";
import { reviewerNativeTestDatabase } from "./helpers/reviewer-native-database.js";

// Only the live GitHub repository lookup is replaced. Authorization, the
// supported-agent qualification, the policy service and the database are real.
const resolveScope = vi.hoisted(() => vi.fn());
vi.mock("../services/reviewer-repository-scope.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../services/reviewer-repository-scope.js")>()),
  resolveReviewerRepositoryScope: resolveScope,
}));
const { agentRoutes } = await import("../routes/agents.js");
const { errorHandler } = await import("../middleware/error-handler.js");

describe("supported Reviewer policy route for an ACPX Claude agent, real PostgreSQL", () => {
  let connection: Awaited<ReturnType<typeof reviewerNativeTestDatabase>>, db: Db, home: string;
  const originalHome = process.env.PAPERCLIP_HOME;
  beforeAll(async () => {
    connection = await reviewerNativeTestDatabase(); db = connection.db;
    home = await realpath(await mkdtemp(join(tmpdir(), "car91-claude-policy-")));
    process.env.PAPERCLIP_HOME = join(home, "instance");
  });
  afterEach(() => { vi.restoreAllMocks(); resolveScope.mockReset(); });
  afterAll(async () => {
    await connection?.end();
    if (originalHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  async function fixture(adapterConfig: Record<string, unknown>) {
    const companyId = randomUUID(), userId = randomUUID(), agentId = randomUUID(), projectId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Claude policy", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", membershipRole: "member", status: "active" });
    await db.insert(principalPermissionGrants).values(["agents:read", "agents:configure"].map(permissionKey => ({ companyId, principalId: userId, principalType: "user", permissionKey })));
    await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", adapterType: "paperclip_runner", adapterConfig });
    await db.insert(projects).values({ id: projectId, companyId, name: "Customer App" });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "board", source: "session", userId, companyIds: [companyId] }; next(); });
    app.use("/api", agentRoutes(db)); app.use(errorHandler);
    const scope = { projectId, repository: "fixture/customer-app", repositoryId: "1432872853" };
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No external provider request is permitted in this route test"));
    return { app, agentId, projectId, scope, path: `/api/agents/${agentId}/reviewer-policy` };
  }
  const policies = (agentId: string) => db.select().from(agentReviewerPolicies).where(eq(agentReviewerPolicies.agentId, agentId));
  const audits = (agentId: string) => db.select().from(activityLog).where(and(eq(activityLog.entityId, agentId), eq(activityLog.action, "agent.reviewer_policy_updated")));

  it.each([
    ["ACPX Claude, default home", { provider: "acpx", acpxAgent: "claude" }],
    ["Codex, isolated home", { provider: "codex", homeMode: "isolated" }],
  ])("grants the Reviewer role through the supported route: %s", async (_label, adapterConfig) => {
    const f = await fixture(adapterConfig);
    resolveScope.mockImplementation(async () => f.scope);
    expect((await request(f.app).get(f.path).expect(200)).body).toMatchObject({ revision: 0, enabled: false, supported: true, reason: null, activeRunCount: 0 });
    const response = await request(f.app).put(f.path).send({ expectedRevision: 0, enabled: true, scopes: [f.scope] });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(resolveScope).toHaveBeenCalledWith(db, expect.objectContaining({ agentId: f.agentId, selection: { projectId: f.projectId, repository: f.scope.repository } }));
    const [row] = await policies(f.agentId);
    expect(row).toMatchObject({ revision: 1, enabled: true, scopes: [f.scope] });
    expect(await audits(f.agentId)).toHaveLength(1);
  });

  it("still refuses a Claude agent with a preconfigured home, without a GitHub lookup or a policy write", async () => {
    const f = await fixture({ provider: "acpx", acpxAgent: "claude", homeMode: "preconfigured" });
    resolveScope.mockImplementation(async () => f.scope);
    expect((await request(f.app).get(f.path).expect(200)).body).toMatchObject({ supported: false });
    await request(f.app).put(f.path).send({ expectedRevision: 0, enabled: true, scopes: [f.scope] }).expect(422);
    expect(resolveScope).not.toHaveBeenCalled();
    expect(await policies(f.agentId)).toEqual([]);
    expect(await audits(f.agentId)).toEqual([]);
  });

  it("refuses a repository whose verified identity differs from the selection", async () => {
    const f = await fixture({ provider: "acpx", acpxAgent: "claude" });
    resolveScope.mockImplementation(async () => ({ ...f.scope, repositoryId: "1" }));
    await request(f.app).put(f.path).send({ expectedRevision: 0, enabled: true, scopes: [f.scope] }).expect(409);
    expect(await policies(f.agentId)).toEqual([]);
  });
});
