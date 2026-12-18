# OTA over CAN

Firmware update for every STM32 node over the car's CAN bus, through a small
bootloader in the first 24 KB of flash. One driver for all boards: the core is
HAL-free, and a single STM32 port covers the G4, H5, L5 and U5 families (picked
automatically from the HAL on the include path).

```
ota/
├── ota_protocol.h          CAN IDs, opcodes, status codes, node IDs (DBC names)
├── ota_app.c/.h            app side: answers PING, handles the 0x4F0 enter request (HAL-free)
├── ota_boot.c/.h           bootloader core: session state machine, START/COMMIT records (HAL-free)
├── ota_crc32.c/.h          CRC-32, same as Python zlib.crc32
├── ota_image_tag.h         OTA_IMAGE_TAG_DEFINE(): board tag in the app image, checked by the host
├── ota.cmake               ota_add_app(<target>) / ota_add_bootloader(<target>)
├── port/
│   ├── ota_stm32.h         public port API + family detection
│   ├── ota_app_stm32.c     app glue: FDCAN send, boot flag, reset
│   ├── ota_bootloader_stm32.c   bootloader runner: filters, listen window, jump
│   ├── ota_stm32_common.c  shared FDCAN + TAMP backup-register helpers
│   └── ota_flash_stm32{g4,h5,l5,u5}.c   flash back-ends (only the matching one compiles)
├── boards/ota_board_*.h    memory map + node ID per board (shared by app and bootloader)
└── tools/
    ├── ota_flash.py        host CLI (python-can): adapters, scan, info, enter, flash, reset; --json
    ├── requirements.txt    python-can, pyserial, pyusb
    └── test/               simulator: real ota_flash.py against real ota_boot.c (host gcc)
```

The VS Code extension that drives `ota_flash.py` lives in
[`tools/vscode-can-flash`](../tools/vscode-can-flash/README.md).

## Boards

| Board | Header | MCU | Bootloader | Meta | App | Status |
|---|---|---|---|---|---|---|
| ECU | `ota_board_ecu.h` | H563 1 MB | 24 KB | `0x0800_6000` | `0x0800_8000`, 992 KB | **tested on hardware** |
| Dashboard | `ota_board_dash.h` | H563ZI 2 MB | 24 KB | `0x0800_6000` | `0x0800_8000`, 2000 KB | header only; verify flash-config area |
| Telemetry | `ota_board_telem.h` | H563RG 1 MB | 24 KB | `0x0800_6000` | `0x0800_8000`, 992 KB | header only |
| Gateway F/R | `ota_board_gateway.h` | G473CE 512 KB | 24 KB | `0x0800_6000` | `0x0800_6800`, 100 KB | FDCAN2; app ends at the EEPROM page `0x0801_F800` |
| GI L/R | `ota_board_gi.h` | L562CE 512 KB | 24 KB | `0x0800_6000` | `0x0800_7000`, 484 KB | port compiles + links (9.7 KB) |
| LV SoC | `ota_board_lvsoc.h` | L562CE 512 KB | 24 KB | `0x0800_6000` | `0x0800_7000`, 484 KB | header only |
| PDM | `ota_board_pdm.h` | U575CI 2 MB | 24 KB | `0x0800_6000` | `0x0800_8000`, 2016 KB | header only |
| Temp sensor | `ota_board_temp.h` | U575CI 2 MB | 24 KB | `0x0800_6000` | `0x0800_8000`, 2016 KB | header only |

Node IDs follow the DBC: ECU=1, GF=2, GR=3, GIL=4, GIR=5, DASH=6, TELEM=7, LVSOC=8.
PDM=9 and TEMP=10 are new and not in MAIN_DBC yet.
The port reads the erase/program unit from the part and clamps the app end to
the real flash size. If a board's addresses don't fit the part's erase unit,
the bootloader still boots the existing app but refuses to write flash.

## Adding OTA to a board

### 1. Application (6 small changes)

1. **Linker script**: `FLASH ORIGIN` = the board's app start, `LENGTH` = app size (table above).
2. **Vector table**: first thing in `main()` (USER CODE 1):
   ```c
   extern uint32_t g_pfnVectors[];
   SCB->VTOR = (uint32_t)g_pfnVectors;
   ```
3. **CAN filter**: let `0x4F0` and `OTA_ID_CMD(node)` (`0x6N0`) into the RX FIFO. Raise
   *Std Filters Nbr* in the `.ioc`, not only in `fdcan.c`.
4. **Init + dispatch**:
   ```c
   #include "ota_stm32.h"
   #include "ota_board_ecu.h"            /* your board's header */

   ota_app_stm32_init(&hfdcan1, OTA_BOARD_NODE_ID, my_is_safe_fn);   /* after the CAN init */

   /* in the RX dispatcher (main loop / CAN task, never an ISR): */
   case OTA_ID_ENTER_REQUEST:
   case OTA_ID_CMD(OTA_BOARD_NODE_ID):
       (void)ota_app_handle_frame(id, payload, len);
       break;
   ```
   `my_is_safe_fn` returns false when the node must not reboot now (e.g. tractive system on).
