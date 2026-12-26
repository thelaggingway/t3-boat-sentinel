#!/usr/bin/python3
import fcntl
import hashlib
import json
import os
import shlex
import sys
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def api(path, body=None, *, delete=None, key=None, timeout=30, check_delete=False):
    if check_delete and (body is not None or delete):
        raise ValueError("expected a read-only scope check")
    directory = Path.home() / ".config/capy-instabox"
    headers = {
        "X-API-Key": (directory / ("delete" if delete or check_delete else "runtime"))
        .read_text()
        .strip()
    }
    if delete:
        headers["X-Confirm-Delete"] = delete
    if body is not None or delete:
        headers["Idempotency-Key"] = key or str(uuid.uuid4())
        headers["Content-Type"] = "application/json"
    req = Request(
        "https://api.instabox.sh/v1/" + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers=headers,
        method="DELETE" if delete else None,
    )
    try:
        with build_opener(NoRedirect).open(req, timeout=timeout) as response:
            return json.loads(response.read() or b"{}")
    except HTTPError as error:
        try:
            code = json.loads(error.read(16384))["error"]["code"]
        except (ValueError, LookupError, TypeError):
            code = None
        known = {
            "missing_scope",
            "insufficient_scope",
            "permission_denied",
            "spec_not_allowed",
            "account_disabled",
            "card_required",
            "template_not_allowed",
            "bad_request",
            "invite_required",
            "payment_method_required",
            "subscription_required",
            "spend_limit_reached",
            "quota_exceeded",
            "invalid_key",
            "expired_key",
            "revoked_key",
            "credit_exhausted",
            "early_allowance_ended",
            "not_found",
            "template_limit",
            "operation_conflict",
            "idempotency_conflict",
        }
        error.reason_code = (
            code if isinstance(code, str) and code in known else "unknown"
        )
        route = path.split("?")[0].split("/")
        action = (
            route[-1]
            if route[-1] in ("exec", "stop", "start", "resume", "snapshots", "exports")
            else ""
        )
        error.stage = f"{req.get_method()} {route[0]} {action}"
        raise


def wait(op):
    deadline = time.monotonic() + 85
    while op["state"] != "succeeded":
        if op["state"] == "failed" or time.monotonic() >= deadline:
            raise RuntimeError("operation failed or timed out")
        op = api("operations/" + quote(op["id"], safe="") + "?wait=5s")
    return op


def inventory(kind):
    path = kind + "?limit=200"
    for _ in range(100):
        page = api(path)
        yield from page[kind]
        if not page.get("nextCursor"):
            return
        path = kind + "?" + urlencode({"limit": 200, "cursor": page["nextCursor"]})
    raise RuntimeError("incomplete inventory")


def digest(*parts):
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:28]


def status(machine):
    if not machine:
        return {"exists": False, "running": False}
    result = {
        "exists": True,
        "running": machine["state"] not in ("stopped", "suspended"),
        "isolated": True,
    }
    if not result["running"]:
        result["finishedAt"] = machine.get("updatedAt") or datetime.now(UTC).isoformat()
    return result


