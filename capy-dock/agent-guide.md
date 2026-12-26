# How I gave each Capy thread its own InstaBox VM

I wanted a separate Linux machine for each coding thread without running every build on my server. I kept one [Capy Org Dock](https://docs.capy.ai/docks) connector online and put the compute on InstaBox. My Python adapter creates or wakes the VM, then starts Capy’s official sandbox image inside it. Docker runs **on the VM**, not on my connector host. I didn't need Cloudflare, inbound ports, T3 or a separate login for every thread.

**To try it, send this page to a [Capy Captain](https://docs.capy.ai/captains) or another agent.** A link is enough context. It isn't permission to spend money or change a server.

> **Agent brief:** Help me set this up as an opt-in test Dock. Start with read-only checks. Identify the intended host, existing Docks, account limits and likely costs. Review the pinned code. Ask before changing the host, creating billable resources or changing defaults. Do the work you have access to; for anything I must do, give me one exact step and its success criterion. I enter credentials privately. Stop on failure, check for orphaned VMs, and report what you verified rather than assuming the rest worked.

**What I verified:** Capy’s live Verify check created a VM, ran a command and deleted it. I also tested file persistence locally across Docker stop/start. I haven't verified a full live sleep/wake cycle, connector recovery, concurrent threads or snapshot restores. This is a community integration, not a managed service.

## 1. Where I put the connector

I chose an always-on Debian 13 x86-64 server with spare capacity and tested Capy Dock 0.14.0. One connector handles many VMs. If the host goes offline, Capy can't ask it to start, wake or stop them. A personal Dock can coexist; don't replace it or reuse its pairing.

**Agent:** Confirm a paid Capy organization and admin, a dedicated InstaBox workspace, and admin access to the intended server. Check systemd, a user session bus, Python 3.11+, Bash, curl, `sudo`, `runuser`, `loginctl`, `sha256sum`, outbound HTTPS and WebSockets. Check free disk, CPU and RAM. If you're running in a temporary cloud workspace, don't install there. If a service account already exists, inspect its state before proposing changes.

## 2. Stage the connector without keys

Review the [installer](https://github.com/thelaggingway/t3-instabox-sentinel/blob/145708163eb6a27874dfae9e7c556e4883acb28d/capy-dock/setup-host.sh) and [adapter](https://github.com/thelaggingway/t3-instabox-sentinel/tree/e5874534f78a4d5856383d3239ac31afeb5265c8/capy-dock). After approval, run this block in an interactive Bash terminal **on the server**. It creates a dedicated non-sudo account, enables its user services at boot, checks the pinned files, runs offline tests and installs the official stable CLI. It refuses an existing account; don't delete it to retry.

```bash
(
  set -eu
  f=$(mktemp)
  trap 'rm -f "$f"' EXIT
  curl -fsSL https://raw.githubusercontent.com/thelaggingway/t3-instabox-sentinel/145708163eb6a27874dfae9e7c556e4883acb28d/capy-dock/setup-host.sh -o "$f"
  echo "bd5d71cb9de3a7411035eb812fb5aafd67f4755db252d95e6d026cdde8c21407  $f" | sha256sum -c -
  sudo bash "$f"
)
```

I look for **nine passing tests**, an intact CLI and **Connector staged**. The installer fetches the current stable CLI, so record the version. Stop if a check fails. Pasting the installer contents directly into a login shell can log you out; run the block above, not the file contents.

## 3. Pair privately

Create two [restricted InstaBox keys](https://instabox.sh/docs/api-keys) in the **same dedicated workspace**, with no shared logins or unrelated machines. In [Capy → Organization → Docks](https://capy.ai/settings/org/docks), add a new Dock, leave it non-default and restrict it to trusted member threads. Keep its one-time token open.

Activation creates a **billable test VM**. After approval, the human runs `sudo -iu capy-instabox /home/capy-instabox/connector/activate` and enters these values at the hidden prompts, in order:

| Prompt | What to enter |
|---|---|
| Runtime | Key with `machines:read`, `machines:write`, `images:read`, `images:write` |
| Deletion | Key with `machines:read`, `machines:delete`, `images:read`, `images:delete` |
| Dock token | The new Capy Org Dock token |

I never put keys in chat, command arguments, screenshots or logs. The account keeps the keys in `~/.config/capy-instabox/`, the Dock configuration in `~/.capy/dock-connector/` and machine and snapshot mappings in `~/.local/state/capy-instabox/`. Keep these private and preserve state across upgrades.

## 4. What broke for me

I saw **active** in the terminal and **Verify failed** in Capy. Both were accurate: systemd had started the connector, but the VM test had failed. I waited for **Ready** in Capy and checked the InstaBox inventory before moving on.

These read-only checks run as the connector user. Review the output locally; share only error codes, sizes and counts.

```bash
sudo -Hu capy-instabox python3 -B /home/capy-instabox/connector/check_access.py
sudo -Hu capy-instabox python3 -B /home/capy-instabox/connector/diagnose.py
```

| Symptom | What I learned |
|---|---|
| `403 missing_scope` on spawn | I had reversed the two keys. Listing VMs still worked. The runtime write-scope check should pass; the deletion key should normally fail that check. Confirm the scopes in InstaBox before correcting the files. Don't grant full access. |
| `400 spec_not_allowed` | Verify asked for 4 CPU / 16 GiB. My workspace didn't offer it. The pinned adapter translates that request to 4 CPU / 8 GiB. Check the allowed sizes, not just the plan name. |
| Permission denied in home or workspace | My first Docker copy made the mounts root-owned. The pinned guest script seeds them inside the image. Test writes as the sandbox user, not root. |

After correcting the cause, check for leftover machines and use **Docks → … → Verify** once. Don't re-pair a working connector just to rerun Verify.

## 5. Which size did I actually get?

**I don't have a verified picker-to-VM table.** My project showed **2 CPU / 8 GB** while InstaBox showed **4 vCPU / 8 GiB, 20 GiB disk**. I didn't capture that VM's original dispatch values. I can't say that choosing Medium always produces that machine.

What I *did* test offline is the conversion for a **new VM without a size-locked snapshot**. These are inputs from the [connector](https://docs.capy.ai/docks/custom), not menu choices. The right column is what the adapter requests, not proof that a provider accepted it.

| Incoming CPU / RAM | Requested InstaBox CPU / RAM |
|---|---|
| 2 / 8 GiB | 2 / 4 GiB |
| 4 / 16 GiB | 4 / 8 GiB |
| 8 / 32 GiB | 8 / 16 GiB |
| 16 / 64 GiB | 16 / 32 GiB |

Other pairs pass through unchanged. My workspace offered only the four pairs on the right. A wake reuses the VM; a locked snapshot inherits its original size.

**Agent:** Select **Machine → Docks → the test Dock**. For a sizing test, start one approved fresh thread without a snapshot. Match it to the new VM by creation time and sandbox label. Record the project size, any thread override, VM resources and source. To prove the mapping, capture only `CAPY_DOCK_CPUS` and `CAPY_DOCK_MEMORY_MB` at first spawn with an approved diagnostic change. The adapter doesn't log successful inputs by default. Never dump the environment. Don't change project defaults just to test. Check whether fallback to Capy Cloud can spend machine minutes.

## 6. How I expect idle time and billing to work

- **Normal stop:** [Capy](https://docs.capy.ai/docks/custom) checks about three minutes after the idle sandbox agent exits, not three minutes after the last message. My adapter stops the container and VM. Disk survives; running processes don't. On wake it starts a fresh agent with new credentials.
- **Backup:** I set [InstaBox auto-pause](https://instabox.sh/docs/machines/auto-pause) to 30 idle minutes. This is independent, not another 30 minutes added to Capy's timer. It normally preserves memory. CPU load and traffic can prevent sleep, and quiet tasks may look idle. It's not a hard spending limit.
- **Cost:** I didn't need another host rental. At the [rates I checked](https://instabox.sh/docs/pricing), 4 vCPU / 8 GiB cost $0.034 per running hour. Compute stops billing when stopped or paused, but a retained 20 GiB disk costs about $1.60/month beyond included storage. Check current rates, plan allowances and model costs separately.

## 7. What I want the agent to verify before rollout

1. In a disposable thread, write unique markers in `/workspace` and `/home/user` and install a small tool. Let the VM stop, wake the same thread and confirm the same VM, both markers and tool survived.
2. With approval, test connector restart and parallel threads. Check that the original VM is reused on wake and that different sandboxes cannot access each other's files.
3. Test a clean project snapshot separately. Full snapshots include guest storage. Don't clone a logged-in machine or share a snapshot before checking for credentials.
4. End only the disposable threads and confirm their VMs disappear. Report actual size, observed idle time, cleanup and any untested steps. Only then consider a project default. Don't make it the organization default without explicit approval.

To roll back, stop new placements, push work worth keeping, end disposable sandboxes in Capy, and confirm cleanup in InstaBox **before** disabling the connector. Stopping the connector alone doesn't stop VMs. See the [operations notes](https://github.com/thelaggingway/t3-instabox-sentinel/blob/e5874534f78a4d5856383d3239ac31afeb5265c8/capy-dock/README.md) and [Capy dispatch contract](https://docs.capy.ai/docks/custom).
