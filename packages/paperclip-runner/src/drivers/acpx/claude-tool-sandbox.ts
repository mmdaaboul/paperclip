import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { NativeRuntimeContextSnapshot } from "../../contracts/runtime-context.js";

/**
 * Operating-system read-only boundary for a protected stage Reviewer that runs
 * on isolated local ACPX Claude.
 *
 * Only the Claude Code executable is sandboxed. It runs every model tool
 * (Bash, Read, subagents), so bubblewrap's mount table, not tool approval,
 * decides what the Reviewer can change. The ACP adapter, its lifetime guardian
 * and credential fences stay outside, unchanged: the provider holds directory
 * descriptors onto writable host mounts, and descriptors inherited into a
 * sandbox escape its mounts through /proc/self/fd. The verified bootstrap
 * therefore launches bubblewrap from a per-process launcher that receives only
 * stdio and binds the verified Claude executable read-only by descriptor.
 */
export const CLAUDE_TOOL_SANDBOX_ENV = "PAPERCLIP_CLAUDE_TOOL_SANDBOX";
export const CLAUDE_TOOL_SANDBOX_SCHEMA = "paperclip.claude-tool-sandbox.v1";
export const CLAUDE_TOOL_SANDBOX_BWRAP = "/usr/bin/bwrap";
/** Must equal the server's REVIEWER_CONTEXT_PATH. */
export const PROTECTED_REVIEWER_ADMISSION_PATH = ".paperclip/reviewer-admission.json";
const PROTECTED_REVIEWER_ADMISSION_SCHEMA = "paperclip.reviewer-admission.v1";

/** Optional system runtime files. Missing files only reduce what tools can do. */
const OPTIONAL_SYSTEM_FILES = [
  "/etc/ssl", "/etc/ca-certificates", "/etc/hosts", "/etc/nsswitch.conf", "/etc/passwd", "/etc/group",
  "/etc/localtime", "/etc/ld.so.cache", "/etc/resolv.conf", "/run/systemd/resolve",
] as const;

export interface ClaudeToolSandboxPlan {
  schema: typeof CLAUDE_TOOL_SANDBOX_SCHEMA;
  /** Private runner directory, never mounted into the sandbox, for the launcher. */
  launcherDirectory: string;
  /** bubblewrap arguments before the verified executable bind and command. */
  args: string[];
}

/**
 * The server writes the exact Reviewer admission into the immutable,
 * digest-bound instruction bundle of every admitted protected Reviewer, and
 * refuses that Reviewer's tools and verdict unless the file is present. Its
 * presence therefore makes the tool sandbox mandatory. Anything unexpected at
 * that path fails closed.
 */
export async function protectedReviewerAdmissionPresent(
  context: NativeRuntimeContextSnapshot | null | undefined,
): Promise<boolean> {
  // Without an instruction bundle there is nowhere the server could have
  // written the admission; the server refuses such a Reviewer itself.
  const root = context?.instructions?.bundle?.rootPath;
  if (!root) return false;
  const file = join(root, PROTECTED_REVIEWER_ADMISSION_PATH);
  const entry = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (entry === null) return false;
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 16 * 1024) {
    throw new Error("claude_reviewer_admission_invalid");
  }
  let schema: unknown;
  try { schema = (JSON.parse(await readFile(file, "utf8")) as { schema?: unknown }).schema; }
  catch { throw new Error("claude_reviewer_admission_invalid"); }
  if (schema !== PROTECTED_REVIEWER_ADMISSION_SCHEMA) throw new Error("claude_reviewer_admission_invalid");
  return true;
}

