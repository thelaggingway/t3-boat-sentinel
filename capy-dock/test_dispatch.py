import io
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from urllib.error import HTTPError

from dispatch import Dock


class Diagnostics(unittest.TestCase):
    def test_redacted_error(self):
        from dispatch import api

        for code, expected in (
            ("missing_scope", "missing_scope"),
            ("private", "unknown"),
        ):
            body = io.BytesIO(
                ('{"error":{"code":"' + code + '","message":"private"}}').encode()
            )
            error = HTTPError("url", 403, "Forbidden", {}, body)
            with (
                patch("dispatch.build_opener") as opener,
                patch.object(Path, "read_text", return_value="fixture"),
            ):
                opener.return_value.open.side_effect = error
                with self.assertRaises(HTTPError):
                    api("machines/private/exec", {})
                self.assertEqual(error.reason_code, expected)
                self.assertEqual(error.stage, "POST machines exec")


class Tests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = {
            "CAPY_DOCK_ID": "test",
            "CAPY_SANDBOX_ID": "abc",
            "CAPY_DOCK_CPUS": "4",
            "CAPY_DOCK_MEMORY_MB": "8192",
            "CAPY_DOCK_IMAGE": "image",
            "CAPY_GATEWAY": "test",
            "CAPY_SANDBOX_TOKEN": "test'1",
            "CAPY_DOCK_AUTHORITY_KEY": "public",
            "CAPY_DOCK_DESKTOP": "1",
        }
        self.machines = {}
        self.execs = []
        self.created = []
        self.snap = None
        self.fail_create = False
        self.enterContext(patch("dispatch.api", self.api))

    def api(self, path, body=None, *, delete=None, **kwargs):
        if path.startswith("machines?"):
            return {"machines": list(self.machines.values())}
        if path.startswith("snapshots?"):
            return {"snapshots": [self.snap] if self.snap else []}
        if path.startswith("snapshots/"):
            if delete:
                self.assertEqual(delete, self.snap["id"])
                self.snap = None
                return {}
            return self.snap
        done = {"id": "op", "state": "succeeded"}
        if path == "machines":
            mid = str(len(self.created) + 1)
            self.created.append(body)
            self.machines[mid] = dict(body, id=mid, state="running")
            if self.fail_create:
                raise TimeoutError
            return dict(done, machineId=mid)
        _, mid, *action = path.split("/")
        if delete:
            self.assertEqual(delete, mid)
            del self.machines[mid]
            return done
        m = self.machines[mid]
        if not action:
            return m
        if action == ["snapshots"]:
            self.assertEqual(m["state"], "stopped")
            self.snap = dict(body, id="snap", status="ready", sizeLocked=True)
            return self.snap
        if action == ["exec"]:
            self.assertTrue(body["noHistory"])
            self.assertNotIn(self.env["CAPY_SANDBOX_TOKEN"], str(body["argv"]))
            subprocess.run(["bash", "-n"], input=body["stdin"], text=True, check=True)
            self.execs.append(body["stdin"])
            return {"exitCode": 0}
        m["state"] = {"start": "running", "resume": "running", "stop": "stopped"}[
            action[0]
        ]
        return done

    def call(self, op):
        return Dock(dict(self.env, CAPY_DOCK_OPERATION=op), self.root).run()

    def test_capy_sizes_keep_cpu_count_at_instabox_ratio(self):
        for cpu in (2, 4, 8, 16):
            self.env.update(
                CAPY_SANDBOX_ID=f"size-{cpu}",
                CAPY_DOCK_CPUS=str(cpu),
                CAPY_DOCK_MEMORY_MB=str(cpu * 4096),
            )
            self.call("spawn")
            self.assertEqual(self.created[-1]["vcpus"], cpu)
            self.assertEqual(self.created[-1]["memMiB"], cpu * 2048)

    def test_native_size_unchanged(self):
        self.env.update(CAPY_DOCK_CPUS="4", CAPY_DOCK_MEMORY_MB="8192")
        self.call("spawn")
        self.assertEqual(self.created[0]["memMiB"], 8192)

    def test_lifecycle(self):
        self.assertFalse(self.call("status")["exists"])
        self.assertTrue(self.call("spawn")["created"])
        self.assertFalse(self.call("spawn")["created"])
        self.call("pause")
        self.call("pause")
        self.assertIn("finishedAt", self.call("status"))
        self.env["CAPY_SANDBOX_TOKEN"] = "new-token"
        self.assertFalse(self.call("spawn")["created"])
        self.assertIn("new-token", self.execs[-1])
        self.assertEqual(len(self.created), 1)
        self.call("delete")
        self.call("delete")
        self.assertEqual(self.call("list")["sandboxes"], [])

    def test_interrupted_create(self):
        self.fail_create = True
        with self.assertRaises(TimeoutError):
            self.call("spawn")
        self.assertFalse(self.call("spawn")["created"])
        self.assertEqual(len(self.created), 1)

    def test_refuse_wrong_owner(self):
        self.call("spawn")
        self.machines["1"]["metadata"]["capy-dock"] = "elsewhere"
        self.assertEqual(self.call("list")["sandboxes"], [])
        with self.assertRaises(RuntimeError):
            self.call("delete")
        self.assertIn("1", self.machines)

    def test_snapshot(self):
        self.call("spawn")
        self.env["CAPY_DOCK_SNAPSHOT_ID"] = "ref"
        with self.assertRaises(RuntimeError):
            self.call("commit")
        self.call("pause")
        self.call("commit")
        self.assertEqual(self.call("image_list")["images"], ["ref"])
        self.env["CAPY_SANDBOX_ID"] = "other"
        self.call("spawn")
        self.assertEqual(self.created[-1]["snapshotId"], "snap")
        self.assertNotIn("vcpus", self.created[-1])
        self.call("image_delete")
        self.assertIsNone(self.snap)

    def test_no_blank_fallback(self):
        self.env["CAPY_DOCK_SNAPSHOT_ID"] = "missing"
        with self.assertRaises(FileNotFoundError):
            self.call("spawn")
        self.assertFalse(self.created)

    def test_failed_cleanup_stops_compute_but_blocks_snapshot(self):
        self.call("spawn")
        with (
            patch.object(Dock, "guest", side_effect=TimeoutError),
            self.assertRaises(TimeoutError),
        ):
            self.call("pause")
        self.assertFalse(self.call("status")["running"])
        self.env["CAPY_DOCK_SNAPSHOT_ID"] = "unsafe"
        with self.assertRaises(RuntimeError):
            self.call("commit")
