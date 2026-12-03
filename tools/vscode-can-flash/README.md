# ART TU CAN Flash (VS Code extension)

This extension builds a board's firmware and flashes it onto the board over the
car's CAN bus, from inside VS Code. You don't need an ST-Link for normal updates,
and you can use whichever CAN adapter you have: CANable (slcan), PCAN-USB,
candleLight (gs_usb), Kvaser, SocketCAN, Vector or IXXAT.

The extension itself never talks to the CAN bus. It runs the board repo's own
`Drivers/common/ota/tools/ota_flash.py --json` script and shows what the script
reports. Because the script comes from the same `common` checkout the bootloader
was built from, the flasher and the bootloader always speak the same version of
the protocol. There is only one implementation of that protocol, and its tests
live in `common/ota/tools/test`.

## Quick start

1. Install the extension (see [Set up a computer](#set-up-a-computer-once)).
2. Open a board repo in VS Code, or the folder that holds all the board repos
   (for example `ARTTU Software Dev`).
3. Plug in the CAN adapter and power the car's CAN bus.
4. Click `$(zap) Flash` in the status bar, or press `Ctrl+Alt+U` (`Cmd+Alt+U` on a Mac).

The first time, the extension sets up its Python environment (about a minute, once).
After that, one click builds and flashes.

The green Play button in Run and Debug does not flash. It still starts your normal
debug session. Use the Flash button or the shortcut instead.

## Where to find things

| Where | What it does |
|---|---|
| Status bar `$(plug) CANable (COM6)` | The adapter this computer uses. Click to change it. |
| Status bar `$(circuit-board) Telemetry · TELEM` | The board that Flash builds and flashes, and its node. Click to pick another board. A `$(warning)` means the board can't be flashed yet; hover to see why. |
| Status bar `$(zap) Flash`, `Ctrl+Alt+U` / `Cmd+Alt+U` | Build the selected board, then flash its `.bin` over CAN. |
| Activity bar, **ART TU CAN**, *Boards* | Every board in the opened folder, with what it still needs (ready, not built yet, no OTA). Click one to select it, ⚡ to build and flash it, right-click for *Flash without building* or *Open board repo in new window*. |
| Activity bar, **ART TU CAN**, *CAN bus* | The nodes that answered the last scan. Right-click one for Show bootloader info, Enter bootloader, Start application, or Build and flash this node. |
| Command palette, `ART TU:` | All of the above, plus *Pick board to flash*, *Add a board*, *Save the board list to settings*, *Build and flash several boards*, *Flash over CAN without building*, *Flash over CAN, catching the bootloader at power-up*, *Scan CAN bus for nodes*, *Cancel CAN operation* and *Show CAN flash log*. |

While a flash runs, a notification shows the bytes sent, the speed in KB/s and a
Cancel button. Cancel tells the node to stop. The node then stays in its
bootloader, which is safe, until you flash again or start the app.

The output panel **ART TU CAN** (*ART TU: Show CAN flash log*) has the full log of
every run.

## All boards in one window

Open `ARTTU Software Dev` (the folder with ECU, Telemetry, CAN-Gateway, common and
the rest side by side) and the *Boards* panel lists every board repo in it. You
don't have to open each repo on its own.

The extension finds the boards by itself. For each repo folder directly inside
the opened folder that is a CMake project, it takes the node from:

1. the repo's own `arttuCan.targets` in its `.vscode/settings.json`, or else
2. the folder name: `ECU` is ECU, `Telemetry` is TELEM, `Dashboard` is DASH,
   `CAN-Gateway` is GF and GR, `Galvanic-Isolator` is GIL and GIR, and so on.

Repos that match neither (BMS-Master, apps without CMake) are left out.

The selected board follows the file you're editing: open a file in `ECU/` and the
status bar switches to ECU. Pick a board from the status bar or the panel to choose
one yourself.

### Your own list, with node IDs

To fix the list, rename boards or set a preset per side, run *ART TU: Save the board
list to settings*. It writes what was found into `arttuCan.boards` in the opened
folder's `.vscode/settings.json`, and from then on that list is used as it is:

```jsonc
"arttuCan.boards": [
  { "path": "ECU", "node": "ECU" },
  { "path": "Telemetry", "node": "TELEM" },
  { "path": "CAN-Gateway", "node": "GF", "preset": "Debug-GF" },
  { "path": "CAN-Gateway", "node": "GR", "preset": "Debug-GR", "name": "Gateway rear" }
]
```

`path` is relative to the opened folder. `name`, `preset` and `binary` are optional.
*ART TU: Add a board* adds an entry by picking the folder, node and preset from
lists. Delete the setting to go back to automatic.

If a board's repo has no `ota_flash.py` of its own (old `Drivers/common`), scans and
the adapter search use the one in `common/` next to it. Flashing that board still
needs its repo set up for OTA (see below); the *Boards* panel says what is missing.

## How flashing over CAN works

Every board has two programs in its flash memory:

| Area | Address | What it is |
|---|---|---|
| Bootloader | `0x0800_0000`, 24 KB | Flashed once with an ST-Link. Never changes over CAN. |
| Meta page | `0x0800_6000` | Small record of the last update (started, finished). |
| App | `0x0800_8000` on most boards | Your firmware. This is what the extension replaces. The Gateway's app starts at `0x0800_6800`, GI and LV SoC at `0x0800_7000`. |

When you press Flash, this happens:

1. The tool sends an "enter bootloader" request on CAN ID `0x4F0` with the node's ID
   in it. Every node sees that ID, but only the named node reacts.
2. The running app asks its `is_safe` check whether a reboot is OK right now
   (for example, not with the tractive system on). If yes, it resets into the
   bootloader. If no, it answers `ERR_NOT_SAFE` and nothing else happens.
3. The bootloader answers on the node's own IDs: `0x6N0` for commands from the
   computer, `0x6N1` for its replies and `0x6N2` for data, where N is the node ID.
4. The tool sends START with the image size. The bootloader writes "update started"
   in the meta page and gets the app area ready for the new image.
5. The image goes over in blocks of 448 bytes (64 CAN frames of 7 bytes each). The
   bootloader confirms every block, and if a frame goes missing, the two sides
   agree on where to continue.
6. The tool sends END with a CRC32 of the whole image. The bootloader computes its
   own CRC over what it wrote and compares. Only if they match does it write
   "update finished" in the meta page.
7. The tool sends RESET and the bootloader starts the new app.

If anything stops the update halfway (cancel, power loss, unplugged cable), the
meta page says "started" without "finished". The bootloader then refuses to run
the half-written app and stays in the bootloader, waiting. Flash again and it
finishes normally.

Node IDs: ECU 1, GF 2, GR 3, GIL 4, GIR 5, DASH 6, TELEM 7, LVSOC 8, PDM 9, TEMP 10.

### When the app does not answer

If the app is broken, crashes at start, or doesn't have the OTA code yet, it can't
react to the `0x4F0` request. The bootloader still listens for 50 ms after every
reset. Run *ART TU: Flash over CAN, catching the bootloader at power-up*, then
power-cycle the board. The tool keeps asking, catches the bootloader in that window
and flashes as usual.

## Which file gets flashed, and does it rebuild?

The flashed file is the `.bin` next to your `.elf` in the build folder of the
CMake preset, for example `build/Debug/ECU.bin`. `ota_add_app()` in
`common/ota/ota.cmake` writes that `.bin` after every build (an `objcopy` step), so
it always matches the `.elf`.

The Python script does not search for the file. The extension finds it and passes
it on with `--bin`:

1. It reads `CMakePresets.json` and looks up the preset's build folder (`binaryDir`).
2. It takes the newest top-level `.elf` in that folder and the `.bin` beside it.
3. It runs `ota_flash.py flash --node <node> --bin <that file>`.

By default Flash builds first. This is the same incremental build you get from the
CMake build button, so only changed files are recompiled. The build runs:

- through CMake Tools, when the board's repo is the folder you opened and its
  preset is the active one, so it uses the same environment as your normal builds;
- as a `cmake --build --preset <preset>` task in the board's repo otherwise (for
  example any board when you opened `ARTTU Software Dev`, or the second Gateway
  side). The task adds the STM32Cube extension's tools (ARM GCC, Ninja, CMake) to
  the end of PATH, using the GCC version the build folder was set up with, so a
  build set up by STM32Cube still finds `arm-none-eabi-gcc` and `arm-none-eabi-objcopy`. Set `arttuCan.cmakePath` if CMake is only reachable through the
  STM32Cube extension.

If the build fails, nothing is flashed. Debug or Release is whatever the preset
builds. To flash the last build without building again, use *ART TU: Flash over
CAN without building*, or set `arttuCan.buildBeforeFlash` to `false`.

## Set up a board repo (once, committed)

The board repo tells the extension which node it is. In `.vscode/settings.json`:

```jsonc
// most boards
"arttuCan.targets": [{ "node": "ECU" }]

// one firmware, two nodes: one CMake build preset per side
"arttuCan.targets": [
  { "node": "GF", "preset": "Debug-GF" },
  { "node": "GR", "preset": "Debug-GR" }
]
```

If the setting is missing, the node comes from the folder name (see
[All boards in one window](#all-boards-in-one-window)). *ART TU: Add a board* with
only the repo open writes it here for you. A target can also name a `binary` to
flash a fixed file.

The board firmware also needs the OTA pieces from `common/ota` (details in
`common/ota/README.md`):

- the bootloader, flashed once with an ST-Link;
- the app built with `ota_add_app()`, so the `.bin` is written and the image is
  linked at the app address;
- `OTA_IMAGE_TAG_DEFINE()` in the app, so the image says which board it is for;
- a CAN filter that lets `0x4F0` and the node's `0x6N0` through, and the app hook
  that answers the enter request.

To have VS Code suggest the extension to everyone who opens the repo, add it to
`.vscode/extensions.json`:

```json
{ "recommendations": ["arttu-software.arttu-can-flash"] }
```

## Set up a computer (once)

1. Install the extension. In VS Code open the Extensions view, click `...` at the
   top, choose *Install from VSIX...* and pick `arttu-can-flash-<version>.vsix`.
   Or from a terminal:

   ```bash
   code --install-extension arttu-can-flash-<version>.vsix
   ```

   On a Mac where `code` is not on the PATH, use the full path:
   `"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"`.
2. Install Python 3.9 or newer (python.org, Homebrew, or the Microsoft Store).

There is nothing else to install or configure.

### Python packages

On first use the extension creates its own Python environment and installs
`ota/tools/requirements.txt` into it (python-can, pyserial, pyusb, gs_usb). The
environment lives in VS Code's storage for the extension, not in any repo. This
takes about a minute, once. After that it is reused, and the extension updates it
by itself when the requirements file changes.

If it ever breaks, run *ART TU: Reinstall Python environment for CAN flashing*. To
use your own interpreter instead, set `arttuCan.pythonPath`; leave it empty to go
back to the extension's own environment.

### Adapter

With exactly one CANable plugged in, the extension uses it without asking and saves
it as "the CANable" (`channel: auto`). Plugging it into another USB port, so COM6
becomes COM7, changes nothing. If the saved adapter is gone and a single CANable is
plugged in, the extension switches to it by itself.

Otherwise the picker opens. CANables show up at once, and PCAN, Kvaser and
candleLight within about 2 seconds. Use the refresh button to search again after
plugging something in. Adapters it can't use are listed with the reason and what to
install:

| Adapter | Windows | macOS | Linux |
|---|---|---|---|
| CANable (slcan) | none (COM port) | none | none |
| candleLight (gs_usb) | WinUSB driver via Zadig | `brew install libusb` | use `socketcan` |
| PCAN-USB | PEAK driver (PCAN-Basic) | PCBUSB library (mac-can.com) | use `socketcan` (peak_usb) |

The adapter is a per-computer setting (`arttuCan.adapter`) and is never committed.

### macOS and PCAN

The PCBUSB installer leaves its library marked as downloaded from the internet
(quarantined). macOS then checks it for a few seconds, shows a warning and refuses
to load it from Python, so PCAN doesn't work and the adapter search is slow. The
picker detects this and shows the fix. Run it once:

```bash
sudo xattr -d com.apple.quarantine /usr/local/lib/libPCBUSB.<version>.dylib
```

## Safety checks

- Wrong board. ECU, Dashboard and Telemetry use the same app address, so the
  bootloader cannot tell their images apart. `ota_flash.py` reads the board tag in
  the image before sending anything and refuses an image built for another node.
  Images without a tag flash with a warning; set `arttuCan.requireImageTag` once
  every board has the tag.
- Old image. A `.bin` older than its `.elf` (the `objcopy` step is missing) is not
  flashed without asking.
- Not safe to reboot. If the app's `is_safe` check refuses (`ERR_NOT_SAFE`, for
  example with the tractive system on), the extension tells you and doesn't retry.
- Debugger attached. A halted core can't answer on CAN, so flashing asks first.
- One CAN operation at a time, because the adapter can only be opened once.
- OTA writes only the app area. It never erases the Gateway's EEPROM calibration
  page.

## When something goes wrong

| Message | What it means | What to do |
|---|---|---|
| Node did not answer (`NO_RESPONSE`) | Nothing replied to the enter request. | Check the adapter, the bitrate and that the board has power. If the app has no OTA hook yet, use the catch command and power-cycle the board. |
| The adapter cannot send (`BUS_ERROR`) | No other device acknowledges frames. | Check that the car's CAN is powered, the bitrate matches and the bus is terminated. |
| Cannot open the CAN adapter (`ADAPTER`, `NO_ADAPTER`) | The saved adapter is unplugged or its driver is missing. | Plug it in or pick another one; the message includes a hint. |
| Refused to reboot (`ERR_NOT_SAFE`) | The app says a reboot isn't safe right now. | Make the car safe and try again. |
| Image built for another node (`WRONG_NODE`) | The `.bin` belongs to a different board. Nothing was sent. | Check the selected target and the build preset. |
| No board tag (`UNTAGGED_IMAGE`) | The repo requires a tag and the image has none. | Add `OTA_IMAGE_TAG_DEFINE()` to the app. |
| Stopped answering (`TIMEOUT`), or `ERR_CRC`, `ERR_WRITE`, `ERR_ERASE`, `ERR_VERIFY` | The update didn't finish. The node is in its bootloader and safe. | Flash again. If it keeps happening, check the wiring and termination. |
| Image does not fit (`ERR_SIZE`) | The app is larger than the node's app area. | Make the app smaller or check the linker script. |
| Python package missing (`MISSING_DEPENDENCY`) | The Python environment lacks a package. | Run *Reinstall Python environment for CAN flashing*. |
| Protocol mismatch | The image, the tool and the bootloader come from different `common` versions. | Update `Drivers/common` in the board repo. |

The full log is in the **ART TU CAN** output panel.

## Settings

| Setting | Where it is stored | Default | What it does |
|---|---|---|---|
| `arttuCan.boards` | opened folder | `[]`: found automatically | The boards to list, each with its repo path, node, and optional name and preset. |
| `arttuCan.targets` | repo | `[]`: from the folder name | Which node(s) this repo flashes, and with which preset. |
| `arttuCan.adapter` | this computer | none (asks) | The CAN adapter to use. |
| `arttuCan.bitrate` | repo | 500000 | CAN bitrate. |
| `arttuCan.buildBeforeFlash` | either | true | Build before every flash. |
| `arttuCan.requireImageTag` | repo | false | Refuse images without a board tag. |
| `arttuCan.pythonPath` | this computer | empty: the extension's own environment | Use a different Python. |
| `arttuCan.toolPath` | repo | `Drivers/common/ota/tools/ota_flash.py` | Where the flash script is. |
| `arttuCan.cmakePath` | this computer | `cmake.cmakePath`, else `cmake` | CMake used for builds outside CMake Tools. |

## How the extension is built

The extension is a thin layer of TypeScript over `ota_flash.py`. It starts the
script with `--json`, and the script prints one JSON event per line (phase,
progress, warning, error, result) and always ends with `done`. To cancel, the
extension writes `cancel` to the script's input; the script tells the node to abort
and exits. The events are listed in `common/ota/README.md`.

| File | Job |
|---|---|
| `src/extension.ts` | Commands, status bar, board and adapter choice, the flash flow with progress and cancel. |
| `src/boards.ts` | Finds the boards, reads `arttuCan.boards`, checks what each board still needs. |
| `src/boardsView.ts` | The *Boards* side panel. |
| `src/build.ts` | Runs a board's build and finds the `.elf` and `.bin`. |
| `src/presets.ts` | Reads `CMakePresets.json` to find each preset's build folder. |
| `src/tool.ts` | Runs `ota_flash.py`, one run at a time, and checks its version. |
| `src/protocol.ts` | Event types, the line parser, adapter arguments, node names. |
| `src/env.ts`, `src/pyenv.ts` | Finds the flash script and sets up the Python environment. |
| `src/messages.ts` | Turns error codes into the messages and buttons you see. |
| `src/nodes.ts` | The *CAN bus* side panel. |

## Develop

```bash
npm install
npm test          # compile + unit tests (uses ../../ota/tools/ota_flash.py)
npm run package   # arttu-can-flash-<version>.vsix
```

Press F5 with this folder open to start an Extension Development Host. `JSON_API`
in `ota_flash.py` and `SUPPORTED_JSON_API` in `src/protocol.ts` must match; change
both when the event format changes.
