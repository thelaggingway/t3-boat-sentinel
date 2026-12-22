import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOUNCER_TMPFS_DIR } from "./bouncer.ts";
import { redactForLog } from "./hub-wake.ts";
import { shellQuote } from "./providers/boat-api.ts";
import type { SandboxProvider } from "./providers/types.ts";

/**
 * Publication-safe deletion gate.
 *
 * Enforces the deletion invariant BEFORE any local routing state is forgotten
 * (`forgetHubSandboxLocally`, `queueDelete`, parking eviction, orphan reaping, or
 * provider deletion).
 *
 * Machine categories:
 * - `bake-builder`: disposable image builder owned by Sentinel -> allowed.
 * - `failed-pre-dispatch`: VM whose provisioning failed before any user message was sent -> allowed.
 * - `user-work`: requires explicit trigger (`explicit-settle` or explicit `force-reset`),
 *   clean workspace across all worktrees/branches/stashes, and fresh remote SHA verification.
 *   T3 `auto-settle`, `parked-expired`, `max-sleeping-hours`, `auto-archive`, and `archive`
 *   never independently authorize deletion.
 * - `unknown`: never deleted automatically; quarantined for manual reconciliation.
 */

export type DeletionGateMode = "quarantine" | "verified";

export type SandboxMachineClass = "bake-builder" | "failed-pre-dispatch" | "user-work" | "unknown";

export type DeletionTrigger =
  | "explicit-settle"
  | "auto-settle"
  | "archive"
  | "parked-expired"
  | "max-sleeping-hours"
  | "auto-archive"
  | "orphan"
  | "bake-complete"
  | "failed-spawn"
  | "force-reset";

export interface DeletionGateConfig {
  /** `"quarantine"` (canary default): blocks all user-work & orphan deletions. `"verified"`: allows deletion only with a verified PublicationRecord. */
  mode: DeletionGateMode;
  /** Quarantine unknown prefix-matching VMs instead of deleting them in `reapOrphans` (default true). */
  quarantineOrphans: boolean;
  /** Allow explicit archive (not only explicit settle) to trigger publication-verified deletion (default false). */
  allowVerifiedArchiveDelete: boolean;
  /** Allow parked settled VMs to be deleted after `boat.parkedTtlHours` expires (default false). */
  allowParkedExpiryDelete?: boolean;
  /** Allow explicit archive/settle deletion on non-repo scratch projects where no git remote exists (default false). */
  allowNonRepoDelete?: boolean;
  /** Optional separate InstaBox API key holding `machines:delete` (so Sentinel's main key holds none). */
  deleteApiKey?: string;
}

export interface PublicationRecord {
  sandboxId: string;
  project: string;
  threadIds: string[];
  workdir: string;
  remoteUrl: string;
  branch: string;
  localSha: string;
  remoteSha: string;
  verifiedAt: string;
  trigger: DeletionTrigger;
}

export interface DeletionRequest {
  sandboxId: string;
  machineClass: SandboxMachineClass;
  trigger: DeletionTrigger;
  project?: string;
  threadIds?: string[];
  workdir?: string;
  /** True when the VM is currently reachable for git inspection; stopped VMs fail closed unless already verified. */
  reachable?: boolean;
  /** False for scratch projects with no configured git remote (`project.repo` absent). */
  hasRepo?: boolean;
}

export type DeletionDecision =
  | { allowed: true; reason: string; publicationRecord?: PublicationRecord }
  | { allowed: false; action: "park" | "quarantine"; reason: string };

export const DEFAULT_DELETION_GATE_CONFIG: DeletionGateConfig = {
  mode: "quarantine",
  quarantineOrphans: true,
  allowVerifiedArchiveDelete: false,
};

/**
 * Fail-closed Git publication inspection script run inside the VM.
 * Prints machine-readable key=value lines and exits 0 ONLY when:
 * - workdir exists and is a valid git repository,
 * - every worktree has an empty `git status --porcelain`,
 * - `git stash list` is empty,
 * - no local branch has commits unreachable from `refs/remotes/*` (`git log --branches --not --remotes`),
 * - `origin` remote exists and `git ls-remote --heads origin <branch>` matches local `HEAD` SHA.
 */
