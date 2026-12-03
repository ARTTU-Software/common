"""
Tests for the editor-facing parts of ota_flash.py: the --json event stream,
cancel, the image tag check (against the real C macro) and adapter discovery.
Uses the same simulated node as test_ota_sim.py. No CAN hardware needed.

    python -m unittest discover -s ota/tools/test -v      (from the common repo root)
"""

import ctypes
import io
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
OTA = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import ota_flash as of  # noqa: E402
import test_ota_sim as sim  # noqa: E402


def build_tag(board_header: str, defines=()) -> bytes:
    """Compile tag_fixture.c with a real board header and return the 32 tag bytes."""
    gcc = shutil.which("gcc")
    if gcc is None:
        raise unittest.SkipTest("host gcc not found")
    out_dir = tempfile.mkdtemp(prefix="ota_tag_")
    lib = os.path.join(out_dir, "tag.dll" if os.name == "nt" else "tag.so")
    cmd = [gcc, "-shared", "-std=c11", "-Wall", "-Wextra", "-Werror",
           "-I", OTA, "-I", os.path.join(OTA, "boards"),
           f'-DOTA_FIXTURE_BOARD_HEADER="{board_header}"', *defines,
           os.path.join(HERE, "tag_fixture.c"), "-o", lib]
    cmd += ["-static-libgcc"] if os.name == "nt" else ["-fPIC"]
    env = dict(os.environ, PATH=os.path.dirname(gcc) + os.pathsep + os.environ.get("PATH", ""))
    subprocess.run(cmd, check=True, env=env)
    dll = ctypes.CDLL(lib)
    dll.fixture_tag.restype = ctypes.c_void_p
    return ctypes.string_at(dll.fixture_tag(), of.IMAGE_TAG_SIZE)


def tagged(image: bytes, tag: bytes, offset: int = 0x400) -> bytes:
    body = bytearray(image)
    body[offset:offset + len(tag)] = tag
    return bytes(body)


class TagLayoutTest(unittest.TestCase):
    """The C macro and the Python parser must agree byte for byte."""

    def test_ecu_tag_parses(self):
        tag = of.find_image_tag(tagged(bytes(4096), build_tag("ota_board_ecu.h")))
        self.assertIsNotNone(tag)
        self.assertEqual((tag.node, tag.board, tag.protocol, tag.offset), (of.NODES["ECU"], "ECU", 2, 0x400))

    def test_gateway_side_comes_from_app_define(self):
        tag = of.find_image_tag(tagged(bytes(4096), build_tag("ota_board_gateway.h", ["-DOTA_BOARD_NODE_ID=OTA_NODE_GR"])))
        self.assertEqual((tag.node, tag.board), (of.NODES["GR"], "Gateway"))

    def test_every_board_header_builds_a_tag(self):
        for header, defines, node in [
            ("ota_board_dash.h", [], "DASH"), ("ota_board_telem.h", [], "TELEM"),
            ("ota_board_lvsoc.h", [], "LVSOC"), ("ota_board_pdm.h", [], "PDM"),
            ("ota_board_temp.h", [], "TEMP"), ("ota_board_gi.h", ["-DOTA_BOARD_NODE_ID=OTA_NODE_GIL"], "GIL"),
        ]:
            with self.subTest(header=header):
                tag = of.find_image_tag(tagged(bytes(4096), build_tag(header, defines)))
                self.assertEqual(tag.node, of.NODES[node])


