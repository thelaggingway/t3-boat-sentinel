import os
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path.home() / "connector"))
from dispatch import api, inventory

if os.getuid() == 0:
    sys.exit("Run as the connector user, not root.")

logs = subprocess.run(
    [
        "journalctl",
        "--no-pager",
        "-o",
        "cat",
        "_UID=" + str(os.getuid()),
        "_SYSTEMD_USER_UNIT=capy-dock-connector.service",
        "-n",
        "100",
    ],
    capture_output=True,
    text=True,
    check=False,
)
print("Journal entries:", len(logs.stdout.splitlines()))
for line in logs.stdout.splitlines():
    events = re.findall(
        r"\b(?:spawn|dispatch|status|verification|verify|delete|failed|timeout|timed out|"
        r"HTTPError|RuntimeError|KeyError|ValueError|PermissionError|FileNotFoundError|"
        r"URLError|TimeoutError|TypeError|[45]\d\d)\b",
        line,
        re.IGNORECASE,
    )
    if events:
        print(" ".join(events[:12]))

try:
    specs = api("orgs")["orgs"][0]["allowedSpecs"]
    print("Allowed (CPU, MiB):", [(int(s["vcpus"]), int(s["memMiB"])) for s in specs])
    machines = [
        m for m in inventory("machines") if (m.get("metadata") or {}).get("capy-dock")
    ]
    print("Dock VMs:", len(machines))
    for m in machines:
        print(
            "VM:",
            m["state"]
            if m["state"] in {"running", "stopped", "suspended", "creating", "error"}
            else "other",
        )
except (OSError, LookupError, TypeError, ValueError, RuntimeError) as exc:
    print("Check failed:", type(exc).__name__, getattr(exc, "code", ""))
