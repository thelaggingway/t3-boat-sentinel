import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexQuietPreRefresher, readCodexAuthFreshnessMs } from "./codex-prerefresh.ts";

describe("CodexQuietPreRefresher", () => {
  test("skips when VMs are running or token is fresh, and refreshes atomically when quiet and stale", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t3s-codex-pre-"));
    try {
      const authPath = join(dir, "auth.json");
      const now = Date.parse("2026-12-21T12:00:00Z");
      const staleIso = "2026-12-15T12:00:00Z"; // 6 days old (> 4d threshold)
      const freshIso = "2026-12-21T12:00:00Z";

      writeFileSync(
        authPath,
        JSON.stringify({
          last_refresh: staleIso,
          tokens: { access_token: "acc_old", refresh_token: "ref_old" },
        }),
        { mode: 0o600 },
      );

      let runningVms = 2;
      let calls = 0;
      const refresher = new CodexQuietPreRefresher(
        { enabled: true, authFilePath: authPath, maxAgeDays: 4 },
        () => runningVms,
        async (stageDir) => {
          calls++;
          writeFileSync(
            join(stageDir, "auth.json"),
            JSON.stringify({
              last_refresh: freshIso,
              tokens: { access_token: "acc_new", refresh_token: "ref_new" },
            }),
            { mode: 0o600 },
          );
        },
        () => now,
      );

      // Refuses to refresh while any VM is running
      expect(await refresher.maybeRefresh()).toEqual({ status: "skipped", reason: "vms-running" });
      expect(calls).toBe(0);

      // Quiet window: refreshes and writes updated auth.json atomically
      runningVms = 0;
      const res = await refresher.maybeRefresh();
      expect(res).toEqual({ status: "refreshed", previousFreshness: staleIso, newFreshness: freshIso });
      expect(calls).toBe(1);
      const updated = JSON.parse(readFileSync(authPath, "utf8")) as { tokens: { access_token: string } };
      expect(updated.tokens.access_token).toBe("acc_new");

      // Immediately after refresh, skips as fresh
      expect(await refresher.maybeRefresh()).toEqual({ status: "skipped", reason: "fresh" });
      expect(calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readCodexAuthFreshnessMs rejects auth.json missing refresh_token", () => {
    const parsed = readCodexAuthFreshnessMs(JSON.stringify({ tokens: { access_token: "only_access" } }));
    expect(parsed.valid).toBe(false);
  });
});
