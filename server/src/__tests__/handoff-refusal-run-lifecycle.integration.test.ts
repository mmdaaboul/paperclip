// CAR-81 follow-up: a Builder whose done report is refused for an unverifiable
// document evidence reference, and that then ends its turn without resubmitting.
// This drives the real heartbeat, executor, Runner runtime, finalizer and
// same-run recovery against Postgres. Only the provider is simulated: the fake
// session saves the document with the real write_document authority and submits
// through nativeCompletionFeedback, the server entry every native driver calls
// from paperclip_finish.
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  closeRegisteredClients,
  companies,
  companyMemberships,
  createDb,
  documentRevisions,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueDocuments,
  issueRecoveryActions,
  issueReviewCycleBudgets,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  projects,
  projectWorkspaces,
  statusDecisions,
} from "@paperclipai/db";
import type { NativeExecutionInput, NativeSession, NativeSessionBackend, PrpEvent } from "@paperclipai/paperclip-runner";
import { CONTROL_PLANE_CONFORMANCE_TERMINAL } from "../vendor/paperclip-runner/testing.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createIsolatedTestHome } from "./helpers/isolated-test-home.js";
import { enableRunFailureReporting } from "./helpers/run-failure-reporting.js";
import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { nativeCompletionFeedback } from "../services/native-runtime/native-completion-feedback.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";

// The task prompt the provider receives, from the model envelope in the turn message.
function readPrompt(message: { text?: string }) {
  try { return String((JSON.parse(message.text ?? "{}") as { task?: { prompt?: string } }).task?.prompt ?? ""); }
  catch { return String(message.text ?? ""); }
}
const CHECK = "read_document(smoke-result): verify exact key, title, body, no terminal newline, and revision against same-run write receipt";