class Dock:
    def __init__(self, env, root):
        self.env = env
        self.dock = env["CAPY_DOCK_ID"]
        self.sid = env.get("CAPY_SANDBOX_ID")
        self.snap = env.get("CAPY_DOCK_SNAPSHOT_ID")
        self.root = root / digest(self.dock)
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.name = "capy-" + digest(self.dock, self.sid)
        self.pin = self.root / (self.name + ".id")
        self.image = self.root / ("image-" + digest(self.snap))

    def owned(self, m):
        labels = m.get("metadata") or {}
        sid = labels.get("capy-sandbox")
        if (
            sid
            and labels.get("capy-dock") == self.dock
            and m["name"] == "capy-" + digest(self.dock, sid)
        ):
            return sid

    def machine(self, mid):
        m = api("machines/" + quote(mid, safe=""))
        if m["id"] != mid or self.owned(m) != self.sid:
            raise RuntimeError("ownership mismatch")
        return m

    def find(self):
        if self.pin.exists():
            try:
                return self.machine(self.pin.read_text())
            except HTTPError as error:
                if error.code != 404:
                    raise
        matches = [
            m
            for m in inventory("machines")
            if m["state"] != "deleted"
            and (m["name"] == self.name or self.owned(m) == self.sid)
        ]
        if not matches:
            return None
        if len(matches) != 1:
            raise RuntimeError("ambiguous ownership")
        m = self.machine(matches[0]["id"])
        if self.pin.exists() and self.pin.read_text() != m["id"]:
            raise RuntimeError("machine identity changed")
        return m

    def snapshot(self):
        record = json.loads(self.image.read_text())
        snap = api("snapshots/" + quote(record["id"], safe=""))
        if (
            snap["name"] != "capy-" + digest(self.dock, self.snap, "image")
            or snap["id"] != record["id"]
        ):
            raise RuntimeError("snapshot mismatch")
        return snap

    def commit(self, m):
        marker = self.root / self.name
        if (
            not m
            or m["state"] != "stopped"
            or not marker.exists()
            or marker.read_text() != m["id"]
        ):
            raise RuntimeError("snapshot requires clean pause")
        name = "capy-" + digest(self.dock, self.snap, "image")
        if not self.image.exists():
            snap = api("machines/" + m["id"] + "/snapshots", {"name": name}, key=name)
            tmp = self.image.with_suffix(".tmp")
            tmp.write_text(json.dumps({"id": snap["id"], "ref": self.snap}))
            tmp.replace(self.image)
        for _ in range(90):
            snap = self.snapshot()
            if snap["status"] == "ready":
                return {}
            if snap["status"] == "failed":
                break
            time.sleep(2)
        raise RuntimeError("snapshot not ready")

    def create(self):
        body = {
            "name": self.name,
            "metadata": {"capy-dock": self.dock, "capy-sandbox": self.sid},
            "vault": False,
            "secrets": [],
            "envSecrets": [],
            "autoSuspendAfterSeconds": 1800,
        }
        if self.snap:
            snap = self.snapshot()
            if snap["status"] != "ready":
                raise RuntimeError("snapshot unavailable")
            body["snapshotId"] = snap["id"]
        else:
            body["templateId"] = "agent-browser"
        if not self.snap or not snap.get("sizeLocked"):
            cpus = int(self.env["CAPY_DOCK_CPUS"])
            memory = int(self.env["CAPY_DOCK_MEMORY_MB"])
            if cpus in (2, 4, 8, 16) and memory == cpus * 4096:
                memory = cpus * 2048
            body.update(vcpus=cpus, memMiB=memory)
        try:
            op = api("machines", body, key=self.name)
        except HTTPError as error:
            if getattr(error, "reason_code", "") == "spec_not_allowed":
                print(
                    "Requested CPU/MiB:",
                    body.get("vcpus"),
                    body.get("memMiB"),
                    file=sys.stderr,
                )
            raise
        return self.machine(wait(op).get("machineId") or op["machineId"])

    def guest(self, m, action):
        cmd = ["set", "--", action]
        if action == "spawn":
            cmd.append(self.env["CAPY_DOCK_IMAGE"])
            for key in (
                "CAPY_GATEWAY",
                "CAPY_SANDBOX_TOKEN",
                "CAPY_DOCK_AUTHORITY_KEY",
                "CAPY_DOCK_DESKTOP",
                "CAPY_GIT_PROXY_HOST",
            ):
                if key == "CAPY_GIT_PROXY_HOST" and not self.env.get(key):
                    continue
                cmd.append(key + "=" + self.env[key])
        script = Path(__file__).with_name("guest.sh").read_text()
        command = shlex.join(cmd) + "\n" + script
        seconds = 180 if action == "spawn" else 20
        reply = api(
            "machines/" + m["id"] + "/exec",
            {
                "argv": ["sudo", "-n", "bash", "-s"],
                "stdin": command,
                "noHistory": True,
                "timeoutSeconds": seconds,
            },
            timeout=seconds + 10,
        )
        if reply.get("exitCode") != 0 or reply.get("timedOut"):
            raise RuntimeError("guest setup failed")

    def run(self):
        op = self.env["CAPY_DOCK_OPERATION"]
        if not self.dock or (
            not self.sid and op not in ("list", "image_list", "image_delete")
        ):
            raise ValueError("missing identity")
        if op in ("commit", "image_delete") and not self.snap:
            raise ValueError("missing snapshot")
        with (self.root / (self.name + ".lock")).open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            return self.dispatch(op)

    def dispatch(self, op):
        if op == "list":
            return {
                "sandboxes": [
                    dict(status(m), sandbox=sid)
                    for m in inventory("machines")
                    if m["state"] != "deleted" and (sid := self.owned(m))
                ]
            }
        if op == "image_list":
            ready = {s["id"] for s in inventory("snapshots") if s["status"] == "ready"}
            return {
                "images": [
                    record["ref"]
                    for p in self.root.glob("image-*")
                    if not p.suffix
                    and (record := json.loads(p.read_text()))["id"] in ready
                ]
            }
        if op == "image_delete":
            if self.image.exists():
                try:
                    mid = self.snapshot()["id"]
                    api("snapshots/" + mid, delete=mid)
                except HTTPError as error:
                    if error.code != 404:
                        raise
                self.image.unlink()
            return {}
        m = self.find()
        marker = self.root / self.name
        if op == "status":
            return status(m)
        if op == "delete":
            if m:
                result = api("machines/" + m["id"], delete=m["id"])
                if result.get("id"):
                    wait(result)
            marker.unlink(missing_ok=True)
            self.pin.unlink(missing_ok=True)
            return {}
        if op == "commit":
            return self.commit(m)
        if op == "pause":
            if m and status(m)["running"]:
                try:
                    self.guest(m, "pause")
                finally:
                    wait(api("machines/" + m["id"] + "/stop", {}))
                marker.write_text(m["id"])
            return {}
        if op != "spawn":
            raise ValueError("unknown operation")
        marker.unlink(missing_ok=True)
        created = m is None
        if created:
            if self.pin.exists():
                raise RuntimeError("refusing to replace missing machine")
            m = self.create()
        elif m["state"] in ("suspended", "stopped"):
            action = "resume" if m["state"] == "suspended" else "start"
            wait(api("machines/" + m["id"] + "/" + action, {}))
        if not self.pin.exists():
            self.pin.write_text(m["id"])
        for _ in range(45):
            m = self.machine(m["id"])
            if (
                m["state"] == "running"
                and (m.get("runtime") or {}).get("ready") is not False
            ):
                self.guest(m, "spawn")
                return dict(status(m), created=created)
            time.sleep(1)
        raise RuntimeError("not ready")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(
            json.dumps(
                Dock(os.environ, Path.home() / ".local/state/capy-instabox").run()
            )
        )
    except (OSError, RuntimeError, LookupError, ValueError, TypeError) as error:
        print(
            "InstaBox dispatch failed:",
            type(error).__name__,
            getattr(error, "code", ""),
            getattr(error, "stage", ""),
            getattr(error, "reason_code", ""),
            file=sys.stderr,
        )
        sys.exit(1)
