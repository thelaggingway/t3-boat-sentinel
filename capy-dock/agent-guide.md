# Give every Capy thread its own InstaBox VM

We wanted isolated coding environments without running every build on our always-on server. The server now runs one [Capy Org Dock](https://docs.capy.ai/docks) connector. When a thread starts, a small Python adapter asks InstaBox for a VM and launches Capy’s official sandbox image inside it. Docker runs on the VM. No inbound ports, Cloudflare or T3 installation required.

**Hand this page to your agent** with this prompt:

> Help me set up this community adapter as an opt-in test Dock. Check my host and plan first. Review the pinned code before running anything. Ask me before changing the host or starting billable resources. I’ll enter credentials in a private terminal. Keep existing Docks and defaults untouched. Verify creation, cleanup and persistence, then tell me what passed and what remains untested.

## 1. Check the host

Use an always-on Linux server with systemd, a user session bus, Python 3.11+, Bash, curl, outbound HTTPS and WebSockets. You need an administrator on that server, an admin on a paid Capy organization, and a dedicated InstaBox workspace. We tested Debian 13 on x86-64 with Capy Dock 0.14.0. A personal Dock is a different service; don't reconfigure it.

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

Stop unless you see **Connector staged**. Don't paste the installer contents directly into your login shell.

## 3. Pair privately

Create two [restricted InstaBox keys](https://instabox.sh/docs/api-keys) in the **same dedicated workspace**, with no shared logins or unrelated machines. In [Capy → Organization → Docks](https://capy.ai/settings/org/docks), add a new Dock, leave it non-default and restrict it to trusted member threads. Keep its one-time token open.

Activation creates a **billable test VM**. After approval, the human runs `sudo -iu capy-instabox /home/capy-instabox/connector/activate` and enters these values at the hidden prompts, in order:

| Prompt | What to enter |
|---|---|
| Runtime | Key with `machines:read`, `machines:write`, `images:read`, `images:write` |
| Deletion | Key with `machines:read`, `machines:delete`, `images:read`, `images:delete` |
| Dock token | The new Capy Org Dock token |

Never paste keys into chat, shell arguments or logs. **Active** means the service started. **Ready** in Capy means the live create, command and delete check passed. We hit `403 missing_scope` with the keys reversed and `400 spec_not_allowed` with an unsupported CPU/RAM pair. Check roles and allowed sizes before retrying; don't grant full access.

## 4. Test one thread before changing defaults

Select **Machine → Docks → your Dock**. **Check actual resources in InstaBox before estimating cost.** We saw a project set to 2 CPU / 8 GB alongside a running 4 vCPU / 8 GiB VM. The project default alone does not establish what the connector received.

On a fresh, unlocked create, the adapter keeps the CPU count in the [dispatch request](https://docs.capy.ai/docks/custom) and maps 4 GiB per CPU to 2 GiB per CPU for 2, 4, 8 or 16 CPUs. For example, a request for 4 CPU / 16 GiB creates 4 CPU / 8 GiB. Wakes keep the existing VM; size-locked snapshots inherit the source size. Cloud fallback can consume Capy machine minutes.

Write a file in both `/workspace` and `/home/user`, install a tool, let the VM stop, then wake the same thread and check all three. Test a connector restart and a clean snapshot restore separately. **Our live test passed Capy Verify, not those additional checks.** Full snapshots may contain credentials. [InstaBox bills](https://instabox.sh/docs/pricing) for running compute and excess allocated disk, even when stopped.

To roll back, stop new placements, push work worth keeping, end disposable sandboxes in Capy, and confirm cleanup in InstaBox **before** disabling the connector. Stopping the connector alone doesn't stop VMs. See the [operations notes](https://github.com/thelaggingway/t3-instabox-sentinel/blob/e5874534f78a4d5856383d3239ac31afeb5265c8/capy-dock/README.md) and [Capy dispatch contract](https://docs.capy.ai/docks/custom).