describe("Reviewer handoff refusal through the native run lifecycle", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let home: ReturnType<typeof createIsolatedTestHome>;
  const previousHome = process.env.PAPERCLIP_HOME;
  beforeAll(async () => {
    home = createIsolatedTestHome();
    process.env.PAPERCLIP_HOME = home.home;
    const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
    if (external) db = createDb(external);
    else {
      database = await startEmbeddedPostgresTestDatabase("paperclip-handoff-refusal-");
      db = createDb(database.connectionString);
    }
    await instanceSettingsService(db).updateExperimental({ enableNativeRunner: true, enableIsolatedWorkspaces: true });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await closeRegisteredClients(process.env.PAPERCLIP_TEST_DATABASE_URL ?? database!.connectionString, { scope: "database" });
    await database?.cleanup();
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previousHome;
    home?.cleanup();
  });

  type Behavior = "stops_after_refusal" | "corrects_in_same_turn" | "stops_without_submitting";
  async function scenario(behavior: Behavior) {
    const userId = `moe-${randomUUID()}`, companyId = randomUUID(), projectId = randomUUID(), projectWorkspaceId = randomUUID(), issueId = randomUUID();
    const issuePrefix = `HR${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    const cwd = await mkdtemp(join(tmpdir(), "handoff-refusal-"));
    const now = new Date();
    await db.insert(authUsers).values({ id: userId, name: "Moe", email: `${userId}@example.test`, createdAt: now, updatedAt: now });
    await db.insert(companies).values({ id: companyId, name: "Handoff refusal", issuePrefix, status: "active", defaultResponsibleUserId: userId });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Refusal project", status: "active" });
    await db.insert(projectWorkspaces).values({ id: projectWorkspaceId, companyId, projectId, name: "Refusal workspace", cwd, isPrimary: true });
    const [builder, reviewer] = await db.insert(agents).values(["Builder", "Reviewer"].map(name => ({ companyId, name, role: "engineer", status: "active" as const,
      adapterType: "paperclip_runner", adapterConfig: { provider: "codex", lifecycleMode: "per_turn", workspaceStrategy: { type: "project_primary" } },
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } }))).returning();
    const policy = { totalReviewCycles: 5, stages: [
      { id: randomUUID(), type: "review", participants: [{ id: randomUUID(), type: "agent", agentId: reviewer.id }] },
      { id: randomUUID(), type: "approval", participants: [{ id: randomUUID(), type: "user", userId }] },
    ] };
    await db.insert(issues).values({ id: issueId, companyId, projectId, projectWorkspaceId, issueNumber: 1, identifier: `${issuePrefix}-1`,
      title: "Save the smoke result", description: "Save the smoke-result document and cite its exact revision.", status: "in_progress",
      // CAR-77 and CAR-81 are human_only: a standard, server-arbitrated contract.
      assigneeAgentId: builder.id, responsibleUserId: userId, workMode: "standard", executionPolicy: policy, reviewPolicy: "human_only",
      executionWorkspaceSettings: { mode: "shared_workspace" } });

    const turns: Array<{ agentId: string; runId: string; turnId: string; continuation: boolean; via: "open" | "recover"; prompt: string }> = [];
    const refusals: string[] = [];
    let builderRunId: string | null = null, revisionId: string | null = null, canonical: string | null = null;
    let closeAdmission: (() => void) | null = null;
    const backendFactory = (execution: NativeExecutionInput): NativeSessionBackend => {
      const runId = execution.binding.runId, agentId = execution.binding.agentId;
      const identity = { companyId, agentId, issueId, runId, sessionId: execution.session.normalizedSessionId! };
      const providerSessionId = `provider-${execution.session.normalizedSessionId}`;
      const contract = execution.completionContract.contract;
      const report = (ref: string) => ({ reportedWorkDisposition: "done", summary: "Saved the smoke result.", attentionRequests: [],
        evidence: [{ ref }], artifacts: [{ kind: "issue_document_revision", ref }],
        completionClaim: { contractRevision: contract.revision, objectiveSatisfied: true,
          criteria: contract.criteria.map(criterion => ({ criterionId: criterion.id, status: "satisfied", evidenceRefs: [ref] })), remainingWork: [] },
        verification: [{ status: "passed", commandOrCheck: CHECK, artifactRef: ref }] });
      const makeSession = (via: "open" | "recover"): NativeSession => {
        let turnId: string | null = null, accepted: ReturnType<typeof report> | null = null, turnSeq = 0;
        let started!: () => void;
        const turnStarted = new Promise<void>(resolve => { started = resolve; });
        return {
          identity: () => identity,
          async capabilities() { return { resume: true, typedEvents: true, steering: false, interruption: true, structuredResult: true }; },
          async *events() {
            await turnStarted;
            const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
            yield { schema: "paperclip.prp.event.v1", sourceEventId: `${turnId}:terminal`, sourceSeq: turnSeq, sourceInstanceId: run.runnerInstanceId!,
              sourceKind: "runner", runId, normalizedSessionId: identity.sessionId, turnId: turnId!, eventType: "turn.completed", schemaVersion: 1,
              priority: 0, emittedAt: new Date().toISOString(), payload: {} } satisfies PrpEvent;
          },
          async startTurn(input) {
            turnSeq = turns.length + 1;
            turnId = `turn-${runId}-${turnSeq}`;
            turns.push({ agentId, runId, turnId, continuation: input.continuation === true, via, prompt: readPrompt(input.message) });
            try {
              if (agentId !== builder.id) return { turnId };
              const firstBuilderTurn = builderRunId === null;
              if (firstBuilderTurn && behavior === "stops_without_submitting") builderRunId = runId;
              else if (firstBuilderTurn) {
                builderRunId = runId;
                const authority = new PaperclipRunnerToolAuthority(db as never, { companyId, agentId, issueId, runId, workspaceRoot: cwd, executionTargetKind: "local" } as never);
                const saved = await authority.execute({ tool: "write_document", callId: "call-smoke-result", arguments: { key: "smoke-result", title: "Smoke result",
                  body: "# Smoke result\n\nok\n", baseRevisionId: null, idempotencyKey: "smoke-result-v1" } }) as { document: { latestRevisionId: string }; evidenceRef: string };
                revisionId = saved.document.latestRevisionId;
                canonical = saved.evidenceRef;
                // The Builder copies the bare revision ID (CAR-81) and is refused.
                await nativeCompletionFeedback(db as never, runId, report(revisionId) as never).then(
                  () => { throw new Error("bare revision ID was accepted"); },
                  (error: Error) => { refusals.push(error.message); });
                if (behavior === "corrects_in_same_turn") {
                  await nativeCompletionFeedback(db as never, runId, report(canonical) as never);
                  accepted = report(canonical);
                  // Keep the admitted Reviewer queued so its run can be inspected.
                  closeAdmission?.();
                }
              }
              return { turnId };
            } catch (error) { console.info("FAKE_PROVIDER_ERROR", String((error as Error)?.stack ?? error)); throw error; } finally { started(); }
          },
          async result() {
            await turnStarted;
            return accepted ? { result: structuredClone(accepted) as never, terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL, turnId } : null;
          },
          async snapshot() {
            return { backendKind: "mock", sessionId: "handoff-refusal", identity, providerSessionId, activeTurnId: null,
              pendingRuntimeRequests: [], lineage: [], cursor: String(turns.length) };
          },
          async close() {},
        };
      };
      return {
        async descriptor() { return { kind: "mock", name: "handoff-refusal-backend", version: "1",
          capabilities: { resume: true, typedEvents: true, steering: false, interruption: true, structuredResult: true },
          runtimeContextCapabilities: { instructions: "native", skills: "native", mcp: "native" } }; },
        async openSession() { return makeSession("open"); },
        async recoverSession() { return { recovered: true, session: makeSession("recover") }; },
      };
    };
    const heartbeat = heartbeatService(db, { nativeSessionBackendFactory: backendFactory });
    const admission = await import("../services/heartbeat/run-admission.js");
    closeAdmission = () => admission.closeProcessRunAdmission();
    const read = async () => (await db.select().from(issues).where(eq(issues.id, issueId)))[0];
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId)).orderBy(heartbeatRuns.createdAt);
    const wakes = () => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId)).orderBy(agentWakeupRequests.requestedAt);
    const ledger = async () => ((await db.select().from(issueReviewCycleBudgets).where(eq(issueReviewCycleBudgets.issueId, issueId)))[0]?.ledger as { admissions?: unknown[] } | undefined);
    const revisions = async () => {
      const [link] = await db.select().from(issueDocuments).where(and(eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, "smoke-result")));
      return link ? db.select().from(documentRevisions).where(eq(documentRevisions.documentId, link.documentId)) : [];
    };
    const finalization = async () => builderRunId ? (await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, builderRunId)))[0] : undefined;
    const start = () => heartbeat.wakeup(builder.id, { source: "automation", triggerDetail: "system", reason: "issue_assigned",
      requestedByActorType: "user", requestedByActorId: userId, payload: { issueId }, contextSnapshot: { issueId, taskId: issueId, skipIssueComment: true } });
    return { heartbeat, admission, userId, companyId, issueId, builder, reviewer, turns, refusals, start, read, runs, wakes, ledger, revisions, finalization,
      get builderRunId() { return builderRunId; }, get revisionId() { return revisionId; }, get canonical() { return canonical; } };
  }

  it("a Builder that stops after the refusal is resumed only in its own run, then blocked for the board with no Reviewer, second Builder, rewrite or cycle", async () => {
    const s = await scenario("stops_after_refusal");
    try {
      const first = await s.start();
      expect(first).not.toBeNull();
      // Attempt 1 ends without a result; Paperclip's own 30 s same-run
      // recovery resumes it twice before giving up. Nothing is shortened.
      await vi.waitFor(async () => expect((await s.finalization())?.phase).toBe("terminal_failure"), { timeout: 150_000, interval: 1_000 });
      await s.heartbeat.drainActiveRunExecutions();
      expect(s.refusals).toHaveLength(1);
      expect(s.refusals[0]).toContain(`replace "${s.revisionId}" with "${s.canonical}"`);

      // Then every recovery sweep the server's scheduler runs.
      const sweep = async () => {
        await s.heartbeat.reconcileStrandedAssignedIssues({ companyId: s.companyId });
        await s.heartbeat.promoteDueScheduledRetries();
        await s.heartbeat.dispatchPendingNativeStatusWakeups({ companyId: s.companyId });
        await s.heartbeat.resumeQueuedRuns();
        await s.heartbeat.drainActiveRunExecutions();
      };
      await sweep(); await sweep();

      const runs = await s.runs();
      expect(runs.map(run => [run.agentId, run.status])).toEqual([[s.builder.id, "failed"]]);
      expect(runs[0].id).toBe(first!.id);
      // Three provider turns, all in the Builder's original run: the first and two same-run resumes.
      expect(s.turns.map(turn => [turn.agentId, turn.runId])).toEqual([[s.builder.id, first!.id], [s.builder.id, first!.id], [s.builder.id, first!.id]]);
      expect(s.turns.filter(turn => turn.agentId === s.reviewer.id)).toEqual([]);
      // The two resumes recover the same provider session and resend the original task wake.
      expect(s.turns.map(turn => turn.via)).toEqual(["open", "recover", "recover"]);
      expect(s.turns.slice(1).every(turn => turn.prompt.includes("reason: issue_assigned"))).toBe(true)
      console.info("TURNS", JSON.stringify(s.turns.map(turn => ({ via: turn.via, continuation: turn.continuation, prompt: turn.prompt.slice(0, 400) }))));
      const wakes = await s.wakes();
      // Only the original assignment wake; same-run recovery writes no wake rows.
      expect(wakes.map(wake => [wake.agentId, wake.reason, wake.runId])).toEqual([[s.builder.id, "issue_assigned", first!.id]]);
      expect(wakes.filter(wake => wake.agentId === s.reviewer.id)).toEqual([]);

      expect(await s.finalization()).toMatchObject({ phase: "terminal_failure", failureCode: "native_session_retry_exhausted", resultId: null });
      expect(await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, first!.id))).toEqual([]);
      expect((await s.ledger())?.admissions ?? []).toHaveLength(0);
      expect((await s.revisions()).map(row => row.id)).toEqual([s.revisionId]);
      const issue = await s.read();
      expect(issue).toMatchObject({ status: "blocked", assigneeAgentId: s.builder.id, executionRunId: null, executionState: null });
      expect(issue.assigneeUserId).toBeNull();
      const decisions = await db.select().from(statusDecisions).where(eq(statusDecisions.issueId, s.issueId));
      expect(decisions.filter(decision => decision.toStatus === "in_review")).toEqual([]);
      const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, s.issueId));
      // The record printed for the release report.
      console.info("BLOCKER", JSON.stringify({ unblock: issue.unblockDescriptor, actions: actions.map(action => ({ kind: action.kind, status: action.status,
        cause: action.cause, ownerType: action.ownerType, nextAction: action.nextAction, wakePolicy: action.wakePolicy })) }));
      const active = actions.filter(action => action.status === "active");
      expect(active).toEqual([expect.objectContaining({ ownerType: "board", cause: "native_session_retry_exhausted",
        evidence: expect.objectContaining({ runId: first!.id, handoffEvidenceRefused: true }) })]);
      // A clear blocker: why the run stopped, the exact fix, and what was not spent.
      const action = active[0].nextAction!;
      expect(action).toContain("refused before Reviewer handoff because its evidence reference could not be verified");
      expect(action).toContain(`Corrections: replace "${s.revisionId}" with "${s.canonical}".`);
      expect(action).toContain("The saved document is unchanged; no Reviewer was started and no review cycle was used.");
      expect(action).toContain("evidence[].ref, completionClaim.criteria[].evidenceRefs and verification[].artifactRef");
      expect(action).not.toContain("provider configuration");
      expect((await s.finalization())?.failureDetail).toMatchObject({ nextAction: action });
      // The refusal is recorded once, as an audit event on the Builder's own run.
      const refusalEvents = await db.select().from(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, first!.id), eq(heartbeatRunEvents.eventType, "native.handoff_evidence_refused")));
      expect(refusalEvents).toHaveLength(1);
    } finally {
      await s.heartbeat.drainActiveRunExecutions();
    }
  }, 240_000);

  it("control: a run that exhausts recovery with no refused report keeps the existing provider recovery action", async () => {
    const s = await scenario("stops_without_submitting");
    try {
      const first = await s.start();
      expect(first).not.toBeNull();
      await vi.waitFor(async () => expect((await s.finalization())?.phase).toBe("terminal_failure"), { timeout: 150_000, interval: 1_000 });
      await s.heartbeat.drainActiveRunExecutions();
      expect(s.refusals).toEqual([]);
      const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, s.issueId));
      const active = actions.filter(action => action.status === "active");
      expect(active).toHaveLength(1);
      expect(active[0].nextAction).toBe("Inspect the provider trace and explicitly choose a replacement run or provider configuration; automatic provider work is stopped.");
      expect(active[0].evidence).not.toHaveProperty("handoffEvidenceRefused");
      expect((await s.runs()).map(run => [run.agentId, run.status])).toEqual([[s.builder.id, "failed"]]);
    } finally {
      await s.heartbeat.drainActiveRunExecutions();
    }
  }, 240_000);

  it("a Builder that corrects the reference in the same run hands the exact saved revision to one Reviewer, whose approval waits for Moe", async () => {
    const s = await scenario("corrects_in_same_turn");
    try {
      const first = await s.start();
      expect(first).not.toBeNull();
      await vi.waitFor(async () => expect((await s.read()).status).toBe("in_review"), { timeout: 60_000, interval: 500 });
      await s.heartbeat.drainActiveRunExecutions();
      await s.heartbeat.dispatchPendingNativeStatusWakeups({ companyId: s.companyId });
      await s.heartbeat.dispatchPendingNativeStatusWakeups({ companyId: s.companyId });
      expect(s.refusals).toHaveLength(1);
      const runs = await s.runs();
      expect(runs.map(run => [run.agentId, run.status])).toEqual([[s.builder.id, "succeeded"], [s.reviewer.id, "queued"]]);
      expect(s.turns.filter(turn => turn.agentId === s.builder.id)).toHaveLength(1);
      expect((await s.wakes()).filter(wake => wake.agentId === s.builder.id).map(wake => wake.reason)).toEqual(["issue_assigned"]);
      const ledger = await s.ledger();
      expect(ledger?.admissions).toHaveLength(1);
      const [result] = await db.select().from(nativeRunResults).where(eq(nativeRunResults.runId, first!.id));
      expect((result.resultJson as { result: unknown }).result).toMatchObject({ evidence: [{ ref: s.canonical }], verification: [{ artifactRef: s.canonical }] });
      expect((await s.revisions()).map(row => row.id)).toEqual([s.revisionId]);

      // The Reviewer approves the exact revision; the task then waits for Moe.
      const reviewerRun = runs[1];
      await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date(), runtimeMode: "native", nativeIssueId: s.issueId }).where(eq(heartbeatRuns.id, reviewerRun.id));
      await db.update(issues).set({ executionRunId: reviewerRun.id }).where(eq(issues.id, s.issueId));
      const { getNativeStageReviewAssignment } = await import("../services/native-runtime/native-stage-review.js");
      const { decideNativeStageReview } = await import("../services/native-runtime/native-stage-review-decision.js");
      const input = { companyId: s.companyId, issueId: s.issueId, agentId: s.reviewer.id, runId: reviewerRun.id, contextSnapshot: reviewerRun.contextSnapshot as Record<string, unknown> };
      const assignment = (await getNativeStageReviewAssignment(db, input))!;
      expect(JSON.stringify(assignment)).toContain(s.revisionId!);
      await decideNativeStageReview(db, { ...input, request: { id: randomUUID(), stageId: assignment.stage.id, admissionId: assignment.admission.id,
        sourceDecisionId: assignment.sourceDecision.id, expectedStatusVersion: assignment.issue.statusVersion, outcome: "approved", body: "Exact revision verified." } });
      expect(await s.read()).toMatchObject({ status: "in_review", assigneeAgentId: null, assigneeUserId: s.userId, executionState: { currentStageType: "approval" } });
      await s.heartbeat.dispatchPendingNativeStatusWakeups({ companyId: s.companyId });
      expect((await s.runs()).map(run => run.agentId)).toEqual([s.builder.id, s.reviewer.id]);
    } finally {
      s.admission.resetProcessRunAdmissionForTests();
      await s.heartbeat.drainActiveRunExecutions();
    }
  }, 120_000);
});

enableRunFailureReporting();
