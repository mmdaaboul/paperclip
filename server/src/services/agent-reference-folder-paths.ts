import { userInfo } from "node:os";
import { join } from "node:path";
import type { agents } from "@paperclipai/db";
import { loadConfig } from "../config.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { resolvePaperclipConfigPath, resolvePaperclipEnvPath } from "../paths.js";
import { unprocessable } from "../errors.js";
import { validateCodexReferenceDirectory } from "../vendor/paperclip-runner/index.js";

export function referenceFolderProtectedPaths(): string[] {
  const config = loadConfig(), home = userInfo().homedir;
  return [resolvePaperclipConfigPath(), resolvePaperclipEnvPath(), config.secretsMasterKeyFilePath,
    config.embeddedPostgresDataDir, config.databaseBackupDir, join(resolvePaperclipInstanceRoot(), "runtime"),
    ...[".ssh", ".codex", ".claude", ".config/gh", ".git-credentials", ".netrc"].map(path => join(home, path))];
}

export function assertReferenceFolderProvider(agent: Pick<typeof agents.$inferSelect, "adapterType" | "adapterConfig">, driver: string): void {
  const config = agent.adapterConfig;
  if (agent.adapterType !== "paperclip_runner" || (config.provider ?? "codex") !== "codex"
    || config.homeMode === "preconfigured" || driver !== "local") {
    throw unprocessable("Reference folders currently require an isolated local Codex Paperclip Runner; this execution target is unsupported");
  }
}

/**
 * A protected Reviewer needs an operating-system read-only boundary around the
 * candidate. Isolated local Codex enforces it with its read-only permission
 * profile. Isolated local ACPX Claude runs every tool in the runner's
 * read-only tool sandbox, which the immutable admission file makes mandatory;
 * it has no reference folders.
 */
export function assertReviewerWorkspaceProvider(agent: Pick<typeof agents.$inferSelect, "adapterType" | "adapterConfig">, driver: string): "codex" | "acpx_claude" {
  const config = agent.adapterConfig;
  if (agent.adapterType === "paperclip_runner" && config.provider === "acpx" && config.acpxAgent === "claude"
    && config.homeMode !== "preconfigured" && driver === "local") return "acpx_claude";
  assertReferenceFolderProvider(agent, driver);
  return "codex";
}

export async function validateReferenceFolderPath(value: string, budget: { entries: number }): Promise<string> {
  try { return validateCodexReferenceDirectory(value, referenceFolderProtectedPaths(), budget); }
  catch (error) { throw unprocessable(error instanceof Error ? error.message : "Reference folder is unavailable"); }
}