5. **CMake**:
   ```cmake
   include(${CMAKE_CURRENT_LIST_DIR}/Drivers/common/ota/ota.cmake)
   ota_add_app(${CMAKE_PROJECT_NAME})
   ```
   `ota_add_app()` also writes `<project>.bin` next to the `.elf` after every link, so a
   separate objcopy POST_BUILD step is no longer needed (an old one does no harm).
6. **Board tag** (file scope in `main.c`, e.g. USER CODE 0, after the board header):
   ```c
   #include "ota_image_tag.h"
   OTA_IMAGE_TAG_DEFINE();
   ```
   Puts a 32-byte record (board name, node ID) in the image. `ota_flash.py` reads it before
   touching the bus and refuses an image built for another node. This matters because ECU,
   Dashboard and Telemetry share the app address, so the vector check alone cannot tell
   their images apart. Untagged images still flash, with a warning (`--require-tag` refuses).
   Gateway/GI: the tag takes the side from the `OTA_BOARD_NODE_ID` the app defines.

### 2. Bootloader project (once per board)

1. In STM32CubeMX open the board's `.ioc`, **Save Project As** `<repo>/Bootloader/`.
2. Keep RCC (same clock tree), SYS/DEBUG, the board's CAN FDCAN instance (same bitrate,
   **Std Filters Nbr = 2**) and an LED pin. Disable everything else. Leave other outputs
   at reset/low: that is the node's safe state while it is in the bootloader.
3. Generate (CMake toolchain). Then:
   - linker: `FLASH ORIGIN = 0x08000000, LENGTH = 24K`
   - `CMakeLists.txt`:
     ```cmake
     include(${CMAKE_CURRENT_LIST_DIR}/../Drivers/common/ota/ota.cmake)
     ota_add_bootloader(${CMAKE_PROJECT_NAME})
     foreach(_t ${CMAKE_PROJECT_NAME} STM32_Drivers)   # -O0 Debug builds do not fit 24 KB
         target_compile_options(${_t} PRIVATE $<$<CONFIG:Debug>:-Og>)
     endforeach()
     ```
   - `main.c` (USER CODE Includes / 2):
     ```c
     #include "ota_stm32.h"
     #include "ota_board_ecu.h"
     ...
     static const ota_layout_t layout = OTA_BOARD_LAYOUT;
     ota_bootloader_run(&hfdcan1, &layout);   /* never returns */
     ```
   - optional LED: define `void ota_bootloader_on_poll(uint8_t state, uint32_t tick)`
     (`state == OTA_STATE_RECEIVING` while an image comes in).
4. Flash once with ST-Link: full erase, bootloader, then the app. From then on: CAN only.

### Boards that build one firmware for two nodes

Gateway (front/rear) and GI (left/right) select the side at compile time. Define
`OTA_BOARD_NODE_ID` before including the header:

```c
/* app, e.g. from the gateway's DEVICE_TYPE */
#define OTA_BOARD_NODE_ID ((DEVICE_TYPE == DEVICE_FRONT_GATEWAY) ? OTA_NODE_GF : OTA_NODE_GR)
#include "ota_board_gateway.h"
```

and build the bootloader twice, e.g. `-DOTA_BOARD_NODE_ID=OTA_NODE_GF` / `OTA_NODE_GR` in two
CMake presets. Two nodes with the same ID on the bus will both answer.

### Family notes

- **G4 (Gateways)**: G473CE in dual-bank mode (2 KB pages), CAN on FDCAN2. The old
  firmware enters the ST ROM bootloader on `0x4F0` with byte 0 = `0x02`/`0x03`; replace that
  `case 0x4F0` with the OTA dispatch. The host tool never sends `0x4F0` to a node that has not
  answered an OTA PING, so it cannot trip old gateway firmware. Never full-erase a gateway: the
  EEPROM page at `0x0801_F800` holds the sensor calibration.
- **L5 (GI, LV SoC)**: TrustZone must be disabled (TZEN=0). Works with DBANK=0 or 1.
- **U5 (PDM, temperature sensor)**: TrustZone must be disabled (TZEN=0). 8 KB pages,
  128-bit programming, like the H5.
- **Any board**: pass the FDCAN instance the board really uses (`&hfdcan2` on the Gateway).
- **`0x4F0` is shared**: every node receives the enter request. Firmware must check
  byte 0 (node ID) before acting on it; the LV SoC dev firmware currently starts a capacity
  relearn on any `0x4F0`.
- **Backup register**: the app->bootloader request uses the last TAMP backup register
  (BKP31R), so firmware can keep using BKP0R (Telemetry stores its RTC marker there).
