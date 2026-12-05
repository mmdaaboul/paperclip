import { and, eq, sql } from "drizzle-orm";
import { heartbeatRuns, issueReviewCycleBudgets, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { issueReviewCycleBudgetSchema } from "@paperclipai/shared";

/**
 * True when the run is the review participant's committed native result for the
 * current review stage and the latest review admission, and that result reports
 * the review as blocked without a decision (CAR-91). Waking the reviewer again
 * for the same review gives it no new input, so callers escalate to the board.
 * Pass a transaction handle to read inside an issue lock.
 */
export async function isCommittedBlockedReviewForCurrentStage(
  db: Db,
  input: { companyId: string; issueId: string; runId: string; stageId: string | null | undefined },
): Promise<boolean> {
  if (!input.stageId) return false;
  const [run] = await db
    .select({
      finalizationPhase: sql<string | null>`${heartbeatRuns.resultJson}->>'finalizationPhase'`,
      finalizationReasonCode: sql<string | null>`${heartbeatRuns.resultJson}->>'finalizationReasonCode'`,
      disposition: sql<string | null>`${heartbeatRuns.resultJson}->'nativeResult'->>'reportedWorkDisposition'`,
      stageId: sql<string | null>`${heartbeatRuns.contextSnapshot}->'executionStage'->>'stageId'`,
      wakeRole: sql<string | null>`${heartbeatRuns.contextSnapshot}->'executionStage'->>'wakeRole'`,
      admissionId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'nativeStageAdmissionId'`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.id, input.runId),
      eq(heartbeatRuns.nativeIssueId, input.issueId),
      eq(heartbeatRuns.status, "succeeded"),
    ));
  if (
    !run ||
    run.finalizationPhase !== "committed" ||
    run.finalizationReasonCode !== "native_review_unresolved" ||
    run.disposition !== "blocked" ||
    run.stageId !== input.stageId ||
    run.wakeRole !== "reviewer" ||
    !run.admissionId
  ) return false;
  const [budget] = await db
    .select({ ledger: issueReviewCycleBudgets.ledger })
    .from(issueReviewCycleBudgets)
    .where(and(
      eq(issueReviewCycleBudgets.companyId, input.companyId),
      eq(issueReviewCycleBudgets.issueId, input.issueId),
    ));
  const ledger = budget ? issueReviewCycleBudgetSchema.safeParse(budget.ledger) : null;
  const admission = ledger?.success ? ledger.data.admissions.at(-1) : undefined;
  if (!admission || run.admissionId !== admission.id) return false;
  const [finalization] = await db
    .select({ phase: nativeRunFinalizations.phase })
    .from(nativeRunFinalizations)
    .where(and(
      eq(nativeRunFinalizations.companyId, input.companyId),
      eq(nativeRunFinalizations.issueId, input.issueId),
      eq(nativeRunFinalizations.runId, input.runId),
    ));
  return finalization?.phase === "committed";
}