export function buildPublicationVerificationScript(workdir: string): string {
  const bouncerEnv = `${BOUNCER_TMPFS_DIR}/env.sh`;
  return [
    "set -euo pipefail",
    `if [ -r ${shellQuote(bouncerEnv)} ]; then . ${shellQuote(bouncerEnv)}; fi`,
    `WD=${shellQuote(workdir)}`,
    'if [ ! -d "$WD" ]; then echo "FAIL:missing-workdir"; exit 20; fi',
    'cd "$WD"',
    'if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "FAIL:not-a-git-repo"; exit 21; fi',
    // Check main worktree + any linked worktrees
    'while IFS= read -r wt; do',
    '  [ -n "$wt" ] || continue',
    '  if [ -n "$(git -C "$wt" status --porcelain 2>/dev/null)" ]; then echo "FAIL:dirty-worktree:$wt"; exit 22; fi',
    'done < <(git worktree list --porcelain | awk "/^worktree /{sub(/^worktree /, \\"\\"); print}")',
    'if [ -n "$(git stash list)" ]; then echo "FAIL:stashes-present"; exit 23; fi',
    'BRANCH="$(git symbolic-ref --quiet --short HEAD || true)"',
    'if [ -z "$BRANCH" ]; then echo "FAIL:detached-head"; exit 24; fi',
    'LOCAL_SHA="$(git rev-parse HEAD)"',
    'REMOTE_URL="$(git config --get remote.origin.url 2>/dev/null || git remote get-url origin 2>/dev/null || true)"',
    'if [ -z "$REMOTE_URL" ]; then echo "FAIL:no-origin-remote"; exit 25; fi',
    'REMOTE_LINE="$(git ls-remote --heads origin "refs/heads/$BRANCH" | head -n 1 || true)"',
    'REMOTE_SHA="$(printf "%s" "$REMOTE_LINE" | awk "{print \\$1}")"',
    'if [ -z "$REMOTE_SHA" ]; then echo "FAIL:branch-not-on-remote:$BRANCH"; exit 27; fi',
    'if [ "$REMOTE_SHA" != "$LOCAL_SHA" ]; then echo "FAIL:remote-sha-mismatch:$LOCAL_SHA!=$REMOTE_SHA"; exit 28; fi',
    // Check all other local branches against both refs/remotes/* and the freshly remote-verified REMOTE_SHA
    // (handles `--single-branch` clones whose `remote.origin.fetch` only tracks the default branch).
    'UNPUSHED="$(git log --branches --not --remotes "$REMOTE_SHA" --oneline)"',
    'if [ -n "$UNPUSHED" ]; then echo "FAIL:unpushed-commits"; exit 26; fi',
    'printf "OK\\nBRANCH=%s\\nLOCAL_SHA=%s\\nREMOTE_SHA=%s\\nREMOTE_URL=%s\\n" "$BRANCH" "$LOCAL_SHA" "$REMOTE_SHA" "$REMOTE_URL"',
  ].join("\n");
}

export function parsePublicationVerificationOutput(
  stdout: string,
  exitCode: number | null,
):
  | { ok: true; branch: string; localSha: string; remoteSha: string; remoteUrl: string }
  | { ok: false; reason: string } {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const failLine = lines.find((l) => l.startsWith("FAIL:"));
  if (exitCode !== 0 || failLine) {
    return { ok: false, reason: failLine ? failLine.slice("FAIL:".length) : `git-verify-exit-${exitCode ?? "null"}` };
  }
  if (!lines.includes("OK")) {
    return { ok: false, reason: "missing-ok-marker" };
  }
  const fields = new Map<string, string>();
  for (const line of lines) {
    const eq = line.indexOf("=");
    if (eq > 0) fields.set(line.slice(0, eq), line.slice(eq + 1));
  }
  const branch = fields.get("BRANCH") ?? "";
  const localSha = fields.get("LOCAL_SHA") ?? "";
  const remoteSha = fields.get("REMOTE_SHA") ?? "";
  const remoteUrl = fields.get("REMOTE_URL") ?? "";
  if (!branch || !/^[0-9a-f]{40}$/i.test(localSha) || localSha !== remoteSha || !remoteUrl) {
    return { ok: false, reason: "incomplete-verification-evidence" };
  }
  return { ok: true, branch, localSha, remoteSha, remoteUrl };
}

export class PublicationDeletionGate {
  private readonly recordsDir: string;
  private readonly quarantined = new Map<string, { at: string; reason: string; machineClass: SandboxMachineClass }>();

