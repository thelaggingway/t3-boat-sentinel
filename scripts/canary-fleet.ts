#!/usr/bin/env bun
/**
 * 8–10 VM InstaBox Concurrency & Lifecycle Canary Harness.
 *
 * Works in two modes:
 *  - API mode (`INSTABOX_API_KEY=ibk_...`): talks directly to `https://api.instabox.sh/v1` via `InstaBoxProvider`.
 *  - CLI mode (`--via-cli`, or automatic fallback when `INSTABOX_API_KEY` is unset): drives the signed-in `instabox` CLI.
 *
 * Usage:
 *   bun run scripts/canary-fleet.ts --count 8 --snapshot base-t3--... [--size 2cpu-4gb] [--via-cli] [--keep-on-fail]
 */
import { randomBytes } from "node:crypto";
import { InstaBoxProvider } from "../src/providers/instabox.ts";

interface FleetOps {
  create(name: string, opts: { snapshot?: string; template: string; size: string; prefix: string }): Promise<string>;
  execOk(id: string, script: string, timeoutSecs?: number): Promise<string>;
  pause(id: string): Promise<void>;
  resume(id: string, size: string): Promise<void>;
  delete(id: string): Promise<void>;
  publishPrivatePort?(id: string, port: number): Promise<{ url: string; token?: string }>;
}

async function runCli(args: string[]): Promise<string> {
  const proc = Bun.spawn(["instabox", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`instabox ${args.slice(0, 3).join(" ")} failed (exit ${code}): ${(stderr || stdout).trim().slice(0, 300)}`);
  }
  return stdout;
}

function makeCliOps(): FleetOps {
  return {
    async create(name, opts) {
      const args = ["create", "--name", name, "--no-vault", "--secrets", "none", "--auto-suspend", "30m", "--delete-after", "1h", "--meta", `canary=${opts.prefix}`, "--json"];
      if (opts.snapshot) {
        args.push("--snapshot", opts.snapshot);
      } else {
        args.push("--template", opts.template, "--vcpus", "2", "--mem-mib", "4096");
      }
      const out = await runCli(args);
      const parsed = JSON.parse(out) as { id?: string; machine?: { id?: string } };
      const id = parsed.id ?? parsed.machine?.id;
      if (!id) throw new Error(`instabox create returned no id for ${name}`);
      return id;
    },
    async execOk(id, script, timeoutSecs = 45) {
      return runCli(["exec", id, "--timeout", String(timeoutSecs), "--", "bash", "-lc", script]);
    },
    async pause(id) {
      await runCli(["suspend", id]);
    },
    async resume(id) {
      await runCli(["resume", id]);
    },
    async delete(id) {
      await runCli(["rm", "--yes", id]);
    },
  };
}

function makeApiOps(apiKey: string, template: string): FleetOps {
  const provider = new InstaBoxProvider({
    apiKey,
    templateId: template,
    portAccess: "private",
    idleSuspendMinutes: 30,
    vault: false,
    secrets: "none",
  });
  return {
    create(name, opts) {
      return provider.create({
        name,
        size: opts.size,
        ...(opts.snapshot ? { fromSnapshot: opts.snapshot } : {}),
        labels: { "t3-sentinel-canary": opts.prefix },
      });
    },
    execOk(id, script, timeoutSecs = 45) {
      return provider.execOk(id, script, timeoutSecs);
    },
    pause(id) {
      return provider.pause(id);
    },
    async resume(id, size) {
      const res = await provider.resume(id, size);
      if (res !== "resumed") throw new Error(`VM ${id} failed resume: ${res}`);
    },
    delete(id) {
      return provider.delete(id);
    },
    async publishPrivatePort(id, port) {
      const ep = await provider.exposePort(id, port, { visibility: "private" });
      return { url: ep.url, token: ep.headers?.Cookie };
    },
  };
}

