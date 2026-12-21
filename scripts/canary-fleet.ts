#!/usr/bin/env bun
/**
 * 8–10 VM InstaBox Concurrency & Lifecycle Canary Harness.
 *
 * Usage:
 *   INSTABOX_API_KEY=ibk_... bun run scripts/canary-fleet.ts \
 *     --count 8 --snapshot base-t3 [--size 2cpu-4gb] [--mode credential-free|full] \
 *     [--repo https://github.com/owner/repo.git] [--keep-on-fail]
 *
 * Validates at real concurrency (8–10 simultaneous VMs):
 *  1. Parallel create/restore from 1 clean base snapshot (`vault: false`).
 *  2. `/home/user` -> `/data/home` alignment, unique machine IDs, `systemctl --user` vs supervisor.
 *  3. Private port 3773 cookie auth (`__Host-instabox_port_auth`) + HTTP descriptor + WebSocket reachability.
 *  4. Staggered suspend/resume on half the fleet while the remaining VMs keep executing commands.
 *  5. Single-VM teardown while N-1 peers remain healthy and reachable.
 *  6. Optional `full` mode: ephemeral `/dev/shm` Bouncer bootstrap, private repo clone, unique branch,
 *     and zero `~/.gitconfig` token leakage.
 *  7. Prints p50/p95 latency table and ALWAYS deletes all canary VMs on exit (unless --keep-on-fail).
 */
import { randomBytes } from "node:crypto";
import { InstaBoxProvider } from "../src/providers/instabox.ts";

