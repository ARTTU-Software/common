#!/usr/bin/env python3
"""
OTA-over-CAN host tool for ART TU boards.

Mirrors common/ota/ota_protocol.h and common/ota/ota_image_tag.h. Talks to any
node through a python-can interface (PCAN, candleLight/gs_usb, slcan,
socketcan, kvaser, ...).

Examples:
    python ota_flash.py adapters
    python ota_flash.py -i pcan -c PCAN_USBBUS1 scan
    python ota_flash.py -i pcan -c PCAN_USBBUS1 info  --node ECU
    python ota_flash.py -i pcan -c PCAN_USBBUS1 flash --node ECU --bin build/Debug/ART_26_ECU_V2.bin
    python ota_flash.py -i slcan -c COM7 flash --node ECU --bin app.bin --catch
    python ota_flash.py -i gs_usb -c 0 -a index=0 scan

--json switches every command to machine-readable output for editor
integrations (the ArtTU CAN VS Code extension): one JSON object per line on
stdout, always ending with {"event": "done", "ok": ...}. In that mode a line
"cancel" on stdin stops the running command cleanly (the node is told to
ABORT and stays in the bootloader). Ctrl+C does the same in a terminal.
See ota/README.md for the event list.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import signal
import struct
import sys
import threading
import time
import zlib
from dataclasses import dataclass
from typing import Callable, Optional, Protocol

# ── protocol constants (keep in sync with ota_protocol.h) ─────────────────────

PROTOCOL_VERSION = 2

# Version of the --json event format. Bump on incompatible changes; the VS Code
# extension refuses to drive a tool with a different value.
JSON_API = 1

NODES = {
    "ECU": 0x01, "GF": 0x02, "GR": 0x03, "GIL": 0x04,
    "GIR": 0x05, "DASH": 0x06, "TELEM": 0x07, "LVSOC": 0x08,
    "PDM": 0x09, "TEMP": 0x0A,
}
NODE_NAMES = {v: k for k, v in NODES.items()}

ID_ENTER_REQUEST = 0x4F0
ID_BASE = 0x600


def id_cmd(n: int) -> int: return ID_BASE | (n << 4) | 0x0
def id_rsp(n: int) -> int: return ID_BASE | (n << 4) | 0x1
def id_data(n: int) -> int: return ID_BASE | (n << 4) | 0x2


OP_PING, OP_INFO, OP_START, OP_DATA, OP_END, OP_ABORT, OP_RESET, OP_STATUS = range(1, 9)
OP_ENTER = 0x10

INFO_BL_VERSION, INFO_APP_START, INFO_APP_MAX_SIZE, INFO_APP_SIZE, INFO_APP_CRC, INFO_FLAGS = range(6)
FLAG_APP_VECTOR_OK, FLAG_COMMITTED, FLAG_UPDATE_INTERRUPTED = 1, 2, 4

MODE_APP, MODE_BOOTLOADER = 0, 1
MODE_NAMES = {MODE_APP: "app", MODE_BOOTLOADER: "bootloader"}

ST_OK = 0x00
STATUS_NAMES = {
    0x00: "OK", 0x01: "ERR_STATE", 0x02: "ERR_SIZE", 0x03: "ERR_ERASE", 0x04: "ERR_WRITE",
    0x05: "ERR_VERIFY", 0x06: "ERR_CRC", 0x07: "ERR_VECTOR", 0x08: "ERR_SEQ",
    0x09: "ERR_NOT_SAFE", 0x0A: "ERR_UNKNOWN_OP", 0x0B: "ERR_ARG", 0x0C: "ERR_INCOMPLETE",
}
ST_ERR_SEQ = 0x08

DATA_BYTES_PER_FRAME = 7
BLOCK_FRAMES = 64
BLOCK_BYTES = BLOCK_FRAMES * DATA_BYTES_PER_FRAME

BOOT_LISTEN_S = 0.050   # OTA_BOOT_LISTEN_MS in ota/port/ota_stm32.h
BOOT_SETTLE_S = 0.150   # bootloader clock/CAN init before the window + app start-up after it

# ── image tag (keep in sync with ota_image_tag.h) ─────────────────────────────

IMAGE_TAG_MAGIC = b"ARTTUOTA"
IMAGE_TAG_VERSION = 1
IMAGE_TAG_FORMAT = "<8sBBBB16sI"   # magic, tag_version, node_id, protocol, reserved, board[16], reserved
IMAGE_TAG_SIZE = struct.calcsize(IMAGE_TAG_FORMAT)  # 32


class OtaError(Exception):
    """Failure with a stable machine-readable code (shown as event 'error' in --json mode)."""

    def __init__(self, message: str, code: str = "ERROR", **details):
        super().__init__(message)
        self.code = code
        self.details = details


class OtaCancelled(OtaError):
    def __init__(self, message: str = "cancelled"):
        super().__init__(message, code="CANCELLED")


# ── transport ─────────────────────────────────────────────────────────────────

class Transport(Protocol):
    def send(self, can_id: int, data: bytes) -> None: ...
    def recv(self, timeout: float) -> Optional[tuple[int, bytes]]: ...


# USB serial adapters that speak slcan, for "-c auto" and "adapters".
SLCAN_USB_IDS = {
    (0x16D0, 0x117E): "CANable 2.0 (slcan firmware)",
}


def _import_serial_list_ports():
    try:
        from serial.tools import list_ports  # type: ignore
    except ImportError as exc:
        raise OtaError("pyserial is required for slcan: pip install pyserial",
                       code="MISSING_DEPENDENCY", package="pyserial") from exc
    return list_ports


def _import_can():
    try:
        import can  # type: ignore
    except ImportError as exc:
        raise OtaError("python-can is required: pip install python-can",
                       code="MISSING_DEPENDENCY", package="python-can") from exc
    return can


def find_slcan_port() -> str:
    """COM port of the first known slcan adapter (CANable)."""
    for port in _import_serial_list_ports().comports():
        if (port.vid, port.pid) in SLCAN_USB_IDS:
            return port.device
    raise OtaError("no CANable found (USB 16D0:117E): plug it in or pass -c COMx", code="NO_ADAPTER")


class PythonCanTransport:
    """python-can backed transport. Only RSP frames are delivered to the client."""

    def __init__(self, interface: str, channel: str, bitrate: int, extra: Optional[dict] = None):
        can = _import_can()
        self._can = can
        self.bus = can.Bus(interface=interface, channel=channel, bitrate=bitrate, **(extra or {}))
        # Hardware/driver filter: only OTA responses (0x6N1).
        self.bus.set_filters([{"can_id": 0x601, "can_mask": 0x70F, "extended": False}])

    def send(self, can_id: int, data: bytes) -> None:
        msg = self._can.Message(arbitration_id=can_id, data=data, is_extended_id=False)
        for _ in range(200):
            try:
                self.bus.send(msg, timeout=0.05)
                return
            except self._can.CanError:
                time.sleep(0.001)  # adapter TX queue full, back off
        raise OtaError("CAN adapter refused to transmit (bus off / no ACK?)", code="BUS_ERROR")

    def recv(self, timeout: float) -> Optional[tuple[int, bytes]]:
        msg = self.bus.recv(timeout)
        if msg is None:
            return None
        return msg.arbitration_id, bytes(msg.data)

    def close(self) -> None:
        self.bus.shutdown()


# ── adapter discovery ─────────────────────────────────────────────────────────

def _adapter_hint(interface: str) -> Optional[str]:
    """What to install when an interface finds nothing, for the current OS."""
    win, mac = sys.platform.startswith("win"), sys.platform == "darwin"
    if interface == "slcan":
        return "CANable (slcan firmware) appears as a serial port; plug it in. Needs pyserial."
    if interface == "gs_usb":
        if win:
            return "candleLight (gs_usb) needs the WinUSB driver: install it for the device with Zadig. Needs gs_usb and pyusb."
        if mac:
            return "candleLight (gs_usb) needs the gs_usb and pyusb packages and libusb (brew install libusb)."
        return "candleLight (gs_usb) needs pyusb and libusb; on Linux prefer -i socketcan (gs_usb kernel driver)."
    if interface == "pcan":
        if win:
            return "PCAN-USB needs the PEAK driver package (includes PCAN-Basic)."
        if mac:
            return "PCAN-USB needs the PCBUSB library from mac-can.com."
        return "PCAN-USB on Linux: use -i socketcan with the peak_usb kernel driver."
    return None


def _json_safe(value):
    return value if isinstance(value, (str, int, float, bool)) or value is None else str(value)


DRIVER_DETECT_TIMEOUT_S = 2.0

# Vendor libraries python-can loads per interface and OS. An interface whose
# library is not installed is not probed: some (PCAN on macOS) block until
# python-can's detection timeout instead of failing fast.
_DRIVER_LIBS = {
    "pcan": {"win32": "PCANBasic", "darwin": "PCBUSB", "linux": "pcanbasic"},
    "kvaser": {"win32": "canlib32", "linux": "canlib"},
    "vector": {"win32": "vxlapi64"},
    "ixxat": {"win32": "vcinpl2"},
}


_ADAPTER_NAMES = {"pcan": "PCAN-USB", "kvaser": "Kvaser", "vector": "Vector", "ixxat": "IXXAT"}


def _platform_key() -> str:
    return "win32" if sys.platform.startswith("win") else "darwin" if sys.platform == "darwin" else "linux"


def _driver_present(interface: str) -> bool:
    libs = _DRIVER_LIBS.get(interface)
    if libs is None:
        return True  # gs_usb (pyusb), socketcan: let python-can decide
    lib = libs.get(_platform_key())
    if lib is None:
        return False  # no driver for this OS at all
    from ctypes.util import find_library
    return find_library(lib) is not None


def _gs_usb_ready() -> bool:
    """gs_usb + pyusb importable and a libusb backend loadable (then 'not found' means no device)."""
    try:
        import gs_usb  # type: ignore  # noqa: F401
        import usb.backend.libusb1  # type: ignore
        return usb.backend.libusb1.get_backend() is not None
    except Exception:
        return False


def _mac_quarantined(path: str) -> Optional[str]:
    """The real file behind path if macOS still has it quarantined (downloaded, never approved)."""
    if sys.platform != "darwin":
        return None
    real = os.path.realpath(path)
    try:
        import subprocess
        result = subprocess.run(["xattr", "-p", "com.apple.quarantine", real],
                                capture_output=True, timeout=2.0, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    return real if result.returncode == 0 else None


def _driver_load_error(interface: str) -> Optional[str]:
    """
    Why an installed vendor library cannot be loaded, or None if it loads (or has none).
    python-can swallows this and just finds no device, which reads as "not plugged in".
    """
    libs = _DRIVER_LIBS.get(interface)
    lib = libs.get(_platform_key()) if libs else None
    if lib is None:
        return None
    import ctypes
    from ctypes.util import find_library
    path = find_library(lib)
    if path is None:
        return None
    name = _ADAPTER_NAMES.get(interface, interface)
    quarantined = _mac_quarantined(path)
    if quarantined is not None:
        # Loading it would only make macOS check it for seconds, warn, and refuse.
        return (f"{name} driver is installed, but macOS blocks it because it is still marked as downloaded "
                f"(quarantine). Fix once in Terminal: sudo xattr -d com.apple.quarantine {quarantined}")
    try:
        (ctypes.WinDLL if sys.platform.startswith("win") else ctypes.CDLL)(path)  # type: ignore[attr-defined]
        return None
    except OSError as exc:
        if "not valid for use in process" in str(exc) or "system policy" in str(exc):
            return (f"{name} driver ({os.path.basename(path)}) is installed, but macOS blocks it (code signature). "
                    "Install the current version from mac-can.com, or allow it in System Settings > Privacy & Security.")
        if "incompatible architecture" in str(exc) or "wrong architecture" in str(exc):
            return f"{name} driver ({os.path.basename(path)}) is built for another CPU architecture: install the current version."
        return f"{name} driver ({os.path.basename(path)}) is installed but cannot be loaded: {str(exc).splitlines()[0][:160]}"


def _driver_interfaces() -> list[str]:
    plat = _platform_key()
    names = ["socketcan"] if plat == "linux" else []
    names += ["pcan", "gs_usb", "kvaser", "vector", "ixxat"]
    return [n for n in names if n == "gs_usb" or n == "socketcan" or plat in _DRIVER_LIBS[n]]


def iter_adapters(quick: bool = False):
    """
    Yields ("adapter", {interface, channel, label, args}) and ("missing", {interface, hint})
    as they are found: serial (CANable) adapters first, which is instant; then, unless quick,
    the vendor drivers in parallel, capped at DRIVER_DETECT_TIMEOUT_S.
    """
    try:
        ports = _import_serial_list_ports().comports()
    except OtaError:
        ports = []
    serial_found = False
    for port in ports:
        name = SLCAN_USB_IDS.get((port.vid, port.pid))
        if name:
            serial_found = True
            yield "adapter", {"interface": "slcan", "channel": port.device, "label": name, "args": {}}
    if quick:
        return
    if not serial_found:
        yield "missing", {"interface": "slcan", "hint": _adapter_hint("slcan")}

    can = _import_can()
    probe = []
    for iface in _driver_interfaces():
        if not _driver_present(iface):
            if _adapter_hint(iface):
                yield "missing", {"interface": iface, "hint": _adapter_hint(iface)}
            continue
        load_error = _driver_load_error(iface)
        if load_error is not None:
            yield "missing", {"interface": iface, "hint": load_error}
            continue
        probe.append(iface)
    if not probe:
        return
    try:
        configs = can.detect_available_configs(interfaces=probe, timeout=DRIVER_DETECT_TIMEOUT_S)
    except TypeError:  # python-can < 4.5: no timeout argument
        configs = can.detect_available_configs(interfaces=probe)
    except Exception:  # broken vendor driver: treat as "none found"
        configs = []
    seen = set()
    for cfg in configs:
        cfg = dict(cfg)
        iface = str(cfg.pop("interface", ""))
        channel = str(cfg.pop("channel", ""))
        seen.add(iface)
        args = {k: _json_safe(v) for k, v in cfg.items()}
        yield "adapter", {"interface": iface, "channel": channel, "label": f"{iface} {channel}".strip(), "args": args}
    for iface in probe:
        if iface in seen:
            continue
        if iface == "gs_usb" and _gs_usb_ready():
            yield "missing", {"interface": iface, "hint": "candleLight (gs_usb) support is installed, "
                                                          "but no device is plugged in."}
        elif iface in _DRIVER_LIBS:  # its driver is installed, so the device itself is missing
            yield "missing", {"interface": iface, "hint": f"{_ADAPTER_NAMES.get(iface, iface)} driver is installed, "
                                                          "but no device is plugged in."}
        elif _adapter_hint(iface):
            yield "missing", {"interface": iface, "hint": _adapter_hint(iface)}


def list_adapters(quick: bool = False) -> tuple[list[dict], list[dict]]:
    """(found, missing). found: {interface, channel, label, args}; missing: {interface, hint}."""
    found: list[dict] = []
    missing: list[dict] = []
    for kind, item in iter_adapters(quick):
        (found if kind == "adapter" else missing).append(item)
    return found, missing


# ── image checks ──────────────────────────────────────────────────────────────

@dataclass
class ImageTag:
    node: int
    board: str
    protocol: int
    offset: int


def find_image_tag(image: bytes) -> Optional[ImageTag]:
    """The OTA_IMAGE_TAG_DEFINE() record in an app image, or None for untagged images."""
    tags: list[ImageTag] = []
    pos = image.find(IMAGE_TAG_MAGIC)
    while pos >= 0:
        if pos + IMAGE_TAG_SIZE <= len(image):
            _magic, version, node, proto, _r0, board, _r1 = struct.unpack_from(IMAGE_TAG_FORMAT, image, pos)
            if version == IMAGE_TAG_VERSION:
                tags.append(ImageTag(node, board.split(b"\x00", 1)[0].decode("ascii", "replace"), proto, pos))
        pos = image.find(IMAGE_TAG_MAGIC, pos + 1)
    if not tags:
        return None
    if len({(t.node, t.board) for t in tags}) > 1:
        raise OtaError("image contains more than one board tag", code="BAD_IMAGE")
    return tags[0]


def check_image_target(image: bytes, node: int, require_tag: bool = False) -> Optional[ImageTag]:
    """Refuse images built for another node. Untagged images pass unless require_tag."""
    tag = find_image_tag(image)
    if tag is None:
        if require_tag:
            raise OtaError("image has no board tag (OTA_IMAGE_TAG_DEFINE() missing in the app)",
                           code="UNTAGGED_IMAGE")
        return None
    if tag.node != node:
        built_for = NODE_NAMES.get(tag.node, f"0x{tag.node:02X}")
        target = NODE_NAMES.get(node, f"0x{node:02X}")
        raise OtaError(f"image is built for {tag.board} node {built_for}, not {target}",
                       code="WRONG_NODE", image_node=built_for, image_board=tag.board)
    if tag.protocol != PROTOCOL_VERSION:
        raise OtaError(f"image speaks OTA protocol v{tag.protocol}, this tool v{PROTOCOL_VERSION}: "
                       "update the common submodule", code="PROTOCOL_MISMATCH")
    return tag


def stale_image_warning(bin_path: str) -> Optional[str]:
    """A .bin older than the .elf beside it means the objcopy POST_BUILD step did not run."""
    elf = os.path.splitext(bin_path)[0] + ".elf"
    try:
        if os.path.getmtime(elf) > os.path.getmtime(bin_path) + 1.0:
            return f"{os.path.basename(bin_path)} is older than {os.path.basename(elf)}: is the objcopy POST_BUILD step missing?"
    except OSError:
        pass
    return None


def check_vector_table(image: bytes, app_start: int, max_size: int) -> None:
    if len(image) < 8:
        raise OtaError("image too small", code="BAD_IMAGE")
    sp, reset = struct.unpack_from("<II", image, 0)
    if not (0x20000000 <= sp <= 0x20100000):
        raise OtaError(f"initial SP 0x{sp:08X} is not in RAM: is this a raw .bin linked for the app slot?",
                       code="BAD_IMAGE")
    if not (app_start <= reset < app_start + max_size) or not (reset & 1):
        raise OtaError(f"reset vector 0x{reset:08X} is outside the app area at 0x{app_start:08X}: "
                       "image linked for the wrong address (bootloader-less build?)", code="BAD_IMAGE")


# ── client ────────────────────────────────────────────────────────────────────

@dataclass
class Response:
    op: int
    status: int
    b2: int
    b3: int
    value: int


def status_name(st: int) -> str:
    return STATUS_NAMES.get(st, f"0x{st:02X}")


ProgressFn = Callable[[int, int, float], None]   # written, size, bytes per second


class OtaClient:
    def __init__(self, transport: Transport, node: int, log=print,
                 progress: Optional[ProgressFn] = None, cancel: Optional[threading.Event] = None):
        self.t = transport
        self.node = node
        self.log = log
        self.progress = progress
        self.cancel = cancel

    # low level

    def _sleep(self, seconds: float) -> None:
        """Wait without talking on the bus. Transports with their own clock (simulator) provide sleep()."""
        getattr(self.t, "sleep", time.sleep)(seconds)

    def _cancelled(self) -> bool:
        return self.cancel is not None and self.cancel.is_set()

    def _drain(self) -> None:
        while self.t.recv(0.0) is not None:
            pass

    def _wait(self, op: int, timeout: float) -> Optional[Response]:
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            frame = self.t.recv(remaining)
            if frame is None:
                return None
            can_id, data = frame
            if can_id != id_rsp(self.node) or len(data) < 2:
                continue
            data = data.ljust(8, b"\x00")
            if data[0] != op:
                continue
            return Response(data[0], data[1], data[2], data[3], struct.unpack_from("<I", data, 4)[0])

    def _cmd(self, op: int, payload: bytes = b"", timeout: float = 0.5) -> Optional[Response]:
        # Drop anything already queued (late replies, or bytes left in the serial
        # buffer by a previous run: python-can's slcan does not flush on open), so
        # the reply we accept is the one to this command.
        self._drain()
        self.t.send(id_cmd(self.node), bytes([op]) + payload.ljust(7, b"\x00"))
        return self._wait(op, timeout)

    def _expect_ok(self, rsp: Optional[Response], what: str) -> Response:
        if rsp is None:
            raise OtaError(f"{what}: no response from node {NODE_NAMES.get(self.node, self.node)}",
                           code="NO_RESPONSE")
        if rsp.status != ST_OK:
            raise OtaError(f"{what}: {status_name(rsp.status)}", code=status_name(rsp.status))
        return rsp

    def _report(self, written: int, size: int, t0: float) -> None:
        rate = written / max(time.monotonic() - t0, 1e-6)
        if self.progress is not None:
            self.progress(written, size, rate)
        else:
            self.log(f"\r  {written:>8}/{size} B  {100 * written // size:3d}%  {rate / 1024:5.1f} KB/s", end="")

    # commands

    def ping(self, timeout: float = 0.2) -> Optional[int]:
        """Returns OTA_MODE_* or None when the node does not answer."""
        rsp = self._cmd(OP_PING, timeout=timeout)
        return None if rsp is None else rsp.b2

    def info(self, idx: int) -> int:
        return self._expect_ok(self._cmd(OP_INFO, bytes([idx])), f"INFO[{idx}]").value

    def abort(self) -> None:
        """Best effort: drop the bootloader's session. The node stays in the bootloader."""
        try:
            self._cmd(OP_ABORT, timeout=0.3)
        except OtaError:
            pass

    def enter_bootloader(self, timeout: float = 3.0, catch: bool = False) -> None:
        mode = self.ping()
        if mode == MODE_BOOTLOADER:
            return
        if mode == MODE_APP:
            self.t.send(ID_ENTER_REQUEST, bytes([self.node]) + b"OTA" + bytes(4))
            self._expect_ok(self._wait(OP_ENTER, 0.5), "ENTER")
        elif not catch:
            raise OtaError("node does not answer PING (wrong node/bitrate, or app not running OTA hook; try --catch)",
                           code="NO_RESPONSE")
        else:
            self.log("No answer. Power-cycle / reset the node now, waiting to catch the bootloader...")
            timeout = max(timeout, 30.0)

        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self._cancelled():
                raise OtaCancelled("cancelled while waiting for the bootloader")
            if self.ping(timeout=0.02 if catch else 0.1) == MODE_BOOTLOADER:
                return
        raise OtaError("node did not come up in bootloader mode", code="TIMEOUT")

    def flash(self, image: bytes, retries: int = 5) -> None:
        size = len(image)
        crc = zlib.crc32(image) & 0xFFFFFFFF

        app_start = self.info(INFO_APP_START)
        max_size = self.info(INFO_APP_MAX_SIZE)
        check_vector_table(image, app_start, max_size)
        if size > max_size:
            raise OtaError(f"image is {size} B, node app area is {max_size} B", code="ERR_SIZE")

        self.log(f"Image {size} B, CRC32 0x{crc:08X}, target 0x{app_start:08X}")
        self._expect_ok(self._cmd(OP_START, bytes(3) + struct.pack("<I", size), timeout=2.0), "START")

        written = 0
        attempts = 0
        t0 = time.monotonic()
        while written < size:
            if self._cancelled():
                self.abort()
                raise OtaCancelled(f"cancelled at {written}/{size} B; the node stays in the bootloader, "
                                   "flash again or reset it")
            block = image[written:written + BLOCK_BYTES]
            self._drain()
            for seq in range(0, len(block), DATA_BYTES_PER_FRAME):
                chunk = block[seq:seq + DATA_BYTES_PER_FRAME]
                self.t.send(id_data(self.node), bytes([seq // DATA_BYTES_PER_FRAME]) + chunk.ljust(7, b"\xFF"))

            rsp = self._wait(OP_DATA, 2.0)
            if rsp is not None and rsp.status == ST_OK and rsp.value == written + len(block):
                written = rsp.value
                attempts = 0
                self._report(written, size, t0)
                continue

            if rsp is not None and rsp.status not in (ST_OK, ST_ERR_SEQ):
                raise OtaError(f"block at {written}: {status_name(rsp.status)}", code=status_name(rsp.status))

            attempts += 1
            if attempts > retries:
                raise OtaError(f"block at {written}: giving up after {retries} retries", code="TIMEOUT")
            # Resync: STATUS tells us where the node is and drops its partial block.
            st = self._expect_ok(self._cmd(OP_STATUS, timeout=1.0), "STATUS")
            if st.value % BLOCK_BYTES != 0 and st.value != size:
                raise OtaError(f"node reports misaligned progress {st.value}", code="ERR_SEQ")
            written = st.value
        if self.progress is None:
            self.log("")

        self._expect_ok(self._cmd(OP_END, bytes(3) + struct.pack("<I", crc), timeout=5.0), "END")
        dt = time.monotonic() - t0
        self.log(f"Verified and committed in {dt:.1f} s ({size / dt / 1024:.1f} KB/s)")

    def reset(self, wait_app: float = 3.0) -> bool:
        self._expect_ok(self._cmd(OP_RESET), "RESET")
        # Stay quiet through the bootloader's post-reset listen window: a PING
        # inside it means "host wants me" and would keep the node in the bootloader.
        self._sleep(BOOT_LISTEN_S + BOOT_SETTLE_S)
        deadline = time.monotonic() + wait_app
        while time.monotonic() < deadline:
            if self.ping(timeout=0.1) == MODE_APP:
                return True
        return False


# ── output ────────────────────────────────────────────────────────────────────

class Output:
    """Human-readable text (default) or one JSON object per line (--json)."""

    def __init__(self, json_mode: bool, stream=None, err_stream=None):
        self.json = json_mode
        self.stream = stream or sys.stdout
        self.err = err_stream or sys.stderr
        self._lock = threading.Lock()
        self._mid_line = False   # a \r progress line is open (text mode)

    def event(self, kind: str, text: Optional[str] = None, **fields) -> None:
        if self.json:
            with self._lock:
                self.stream.write(json.dumps({"event": kind, **fields}) + "\n")
                self.stream.flush()
        elif text is not None:
            self._end_line()
            print(text, file=self.stream, flush=True)

    def log(self, text: str = "", end: str = "\n") -> None:
        if self.json:
            text = text.strip()
            if text:
                self.event("log", message=text)
            return
        if end == "" and text.startswith("\r"):
            self._mid_line = True
        elif self._mid_line and text == "":
            self._mid_line = False
        print(text, end=end, file=self.stream, flush=True)

    def warning(self, code: str, message: str) -> None:
        self.event("warning", f"WARNING: {message}", code=code, message=message)

    def progress(self, written: int, size: int, rate: float) -> None:
        if self.json:
            self.event("progress", written=written, size=size, rate=round(rate))
        else:
            self.log(f"\r  {written:>8}/{size} B  {100 * written // size:3d}%  {rate / 1024:5.1f} KB/s", end="")

    def error(self, exc: OtaError) -> None:
        if self.json:
            self.event("error", code=exc.code, message=str(exc), **exc.details)
        else:
            self._end_line()
            print(f"ERROR: {exc}", file=self.err, flush=True)

    def _end_line(self) -> None:
        if self._mid_line:
            print(file=self.stream, flush=True)
            self._mid_line = False


def install_cancel(cancel: threading.Event, watch_stdin: bool) -> None:
    """First Ctrl+C / SIGTERM / 'cancel' line sets the event; a second Ctrl+C kills as usual."""

    def on_signal(signum, _frame):
        cancel.set()
        signal.signal(signum, signal.default_int_handler if signum == signal.SIGINT else signal.SIG_DFL)

    if threading.current_thread() is threading.main_thread():
        signal.signal(signal.SIGINT, on_signal)
        if hasattr(signal, "SIGTERM"):
            signal.signal(signal.SIGTERM, on_signal)

    if watch_stdin:
        # Windows has no SIGTERM for child processes: the extension writes "cancel".
        def reader():
            for line in sys.stdin:
                if line.strip().lower() == "cancel":
                    cancel.set()
                    return
        threading.Thread(target=reader, name="ota-cancel", daemon=True).start()


# ── CLI ───────────────────────────────────────────────────────────────────────

def parse_node(text: str) -> int:
    key = text.upper()
    if key in NODES:
        return NODES[key]
    try:
        return int(text, 0)
    except ValueError:
        raise argparse.ArgumentTypeError(f"unknown node '{text}', use one of {', '.join(NODES)}")


def parse_adapter_arg(text: str) -> tuple[str, object]:
    key, sep, value = text.partition("=")
    if not sep or not key:
        raise argparse.ArgumentTypeError(f"expected key=value, got '{text}'")
    try:
        return key, int(value, 0)
    except ValueError:
        return key, value


def node_label(node: int) -> str:
    return NODE_NAMES.get(node, f"0x{node:02X}")


def cmd_scan(transport: Transport, args, out: Output, cancel: threading.Event) -> int:
    for name, node in NODES.items():
        if cancel.is_set():
            raise OtaCancelled()
        mode = OtaClient(transport, node).ping(timeout=0.1)
        if mode is not None:
            out.event("node", f"  {name:6s} (0x{node:02X})  {'bootloader' if mode == MODE_BOOTLOADER else 'application'}",
                      node=name, id=node, mode=MODE_NAMES.get(mode, str(mode)))
    return 0


def cmd_info(transport: Transport, args, out: Output, cancel: threading.Event) -> int:
    client = OtaClient(transport, args.node, log=out.log, cancel=cancel)
    mode = client.ping()
    if mode is None:
        raise OtaError("no answer", code="NO_RESPONSE")
    if mode == MODE_APP:
        out.event("info", "Node is running its application (OTA hook present). Use 'flash' or 'enter' for bootloader info.",
                  node=node_label(args.node), mode="app")
        return 0
    ver = client.info(INFO_BL_VERSION)
    flags = client.info(INFO_FLAGS)
    app_start, app_max = client.info(INFO_APP_START), client.info(INFO_APP_MAX_SIZE)
    app_size, app_crc = client.info(INFO_APP_SIZE), client.info(INFO_APP_CRC)
    text = "\n".join([
        f"  bootloader   v{ver >> 16}.{ver & 0xFFFF}",
        f"  app area     0x{app_start:08X}, {app_max} B",
        f"  committed    {app_size} B, CRC 0x{app_crc:08X}",
        f"  flags        vector_ok={bool(flags & FLAG_APP_VECTOR_OK)} committed={bool(flags & FLAG_COMMITTED)} "
        f"interrupted={bool(flags & FLAG_UPDATE_INTERRUPTED)}",
    ])
    out.event("info", text, node=node_label(args.node), mode="bootloader",
              bootloader_version=f"{ver >> 16}.{ver & 0xFFFF}", app_start=app_start, app_max_size=app_max,
              app_size=app_size, app_crc=app_crc, vector_ok=bool(flags & FLAG_APP_VECTOR_OK),
              committed=bool(flags & FLAG_COMMITTED), interrupted=bool(flags & FLAG_UPDATE_INTERRUPTED))
    return 0


def cmd_enter(transport: Transport, args, out: Output, cancel: threading.Event) -> int:
    if args.catch:
        out.event("phase", None, phase="catch", message="Power-cycle or reset the node now")
    OtaClient(transport, args.node, log=out.log, cancel=cancel).enter_bootloader(catch=args.catch)
    out.event("node", "Node is in bootloader mode.", node=node_label(args.node), id=args.node, mode="bootloader")
    return 0


def load_image(path: str) -> bytes:
    try:
        with open(path, "rb") as f:
            return f.read()
    except OSError as exc:
        raise OtaError(f"cannot read {path}: {exc.strerror}", code="NO_IMAGE") from exc


def cmd_flash(transport: Transport, args, out: Output, cancel: threading.Event) -> int:
    image = load_image(args.bin)
    stale = stale_image_warning(args.bin)
    if stale:
        out.warning("STALE_IMAGE", stale)
    # Before touching the node: a wrong image must not knock the right node into its bootloader.
    tag = check_image_target(image, args.node, require_tag=args.require_tag)
    if tag is None:
        out.warning("UNTAGGED_IMAGE", "image has no board tag; cannot confirm it is built for "
                    f"{node_label(args.node)}")
    out.event("image", None, path=args.bin, size=len(image), crc=zlib.crc32(image) & 0xFFFFFFFF,
              tagged=tag is not None, board=tag.board if tag else None,
              image_node=node_label(tag.node) if tag else None)

    client = OtaClient(transport, args.node, log=out.log, progress=out.progress if out.json else None, cancel=cancel)
    out.event("phase", None, phase="enter", message=f"Entering bootloader on {node_label(args.node)}")
    if args.catch:
        out.event("phase", None, phase="catch", message="Power-cycle or reset the node now")
    client.enter_bootloader(catch=args.catch)
    out.event("phase", None, phase="flash", message="Writing image")
    client.flash(image)
    if args.no_reset:
        return 0
    out.event("phase", "Starting application...", phase="reset", message="Starting application")
    up = client.reset()
    out.event("result", "Application is up." if up else "Reset sent, but the app did not answer PING yet.",
              app_running=up)
    return 0


def cmd_reset(transport: Transport, args, out: Output, cancel: threading.Event) -> int:
    client = OtaClient(transport, args.node, log=out.log, cancel=cancel)
    mode = client.ping()
    if mode is None:
        raise OtaError("no answer", code="NO_RESPONSE")
    if mode == MODE_APP:
        # The bootloader starts a valid app by itself after 30 s without traffic.
        out.event("result", "Already running the application, nothing to reset.", app_running=True)
        return 0
    ok = client.reset()
    out.event("result", "Application is up." if ok else "Reset sent, app did not answer PING.", app_running=ok)
    return 0


def cmd_adapters(out: Output, quick: bool = False, cancel: Optional[threading.Event] = None) -> int:
    """Streams each adapter as soon as it is found (CANables first, drivers after)."""
    found = 0
    for kind, item in iter_adapters(quick):
        if cancel is not None and cancel.is_set():
            raise OtaCancelled("adapter search stopped")
        if kind == "adapter":
            found += 1
            out.event("adapter", f"  {item['interface']:8s} {item['channel']:16s} {item['label']}", **item)
        else:
            out.event("adapter_missing", f"  {item['interface']:8s} not found: {item['hint']}", **item)
    if found == 0:
        text = "No CANable found." if quick else "No CAN adapters found."
        out.event("log", text, message=text)
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="ART TU OTA-over-CAN flasher")
    p.add_argument("-i", "--interface", default="pcan", help="python-can interface (pcan, gs_usb, slcan, socketcan, ...)")
    p.add_argument("-c", "--channel", default="PCAN_USBBUS1",
                   help="python-can channel; 'auto' with -i slcan finds a CANable's COM port")
    p.add_argument("-b", "--bitrate", type=int, default=500000)
    p.add_argument("-a", "--adapter-arg", type=parse_adapter_arg, action="append", default=[], metavar="KEY=VALUE",
                   help="extra python-can Bus argument, repeatable (e.g. gs_usb: -a index=0)")
    p.add_argument("--json", action="store_true", help="machine-readable output, one JSON event per line")
    p.add_argument("-v", "--verbose", action="store_true", help="show python-can's own driver messages")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("version", help="tool, protocol and JSON API version")
    sp = sub.add_parser("adapters", help="list connected CAN adapters")
    sp.add_argument("--quick", action="store_true", help="serial (CANable) adapters only: instant, no vendor drivers")
    sub.add_parser("scan", help="list nodes answering OTA PING")
    for name in ("info", "enter", "reset"):
        sp = sub.add_parser(name)
        sp.add_argument("--node", type=parse_node, required=True)
        if name == "enter":
            sp.add_argument("--catch", action="store_true", help="wait for a power-cycle to catch the bootloader")
    sp = sub.add_parser("flash")
    sp.add_argument("--node", type=parse_node, required=True)
    sp.add_argument("--bin", required=True, help="raw binary linked for the app slot")
    sp.add_argument("--catch", action="store_true", help="wait for a power-cycle to catch the bootloader")
    sp.add_argument("--no-reset", action="store_true", help="stay in the bootloader after flashing")
    sp.add_argument("--require-tag", action="store_true",
                    help="refuse images without an OTA_IMAGE_TAG_DEFINE() board tag")
    return p


HANDLERS = {"scan": cmd_scan, "info": cmd_info, "enter": cmd_enter, "flash": cmd_flash, "reset": cmd_reset}


def run(args, out: Output, cancel: threading.Event, transport: Optional[Transport] = None) -> int:
    """Run one parsed command. Pass transport to skip opening an adapter (tests)."""
    if args.cmd == "version":
        out.event("version", f"ota_flash: protocol v{PROTOCOL_VERSION}, JSON API {JSON_API}",
                  protocol=PROTOCOL_VERSION, json_api=JSON_API, nodes=NODES)
        return 0
    try:
        if args.cmd == "adapters":
            return cmd_adapters(out, quick=getattr(args, "quick", False), cancel=cancel)
        if transport is None:
            if args.channel.lower() == "auto":
                if args.interface != "slcan":
                    raise OtaError("-c auto only works with -i slcan", code="BAD_ARGS")
                args.channel = find_slcan_port()
                out.event("log", f"Using {args.channel} (auto-detected CANable)", message=f"Using {args.channel}")
            try:
                transport = PythonCanTransport(args.interface, args.channel, args.bitrate, dict(args.adapter_arg))
            except OtaError:
                raise
            except Exception as exc:  # adapter missing, port busy, driver errors
                raise OtaError(f"cannot open {args.interface} on {args.channel}: {exc}", code="ADAPTER",
                               interface=args.interface, channel=args.channel,
                               hint=_adapter_hint(args.interface)) from exc
        try:
            return HANDLERS[args.cmd](transport, args, out, cancel)
        finally:
            close = getattr(transport, "close", None)
            if close is not None:
                close()
    except OtaCancelled as exc:
        out.error(exc)
        return 130
    except OtaError as exc:
        out.error(exc)
        return 1


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    if not args.verbose:
        # python-can logs every vendor library it cannot load ("Kvaser canlib is unavailable",
        # "uptime library not available", ...): noise unless you are debugging a driver.
        logging.getLogger("can").setLevel(logging.ERROR)
    out = Output(args.json)
    cancel = threading.Event()
    install_cancel(cancel, watch_stdin=args.json)
    rc = run(args, out, cancel)
    out.event("done", None, ok=rc == 0, exit_code=rc)
    if args.cmd == "adapters":
        # A vendor driver probe that hit python-can's timeout keeps a worker thread alive,
        # and the interpreter would wait for it at exit. Nothing is open at this point.
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(rc)
    return rc


if __name__ == "__main__":
    sys.exit(main())
