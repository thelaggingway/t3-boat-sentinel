import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PublicationDeletionGate,
  buildPublicationVerificationScript,
  parsePublicationVerificationOutput,
  type DeletionGateConfig,
} from "./deletion-gate.ts";

function makeFakeProvider(reply: { exitCode: number | null; stdout: string; stderr?: string }) {
  return {
    exec: async () => ({
      exitCode: reply.exitCode,
      stdout: reply.stdout,
      stderr: reply.stderr ?? "",
    }),
  };
}

describe("PublicationDeletionGate", () => {
  test("quarantine mode blocks user-work and orphan deletions while permitting bake builders & failed pre-dispatch spawns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3s-delgate-"));
    try {
      const gate = new PublicationDeletionGate(
        { mode: "quarantine", quarantineOrphans: true, allowVerifiedArchiveDelete: false },
        dir,
        makeFakeProvider({ exitCode: 0, stdout: "" }),
      );

      expect((await gate.authorize({ sandboxId: "m_bake", machineClass: "bake-builder", trigger: "bake-complete" })).allowed).toBe(true);
      expect(
        (await gate.authorize({ sandboxId: "m_fail", machineClass: "failed-pre-dispatch", trigger: "failed-spawn" })).allowed,
      ).toBe(true);

      const orphan = await gate.authorize({ sandboxId: "m_orph", machineClass: "unknown", trigger: "orphan" });
      expect(orphan.allowed).toBe(false);
      expect(!orphan.allowed && orphan.action).toBe("quarantine");

      const userSettle = await gate.authorize({
        sandboxId: "m_user",
        machineClass: "user-work",
        trigger: "explicit-settle",
        workdir: "/data/home/repo",
        reachable: true,
      });
      expect(userSettle.allowed).toBe(false);
      expect(gate.getQuarantined().map((q) => q.sandboxId)).toEqual(["m_orph", "m_user"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verified mode rejects auto-settle, parked-expired, dirty trees, and unpushed commits, and persists a PublicationRecord when verified", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3s-delgate-v-"));
    const cfg: DeletionGateConfig = { mode: "verified", quarantineOrphans: true, allowVerifiedArchiveDelete: false };
    try {
      const sha = "a".repeat(40);
      const okProvider = makeFakeProvider({
        exitCode: 0,
        stdout: `OK\nBRANCH=t3/abc\nLOCAL_SHA=${sha}\nREMOTE_SHA=${sha}\nREMOTE_URL=https://github.com/thelaggingway/demo.git\n`,
      });
      const gate = new PublicationDeletionGate(cfg, dir, okProvider);

      // Non-explicit triggers never authorize deletion
      for (const trigger of ["auto-settle", "parked-expired", "auto-archive", "max-sleeping-hours", "archive"] as const) {
        const res = await gate.authorize({
          sandboxId: "m_1",
          machineClass: "user-work",
          trigger,
          workdir: "/data/home/demo",
          reachable: true,
        });
        expect(res.allowed).toBe(false);
      }

      // Unreachable stopped VM fails closed
      const offline = await gate.authorize({
        sandboxId: "m_1",
        machineClass: "user-work",
        trigger: "explicit-settle",
        workdir: "/data/home/demo",
        reachable: false,
      });
      expect(offline.allowed).toBe(false);

      // Dirty worktree fails closed
      const dirtyGate = new PublicationDeletionGate(
        cfg,
        dir,
        makeFakeProvider({ exitCode: 22, stdout: "FAIL:dirty-worktree:/data/home/demo\n" }),
      );
      const dirtyRes = await dirtyGate.authorize({
        sandboxId: "m_dirty",
        machineClass: "user-work",
        trigger: "explicit-settle",
        workdir: "/data/home/demo",
        reachable: true,
      });
      expect(dirtyRes.allowed).toBe(false);
      expect(!dirtyRes.allowed && dirtyRes.reason).toContain("dirty-worktree");

      // Clean + remote SHA match succeeds and writes durable PublicationRecord
      const verified = await gate.authorize({
        sandboxId: "m_clean",
        machineClass: "user-work",
        trigger: "explicit-settle",
        project: "demo",
        threadIds: ["thr_1"],
        workdir: "/data/home/demo",
        reachable: true,
      });
      expect(verified.allowed).toBe(true);
      const recPath = join(dir, "publication-records", "m_clean.json");
      expect(existsSync(recPath)).toBe(true);
      const stored = JSON.parse(readFileSync(recPath, "utf8")) as { remoteSha: string; branch: string };
      expect(stored.remoteSha).toBe(sha);
      expect(stored.branch).toBe("t3/abc");

      // Verification script must source ephemeral Bouncer env so private-repo git ls-remote authenticates in non-interactive exec
      const script = buildPublicationVerificationScript("/data/home/demo");
      expect(script).toContain("/dev/shm/.t3-sentinel-auth/bouncer/env.sh");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verified mode honors opt-in archive, parked-expired TTL, and non-repo scratch policies while keeping dirty repos and orphans blocked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3s-delgate-opt-"));
    const cfg: DeletionGateConfig = {
      mode: "verified",
      quarantineOrphans: true,
      allowVerifiedArchiveDelete: true,
      allowParkedExpiryDelete: true,
      allowNonRepoDelete: true,
    };
    try {
      const dirtyGate = new PublicationDeletionGate(
        cfg,
        dir,
        makeFakeProvider({ exitCode: 22, stdout: "FAIL:dirty-worktree:/data/home/demo\n" }),
      );
      // Explicit archive on dirty git repo STILL fails closed
      const dirtyArchive = await dirtyGate.authorize({
        sandboxId: "m_dirty_arch",
        machineClass: "user-work",
        trigger: "archive",
        workdir: "/data/home/demo",
        hasRepo: true,
        reachable: true,
      });
      expect(dirtyArchive.allowed).toBe(false);

      // Explicit archive on non-repo scratch project succeeds
      const scratchArchive = await dirtyGate.authorize({
        sandboxId: "m_scratch",
        machineClass: "user-work",
        trigger: "archive",
        project: "scratch",
        workdir: "/home/user",
        hasRepo: false,
        reachable: true,
      });
      expect(scratchArchive.allowed).toBe(true);

      // Parked settled VM past parkedTtlHours succeeds when allowParkedExpiryDelete is enabled
      const expired = await dirtyGate.authorize({
        sandboxId: "m_parked_old",
        machineClass: "user-work",
        trigger: "parked-expired",
        project: "demo",
        workdir: "/data/home/demo",
        hasRepo: true,
        reachable: false,
      });
      expect(expired.allowed).toBe(true);

      // auto-settle and orphan STILL blocked
      expect(
        (await dirtyGate.authorize({ sandboxId: "m_auto", machineClass: "user-work", trigger: "auto-settle", reachable: true })).allowed,
      ).toBe(false);
      expect(
        (await dirtyGate.authorize({ sandboxId: "m_orph", machineClass: "unknown", trigger: "orphan" })).allowed,
      ).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parsePublicationVerificationOutput fails closed on missing OK marker or SHA mismatch", () => {
    expect(parsePublicationVerificationOutput("", 0).ok).toBe(false);
    expect(
      parsePublicationVerificationOutput(`OK\nBRANCH=main\nLOCAL_SHA=${"a".repeat(40)}\nREMOTE_SHA=${"b".repeat(40)}\nREMOTE_URL=https://x\n`, 0)
        .ok,
    ).toBe(false);
  });

  test("buildPublicationVerificationScript verifies pushed thread branches on --single-branch clones and blocks unpushed commits", () => {
    const root = mkdtempSync(join(tmpdir(), "t3s-delgate-git-"));
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const runGit = (cwd: string, args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
      return r.stdout.toString().trim();
    };
    try {
      const bare = join(root, "origin.git");
      const seed = join(root, "seed");
      const clone = join(root, "clone");
      runGit(root, ["init", "--bare", bare]);
      runGit(root, ["clone", bare, seed]);
      runGit(seed, ["config", "user.name", "Test"]);
      runGit(seed, ["config", "user.email", "test@example.com"]);
      Bun.write(join(seed, "README.md"), "hello\n");
      runGit(seed, ["add", "README.md"]);
      runGit(seed, ["commit", "-m", "init"]);
      runGit(seed, ["push", "-u", "origin", "HEAD"]);

      // Single-branch clone + new thread branch (exact base-only provisioning pattern)
      runGit(root, ["clone", "--single-branch", bare, clone]);
      runGit(clone, ["config", "user.name", "Test"]);
      runGit(clone, ["config", "user.email", "test@example.com"]);
      runGit(clone, ["checkout", "-B", "t3/abc123"]);
      Bun.write(join(clone, "work.txt"), "done\n");
      runGit(clone, ["add", "work.txt"]);
      runGit(clone, ["commit", "-m", "thread work"]);

      const script = buildPublicationVerificationScript(clone);
      // Before push: must fail (branch-not-on-remote)
      const before = Bun.spawnSync(["bash", "-c", script], { env: gitEnv });
      expect(before.exitCode).not.toBe(0);
      expect(before.stdout.toString()).toContain("FAIL:branch-not-on-remote:t3/abc123");

      // After push: must pass even though --single-branch fetch refspec doesn't create refs/remotes/origin/t3/abc123
      runGit(clone, ["push", "-u", "origin", "t3/abc123"]);
      const after = Bun.spawnSync(["bash", "-c", script], { env: gitEnv });
      expect(after.exitCode).toBe(0);
      const parsed = parsePublicationVerificationOutput(after.stdout.toString(), after.exitCode);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.branch).toBe("t3/abc123");
        expect(parsed.localSha).toBe(parsed.remoteSha);
      }

      // Second unpushed branch must STILL fail closed
      runGit(clone, ["checkout", "-b", "t3/extra-unpushed"]);
      Bun.write(join(clone, "extra.txt"), "wip\n");
      runGit(clone, ["add", "extra.txt"]);
      runGit(clone, ["commit", "-m", "wip"]);
      runGit(clone, ["checkout", "t3/abc123"]);
      const extra = Bun.spawnSync(["bash", "-c", script], { env: gitEnv });
      expect(extra.exitCode).not.toBe(0);
      expect(extra.stdout.toString()).toContain("FAIL:unpushed-commits");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