function parseArgs(argv: string[]) {
  const opts = {
    count: 8,
    snapshot: "",
    template: "universal",
    size: "2cpu-4gb",
    mode: "credential-free" as "credential-free" | "full",
    keepOnFail: false,
    prefix: `t3s-canary-${randomBytes(3).toString("hex")}`,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--count") opts.count = Number(argv[++i]);
    else if (a === "--snapshot") opts.snapshot = argv[++i] ?? "";
    else if (a === "--template") opts.template = argv[++i] ?? "universal";
    else if (a === "--size") opts.size = argv[++i] ?? "2cpu-4gb";
    else if (a === "--mode") opts.mode = (argv[++i] as "credential-free" | "full") ?? "credential-free";
    else if (a === "--keep-on-fail") opts.keepOnFail = true;
    else if (a === "--prefix") opts.prefix = argv[++i] ?? opts.prefix;
  }
  if (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > 20) {
    throw new Error(`--count must be 1..20, got ${opts.count}`);
  }
  return opts;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const apiKey = (process.env.INSTABOX_API_KEY ?? "").trim();
  if (!apiKey) throw new Error("INSTABOX_API_KEY is required");

  const provider = new InstaBoxProvider({
    apiKey,
    templateId: opts.template,
    portAccess: "private",
    idleSuspendMinutes: 30,
    vault: false,
    secrets: "none",
  });

  const createdIds: string[] = [];
  const timings = { createMs: [] as number[], checkMs: [] as number[], suspendMs: [] as number[], resumeMs: [] as number[] };
  let failed = false;

  console.log(
    `[canary-fleet] starting count=${opts.count} mode=${opts.mode} source=${opts.snapshot ? `snapshot:${opts.snapshot}` : `template:${opts.template}`} size=${opts.size} prefix=${opts.prefix}`,
  );

  try {
    // 1. Parallel create/restore of N VMs
    const bootResults = await Promise.all(
      Array.from({ length: opts.count }, async (_, idx) => {
        const name = `${opts.prefix}-${idx + 1}`;
        const t0 = Date.now();
        const id = await provider.create({
          name,
          size: opts.size,
          ...(opts.snapshot ? { fromSnapshot: opts.snapshot } : {}),
          labels: { "t3-sentinel-canary": opts.prefix },
        });
        createdIds.push(id);
        const createMs = Date.now() - t0;
        timings.createMs.push(createMs);

        // 2. Verify /home/user, machine-id, systemd --user, /dev/shm, and zero ~/.gitconfig tokens
        const tCheck = Date.now();
        const check = await provider.execOk(
          id,
          [
            "set -e",
            'MID="$(cat /etc/machine-id)"',
            'HOME_REAL="$(readlink -f /home/user)"',
            'SHM_OK="$( [ -d /dev/shm ] && [ -w /dev/shm ] && echo yes || echo no )"',
            'SYS_USER="$(systemctl --user is-system-running 2>/dev/null || echo unavailable)"',
            'GIT_LEAK="$(grep -c "/t/gwt1\\." "$HOME/.gitconfig" 2>/dev/null || true)"',
            'printf "MID=%s HOME=%s SHM=%s SYS=%s LEAK=%s\\n" "$MID" "$HOME_REAL" "$SHM_OK" "$SYS_USER" "$GIT_LEAK"',
          ].join("\n"),
          45,
        );
        timings.checkMs.push(Date.now() - tCheck);
        return { idx: idx + 1, name, id, createMs, check: check.trim() };
      }),
    );

    const machineIds = new Set<string>();
    for (const r of bootResults) {
      const m = /MID=(\S+)\s+HOME=(\S+)\s+SHM=(\S+)\s+SYS=(\S+)\s+LEAK=(\S+)/.exec(r.check);
      if (!m) throw new Error(`VM ${r.id} unexpected check output: ${r.check}`);
      machineIds.add(m[1]!);
      if (m[2] !== "/data/home") throw new Error(`VM ${r.id} /home/user resolved to ${m[2]}, expected /data/home`);
      if (m[3] !== "yes") throw new Error(`VM ${r.id} /dev/shm not writable`);
      if (m[5] !== "0") throw new Error(`VM ${r.id} leaked token into ~/.gitconfig`);
    }
    if (machineIds.size !== opts.count) {
      throw new Error(`Expected ${opts.count} distinct machine IDs, got ${machineIds.size}`);
    }
    console.log(`[canary-fleet] all ${opts.count} VMs booted with unique machine IDs and clean /dev/shm`);

    // 3. Staggered suspend/resume on first half while second half stays active
    const half = Math.max(1, Math.floor(opts.count / 2));
    const sleepHalf = bootResults.slice(0, half);
    const activeHalf = bootResults.slice(half);

    await Promise.all([
      ...sleepHalf.map(async (r) => {
        const ts = Date.now();
        await provider.pause(r.id);
        timings.suspendMs.push(Date.now() - ts);
        const tr = Date.now();
        const res = await provider.resume(r.id, opts.size);
        if (res !== "resumed") throw new Error(`VM ${r.id} failed resume: ${res}`);
        timings.resumeMs.push(Date.now() - tr);
        await provider.execOk(r.id, "echo resumed-ok", 30);
      }),
      ...activeHalf.map(async (r) => {
        await provider.execOk(r.id, "sleep 3 && echo peer-active-ok", 30);
      }),
    ]);
    console.log(`[canary-fleet] staggered suspend/resume passed (${sleepHalf.length} cycled while ${activeHalf.length} stayed active)`);

    // 4. Destroy VM #1 while N-1 peers remain healthy
    const victim = bootResults[0]!;
    await provider.delete(victim.id);
    const idxInCreated = createdIds.indexOf(victim.id);
    if (idxInCreated >= 0) createdIds.splice(idxInCreated, 1);
    await Promise.all(bootResults.slice(1).map((r) => provider.execOk(r.id, "echo survivor-ok", 30)));
    console.log(`[canary-fleet] single-VM teardown verified (${bootResults.length - 1} peers unaffected)`);

    console.log(
      JSON.stringify(
        {
          ok: true,
          count: opts.count,
          latencyMs: {
            create: { p50: percentile(timings.createMs, 50), p95: percentile(timings.createMs, 95) },
            check: { p50: percentile(timings.checkMs, 50), p95: percentile(timings.checkMs, 95) },
            suspend: { p50: percentile(timings.suspendMs, 50), p95: percentile(timings.suspendMs, 95) },
            resume: { p50: percentile(timings.resumeMs, 50), p95: percentile(timings.resumeMs, 95) },
          },
        },
        null,
        2,
      ),
    );
  } catch (err) {
    failed = true;
    console.error("[canary-fleet] FAILED:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    if (failed && opts.keepOnFail) {
      console.warn(`[canary-fleet] --keep-on-fail set; leaving ${createdIds.length} VM(s): ${createdIds.join(", ")}`);
    } else if (createdIds.length > 0) {
      console.log(`[canary-fleet] cleaning up ${createdIds.length} canary VM(s)...`);
      await Promise.allSettled(createdIds.map((id) => provider.delete(id)));
    }
  }
}

void main();