class ImageCheckTest(unittest.TestCase):
    def tag_bytes(self, node, board=b"ECU", proto=of.PROTOCOL_VERSION):
        return struct.pack(of.IMAGE_TAG_FORMAT, of.IMAGE_TAG_MAGIC, of.IMAGE_TAG_VERSION, node, proto, 0, board, 0)

    def test_untagged_passes_unless_required(self):
        self.assertIsNone(of.check_image_target(bytes(1024), of.NODES["ECU"]))
        with self.assertRaises(of.OtaError) as cm:
            of.check_image_target(bytes(1024), of.NODES["ECU"], require_tag=True)
        self.assertEqual(cm.exception.code, "UNTAGGED_IMAGE")

    def test_same_address_other_board_refused(self):
        image = tagged(bytes(2048), self.tag_bytes(of.NODES["ECU"]))
        with self.assertRaises(of.OtaError) as cm:
            of.check_image_target(image, of.NODES["DASH"])
        self.assertEqual(cm.exception.code, "WRONG_NODE")
        self.assertIn("ECU", str(cm.exception))

    def test_protocol_mismatch_refused(self):
        image = tagged(bytes(2048), self.tag_bytes(of.NODES["ECU"], proto=1))
        with self.assertRaises(of.OtaError) as cm:
            of.check_image_target(image, of.NODES["ECU"])
        self.assertEqual(cm.exception.code, "PROTOCOL_MISMATCH")

    def test_conflicting_tags_refused(self):
        image = tagged(tagged(bytes(4096), self.tag_bytes(1)), self.tag_bytes(6, b"Dashboard"), 0x800)
        with self.assertRaises(of.OtaError) as cm:
            of.find_image_tag(image)
        self.assertEqual(cm.exception.code, "BAD_IMAGE")

    def test_stale_bin_detected(self):
        d = tempfile.mkdtemp()
        bin_path, elf_path = os.path.join(d, "app.bin"), os.path.join(d, "app.elf")
        for p in (bin_path, elf_path):
            open(p, "wb").close()
        now = time.time()
        os.utime(bin_path, (now - 60, now - 60))
        os.utime(elf_path, (now, now))
        self.assertIn("objcopy", of.stale_image_warning(bin_path))
        os.utime(bin_path, (now, now))
        self.assertIsNone(of.stale_image_warning(bin_path))


class JsonFlashTest(unittest.TestCase):
    """--json flash against the simulated node, through the same run() the CLI uses."""

    @classmethod
    def setUpClass(cls):
        sim.SIM = sim.build_sim()
        cls.ecu_tag = build_tag("ota_board_ecu.h")
        cls.gr_tag = build_tag("ota_board_gateway.h", ["-DOTA_BOARD_NODE_ID=OTA_NODE_GR"])

    def setUp(self):
        sim.SIM.sim_power_on_blank()
        self.dir = tempfile.mkdtemp(prefix="ota_json_")

    def write_bin(self, image: bytes) -> str:
        path = os.path.join(self.dir, "app.bin")
        with open(path, "wb") as f:
            f.write(image)
        return path

    def run_cli(self, argv, hook=None, cancel=None):
        stream = io.StringIO()
        out = of.Output(True, stream=stream)
        args = of.build_parser().parse_args(["--json", *argv])
        rc = of.run(args, out, cancel or threading.Event(), transport=sim.SimTransport(sim.SIM, hook))
        events = [json.loads(line) for line in stream.getvalue().splitlines()]
        return rc, events

    def put_app_running(self):
        c = of.OtaClient(sim.SimTransport(sim.SIM), of.NODES["ECU"], log=sim.quiet)
        c.enter_bootloader(timeout=0.5)
        c.flash(tagged(sim.make_image(4000, seed=11), self.ecu_tag))
        self.assertTrue(c.reset(wait_app=0.5))

    def test_flash_emits_events(self):
        image = tagged(sim.make_image(20_000, seed=12), self.ecu_tag)
        rc, events = self.run_cli(["flash", "--node", "ECU", "--bin", self.write_bin(image)])
        self.assertEqual(rc, 0, events)
        kinds = [e["event"] for e in events]
        self.assertEqual(kinds[0], "image")
        self.assertEqual(events[0]["board"], "ECU")
        self.assertTrue(events[0]["tagged"])
        self.assertEqual([e["phase"] for e in events if e["event"] == "phase"], ["enter", "flash", "reset"])
        progress = [e for e in events if e["event"] == "progress"]
        self.assertEqual(progress[-1]["written"], len(image))
        self.assertTrue(all(e["size"] == len(image) for e in progress))
        self.assertEqual(events[-1], {"event": "result", "app_running": True})
        self.assertNotIn("error", kinds)

    def test_wrong_board_image_never_touches_node(self):
        self.put_app_running()
        image = tagged(sim.make_image(20_000, seed=13), self.gr_tag)
        sent = {"n": 0}

        def count(n, can_id, data):
            sent["n"] += 1
            return data

        rc, events = self.run_cli(["flash", "--node", "ECU", "--bin", self.write_bin(image)], hook=count)
        self.assertEqual(rc, 1)
        self.assertEqual(events[-1]["code"], "WRONG_NODE")
        self.assertEqual(events[-1]["image_node"], "GR")
        self.assertEqual(sent["n"], 0)                    # not a single frame on the bus
        self.assertEqual(sim.SIM.sim_mode(), of.MODE_APP)  # still running its app

    def test_untagged_image_warns_and_flashes(self):
        rc, events = self.run_cli(["flash", "--node", "ECU", "--bin", self.write_bin(sim.make_image(5000, seed=14))])
        self.assertEqual(rc, 0)
        self.assertIn({"event": "warning", "code": "UNTAGGED_IMAGE"},
                      [{k: e[k] for k in ("event", "code")} for e in events if e["event"] == "warning"])

    def test_require_tag(self):
        rc, events = self.run_cli(["flash", "--node", "ECU", "--require-tag",
                                   "--bin", self.write_bin(sim.make_image(5000, seed=14))])
        self.assertEqual((rc, events[-1]["code"]), (1, "UNTAGGED_IMAGE"))

    def test_cancel_mid_flash_aborts_and_reflash_works(self):
        image = tagged(sim.make_image(40_000, seed=15), self.ecu_tag)
        cancel = threading.Event()
        data = {"n": 0}

        def cancel_after_some_blocks(n, can_id, frame):
            if can_id == of.id_data(1):
                data["n"] += 1
                if data["n"] == of.BLOCK_FRAMES * 10:
                    cancel.set()
            return frame

        rc, events = self.run_cli(["flash", "--node", "ECU", "--bin", self.write_bin(image)],
                                  hook=cancel_after_some_blocks, cancel=cancel)
        self.assertEqual(rc, 130)
        self.assertEqual(events[-1]["code"], "CANCELLED")
        self.assertEqual(sim.SIM.sim_mode(), of.MODE_BOOTLOADER)
        self.assertFalse(sim.SIM.sim_app_startable())   # half an image is never started

        rc, events = self.run_cli(["flash", "--node", "ECU", "--bin", self.write_bin(image)])
        self.assertEqual(rc, 0, events)

    def test_missing_bin(self):
        rc, events = self.run_cli(["flash", "--node", "ECU", "--bin", os.path.join(self.dir, "nope.bin")])
        self.assertEqual((rc, events[-1]["code"]), (1, "NO_IMAGE"))

    def test_scan_and_info_events(self):
        self.put_app_running()
        rc, events = self.run_cli(["scan"])
        self.assertEqual(rc, 0)
        self.assertIn({"event": "node", "node": "ECU", "id": 1, "mode": "app"}, events)
        rc, events = self.run_cli(["info", "--node", "ECU"])
        self.assertEqual(events[-1]["mode"], "app")

    def test_not_safe_has_stable_code(self):
        self.put_app_running()
        sim.SIM.sim_set_app_safe(0)
        try:
            rc, events = self.run_cli(["enter", "--node", "ECU"])
        finally:
            sim.SIM.sim_set_app_safe(1)
        self.assertEqual((rc, events[-1]["code"]), (1, "ERR_NOT_SAFE"))


