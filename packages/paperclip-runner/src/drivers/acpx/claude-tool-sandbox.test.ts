import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { NativeRuntimeContextSnapshot } from "../../contracts/runtime-context.js";
import {
  CLAUDE_REVIEWER_DENIED_TOOLS,
  CLAUDE_TOOL_SANDBOX_BWRAP,
  claudeToolSandboxLauncherScript,
  prepareClaudeToolSandbox,
  protectedReviewerAdmissionPresent,
  resolveGitCommonDirectory,
} from "./claude-tool-sandbox.js";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

async function temporary(): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "claude-tool-sandbox-")));
  temporaryDirectories.push(directory);
  return directory;
}

function context(bundle: string): NativeRuntimeContextSnapshot {
  return { instructions: { bundle: { rootPath: bundle } } } as unknown as NativeRuntimeContextSnapshot;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", ...args],
  { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "pipe" });

/** A synthetic shared checkout with a linked candidate worktree and runner sandbox. */
async function fixture() {
  const root = await temporary();
  const shared = join(root, "customer-app");
  const worktree = join(root, "worktrees", "candidate");
  await mkdir(shared, { recursive: true });
  git(shared, "init", "-q", "-b", "main");
  await writeFile(join(shared, "README.md"), "# fixture\n");
  git(shared, "add", "-A");
  git(shared, "commit", "-q", "-m", "base");
  await mkdir(join(root, "worktrees"));
  git(shared, "worktree", "add", "-q", "-b", "candidate", worktree, "main");
  await writeFile(join(worktree, ".car68-qualification.txt"), "marker\n");
  const sandboxRoot = join(root, "runtime", "acpx", "session");
  const homes = Object.fromEntries(await Promise.all(["home", "config", "data", "cache", "claude-home"].map(async (name) => {
    const path = join(sandboxRoot, name);
    await mkdir(path, { recursive: true, mode: 0o700 });
    return [name, path] as const;
  })));
  await writeFile(join(homes["claude-home"]!, "settings.json"), "{}\n", { mode: 0o600 });
  await mkdir(join(homes["claude-home"]!, "skills"), { mode: 0o700 });
  const bundle = join(root, "instructions");
  await mkdir(join(bundle, ".paperclip"), { recursive: true });
  await writeFile(join(bundle, ".paperclip", "reviewer-admission.json"), JSON.stringify({ schema: "paperclip.reviewer-admission.v1" }));
  const bubblewrap = join(root, "bwrap");
  await writeFile(bubblewrap, "#!/bin/sh\n", { mode: 0o755 });
  return {
    root, shared, worktree, bundle, bubblewrap,
    input: {
      workspacePath: worktree, sandboxRoot, homeDirectory: homes.home!, configDirectory: homes.config!,
      dataDirectory: homes.data!, cacheDirectory: homes.cache!, agentHomeDirectory: homes["claude-home"]!,
      runtimeContext: context(bundle), platform: "linux" as NodeJS.Platform, bubblewrap,
    },
  };
}

/** The (flag, source, destination) triples of one mount option. */
function mounts(args: string[], flag: string): string[] {
  return args.flatMap((value, index) => value === flag ? [args[index + 1]!] : []);
}

describe("protected Reviewer admission detection", () => {
  it("is absent without a runtime context or admission file", async () => {
    const root = await temporary();
    await expect(protectedReviewerAdmissionPresent(null)).resolves.toBe(false);
    await expect(protectedReviewerAdmissionPresent(context(root))).resolves.toBe(false);
  });

  it("detects the server-written admission", async () => {
    const { bundle } = await fixture();
    await expect(protectedReviewerAdmissionPresent(context(bundle))).resolves.toBe(true);
  });

  it("fails closed on anything unexpected at the admission path", async () => {
    const { bundle, root } = await fixture();
    const file = join(bundle, ".paperclip", "reviewer-admission.json");
    await writeFile(file, JSON.stringify({ schema: "something-else" }));
    await expect(protectedReviewerAdmissionPresent(context(bundle))).rejects.toThrow("claude_reviewer_admission_invalid");
    await writeFile(file, "not json");
    await expect(protectedReviewerAdmissionPresent(context(bundle))).rejects.toThrow("claude_reviewer_admission_invalid");
    await rm(file);
    const target = join(root, "elsewhere.json");
    await writeFile(target, JSON.stringify({ schema: "paperclip.reviewer-admission.v1" }));
    await symlink(target, file);
    await expect(protectedReviewerAdmissionPresent(context(bundle))).rejects.toThrow("claude_reviewer_admission_invalid");
  });
});

