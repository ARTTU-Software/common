# ART TU CAN Flash (VS Code extension)

Build a board's firmware and flash it over the car's CAN bus from VS Code, with
whatever CAN adapter you have: CANable (slcan), PCAN-USB, candleLight (gs_usb),
Kvaser, SocketCAN, Vector, IXXAT.

The extension does no CAN work itself. It runs the board repo's own
`Drivers/common/ota/tools/ota_flash.py --json` and shows its events, so the
flasher always matches the bootloader that repo was built with, and there is one
protocol implementation (tested in `common/ota/tools/test`).

## Use

| Where | What |
|---|---|
| Status bar `$(plug) CANable (COM6)` | adapter on this computer; click to change |
| Status bar `$(circuit-board) ECU` | node this repo flashes; click to change (Gateway/GI: pick the side) |
| Status bar `$(zap) Flash`, `Ctrl+Alt+U` / `Cmd+Alt+U` | build the CMake preset, then flash the `.bin` over CAN |
| Activity bar, **ART TU CAN** | nodes that answered the last scan; right-click for Info, Enter bootloader, Start application, Build and flash |
| Command palette, `ART TU:` | everything above, plus *Flash without building*, *Flash, catching the bootloader at power-up*, *Build and flash every target* |

During a flash the notification shows bytes, KB/s and a Cancel button. Cancel
tells the node to abort; it stays in its bootloader (safe) until you flash
again or start the app.

## Set up a board repo (once, committed)

`.vscode/settings.json`:

```jsonc
// most boards
"arttuCan.targets": [{ "node": "ECU" }]

// one firmware, two nodes: one CMake build preset per side
"arttuCan.targets": [
  { "node": "GF", "preset": "Debug-GF" },
  { "node": "GR", "preset": "Debug-GR" }
]
```

If the setting is missing, the first flash asks for the node and writes it.
The board's app must use `ota_add_app()` from `common/ota/ota.cmake` (it writes
`<project>.bin` next to the `.elf`) and should define `OTA_IMAGE_TAG_DEFINE()`
(see `common/ota/README.md`). Recommend the extension in
`.vscode/extensions.json`:

```json
{ "recommendations": ["arttu-software.arttu-can-flash"] }
```

## Set up a computer (once)

1. Install the extension: `code --install-extension arttu-can-flash-<version>.vsix`.
2. Have Python 3.9 or newer installed (python.org, Homebrew, or the Microsoft Store).

That's it. Nothing else to install or configure:

- **Python packages**: on first use the extension creates its own Python environment
  (in VS Code's storage for the extension, not in any repo) and installs
  `ota/tools/requirements.txt` into it. That takes a minute once; after that it is
  reused, and updated by itself when the requirements change. If it ever breaks:
  *ART TU: Reinstall Python environment for CAN flashing*. To use your own
  interpreter instead, set `arttuCan.pythonPath`.
- **Adapter**: with exactly one CANable plugged in, it is used without asking and
  saved as "the CANable" (`channel: auto`), so plugging it into another USB port
  (COM6 becomes COM7) changes nothing. If the saved adapter is gone and a single
  CANable is plugged in, the extension switches to it by itself. Otherwise the
  picker opens: CANables show at once, PCAN/Kvaser/candleLight within ~2 s, the
  refresh button searches again after you plug something in.

Adapters it cannot use are listed with the reason:

| Adapter | Windows | macOS | Linux |
|---|---|---|---|
| CANable (slcan) | none (COM port) | none | none |
| candleLight (gs_usb) | WinUSB driver via Zadig | `brew install libusb` | use `socketcan` |
| PCAN-USB | PEAK driver (PCAN-Basic) | PCBUSB library (mac-can.com) | use `socketcan` (peak_usb) |

**macOS and PCAN**: the PCBUSB installer leaves the library marked as downloaded
(quarantined). macOS then refuses to load it from Python, after a slow check and a
warning. The picker says so and shows the one-time fix:
`sudo xattr -d com.apple.quarantine /usr/local/lib/libPCBUSB.<version>.dylib`.

The adapter is a machine setting (`arttuCan.adapter`), never committed.

## Safety

- **Wrong board**: ECU, Dashboard and Telemetry use the same app address, so the
  bootloader's vector check cannot tell their images apart. `ota_flash.py` reads the
  image's board tag before sending anything and refuses an image built for another
  node. Untagged images flash with a warning; set `arttuCan.requireImageTag` once
  every board has the tag.
- **Old image**: a `.bin` older than its `.elf` (objcopy step missing) is not flashed
  without asking.
- **Not safe to reboot**: the app's `is_safe` callback can refuse (`ERR_NOT_SAFE`, e.g.
  tractive system on); the extension says so instead of retrying.
- **Debugger attached**: flashing asks first, since a halted core cannot answer.
- **One CAN operation at a time**: the adapter can only be opened once.
- OTA writes only the app area. It never erases the Gateway's EEPROM calibration page.

## Settings

| Setting | Scope | Default |
|---|---|---|
| `arttuCan.targets` | repo | `[]` (asks) |
| `arttuCan.adapter` | machine | none (asks) |
| `arttuCan.bitrate` | repo | 500000 |
| `arttuCan.buildBeforeFlash` | any | true |
| `arttuCan.requireImageTag` | repo | false |
| `arttuCan.pythonPath` | machine | empty: the extension's own environment |
| `arttuCan.toolPath` | repo | `Drivers/common/ota/tools/ota_flash.py` |
| `arttuCan.cmakePath` | machine | `cmake.cmakePath`, else `cmake` |

Builds go through CMake Tools when the target's preset is the active one (same
environment as your normal builds). Other presets (e.g. the second Gateway side)
run `cmake --build --preset` as a task; set `arttuCan.cmakePath` if CMake is only
reachable through the STM32Cube extension.

## Develop

```bash
npm install
npm test          # compile + unit tests (uses ../../ota/tools/ota_flash.py)
npm run package   # arttu-can-flash-<version>.vsix
```

Press F5 with this folder open to start an Extension Development Host. The JSON
events it consumes are listed in `common/ota/README.md`; `JSON_API` in
`ota_flash.py` and `SUPPORTED_JSON_API` in `src/protocol.ts` must match.
