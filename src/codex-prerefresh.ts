import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Quiet-window pre-refresher for Codex ChatGPT subscription `auth.json`.
 *
 * Why this exists:
 * - Codex 0.179.0 uses single-use rotating `refresh_token`s and proactively refreshes
 *   5 min before JWT expiry (~10d) or 8 days after `last_refresh`.
 * - Disposable thread VMs live for minutes to hours. If Lucky Fox refreshes the stored
 *   `auth.json` once during a quiet window (0 running Codex VMs) whenever `last_refresh`
 *   exceeds `maxAgeDays` (default 4 days), newly spawned VMs receive a fresh ~10-day token
 *   and never cross the refresh threshold during normal concurrent runs.
 * - Uses the official `codex app-server` `account/read { refreshToken: true }` RPC over
 *   stdio against an isolated temp `CODEX_HOME` — zero third-party proxies.
 */

export interface CodexPreRefreshConfig {
  enabled: boolean;
  /** Path to Sentinel's stored Codex `auth.json` (`<stateDir>/credentials/codex/auth.json`). */
  authFilePath: string;
  /** Refresh whenever `last_refresh` (or JWT `iat`) is older than this many days (default 4). */
  maxAgeDays?: number;
  /** Path to the official `codex` binary on the Sentinel host (default "codex"). */
  codexBin?: string;
  /** Timeout for the `codex app-server` refresh handshake (default 30s). */
  timeoutMs?: number;
}

export type CodexPreRefreshResult =
  | { status: "skipped"; reason: "disabled" | "missing-file" | "vms-running" | "fresh" | "in-flight" }
  | { status: "refreshed"; previousFreshness: string | null; newFreshness: string | null }
  | { status: "failed"; reason: string };

export function readCodexAuthFreshnessMs(raw: string): { iso: string | null; ms: number | null; valid: boolean } {
  try {
    const parsed = JSON.parse(raw) as {
      last_refresh?: unknown;
      tokens?: { access_token?: unknown; refresh_token?: unknown } | null;
      OPENAI_API_KEY?: unknown;
    };
    if (!parsed || typeof parsed !== "object") return { iso: null, ms: null, valid: false };
    const tokens = parsed.tokens;
    const valid = !!(
      tokens &&
      typeof tokens.access_token === "string" &&
      tokens.access_token.trim().length > 0 &&
      typeof tokens.refresh_token === "string" &&
      tokens.refresh_token.trim().length > 0
    );
    if (!valid) return { iso: null, ms: null, valid: false };
    if (typeof parsed.last_refresh === "string") {
      const ms = Date.parse(parsed.last_refresh);
      if (!Number.isNaN(ms)) return { iso: parsed.last_refresh, ms, valid: true };
    }
    const seg = String(tokens.access_token).split(".")[1];
    if (seg) {
      const jwt = JSON.parse(Buffer.from(seg, "base64url").toString("utf8")) as { iat?: unknown };
      if (typeof jwt.iat === "number" && Number.isFinite(jwt.iat) && jwt.iat > 0) {
        const ms = jwt.iat * 1000;
        return { iso: new Date(ms).toISOString(), ms, valid: true };
      }
    }
    return { iso: null, ms: null, valid: true };
  } catch {
    return { iso: null, ms: null, valid: false };
  }
}

export type CodexRefreshRunner = (codexHomeDir: string, codexBin: string, timeoutMs: number) => Promise<void>;

/** Drives official `codex app-server` over stdio to execute `account/read { refreshToken: true }`. */
export const defaultCodexAppServerRefresh: CodexRefreshRunner = (codexHomeDir, codexBin, timeoutMs) =>
  new Promise((resolve, reject) => {
    const child = spawn(codexBin, ["app-server"], {
      env: { ...process.env, CODEX_HOME: codexHomeDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let done = false;
    let buf = "";
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error(`codex app-server refresh timed out after ${timeoutMs}ms`)), timeoutMs);

    const send = (msg: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    child.on("error", (err) => finish(err));
    child.on("exit", (code) => {
      if (!done) finish(new Error(`codex app-server exited unexpectedly (code=${code ?? "null"})`));
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) return finish(new Error("codex app-server initialize rejected"));
          send({ jsonrpc: "2.0", method: "initialized", params: {} });
          send({ jsonrpc: "2.0", id: 2, method: "account/read", params: { refreshToken: true } });
        } else if (msg.id === 2) {
          if (msg.error) return finish(new Error("codex account/read refreshToken failed"));
          return finish();
        }
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "t3-sentinel-prerefresh", version: "1.0.0" }, capabilities: {} },
    });
  });

export class CodexQuietPreRefresher {
  private inFlight: Promise<CodexPreRefreshResult> | null = null;
  private readonly maxAgeMs: number;
  private readonly codexBin: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly cfg: CodexPreRefreshConfig,
    private readonly getRunningCodexVms: () => number,
    private readonly runner: CodexRefreshRunner = defaultCodexAppServerRefresh,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.maxAgeMs = (cfg.maxAgeDays ?? 4) * 24 * 60 * 60 * 1000;
    this.codexBin = cfg.codexBin ?? "codex";
    this.timeoutMs = cfg.timeoutMs ?? 30_000;
  }

  async maybeRefresh(): Promise<CodexPreRefreshResult> {
    if (!this.cfg.enabled) return { status: "skipped", reason: "disabled" };
    if (this.inFlight) return { status: "skipped", reason: "in-flight" };
    if (this.getRunningCodexVms() > 0) return { status: "skipped", reason: "vms-running" };
    if (!existsSync(this.cfg.authFilePath)) return { status: "skipped", reason: "missing-file" };

    const beforeRaw = readFileSync(this.cfg.authFilePath, "utf8");
    const before = readCodexAuthFreshnessMs(beforeRaw);
    if (!before.valid) return { status: "failed", reason: "stored-auth-json-not-valid-managed-oauth" };
    if (before.ms !== null && this.nowMs() - before.ms < this.maxAgeMs) {
      return { status: "skipped", reason: "fresh" };
    }

    const work = this.runIsolatedRefresh(before.iso);
    this.inFlight = work;
    try {
      return await work;
    } finally {
      this.inFlight = null;
    }
  }

  private async runIsolatedRefresh(previousFreshness: string | null): Promise<CodexPreRefreshResult> {
    const stageDir = mkdtempSync(join(tmpdir(), "t3s-codex-refresh-"));
    chmodSync(stageDir, 0o700);
    const stageAuth = join(stageDir, "auth.json");
    try {
      copyFileSync(this.cfg.authFilePath, stageAuth);
      chmodSync(stageAuth, 0o600);
      await this.runner(stageDir, this.codexBin, this.timeoutMs);
      // Re-check quiet invariant before swapping so a concurrent VM never races the write.
      if (this.getRunningCodexVms() > 0) {
        return { status: "skipped", reason: "vms-running" };
      }
      const afterRaw = readFileSync(stageAuth, "utf8");
      const after = readCodexAuthFreshnessMs(afterRaw);
      if (!after.valid) {
        return { status: "failed", reason: "refreshed-auth-json-invalid" };
      }
      const tmpTarget = join(dirname(this.cfg.authFilePath), `.auth.json.${Date.now()}.tmp`);
      writeFileSync(tmpTarget, afterRaw, { mode: 0o600 });
      chmodSync(tmpTarget, 0o600);
      renameSync(tmpTarget, this.cfg.authFilePath);
      return { status: "refreshed", previousFreshness, newFreshness: after.iso };
    } catch (err) {
      return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
}
