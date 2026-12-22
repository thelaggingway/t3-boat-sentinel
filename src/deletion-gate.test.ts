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
});