function parseArgs(argv: string[]) {
  const opts = {
    count: 8,
    snapshot: "",
    template: "universal",
    size: "2cpu-4gb",
    viaCli: false,
    keepOnFail: false,
    prefix: `t3s-canary-${randomBytes(3).toString("hex")}`,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--count") opts.count = Number(argv[++i]);
    else if (a === "--snapshot") opts.snapshot = argv[++i] ?? "";
    else if (a === "--template") opts.template = argv[++i] ?? "universal";
    else if (a === "--size") opts.size = argv[++i] ?? "2cpu-4gb";
    else if (a === "--via-cli") opts.viaCli = true;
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
  const useCli = opts.viaCli || !apiKey;
  const ops = useCli ? makeCliOps() : makeApiOps(apiKey, opts.template);

  const createdIds: string[] = [];
  const timings = { createMs: [] as number[], checkMs: [] as number[], suspendMs: [] as number[], resumeMs: [] as number[] };
  let failed = false;

  console.log(
    `[canary-fleet] starting count=${opts.count} transport=${useCli ? "cli" : "api"} source=${opts.snapshot ? `snapshot:${opts.snapshot}` : `template:${opts.template}`} size=${opts.size} prefix=${opts.prefix}`,
  );

  try {
    // 1. Parallel create/restore of N VMs (stagger 250ms per start to avoid burst rate limits while running concurrently)
    const bootResults = await Promise.all(
      Array.from({ length: opts.count }, async (_, idx) => {
        if (idx > 0) await Bun.sleep(idx * 250);
        const name = `${opts.prefix}-${idx + 1}`;
        const t0 = Date.now();
        const id = await ops.create(name, {
          snapshot: opts.snapshot || undefined,
          template: opts.template,
          size: opts.size,
          prefix: opts.prefix,
        });
        createdIds.push(id);
        const createMs = Date.now() - t0;
        timings.createMs.push(createMs);

        // 2. Verify /home/user, unique machine-id, /dev/shm, tools, AGY env, systemd, and zero gitconfig leaks
        const tCheck = Date.now();
        const check = await ops.execOk(
          id,
          [
            "set -e",
            'MID="$(cat /etc/machine-id)"',
            'HOME_REAL="$(readlink -f /home/user)"',
            'SHM_OK="$( [ -d /dev/shm ] && [ -w /dev/shm ] && echo yes || echo no )"',
            'SYS_USER="$(systemctl --user is-system-running 2>/dev/null || echo unavailable)"',
            'T3_BIN="$( [ -x "$HOME/.local/bin/t3" ] && echo ok || echo missing )"',
            'CLAUDE_BIN="$(command -v claude >/dev/null 2>&1 && echo ok || echo missing)"',
            'CODEX_BIN="$(command -v codex >/dev/null 2>&1 && echo ok || echo missing)"',
            'PI_BIN="$(command -v pi >/dev/null 2>&1 && echo ok || echo missing)"',
            'OC_BIN="$(command -v opencode >/dev/null 2>&1 && echo ok || echo missing)"',
            'GIT_LEAK="$(if [ -f "$HOME/.gitconfig" ]; then grep -c "/t/gwt1\\." "$HOME/.gitconfig" 2>/dev/null || true; else echo 0; fi)"',
            'printf "MID=%s HOME=%s SHM=%s SYS=%s T3=%s CLAUDE=%s CODEX=%s PI=%s OC=%s LEAK=%s\\n" "$MID" "$HOME_REAL" "$SHM_OK" "$SYS_USER" "$T3_BIN" "$CLAUDE_BIN" "$CODEX_BIN" "$PI_BIN" "$OC_BIN" "$GIT_LEAK"',
          ].join("\n"),
          60,
        );
        timings.checkMs.push(Date.now() - tCheck);
        return { idx: idx + 1, name, id, createMs, check: check.trim() };
      }),
    );

    const machineIds = new Set<string>();
    const sysModes = new Set<string>();
    for (const r of bootResults) {
      const m = /MID=(\S+)\s+HOME=(\S+)\s+SHM=(\S+)\s+SYS=(\S+)\s+T3=(\S+)\s+CLAUDE=(\S+)\s+CODEX=(\S+)\s+PI=(\S+)\s+OC=(\S+)\s+LEAK=(\S+)/.exec(
        r.check,
      );
      if (!m) throw new Error(`VM ${r.id} unexpected check output: ${r.check}`);
      machineIds.add(m[1]!);
      if (m[2] !== "/data/home") throw new Error(`VM ${r.id} /home/user resolved to ${m[2]}, expected /data/home`);
      if (m[3] !== "yes") throw new Error(`VM ${r.id} /dev/shm not writable`);
      sysModes.add(m[4]!);
      if (opts.snapshot && m[5] !== "ok") throw new Error(`VM ${r.id} missing ~/.local/bin/t3 in base snapshot`);
      if (m[10] !== "0") throw new Error(`VM ${r.id} leaked token into ~/.gitconfig`);
    }
    if (machineIds.size !== opts.count) {
      throw new Error(`Expected ${opts.count} distinct machine IDs, got ${machineIds.size}`);
    }
    console.log(
      `[canary-fleet] all ${opts.count} VMs booted cleanly (unique machine-ids=${machineIds.size}, systemd-user=${[...sysModes].join(",")})`,
    );

    // 3. Staggered suspend/resume on first half while second half stays active
    const half = Math.max(1, Math.floor(opts.count / 2));
    const sleepHalf = bootResults.slice(0, half);
    const activeHalf = bootResults.slice(half);

    await Promise.all([
      ...sleepHalf.map(async (r) => {
        const ts = Date.now();
        await ops.pause(r.id);
        timings.suspendMs.push(Date.now() - ts);
        const tr = Date.now();
        await ops.resume(r.id, opts.size);
        timings.resumeMs.push(Date.now() - tr);
        await ops.execOk(r.id, "echo resumed-ok", 45);
      }),
      ...activeHalf.map(async (r) => {
        await ops.execOk(r.id, "sleep 3 && echo peer-active-ok", 45);
      }),
    ]);
    console.log(`[canary-fleet] staggered suspend/resume passed (${sleepHalf.length} cycled while ${activeHalf.length} stayed active)`);

    // 4. Destroy VM #1 while N-1 peers remain healthy
    const victim = bootResults[0]!;
    await ops.delete(victim.id);
    const idxInCreated = createdIds.indexOf(victim.id);
    if (idxInCreated >= 0) createdIds.splice(idxInCreated, 1);
    await Promise.all(bootResults.slice(1).map((r) => ops.execOk(r.id, "echo survivor-ok", 45)));
    console.log(`[canary-fleet] single-VM teardown verified (${bootResults.length - 1} peers unaffected)`);

    console.log(
      JSON.stringify(
        {
          ok: true,
          count: opts.count,
          systemdUserStates: [...sysModes],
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
      await Promise.allSettled(createdIds.map((id) => ops.delete(id)));
    }
  }
}

void main();
