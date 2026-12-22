# InstaBox + Bouncer + Subscription-First Auth Guide

This fork (**[`thelaggingway/t3-instabox-sentinel`](https://github.com/thelaggingway/t3-instabox-sentinel)**, forked from [`OmarAlex24/t3-boat-sentinel`](https://github.com/OmarAlex24/t3-boat-sentinel)) turns [T3 Code](https://t3.codes) + [InstaBox](https://instabox.sh) into a **1-paired-environment → 1-disposable-VM-per-thread** cloud coding setup with:

- **Zero per-project snapshot bakes (`base-only` provisioning):** every new thread boots from one credential-free `base-t3` snapshot, clones the repo on demand, and checks out an isolated branch.
- **Subscription-first multi-agent auth (zero OAuth scrapers / ban-risk proxies, zero baked secrets):**
  - **Claude Code (Claude Max):** official `claude setup-token` (`CLAUDE_CODE_OAUTH_TOKEN`) delivered via **InstaBox Org Secrets** (`--ai anthropic`) directly to `api.anthropic.com` — never routed through a reverse proxy, never baked into snapshots.
  - **Antigravity (`agy`) & Codex (ChatGPT subscription):** sign in once via T3 Code's Provider Settings; Sentinel captures the session into an isolated host store (`0700`/`0600`, completely separate from any standalone CLI logins on the Sentinel host) and stages it into each VM's `/dev/shm` tmpfs. Includes a **quiet-window Codex pre-refresher** (`codex app-server` `account/read { refreshToken: true }`) that only refreshes when 0 VMs are running and the token is aging.
  - **Pi, OpenCode (via Bifrost / OpenAI-compatible gateway) & GitHub (`git` + `gh`):** short-lived per-VM **delegated Ed25519 [Bouncer](https://github.com/thelaggingway/bouncer) tokens** (`gwt1.*`) minted offline on Sentinel, injected strictly into `/dev/shm/.t3-sentinel-auth/bouncer/` (`0700`/`0600` tmpfs) — real API keys and GitHub PATs never enter a VM and never touch `~/.gitconfig`.
- **Fail-closed Publication-Verified Deletion Gate + Scope-Split InstaBox Keys:** Sentinel's runtime InstaBox API key omits `machines:delete`; explicit archive deletion uses a separate `INSTABOX_DELETE_API_KEY` only after verifying clean worktrees, no stashes, no unpushed commits, and a matching `git ls-remote` SHA (writing a durable `PublicationRecord` to disk).
- **App-aware idle sleep + outage backstop:** 10-minute idle suspend with ~2s memory-preserving resume, plus InstaBox's native 30-minute `autoSuspendAfterSeconds` backstop.

---

## Architecture

```text
T3 Code Desktop / Mobile / Linked Environments
   │  wss://instabox.example.com       (paired ONCE — no Cloudflare Access gate)
   │  https://instabox-ctrl.example.com (Admin UI — Cloudflare Access + origin RS256 JWT;
   │                                     explicit Access Bypass on /internal/watchdog)
   ▼
Sentinel Host (~40 MB RAM, zero project code runs here)
   ├── cloudflared tunnel → http://127.0.0.1:8080
   ├── t3-sentinel (Hub Multiplexer + State/Thread Cache)
   │     ├── Caches thread histories, diffs, images & sidebar shells on Sentinel
   │     ├── Isolated OAuth store (<stateDir>/credentials/{antigravity,codex}/)
   │     ├── Quiet-window Codex pre-refresher (runs only when 0 VMs are active)
   │     ├── Delegated Ed25519 Bouncer token signer (offline, project-scoped, 12h TTL)
   │     ├── Fail-closed PublicationDeletionGate (quarantine | verified)
   │     └── Scope-split InstaBox keys (runtime key: no delete; delete key: archive only)
   ▼
Disposable InstaBox VMs (`4cpu-8gb`, restored from credential-free `base-t3`)
   ├── /dev/shm/.t3-sentinel-auth/ (RAM-only tmpfs — never persisted into snapshots)
   │     ├── instabox-secrets.systemd   (bridged from /run/instabox/secrets/env)
   │     ├── bouncer/{env.systemd,env.sh,gitconfig,opencode.json,pi-models.json,shims/gh}
   │     └── symlinked Antigravity & Codex OAuth files
   ├── Direct to api.anthropic.com (Claude Max via InstaBox Org Secrets)
   ├── Direct to Bouncer gwd :8443 (https://proxy.example.com:8443)
   │     ├── Bypasses InstaBox's port-443 transparent proxy burst limit & Cloudflare
   │     ├── Git reverse mode (/t/<gwt1>/p/GH_TOKEN/) + scoped `gh` MITM shim
   │     └── Bifrost reverse mode (/t/<gwt1>/p/BIFROST_API_KEY/v1)
   │           └── Optional local loopback tie-up on gateway host:
   │               gwd --local-upstream api.example.com/v1/models=http://127.0.0.1:9092
   │               gwd --local-upstream api.example.com=http://127.0.0.1:8083
   └── t3code.service + watchdog.mjs (10m idle sleep; live boot progress in T3 UI)
```

---

## Auth Matrix

| Provider | Auth Mechanism | Secret Storage | Rotation |
|---|---|---|---|
| **Claude Code (Claude Max)** | Official `claude setup-token` (`CLAUDE_CODE_OAUTH_TOKEN`) via InstaBox Org Secrets (`--ai anthropic`), talking directly to `api.anthropic.com` | InstaBox Org Secrets → bridged into VM `/dev/shm/.t3-sentinel-auth/instabox-secrets.systemd` | `claude setup-token` → `instabox secrets set CLAUDE_CODE_OAUTH_TOKEN --ai anthropic` |
| **Antigravity (`agy`)** | Reusable Google OAuth (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`) via `t3.persistProviderSessions: [antigravity]` | `<stateDir>/credentials/antigravity/` on Sentinel → staged into VM `/dev/shm` | Sign out → sign in once in T3 Provider Settings |
| **Codex (ChatGPT sub)** | Official `codex` OAuth via `t3.persistProviderSessions: [codex]` + quiet-window pre-refresher (`codexPreRefresh`) | `<stateDir>/credentials/codex/` on Sentinel → staged into VM `/dev/shm` | Sign out → sign in once in T3 Provider Settings |
| **Pi & OpenCode (Bifrost / OpenAI-compatible)** | Delegated Ed25519 Bouncer `gwt1` token (`12h` TTL) + live `/v1/models` hydration on every boot/resume into `/dev/shm` `pi-models.json` & `opencode.json` + secret-free dynamic plugins | Sealed in Bouncer (`BIFROST_API_KEY`); VMs hold only placeholder `gw_ph_BIFROST_API_KEY` | Rotate `BIFROST_API_KEY` in Bouncer Admin |
| **GitHub (`git` + `gh`)** | Bouncer reverse mode via `/dev/shm` `GIT_CONFIG_GLOBAL` + scoped `gh` MITM shim (`:8443`, no global `HTTPS_PROXY`, `~/.gitconfig` stays clean) | Sealed in Bouncer (`GH_TOKEN`, must grant private repo `Contents: Read and write` if cloning private repos) | Rotate `GH_TOKEN` in Bouncer Admin |

---

## Hard-Won Production Lessons & Fixes Built Into This Fork

Running 1-thread-1-VM on InstaBox in production surfaced several non-obvious edge cases that are permanently solved in this fork:

1. **InstaBox Port-443 Transparent Proxy Burst Limit:**
   When InstaBox Org Secrets (`--secrets CLAUDE_CODE_OAUTH_TOKEN`) are attached to a VM, InstaBox intercepts **all** outbound port-443 TCP connections through its host-side transparent proxy. Rapid port-443 bursts at VM boot (e.g. model catalog hydration + agent API calls) can trip a per-VM burst limit and return immediate TCP RST / `ECONNRESET` across port-443 hosts for ~15–30s.
   - **Fix:** Point `bouncer.reverseUrl` directly at Bouncer's non-443 TLS listener (e.g. `https://proxy.example.com:8443`). That bypasses both InstaBox's port-443 proxy and Cloudflare while leaving port-443 headroom free for Claude Max, Codex, and Antigravity.

2. **InstaBox Org Secrets + `systemd --user`:**
   InstaBox writes org secrets to `/run/instabox/secrets/env` with shell `export KEY=VALUE` lines, which login shells source but `systemd --user` `EnvironmentFile=` rejects/ignores.
   - **Fix (`src/bouncer.ts`):** On every boot/resume, Sentinel strips `export ` into `/dev/shm/.t3-sentinel-auth/instabox-secrets.systemd` (`0600` tmpfs) and loads it into `t3code.service.d/bouncer-env.conf`.

3. **Local Bouncer ↔ Gateway Loopback Tie-Up (`gwd --local-upstream`):**
   If Bouncer and your LLM gateway (e.g. Bifrost + a `/v1/models` metadata server) live on the same gateway host, [`thelaggingway/bouncer`](https://github.com/thelaggingway/bouncer) adds repeatable `--local-upstream host[/path]=http://127.0.0.1:port` flags. Requests jump over local loopback (~0.1 ms, zero Cloudflare hairpin) while keeping Bouncer's public-IP SSRF guard 100% intact for all other destinations and blind `CONNECT` tunnels.

4. **User-Owned `/opt/npm` in `base-t3` (Fixes `EACCES` on 1-Click Updates):**
   Installing global npm CLIs (`@earendil-works/pi-coding-agent`, etc.) with `sudo npm install -g --prefix /opt/npm` leaves `/opt/npm` owned by `root`, causing T3 Code's 1-click provider updates to fail with `EACCES`.
   - **Fix:** Run `sudo chown -R <vm-user>:<vm-user> /opt/npm` before saving `base-t3`, and install `@earendil-works/pi-coding-agent` (not `@mariozechner/pi-coding-agent`) for T3 Code compatibility.

5. **Ephemeral `gitconfig` Quoting & Non-Interactive `exec` Sourcing:**
   - Git treats unquoted `;` in `gitconfig` as an inline comment; `src/bouncer.ts` double-quotes the credential helper and scopes it to the Bouncer reverse origin so private-repo `git clone` and `git push` authenticate cleanly.
   - Non-interactive `instabox exec` sessions exit `~/.bashrc` early before interactive hooks; both `base-only` cloning (`src/lifecycle.ts`) and `PublicationDeletionGate` (`src/deletion-gate.ts`) explicitly source `/dev/shm/.t3-sentinel-auth/bouncer/env.sh` before running `git`.
   - Any failed `base-only` clone error passes through `redactForLog` so per-VM `gwt1` tokens in reverse URLs are never exposed in logs or UI errors.

6. **Fail-Closed Deletion Safety & Scope-Split InstaBox Keys:**
   - Start in `deletionGate.mode: quarantine` while validating, then flip to `deletionGate.mode: verified`.
   - Mint **two** InstaBox API keys: `INSTABOX_API_KEY` (`machines:read,machines:write,images:read` — zero delete permissions) and `INSTABOX_DELETE_API_KEY` (`machines:read,machines:delete`).
   - Bake builders force `vault: false, secrets: []` and run `buildBouncerBakeCleanupScript()` before snapshotting so zero credentials ever land in `base-t3`.

---

## Example `sentinel.yaml` (Sanitized)

```yaml
controlHost: instabox-ctrl.example.com
controlSecret: ${CONTROL_SECRET}
stateDir: /path/to/state/t3-sentinel

provider:
  type: instabox
  apiKey: ${INSTABOX_API_KEY}             # machines:read,machines:write,images:read (no delete)
  deleteApiKey: ${INSTABOX_DELETE_API_KEY} # machines:read,machines:delete (deletion gate only)
  secrets:
    - CLAUDE_CODE_OAUTH_TOKEN
  autoSuspendAfterSeconds: 1800           # 30m native InstaBox outage backstop

hub:
  enabled: true
  host: instabox.example.com
  label: InstaBox
  maxSandboxes: 12
  maxParkedSandboxes: 8
  preview:
    mode: desktop-proxy

boat:
  sandboxPrefix: t3s-ib
  defaultSize: 4cpu-8gb
  baseSnapshot: base-t3
  provisioningMode: base-only
  sleepAfterSecs: 600                     # 10m app-aware idle sleep
  archiveGraceSecs: 20
  archiveAction: delete
  settleAction: park
  parkedTtlHours: 48
  deleteWhen: archived-or-settled

t3:
  channel: nightly
  version: latest
  persistProviderSessions:
    - antigravity
    - codex

bouncer:
  enabled: true
  project: instabox-t3
  controlKeyFile: /path/to/config/bouncer-control.key
  reverseUrl: https://proxy.example.com:8443 # direct non-443 gwd TLS bypasses InstaBox :443 burst limit
  proxyUrl: https://proxy.example.com:8443   # scoped `gh` MITM shim
  tokenTtlSecs: 43200                        # 12h per-VM TTL (under 24h delegated key cap)
  githubSecret: GH_TOKEN
  shims:
    - gh
  bifrost:
    providerId: bifrost
    secretName: BIFROST_API_KEY

codexPreRefresh:
  enabled: true
  maxAgeHours: 96
  checkIntervalMins: 60

deletionGate:
  mode: verified                             # start with `quarantine`, flip to `verified` after canary
  quarantineOrphans: true
  allowVerifiedArchiveDelete: true
  allowParkedExpiryDelete: true
  allowNonRepoDelete: true

security:
  cloudflareAccess:
    teamDomain: your-team.cloudflareaccess.com
    aud: your-cloudflare-access-aud-tag

projects:
  scratch:
    kind: scratch
    workdir: /home/user
```

---

## Setup Checklist

1. **Bouncer (on your gateway host):**
   - Run `gwcp` + `gwd` (optionally with `--local-upstream` if co-located with Bifrost).
   - Add `GH_TOKEN` (with private repo `Contents: Read and write` if cloning private repos) and `BIFROST_API_KEY` to project `instabox-t3`.
   - Generate Sentinel's delegated Ed25519 control keypair and authorize its public key on `gwcp`:
     ```bash
     gwctl control add <sentinel-ed25519-pub-base64> --projects instabox-t3 --max-ttl 24h
     ```
2. **InstaBox Org Secret (Claude Max):**
   ```bash
   claude setup-token
   instabox secrets set CLAUDE_CODE_OAUTH_TOKEN --ai anthropic
   ```
3. **Cloudflare Tunnel & Access:**
   - Route `instabox.example.com` → `http://127.0.0.1:8080` (**no** Cloudflare Access gate — T3 Code uses pairing + bearer tokens).
   - Route `instabox-ctrl.example.com` → `http://127.0.0.1:8080` (**protected** by Cloudflare Access + `security.cloudflareAccess` in `sentinel.yaml`).
   - Add an explicit Cloudflare Access **Bypass** application for `instabox-ctrl.example.com/internal/watchdog` (per-VM bearer-signed heartbeats).
4. **Bake credential-free `base-t3` (`4cpu-8gb`):**
   - Build a clean `universal` snapshot with `--no-vault --secrets none`, install `t3`, `@earendil-works/pi-coding-agent`, `agy`, `opencode`, `claude`, `codex`, run `sudo chown -R <user>:<user> /opt/npm`, run `buildBouncerBakeCleanupScript()`, and snapshot as `base-t3`.
5. **Pair once & sign in once:**
   - Run `bun run sentinel pair hub` and pair `https://instabox.example.com` in T3 Desktop, T3 Mobile, and any linked T3 Code servers.
   - Sign in once to Antigravity and Codex in the InstaBox environment's Provider Settings; Sentinel captures them into `<stateDir>/credentials/`.
6. **Validate with the 8–10 VM concurrency canary:**
   ```bash
   SENTINEL_CONFIG=/path/to/sentinel.yaml bun run scripts/canary-fleet.ts --count 8 --size 4cpu-8gb --snapshot base-t3
   ```
   Verifies unique machine IDs, `systemd-user` health, staggered suspend/resume while sibling VMs stay active, single-VM teardown with peers unaffected, and zero leftover VMs.
