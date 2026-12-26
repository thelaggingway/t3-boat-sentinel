# Capy Org Dock on InstaBox (canary)

This standalone Python 3.11+ adapter runs under the official Linux connector, not the T3 hub.
The host needs systemd, Bash and the Capy CLI. Docker runs only on each `agent-browser` VM.
The first spawn downloads the requested Capy image. Each wake starts a fresh agent with
new tunnel credentials. Home and workspace bind to `/data/capy`. A clean pause stops the
machine; the native 30-minute idle suspend setting is a backstop, not a hard spend limit.

## Installation

1. Create a dedicated non-sudo Linux user `capy-instabox` with a private home, enable
   linger with `sudo loginctl enable-linger capy-instabox`, and install the official
   [Dock CLI](https://docs.capy.ai/docks/custom) as that user.
2. Copy this directory to `~/connector` owned only by that user, retaining executable
   permissions on `activate` and `dispatch.py`. Run `python3 -B -m unittest -v` there.
3. In a dedicated, trusted InstaBox workspace without shared credentials, create two
   [scoped keys](https://instabox.sh/docs/api-keys):
   - runtime: `machines:read`, `machines:write`, `images:read`, `images:write`
   - deletion: `machines:read`, `machines:delete`, `images:read`, `images:delete`
4. Add a new non-default Org Dock in Capy. Restrict it to trusted member threads.
   Run `sudo -iu capy-instabox /home/capy-instabox/connector/activate` interactively.
   Enter the runtime key, deletion key, then Dock token. This starts billable verification.
   Never paste these values into a chat, a shell command, or a repository.

Keys live in `~/.config/capy-instabox/` and the connector token in
`~/.capy/dock-connector/config.json`. Protect the entire home. Keep
`~/.local/state/capy-instabox` across updates: it pins machine IDs and maps project
snapshot references to immutable provider IDs. Snapshots include **all guest storage**.
Do not add personal logins, grant personal data access or enable untrusted routes.
For fresh, unlocked creates with 2, 4, 8 or 16 vCPUs, a 4 GiB per CPU dispatch request
uses InstaBox's 2 GiB per CPU at the same CPU count. A 4 CPU / 16 GiB dispatch (as seen
in Verify) requests **4 CPU / 8 GiB**. The project setting is not proof of the dispatch
values. Check actual resources on the provider; wakes do not resize existing VMs.
Other sizes pass through and must be supported by the workspace.
Size-locked snapshots restore at the source size. There is no automatic disk growth.
Ending a sandbox deletes its disk, including unpushed changes.

## Verify and roll back

Capy Verify exercises create, exec and delete. Separately test persistence of a file in
both home and workspace after idle stop, connector restart and wake. Check duplicate
spawns preserve a background process. Test a clean project snapshot and inspect a clone
for credentials before wider use. Confirm the test resources are gone in InstaBox.

For rollback, disable new placements and end disposable test sandboxes in Capy first.
As the connector user, run `systemctl --user disable --now capy-dock-connector.service`.
Check the dedicated workspace for leftover machines, then revoke the keys and Dock token.
Stopping the connector alone does not stop VMs.
