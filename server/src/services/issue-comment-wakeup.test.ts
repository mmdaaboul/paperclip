import { describe, expect, it } from "vitest";
import { shouldWakeAssigneeForIssueComment } from "./issue-comment-wakeup.js";

describe("shouldWakeAssigneeForIssueComment", () => {
  it("suppresses explicit resume from the run that currently owns the issue", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: true,
        commentCreatedByRunId: "run-current",
        issueAtCommentStart: {
          checkoutRunId: "run-current",
          executionRunId: "run-current",
        },
        reopened: false,
        currentStatus: "in_progress",
      }),
    ).toBe(false);
  });

  it("preserves explicit resume from a completed prior run", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: true,
        commentCreatedByRunId: "run-prior",
        issueAtCommentStart: {
          checkoutRunId: "run-current",
          executionRunId: "run-current",
        },
        reopened: false,
        currentStatus: "in_progress",
      }),
    ).toBe(true);
  });

  it("keeps ordinary self-comments inert", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: false,
        commentCreatedByRunId: "run-prior",
        issueAtCommentStart: {},
        reopened: false,
        currentStatus: "in_progress",
      }),
    ).toBe(false);
  });

  it("never wakes the assignee of a parked Backlog issue, including explicit resume", () => {
    const base = { issueAtCommentStart: {}, reopened: false, currentStatus: "backlog" };
    expect(shouldWakeAssigneeForIssueComment({ ...base, selfComment: false, resumeRequested: false })).toBe(false);
    expect(shouldWakeAssigneeForIssueComment({ ...base, selfComment: false, resumeRequested: true })).toBe(false);
    expect(shouldWakeAssigneeForIssueComment({
      ...base, selfComment: true, resumeRequested: true, commentCreatedByRunId: "run-prior",
    })).toBe(false);
  });

  it("keeps a comment saved in Backlog inert when the release commits before the wake decision", () => {
    expect(shouldWakeAssigneeForIssueComment({
      selfComment: false, resumeRequested: false, issueAtCommentStart: {}, reopened: false, currentStatus: "todo", statusWhenCommentSaved: "backlog",
    })).toBe(false);
  });

  it("still wakes the assignee of an active issue for another actor's comment", () => {
    for (const currentStatus of ["todo", "in_progress", "blocked", "in_review"]) {
      expect(shouldWakeAssigneeForIssueComment({
        selfComment: false, resumeRequested: false, issueAtCommentStart: {}, reopened: false, currentStatus,
      })).toBe(true);
    }
  });

  it("does not wake a closed issue unless the comment reopened it", () => {
    const base = {
      selfComment: false,
      resumeRequested: false,
      issueAtCommentStart: {},
      currentStatus: "done",
    };
    expect(
      shouldWakeAssigneeForIssueComment({ ...base, reopened: false }),
    ).toBe(false);
    expect(shouldWakeAssigneeForIssueComment({ ...base, reopened: true })).toBe(
      true,
    );
  });
});