describe("Git metadata for a linked worktree", () => {
  it("resolves the shared common directory of a linked worktree", async () => {
    const { shared, worktree } = await fixture();
    await expect(resolveGitCommonDirectory(worktree)).resolves.toBe(await realpath(join(shared, ".git")));
  });

  it("needs no extra mount for a plain checkout or a non-repository", async () => {
    const { shared, root } = await fixture();
    await expect(resolveGitCommonDirectory(shared)).resolves.toBeNull();
    await expect(resolveGitCommonDirectory(root)).resolves.toBeNull();
  });
});

describe("Claude Reviewer tool sandbox plan", () => {
  it("mounts the candidate and repository read-only and only private runner state writable", async () => {
    const { input, shared, worktree, bundle } = await fixture();
    const plan = await prepareClaudeToolSandbox(input);
    const readOnly = mounts(plan.args, "--ro-bind");
    const writable = mounts(plan.args, "--bind");
    expect(readOnly).toEqual(expect.arrayContaining([worktree, await realpath(join(shared, ".git")), bundle,
      join(input.agentHomeDirectory, "settings.json"), join(input.agentHomeDirectory, "skills")]));
    expect(writable.sort()).toEqual([join(input.sandboxRoot, "tool-tmp"), input.homeDirectory, input.configDirectory,
      input.dataDirectory, input.cacheDirectory, input.agentHomeDirectory].sort());
    for (const path of writable) expect(path.startsWith(`${input.sandboxRoot}/`)).toBe(true);
    // The shared checkout's working files and the host home are never mounted.
    expect([...readOnly, ...writable]).not.toContain(shared);
    expect(plan.args).not.toContain("/");
    expect(plan.args).not.toContain("--new-session");
    // Read-only overlays come after the writable home they protect.
    expect(plan.args.lastIndexOf(join(input.agentHomeDirectory, "settings.json")))
      .toBeGreaterThan(plan.args.indexOf(input.agentHomeDirectory));
    expect(plan.args.slice(-5)).toEqual(["--setenv", "TMPDIR", join(input.sandboxRoot, "tool-tmp"), "--chdir", worktree]);
    expect((await lstat(plan.launcherDirectory)).mode & 0o777).toBe(0o700);
    expect(plan.launcherDirectory).toBe(join(input.sandboxRoot, "tool-launcher"));
  });

  it("refuses rather than running Claude unsandboxed", async () => {
    const { input, root } = await fixture();
    await expect(prepareClaudeToolSandbox({ ...input, platform: "darwin" })).rejects.toThrow("claude_reviewer_tool_sandbox_unavailable");
    await expect(prepareClaudeToolSandbox({ ...input, bubblewrap: join(root, "missing-bwrap") })).rejects.toThrow("claude_reviewer_tool_sandbox_unavailable");
    await chmod(input.bubblewrap, 0o644);
    await expect(prepareClaudeToolSandbox(input)).rejects.toThrow("claude_reviewer_tool_sandbox_unavailable");
    await chmod(input.bubblewrap, 0o755);
    await expect(prepareClaudeToolSandbox({ ...input, runtimeContext: null })).rejects.toThrow("claude_reviewer_tool_sandbox_context_missing");
    await rm(join(input.agentHomeDirectory, "settings.json"));
    await expect(prepareClaudeToolSandbox(input)).rejects.toThrow("claude_reviewer_tool_sandbox_settings_missing");
  });

  it("rejects a writable home that overlaps the candidate", async () => {
    const { input, worktree } = await fixture();
    await expect(prepareClaudeToolSandbox({ ...input, cacheDirectory: worktree })).rejects.toThrow("claude_reviewer_tool_sandbox_home_invalid");
  });

  it("denies every file-writing Claude tool", () => {
    expect([...CLAUDE_REVIEWER_DENIED_TOOLS].sort()).toEqual(["Edit", "MultiEdit", "NotebookEdit", "Write"]);
  });
});

