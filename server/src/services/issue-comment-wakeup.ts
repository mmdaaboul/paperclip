export function shouldWakeAssigneeForIssueComment(input: {
  selfComment: boolean;
  resumeRequested: boolean;
  commentCreatedByRunId?: string | null;
  issueAtCommentStart: {
    checkoutRunId?: string | null;
    executionRunId?: string | null;
  };
  reopened: boolean;
  currentStatus: string | null | undefined;
  /** Status of the issue when a standalone comment was saved (not part of a status change). */
  statusWhenCommentSaved?: string | null;
}) {
  // Backlog is parked work: a comment or resume note on it stays visible but
  // must not schedule or start the assignee. Only the release (Backlog -> To Do)
  // starts the work, through its own status-change wake. A standalone comment
  // saved while the issue was parked stays inert even if the release commits
  // before this decision, so it cannot become a second dispatch after release.
  if (input.currentStatus === "backlog" || input.statusWhenCommentSaved === "backlog") return false;
  const sourceRunId = input.commentCreatedByRunId;
  const commentIsFromCurrentIssueRun = Boolean(
    sourceRunId &&
    (sourceRunId === input.issueAtCommentStart.checkoutRunId ||
      sourceRunId === input.issueAtCommentStart.executionRunId),
  );
  if (
    input.selfComment &&
    (!input.resumeRequested || commentIsFromCurrentIssueRun)
  ) {
    return false;
  }
  return (
    input.reopened ||
    (input.currentStatus !== "done" && input.currentStatus !== "cancelled")
  );
}