/** The repository metadata a linked worktree needs for read-only Git commands. */
export async function resolveGitCommonDirectory(workspace: string): Promise<string | null> {
  const dotGit = join(workspace, ".git");
  const entry = await lstat(dotGit).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (entry === null || entry.isDirectory()) return null;
  if (!entry.isFile() || entry.size > 4096) throw new Error("claude_reviewer_git_metadata_invalid");
  const match = /^gitdir: (.+)$/m.exec(await readFile(dotGit, "utf8"));
  if (!match) throw new Error("claude_reviewer_git_metadata_invalid");
  const gitDirectory = await realpath(resolve(workspace, match[1]!.trim()));
  const common = await readFile(join(gitDirectory, "commondir"), "utf8").then(
    (value) => value.trim(),
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  return common === null ? gitDirectory : await realpath(resolve(gitDirectory, common));
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

async function privateDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const entry = await lstat(path);
  if (!entry.isDirectory() || entry.isSymbolicLink() || (entry.mode & 0o077) !== 0
    || (typeof process.getuid === "function" && entry.uid !== process.getuid())) {
    throw new Error("claude_reviewer_tool_sandbox_directory_invalid");
  }
  return await realpath(path);
}

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

/**
 * Build the mount plan. Every path comes from the runner's own sandbox and
 * the controller-admitted workspace and runtime context, never from the model
 * or provider configuration. Writable: a private temporary directory and the
 * isolated provider homes. Read-only: system runtime files, the candidate
 * workspace, its Git common directory and the instruction bundle; the managed
 * Claude settings and assigned skills are remounted read-only over the
 * writable home. Nothing else from the host is visible.
 */
export async function prepareClaudeToolSandbox(input: {
  workspacePath: string;
  sandboxRoot: string;
  homeDirectory: string;
  configDirectory: string;
  dataDirectory: string;
  cacheDirectory: string;
  agentHomeDirectory: string;
  runtimeContext: NativeRuntimeContextSnapshot | null | undefined;
  platform?: NodeJS.Platform;
  bubblewrap?: string;
}): Promise<ClaudeToolSandboxPlan> {
  const bubblewrap = input.bubblewrap ?? CLAUDE_TOOL_SANDBOX_BWRAP;
  if ((input.platform ?? process.platform) !== "linux") throw new Error("claude_reviewer_tool_sandbox_unavailable");
  const executable = await stat(bubblewrap).catch(() => null);
  if (!executable?.isFile() || (executable.mode & 0o111) === 0) throw new Error("claude_reviewer_tool_sandbox_unavailable");
  if (!input.runtimeContext) throw new Error("claude_reviewer_tool_sandbox_context_missing");

  const sandboxRoot = await realpath(input.sandboxRoot);
  const workspace = await realpath(input.workspacePath);
  const temporary = await privateDirectory(join(sandboxRoot, "tool-tmp"));
  const launcherDirectory = await privateDirectory(join(sandboxRoot, "tool-launcher"));
  const writable = await Promise.all([input.homeDirectory, input.configDirectory, input.dataDirectory,
    input.cacheDirectory, input.agentHomeDirectory].map((path) => realpath(path)));
  for (const path of writable) {
    if (!inside(sandboxRoot, path) || inside(path, workspace) || inside(workspace, path)) {
      throw new Error("claude_reviewer_tool_sandbox_home_invalid");
    }
  }
  const gitCommon = await resolveGitCommonDirectory(workspace);
  const instructionBundle = await realpath(input.runtimeContext.instructions.bundle.rootPath);
  const readOnly = [workspace, ...(gitCommon && !inside(workspace, gitCommon) ? [gitCommon] : []), instructionBundle];
  for (const path of readOnly) {
    if (path === dirname(path) || writable.some((home) => inside(path, home) || inside(home, path))) {
      throw new Error("claude_reviewer_tool_sandbox_mount_overlap");
    }
  }

  const args = [
    "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--cap-drop", "ALL",
    "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/sbin", "/sbin",
    ...OPTIONAL_SYSTEM_FILES.flatMap((path) => ["--ro-bind-try", path, path]),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    ...readOnly.flatMap((path) => ["--ro-bind", path, path]),
    "--bind", temporary, temporary,
    ...[...new Set(writable)].flatMap((path) => ["--bind", path, path]),
  ];
  const agentHome = await realpath(input.agentHomeDirectory);
  // The runner-written settings carry the model pin and the edit-tool deny
  // rules; a Reviewer must never be able to replace them from inside.
  const settings = join(agentHome, "settings.json");
  const settingsEntry = await lstat(settings).catch(() => null);
  if (!settingsEntry?.isFile() || settingsEntry.isSymbolicLink()) throw new Error("claude_reviewer_tool_sandbox_settings_missing");
  args.push("--ro-bind", settings, settings);
  const skills = join(agentHome, "skills");
  if (await exists(skills)) args.push("--ro-bind", skills, skills);
  args.push("--setenv", "TMPDIR", temporary, "--chdir", workspace);
  return { schema: CLAUDE_TOOL_SANDBOX_SCHEMA, launcherDirectory, args };
}

/**
 * Render the per-process launcher. Self-contained: the verified provider
 * bootstrap embeds this function's source, so it must not reference imports
 * or module state. The launcher receives stdio only, opens the verified Claude
 * executable through the provider's own descriptor, and lets bubblewrap bind
 * that exact inode read-only; bubblewrap closes the descriptor before Claude
 * starts, so no host descriptor crosses into the sandbox.
 */
export function claudeToolSandboxLauncherScript(value: unknown, source: string, bubblewrap: string): string {
  const plan = value as { schema?: unknown; launcherDirectory?: unknown; args?: unknown } | null;
  if (!plan || typeof plan !== "object" || plan.schema !== "paperclip.claude-tool-sandbox.v1"
    || typeof plan.launcherDirectory !== "string" || !plan.launcherDirectory.startsWith("/")
    || !Array.isArray(plan.args) || plan.args.length === 0 || plan.args.length > 512
    || plan.args.some((item: unknown) => typeof item !== "string" || item.includes("\0") || item.includes("\n"))) {
    throw new Error("Claude Reviewer tool sandbox is invalid");
  }
  if (!/^\/proc\/[0-9]+\/fd\/[0-9]+$/.test(source) || !bubblewrap.startsWith("/")) {
    throw new Error("Claude Reviewer tool sandbox launch is invalid");
  }
  const quote = (text: string) => "'" + text.split("'").join("'\\''") + "'";
  return "#!/bin/sh\nexec 9<" + quote(source) + " || exit 126\nexec " + quote(bubblewrap) + " "
    + (plan.args as string[]).map(quote).join(" ")
    + " --ro-bind-fd 9 /run/paperclip/claude -- /run/paperclip/claude \"$@\"\n";
}

/** Claude Code tools that write files. Defense in depth behind the mount table. */
export const CLAUDE_REVIEWER_DENIED_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"] as const;