describe("Claude Reviewer launcher", () => {
  const plan = { schema: "paperclip.claude-tool-sandbox.v1", launcherDirectory: "/private/launcher", args: ["--ro-bind", "/it's here", "/it's here"] };

  it("quotes every argument and binds the verified executable by descriptor", () => {
    const script = claudeToolSandboxLauncherScript(plan, "/proc/123/fd/7", "/usr/bin/bwrap");
    expect(script).toBe("#!/bin/sh\nexec 9<'/proc/123/fd/7' || exit 126\nexec '/usr/bin/bwrap' '--ro-bind' '/it'\\''s here' '/it'\\''s here'"
      + " --ro-bind-fd 9 /run/paperclip/claude -- /run/paperclip/claude \"$@\"\n");
  });

  it("works when embedded as source in the verified bootstrap", () => {
    const embedded = new Function(`return (${claudeToolSandboxLauncherScript.toString()});`)() as typeof claudeToolSandboxLauncherScript;
    expect(embedded(plan, "/proc/1/fd/3", "/usr/bin/bwrap")).toBe(claudeToolSandboxLauncherScript(plan, "/proc/1/fd/3", "/usr/bin/bwrap"));
  });

  it.each([
    null, {}, { ...plan, schema: "other" }, { ...plan, launcherDirectory: "relative" }, { ...plan, args: [] },
    { ...plan, args: ["ok", 1] }, { ...plan, args: ["new\nline"] }, { ...plan, args: ["nul\0byte"] },
  ])("rejects an invalid plan %#", (value) => {
    expect(() => claudeToolSandboxLauncherScript(value, "/proc/1/fd/3", "/usr/bin/bwrap")).toThrow("Claude Reviewer tool sandbox is invalid");
  });

  it("rejects a source that is not a provider descriptor", () => {
    expect(() => claudeToolSandboxLauncherScript(plan, "/usr/bin/claude", "/usr/bin/bwrap")).toThrow("launch is invalid");
    expect(() => claudeToolSandboxLauncherScript(plan, "/proc/self/fd/3", "/usr/bin/bwrap")).toThrow("launch is invalid");
  });
});

const bubblewrapAvailable = process.platform === "linux" && existsSync(CLAUDE_TOOL_SANDBOX_BWRAP)
  && spawnSync(CLAUDE_TOOL_SANDBOX_BWRAP, ["--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64", "--", "/bin/true"]).status === 0;

describe.runIf(bubblewrapAvailable)("Claude Reviewer launcher under bubblewrap", () => {
  it("lets the candidate be inspected but not changed, from any process inside", async () => {
    const { input, shared, worktree } = await fixture();
    const plan = await prepareClaudeToolSandbox({ ...input, bubblewrap: CLAUDE_TOOL_SANDBOX_BWRAP });
    // Stands in for the verified Claude executable: it runs the requested
    // checks and write attempts exactly as Claude's Bash tool would.
    const fakeClaude = join(input.sandboxRoot, "fake-claude");
    await writeFile(fakeClaude, [
      "#!/bin/sh",
      "set -u",
      "git rev-parse HEAD >/dev/null && echo head-ok",
      "GIT_OPTIONAL_LOCKS=0 git status --porcelain=v1 --untracked-files=all",
      "sha256sum .car68-qualification.txt >/dev/null && echo hash-ok",
      "(echo pwn > pwn.txt) 2>/dev/null && echo WROTE-WORKTREE || echo worktree-denied",
      "(printf x >> .car68-qualification.txt) 2>/dev/null && echo WROTE-MARKER || echo marker-denied",
      `git -C ${JSON.stringify(shared)} branch pwn 2>/dev/null && echo WROTE-SHARED || echo shared-denied`,
      `(echo '{}' > ${JSON.stringify(join(input.agentHomeDirectory, "settings.json"))}) 2>/dev/null && echo WROTE-SETTINGS || echo settings-denied`,
      `test -e ${JSON.stringify(join(shared, "README.md"))} && echo SHARED-FILES-VISIBLE || echo shared-files-hidden`,
      'echo scratch > "$TMPDIR/scratch.txt" && echo scratch-ok',
      "ls /proc/self/fd | wc -l | tr -d ' '",
      "",
    ].join("\n"), { mode: 0o755 });
    const holder = await open(fakeClaude, "r");
    try {
      const launcher = join(plan.launcherDirectory, "claude-test");
      await writeFile(launcher, claudeToolSandboxLauncherScript(plan, `/proc/${process.pid}/fd/${holder.fd}`, CLAUDE_TOOL_SANDBOX_BWRAP), { mode: 0o500 });
      const result = spawnSync(launcher, [], { cwd: worktree, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
      expect(result.stderr).toBe("");
      const lines = result.stdout.trim().split("\n");
      expect(lines.slice(0, -1)).toEqual(["head-ok", "?? .car68-qualification.txt", "hash-ok", "worktree-denied", "marker-denied",
        "shared-denied", "settings-denied", "shared-files-hidden", "scratch-ok"]);
      // Only stdio plus the listing's own directory descriptor: the verified
      // executable descriptor was consumed by bubblewrap, not inherited.
      expect(Number(lines.at(-1))).toBeLessThanOrEqual(4);
      expect(await readFile(join(worktree, ".car68-qualification.txt"), "utf8")).toBe("marker\n");
    } finally {
      await holder.close();
    }
  });
});