class CliTest(unittest.TestCase):
    def test_version(self):
        stream = io.StringIO()
        rc = of.run(of.build_parser().parse_args(["--json", "version"]), of.Output(True, stream=stream), threading.Event())
        event = json.loads(stream.getvalue())
        self.assertEqual((rc, event["json_api"], event["protocol"]), (0, of.JSON_API, of.PROTOCOL_VERSION))

    def test_missing_python_can_is_an_event(self):
        stream = io.StringIO()
        err = of.OtaError("python-can is required", code="MISSING_DEPENDENCY", package="python-can")
        with mock.patch.object(of, "_import_can", side_effect=err):
            rc = of.run(of.build_parser().parse_args(["--json", "adapters"]), of.Output(True, stream=stream),
                        threading.Event())
        events = [json.loads(line) for line in stream.getvalue().splitlines()]
        self.assertEqual(rc, 1)
        self.assertEqual((events[-1]["code"], events[-1]["package"]), ("MISSING_DEPENDENCY", "python-can"))

    def test_adapter_args_parse(self):
        args = of.build_parser().parse_args(["-i", "gs_usb", "-c", "0", "-a", "index=0", "-a", "serial=ABC", "scan"])
        self.assertEqual(dict(args.adapter_arg), {"index": 0, "serial": "ABC"})


class FakePort:
    def __init__(self, device, vid, pid):
        self.device, self.vid, self.pid = device, vid, pid