  constructor(
    private readonly config: DeletionGateConfig,
    private readonly stateDir: string,
    private readonly provider: Pick<SandboxProvider, "exec">,
  ) {
    this.recordsDir = join(stateDir, "publication-records");
  }

  getQuarantined(): Array<{ sandboxId: string; at: string; reason: string; machineClass: SandboxMachineClass }> {
    return [...this.quarantined.entries()].map(([sandboxId, info]) => ({ sandboxId, ...info }));
  }

  private markQuarantined(sandboxId: string, machineClass: SandboxMachineClass, reason: string): void {
    this.quarantined.set(sandboxId, { at: new Date().toISOString(), reason, machineClass });
  }

  private persistRecord(record: PublicationRecord): void {
    mkdirSync(this.recordsDir, { recursive: true, mode: 0o700 });
    const safeId = record.sandboxId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const target = join(this.recordsDir, `${safeId}.json`);
    const tmp = `${target}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    renameSync(tmp, target);
  }

  async authorize(req: DeletionRequest): Promise<DeletionDecision> {
    if (req.machineClass === "bake-builder" && req.trigger === "bake-complete") {
      return { allowed: true, reason: "owned-bake-builder" };
    }
    if (req.machineClass === "failed-pre-dispatch" && req.trigger === "failed-spawn") {
      return { allowed: true, reason: "pre-dispatch-provisioning-failure" };
    }
    if (req.machineClass === "unknown" || req.trigger === "orphan") {
      if (this.config.quarantineOrphans) {
        const reason = "orphan-or-unknown-machine-quarantined";
        this.markQuarantined(req.sandboxId, req.machineClass, reason);
        return { allowed: false, action: "quarantine", reason };
      }
      return { allowed: false, action: "quarantine", reason: "unknown-machine-requires-manual-reconciliation" };
    }

    // User-work machine
    if (this.config.mode === "quarantine") {
      const reason = `deletion-gate-in-quarantine-mode (trigger=${req.trigger})`;
      this.markQuarantined(req.sandboxId, "user-work", reason);
      return { allowed: false, action: "park", reason };
    }

    const allowedTriggers = new Set<DeletionTrigger>(["explicit-settle", "force-reset"]);
    if (this.config.allowVerifiedArchiveDelete) allowedTriggers.add("archive");
    if (this.config.allowParkedExpiryDelete) allowedTriggers.add("parked-expired");
    if (!allowedTriggers.has(req.trigger)) {
      const reason = `trigger-${req.trigger}-cannot-authorize-user-work-deletion`;
      return { allowed: false, action: "park", reason };
    }

    if (req.trigger === "force-reset") {
      return { allowed: true, reason: "explicit-operator-force-reset" };
    }

    if (req.trigger === "parked-expired" && this.config.allowParkedExpiryDelete) {
      return { allowed: true, reason: "parked-ttl-expired-policy" };
    }

    if (req.hasRepo === false && this.config.allowNonRepoDelete) {
      return { allowed: true, reason: "non-repo-scratch-explicit-cleanup" };
    }

    if (req.reachable === false) {
      return { allowed: false, action: "park", reason: "vm-not-running-cannot-verify-publication" };
    }
    if (!req.workdir) {
      return { allowed: false, action: "park", reason: "missing-workdir-for-publication-check" };
    }

    let execRes: { exitCode: number | null; stdout: string; stderr: string };
    try {
      execRes = await this.provider.exec(req.sandboxId, buildPublicationVerificationScript(req.workdir), 45);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { allowed: false, action: "park", reason: `verification-exec-failed:${msg.slice(0, 120)}` };
    }

    const parsed = parsePublicationVerificationOutput(execRes.stdout, execRes.exitCode);
    if (!parsed.ok) {
      return { allowed: false, action: "park", reason: `publication-unverified:${parsed.reason}` };
    }

    const record: PublicationRecord = {
      sandboxId: req.sandboxId,
      project: req.project ?? "unknown",
      threadIds: req.threadIds ?? [],
      workdir: req.workdir,
      remoteUrl: redactForLog(parsed.remoteUrl, 500),
      branch: parsed.branch,
      localSha: parsed.localSha,
      remoteSha: parsed.remoteSha,
      verifiedAt: new Date().toISOString(),
      trigger: req.trigger,
    };
    this.persistRecord(record);
    return { allowed: true, reason: "publication-verified", publicationRecord: record };
  }
}
