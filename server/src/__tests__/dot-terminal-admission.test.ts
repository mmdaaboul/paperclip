import { applyPendingMigrations } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { accessService } from "../services/access.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, dotAgentBindings, dotMailboxItems,
  dotRunnerAssignments, dotRunnerOperations, externalAgentHolds, heartbeatRuns, issues, mcpEventSubscriptions, mcpOauthGrants } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createPublicMcpOAuth } from "../services/public-mcp/oauth.js";
import { createPublicMcpEvents } from "../services/public-mcp/events.js";
import type { EventFetch } from "../services/public-mcp/event-webhooks.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { dotRunnerBroker } from "../services/dot-runner-broker.js";
import { heartbeatService } from "../services/heartbeat.js";
import { registerLocalRuntimeApiServer } from "../runtime-api.js";
import { createServer, type Server } from "node:http";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_DOT_RUNNER_TEST_DATABASE_URL");

// Reproduces the CAR-71/CAR-74 state: a Dot run ended in terminal_failure while
// its assignment stayed accepted past expiry, and a later intake queued behind it.
describe("Dot admission after a terminal run left its assignment accepted", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let root: string;
  let apiServer: Server;
  beforeAll(async () => {
    apiServer = createServer((_req, res) => { res.statusCode = 503; res.end(); });
    await new Promise<void>(resolve => apiServer.listen(0, "127.0.0.1", resolve));
    registerLocalRuntimeApiServer(apiServer);
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else temporary = await startEmbeddedPostgresTestDatabase("paperclip-dot-terminal-admission-");
    db = createDb(externalUrl ?? temporary.connectionString);
    root = await mkdtemp(join(tmpdir(), "paperclip-dot-terminal-admission-"));
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    vi.stubEnv("PAPERCLIP_RUNNER_STATE_DIR", join(root, "runner-state"));
    vi.stubEnv("PAPERCLIP_RUNNER_BINARY", join(root, "no-runner-binary"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
    await instanceSettingsService(db).updateExperimental({ enablePublicMcp: true, enableOpenAiDot: true, enableNativeRunner: false });
  }, 360000);
  afterAll(async () => {
    try {
      await new Promise(resolve => apiServer?.close(resolve));
      await db?.$client.end({ timeout: 1 });
      await temporary?.cleanup();
    } finally {
      try { if (root) await rm(root, { recursive: true, force: true }); } finally { vi.unstubAllEnvs(); }
    }
  });

  async function pairedDot() {
    const userId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name: "Dot operator", email: userId + "@example.test", createdAt: new Date(), updatedAt: new Date() });
    const [company] = await db.insert(companies).values({ name: "Dot admission test", issuePrefix: "DA" + randomBytes(3).toString("hex"), defaultResponsibleUserId: userId }).returning();
    await db.insert(companyMemberships).values({ companyId: company!.id, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
    await accessService(db).setPrincipalPermission(company!.id, "user", userId, "agents:create", true, userId);
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: "Dot", adapterType: "paperclip_runner", status: "active",
      adapterConfig: { provider: "openai_dot", allowUnmeteredProvider: true }, runtimeConfig: { heartbeat: { maxConcurrentRuns: 20, wakeOnDemand: true } } }).returning();
    const config = { origin: "https://paperclip.example", resource: "https://paperclip.example/mcp/runner" };
    const oauth = createPublicMcpOAuth(db, config);
    const client = await oauth.register({ client_name: "Dedicated Dot", redirect_uris: ["https://chatgpt.com/connector_platform/oauth/callback"] }, randomUUID());
    const verifier = randomBytes(32).toString("base64url");
    const input = { client_id: client.client_id, redirect_uri: "https://chatgpt.com/connector_platform/oauth/callback", response_type: "code", resource: config.resource,
      scope: "paperclip:agent offline_access", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
    const requestId = (await oauth.authorize(input)).split("/").at(-1)!;
    const consent = await oauth.consent(requestId, { type: "board", source: "session", userId }, { decision: "approve", companyId: company!.id, allowWrites: false });
    const tokens = await oauth.token({ grant_type: "authorization_code", client_id: client.client_id, redirect_uri: input.redirect_uri,
      resource: config.resource, code: new URL(consent.redirectUrl).searchParams.get("code"), code_verifier: verifier });
    const broker = dotRunnerBroker(db);
    const pairing = await broker.createPairing({ companyId: company!.id, agentId: agent!.id, operatorId: userId });
    await broker.pair(await oauth.authenticate(tokens.access_token), pairing.pairingCode);
    const principal = await oauth.authenticate(tokens.access_token);
    const secret = "whsec_" + randomBytes(32).toString("base64");
    const fetcher: EventFetch = async (_url, init) => {
      const body = JSON.parse(String(init.body));
      return body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response(null, { status: 204 });
    };
    const events = createPublicMcpEvents(db, oauth, async () => { throw new Error("personal API dispatch forbidden"); }, { enableDotRunner: true, fetch: fetcher });
    await events.subscribe(principal, { name: "paperclip.dot.mailbox_updated", arguments: { companyId: company!.id, bindingId: pairing.bindingId },
      delivery: { mode: "webhook", url: "https://example.com/dot-hook", secret } });
    await events.tick();
    const challenge = (await broker.mailbox(principal)).items.find(i => i.kind === "readiness_challenge")!;
    await broker.confirmChallenge(principal, String(challenge.references.challenge));
    const snapshot = await broker.snapshot(company!.id, agent!.id, pairing.bindingId);
    await db.update(agents).set({ adapterConfig: { provider: "openai_dot", dotBindingId: pairing.bindingId, allowUnmeteredProvider: true, lifecycleMode: "per_turn" } }).where(eq(agents.id, agent!.id));
    return { company: company!, agent: agent!, userId, broker, principal, events, snapshot };
  }
  type Paired = Awaited<ReturnType<typeof pairedDot>>;

  /** CAR-71 shape: accepted, expired, never settled; its run ended as given. */
  async function staleAcceptedAssignment(f: Paired, runStatus: typeof heartbeatRuns.$inferSelect["status"]) {
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "Earlier Dot task", status: "blocked", assigneeAgentId: f.agent.id, responsibleUserId: f.userId }).returning();
    const finished = ["succeeded", "failed", "cancelled", "timed_out"].includes(runStatus);
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, nativeIssueId: task!.id, runtimeMode: "native",
      status: runStatus, nativePhase: runStatus === "failed" ? "terminal_failure" : null, errorCode: runStatus === "failed" ? "native_session_interrupted" : null,
      invocationSource: "assignment", triggerDetail: "system", startedAt: new Date(Date.now() - 4 * 60 * 60_000),
      finishedAt: finished ? new Date(Date.now() - 3 * 60 * 60_000) : null }).returning();
    const [assignment] = await db.insert(dotRunnerAssignments).values({ companyId: f.company.id, bindingId: f.snapshot.bindingId,
      bindingGeneration: f.snapshot.bindingGeneration, runId: run!.id, agentId: f.agent.id, normalizedSessionId: randomUUID(),
      turnId: randomUUID(), controllerGeneration: 1, catalogDigest: "test", status: "accepted", projection: {},
      acceptBy: new Date(Date.now() - 4 * 60 * 60_000), expiresAt: new Date(Date.now() - 60 * 60_000),
      lastActivityAt: new Date(Date.now() - 3 * 60 * 60_000) }).returning();
    return { task: task!, run: run!, assignment: assignment! };
  }

  async function queuedIntake(f: Paired) {
    const [task] = await db.insert(issues).values({ companyId: f.company.id, title: "New Dot intake", status: "todo", assigneeAgentId: f.agent.id, responsibleUserId: f.userId }).returning();
    const requestId = randomUUID();
    const receipt = await f.broker.requestWork(f.principal, task!.id, requestId);
    expect(receipt).toMatchObject({ status: "requested" });
    return { task: task!, requestId, runId: receipt.runId as string };
  }

  const runStatus = async (id: string) => (await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]?.status;
  async function waitForStatusChange(id: string, from: string, ms = 5000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const status = await runStatus(id);
      if (status !== from) return status;
      await new Promise(r => setTimeout(r, 50));
    }
    return runStatus(id);
  }
  const fenceRecords = async (f: Paired, assignmentId: string) => ({
    revocations: await db.select().from(dotMailboxItems).where(and(eq(dotMailboxItems.assignmentId, assignmentId), eq(dotMailboxItems.kind, "authority_revoked"))),
    audits: (await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.company.id), eq(activityLog.action, "dot.assignment_fenced"))))
      .filter(row => (row.details as Record<string, unknown> | null)?.assignmentId === assignmentId),
  });
  const assignmentStatus = async (id: string) => (await db.select({ status: dotRunnerAssignments.status }).from(dotRunnerAssignments).where(eq(dotRunnerAssignments.id, id)))[0]?.status;

  it("retires only the failed run's accepted assignment and admits one queued intake", async () => {
    const f = await pairedDot();
    const other = await pairedDot();
    try {
      const stale = await staleAcceptedAssignment(f, "failed");
      const unrelated = await staleAcceptedAssignment(other, "failed");
      // CAR-71 left its last tool operation admitted with no outcome.
      const [admittedOp] = await db.insert(dotRunnerOperations).values({ companyId: f.company.id, assignmentId: stale.assignment.id,
        requestId: randomUUID(), digest: "sha256:test", command: { action: "tool" }, status: "admitted" }).returning();
      const [bindingBefore] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, f.snapshot.bindingId));
      const [runBefore] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, stale.run.id));

      const intake = await queuedIntake(f);
      const status = await waitForStatusChange(intake.runId, "queued");
      expect(status).not.toBe("queued");
      await heartbeatService(db).resumeQueuedRuns();
      // Admission passed the claim and runtime selection, including the Dot
      // readiness snapshot; this harness has no Runner binary, so it stops there.
      let intakeRun: typeof heartbeatRuns.$inferSelect | undefined;
      for (const until = Date.now() + 15000; Date.now() < until; await new Promise(r => setTimeout(r, 100))) {
        [intakeRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, intake.runId));
        if (intakeRun?.finishedAt) break;
      }
      expect(intakeRun).toMatchObject({ runtimeMode: "native" });
      expect(intakeRun!.startedAt).not.toBeNull();
      expect(intakeRun!.error).toContain("paperclip_runner_binary_missing");
      await expect(f.broker.snapshot(f.company.id, f.agent.id, f.snapshot.bindingId)).resolves.toMatchObject({ bindingId: f.snapshot.bindingId, bindingGeneration: f.snapshot.bindingGeneration });

      expect(await assignmentStatus(stale.assignment.id)).toBe("fenced");
      const records = await fenceRecords(f, stale.assignment.id);
      expect(records.revocations).toHaveLength(1);
      expect(records.revocations[0]!.references).toEqual({ assignmentId: stale.assignment.id, runId: stale.run.id, externalStopConfirmed: false });
      expect(records.audits).toHaveLength(1);
      expect(records.audits[0]!.details).toMatchObject({ assignmentId: stale.assignment.id, runId: stale.run.id, reason: "run_terminal", externalStopConfirmed: false });

      // The earlier run keeps its history; nothing else for this agent was fenced or duplicated.
      const [runAfter] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, stale.run.id));
      expect({ status: runAfter!.status, phase: runAfter!.nativePhase, finishedAt: runAfter!.finishedAt, errorCode: runAfter!.errorCode })
        .toEqual({ status: runBefore!.status, phase: runBefore!.nativePhase, finishedAt: runBefore!.finishedAt, errorCode: runBefore!.errorCode });
      const wakes = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, f.agent.id),
        eq(agentWakeupRequests.idempotencyKey, `dot-work:${f.snapshot.bindingId}:${f.snapshot.bindingGeneration}:${intake.requestId}`)));
      expect(wakes).toHaveLength(1);
      const intakeRuns = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agent.id))).filter(r => r.id !== stale.run.id);
      expect(intakeRuns.map(r => r.id)).toEqual([intake.runId]);
      expect(await f.broker.requestWork(f.principal, intake.task.id, intake.requestId)).toMatchObject({ runId: intake.runId });

      // The unfinished operation keeps its history; fencing does not invent an outcome.
      const [opAfter] = await db.select().from(dotRunnerOperations).where(eq(dotRunnerOperations.id, admittedOp!.id));
      expect({ status: opAfter!.status, outcome: opAfter!.outcome, updatedAt: opAfter!.updatedAt })
        .toEqual({ status: "admitted", outcome: null, updatedAt: admittedOp!.updatedAt });

      // The pairing is untouched.
      const [bindingAfter] = await db.select().from(dotAgentBindings).where(eq(dotAgentBindings.id, f.snapshot.bindingId));
      expect({ status: bindingAfter!.status, generation: bindingAfter!.generation, grantId: bindingAfter!.grantId, revokedAt: bindingAfter!.revokedAt })
        .toEqual({ status: bindingBefore!.status, generation: bindingBefore!.generation, grantId: bindingBefore!.grantId, revokedAt: null });
      const [grant] = await db.select().from(mcpOauthGrants).where(eq(mcpOauthGrants.id, bindingAfter!.grantId!));
      expect(grant!.revokedAt).toBeNull();
      expect(await db.select().from(mcpEventSubscriptions).where(eq(mcpEventSubscriptions.bindingId, f.snapshot.bindingId))).not.toHaveLength(0);

      // Another agent's stale assignment is not touched by this agent's admission.
      expect(await assignmentStatus(unrelated.assignment.id)).toBe("accepted");
      expect((await fenceRecords(other, unrelated.assignment.id)).revocations).toHaveLength(0);

      // Later dispatch passes do not emit the fence again.
      await heartbeatService(db).resumeQueuedRuns();
      const again = await fenceRecords(f, stale.assignment.id);
      expect(again.revocations).toHaveLength(1);
      expect(again.audits).toHaveLength(1);
    } finally {
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.status, "queued"));
      await f.events.stop(); await other.events.stop();
    }
  }, 60000);

  it.each(["running", "interrupted", "scheduled_retry"] as const)("keeps an expired assignment of a %s run blocking new work", async status => {
    const f = await pairedDot();
    try {
      const live = await staleAcceptedAssignment(f, status);
      const intake = await queuedIntake(f);
      await heartbeatService(db).resumeQueuedRuns();
      expect(await waitForStatusChange(intake.runId, "queued", 750)).toBe("queued");
      expect(await assignmentStatus(live.assignment.id)).toBe("accepted");
      const records = await fenceRecords(f, live.assignment.id);
      expect(records.revocations).toHaveLength(0);
      expect(records.audits).toHaveLength(0);
    } finally {
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.agentId, f.agent.id));
      await f.events.stop();
    }
  }, 60000);

  it("keeps an unreleased external hold blocking new work after the terminal assignment is retired", async () => {
    const f = await pairedDot();
    try {
      const stale = await staleAcceptedAssignment(f, "failed");
      await db.insert(externalAgentHolds).values({ companyId: f.company.id, agentId: f.agent.id, provider: "openai_dot", assignmentId: stale.assignment.id,
        bindingId: f.snapshot.bindingId, bindingGeneration: f.snapshot.bindingGeneration, runId: stale.run.id, workerUnknown: true });
      const intake = await queuedIntake(f);
      await heartbeatService(db).resumeQueuedRuns();
      expect(await waitForStatusChange(intake.runId, "queued", 750)).toBe("queued");
      expect(await assignmentStatus(stale.assignment.id)).toBe("fenced");
      expect((await fenceRecords(f, stale.assignment.id)).revocations).toHaveLength(1);
    } finally {
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.agentId, f.agent.id));
      await f.events.stop();
    }
  }, 60000);
});