- **RTOS boards (Telemetry/ThreadX, Dashboard)**: call `ota_app_handle_frame()` from the CAN
  thread. A granted request waits up to 20 ms for the TX FIFO, then resets.

## Flashing

From VS Code: the [ArtTU CAN Flash extension](../tools/vscode-can-flash/README.md)
(status bar *Flash*, `Ctrl+Alt+U`). From a terminal:

```
pip install -r ota/tools/requirements.txt
python ota/tools/ota_flash.py adapters                               # what is plugged in, and why others are not usable
python ota/tools/ota_flash.py -i slcan -c COM6 scan
python ota/tools/ota_flash.py -i slcan -c COM6 flash --node ECU --bin build/Debug/ART_26_ECU_V2.bin
python ota/tools/ota_flash.py -i slcan -c COM6 enter --node GF      # then info / reset
```

`-i pcan -c PCAN_USBBUS1` for a PCAN-USB, `-i gs_usb -c 0 -a index=0` for a candleLight
(`-a key=value` passes any extra python-can Bus argument). `--catch` + power cycle reaches a
node whose app does not answer (the bootloader listens 50 ms after every reset). An
interrupted or corrupted update leaves the node in the bootloader; just flash again.
Ctrl+C during a flash sends ABORT and leaves the node in its bootloader.

Before sending anything, `flash` checks the image's board tag (refuses another node's
image) and warns if the `.bin` is older than the `.elf` beside it.

About 16 KB/s on a loaded 500 kbit/s bus (123 KB ECU image: 7.5 s).

### JSON output (`--json`)

For editor integrations. One JSON object per line on stdout; the last is always `done`.
A line `cancel` on stdin stops the command like Ctrl+C. `version` reports `json_api`;
bump `JSON_API` in `ota_flash.py` (and `SUPPORTED_JSON_API` in the extension) on
incompatible changes.

| `event` | Fields | When |
|---|---|---|
| `version` | `protocol`, `json_api`, `nodes` | `version` |
| `adapter` / `adapter_missing` | `interface`, `channel`, `label`, `args` / `interface`, `hint` | `adapters`, streamed as found (CANables first; `--quick`: CANables only, instant) |
| `node` | `node`, `id`, `mode` (`app` / `bootloader`) | `scan`, `enter` |
| `info` | `node`, `mode`, bootloader details when in the bootloader | `info` |
| `image` | `path`, `size`, `crc`, `tagged`, `board`, `image_node` | `flash`, before touching the bus |
| `phase` | `phase` (`enter`, `catch`, `flash`, `reset`), `message` | `flash`, `enter --catch` |
| `progress` | `written`, `size`, `rate` (B/s) | `flash`, per 448 B block |
| `result` | `app_running` | `flash`, `reset` |
| `warning` | `code` (`UNTAGGED_IMAGE`, `STALE_IMAGE`), `message` | any |
| `log` | `message` | any |
| `error` | `code`, `message`, details | on failure |
| `done` | `ok`, `exit_code` (0, 1, 130 = cancelled) | always last |

Error codes: the node's status names (`ERR_NOT_SAFE`, `ERR_CRC`, ...) plus `NO_RESPONSE`,
`TIMEOUT`, `WRONG_NODE`, `UNTAGGED_IMAGE`, `PROTOCOL_MISMATCH`, `BAD_IMAGE`, `NO_IMAGE`,
`ADAPTER`, `NO_ADAPTER`, `BUS_ERROR`, `MISSING_DEPENDENCY` (with `package`), `CANCELLED`.

## Protocol

| ID | Dir | Frame |
|---|---|---|
| `0x4F0` | host -> all | `[node, 'O','T','A', 0...]` enter bootloader (DBC `PRG_Bootloader`) |
| `0x6N0` | host -> node | CMD `[op, args]`: PING, INFO, START, END, ABORT, RESET, STATUS |
| `0x6N1` | node -> host | RSP `[op, status, b2, b3, u32]` |
| `0x6N2` | host -> node | DATA `[seq, 7 bytes]`, 64 frames per acknowledged block (448 B) |

Boot decision: start the app if its vector table is plausible and there is no START marker
without a COMMIT (an interrupted update). A valid app also starts after 30 s without traffic.

## Tests

```
python -m unittest discover -s ota/tools/test -v     # 39 tests: simulator end-to-end, --json, cancel, board tag, adapter search
```

## Debugging notes

- With the bootloader in flash, ST-Link debugging of the app works as usual (only app sectors
  are rewritten). A node stuck in the bootloader after an interrupted OTA: flash it over CAN
  again, or erase the meta sector/page.
- Attaching STM32CubeProgrammer in hot-plug mode to a running H5 app was seen to leave the
  NVIC with every interrupt disabled (CAN RX stops). Reset after such reads.