class FakeCan:
    """Stands in for the python-can module in adapter discovery."""

    def __init__(self, configs=(), old_api=False):
        self.configs = list(configs)
        self.old_api = old_api
        self.calls = []

    def detect_available_configs(self, interfaces=None, timeout=None):
        if self.old_api and timeout is not None:
            raise TypeError("unexpected keyword argument 'timeout'")
        self.calls.append((list(interfaces), timeout))
        return [dict(c) for c in self.configs]


class AdapterSearchTest(unittest.TestCase):
    def ports(self, *ports):
        lp = mock.Mock()
        lp.comports.return_value = list(ports)
        return mock.patch.object(of, "_import_serial_list_ports", return_value=lp)

    def test_quick_finds_canable_without_python_can(self):
        boom = mock.Mock(side_effect=AssertionError("quick search must not load vendor drivers"))
        with self.ports(FakePort("COM7", 0x16D0, 0x117E), FakePort("COM1", 0x1234, 0x5678)), \
                mock.patch.object(of, "_import_can", boom):
            items = list(of.iter_adapters(quick=True))
        self.assertEqual(items, [("adapter", {"interface": "slcan", "channel": "COM7",
                                              "label": "CANable 2.0 (slcan firmware)", "args": {}})])

    def test_quarantined_driver_is_not_loaded(self):
        fake = FakeCan()
        with self.ports(), mock.patch.object(of, "_import_can", return_value=fake), \
                mock.patch.object(of, "_driver_interfaces", return_value=["pcan"]), \
                mock.patch.object(of, "_driver_present", return_value=True), \
                mock.patch.object(of, "_mac_quarantined", return_value="/usr/local/lib/libPCBUSB.0.13.dylib"), \
                mock.patch.object(of, "_platform_key", return_value="darwin"), \
                mock.patch("ctypes.util.find_library", return_value="/usr/local/lib/libPCBUSB.dylib"):
            missing = dict((i["interface"], i["hint"]) for k, i in of.iter_adapters() if k == "missing")
        self.assertIn("xattr -d com.apple.quarantine /usr/local/lib/libPCBUSB.0.13.dylib", missing["pcan"])
        self.assertEqual(fake.calls, [])  # never probed: no macOS check, no delay

    def test_drivers_probed_together_with_timeout(self):
        fake = FakeCan([{"interface": "pcan", "channel": "PCAN_USBBUS1"}])
        with self.ports(), mock.patch.object(of, "_import_can", return_value=fake), \
                mock.patch.object(of, "_driver_interfaces", return_value=["pcan", "gs_usb"]), \
                mock.patch.object(of, "_driver_present", return_value=True), \
                mock.patch.object(of, "_driver_load_error", return_value=None), \
                mock.patch.object(of, "_gs_usb_ready", return_value=True):
            items = list(of.iter_adapters())
        self.assertEqual(fake.calls, [(["pcan", "gs_usb"], of.DRIVER_DETECT_TIMEOUT_S)])
        found = [i for k, i in items if k == "adapter"]
        self.assertEqual([(a["interface"], a["channel"]) for a in found], [("pcan", "PCAN_USBBUS1")])
        missing = dict((i["interface"], i["hint"]) for k, i in items if k == "missing")
        self.assertIn("no device is plugged in", missing["gs_usb"])
        self.assertIn("CANable", missing["slcan"])

    def test_old_python_can_without_timeout(self):
        fake = FakeCan([{"interface": "gs_usb", "channel": "0", "index": 0}], old_api=True)
        with self.ports(), mock.patch.object(of, "_import_can", return_value=fake), \
                mock.patch.object(of, "_driver_interfaces", return_value=["gs_usb"]):
            found = [i for k, i in of.iter_adapters() if k == "adapter"]
        self.assertEqual(found[0]["args"], {"index": 0})

    def test_json_adapters_quick(self):
        stream = io.StringIO()
        with self.ports(FakePort("/dev/tty.usbmodem1", 0x16D0, 0x117E)):
            rc = of.run(of.build_parser().parse_args(["--json", "adapters", "--quick"]),
                        of.Output(True, stream=stream), threading.Event())
        events = [json.loads(line) for line in stream.getvalue().splitlines()]
        self.assertEqual(rc, 0)
        self.assertEqual([(e["event"], e.get("channel")) for e in events], [("adapter", "/dev/tty.usbmodem1")])


if __name__ == "__main__":
    unittest.main(verbosity=2)
