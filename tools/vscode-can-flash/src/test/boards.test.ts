/**
 * Board discovery, the board list setting and the readiness check (pure Node).
 * Run: npm test
 */

import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { test } from "node:test";
import {
    boardsFromList, checkBoard, cubeBundlesDir, cubeToolDirs, discoverBoards, findSharedTool, nodesFromName, parseJsonc,
    toEntry,
} from "../boards";

function write(file: string, text = ""): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
}

const PRESETS = JSON.stringify({
    version: 3,
    configurePresets: [{ name: "Debug", binaryDir: "${sourceDir}/build/${presetName}" }],
    buildPresets: [{ name: "Debug", configurePreset: "Debug" }],
});

/** A folder like "ARTTU Software Dev": board repos, an app repo and common side by side. */
function makeTeamFolder(): string {
    const top = fs.mkdtempSync(path.join(os.tmpdir(), "arttu-boards-"));
    // Named after the node, OTA tool in its submodule, built with a .bin.
    write(path.join(top, "ECU", "CMakeLists.txt"));
    write(path.join(top, "ECU", "CMakePresets.json"), PRESETS);
    write(path.join(top, "ECU", "Drivers/common/ota/tools/ota_flash.py"));
    write(path.join(top, "ECU", "build/Debug/ECU.elf"));
    write(path.join(top, "ECU", "build/Debug/ECU.bin"));
    // Names its node in its own settings (with comments, as VS Code writes them).
    write(path.join(top, "Telemetry", "CMakeLists.txt"));
    write(path.join(top, "Telemetry", "CMakePresets.json"), PRESETS);
    write(path.join(top, "Telemetry", ".vscode/settings.json"),
        "{\n  // flashing\n  \"arttuCan.targets\": [{ \"node\": \"TELEM\" },],\n}\n");
    write(path.join(top, "Telemetry", "Drivers/common/ota/tools/ota_flash.py"));
    write(path.join(top, "Telemetry", "build/Debug/ART26_Telemetry_Node.elf"));
    // Two nodes from one repo, old common without OTA.
    write(path.join(top, "CAN-Gateway", "CMakeLists.txt"));
    write(path.join(top, "CAN-Gateway", "CMakePresets.json"), PRESETS);
    // Not a CMake project: its settings are ignored.
    write(path.join(top, "BMS-App", ".vscode/settings.json"), "{ \"arttuCan.targets\": [{ \"node\": \"ECU\" }] }");
    // CMake, but no node in its name or settings.
    write(path.join(top, "BMS-Master", "CMakeLists.txt"));
    // common itself.
    write(path.join(top, "common", "ota/tools/ota_flash.py"));
    return top;
}

test("parseJsonc: comments, trailing commas, slashes inside strings", () => {
    const json = parseJsonc("{\n // a\n \"u\": \"http://x/*y*/\", /* b */ \"n\": [1, 2,],\n}") as Record<string, unknown>;
    assert.deepEqual(json, { u: "http://x/*y*/", n: [1, 2] });
});

test("nodesFromName: repo folder names → nodes", () => {
    assert.deepEqual(nodesFromName("ECU"), ["ECU"]);
    assert.deepEqual(nodesFromName("Telemetry"), ["TELEM"]);
    assert.deepEqual(nodesFromName("Dashboard"), ["DASH"]);
    assert.deepEqual(nodesFromName("CAN-Gateway"), ["GF", "GR"]);
    assert.deepEqual(nodesFromName("Galvanic-Isolator"), ["GIL", "GIR"]);
    assert.deepEqual(nodesFromName("BMS-Master"), []);
    assert.deepEqual(nodesFromName("Security"), []);
});

test("discoverBoards: the repos inside a team folder", () => {
    const top = makeTeamFolder();
    const boards = discoverBoards([top]);
    assert.deepEqual(boards.map((b) => [b.name, b.node, b.source]), [
        ["CAN-Gateway GF", "GF", "name"],
        ["CAN-Gateway GR", "GR", "name"],
        ["ECU", "ECU", "name"],
        ["Telemetry", "TELEM", "repo"],
    ]);
    assert.equal(new Set(boards.map((b) => b.id)).size, boards.length);
    assert.equal(findSharedTool([top]), path.join(top, "common", "ota/tools/ota_flash.py"));
});

test("discoverBoards: a board repo opened on its own is the only board", () => {
    const top = makeTeamFolder();
    const boards = discoverBoards([path.join(top, "Telemetry")]);
    assert.deepEqual(boards.map((b) => b.node), ["TELEM"]);
    assert.equal(boards[0].root, path.join(top, "Telemetry"));
});

test("arttuCan.boards: list entries, and saving what was found gives the same boards", () => {
    const top = makeTeamFolder();
    const listed = boardsFromList([
        { path: "CAN-Gateway", node: "GF", preset: "Debug-GF" },
        { path: "CAN-Gateway", node: "GR", preset: "Debug-GR", name: "Rear gateway" },
        { path: "ECU", node: "NOPE" },
    ], top);
    assert.deepEqual(listed.map((b) => [b.name, b.node, b.preset]), [
        ["CAN-Gateway GF", "GF", "Debug-GF"],
        ["Rear gateway", "GR", "Debug-GR"],
    ]);
    const found = discoverBoards([top]);
    const entries = found.map((b) => toEntry(b, top));
    assert.deepEqual(entries.map((e) => e.path), ["CAN-Gateway", "CAN-Gateway", "ECU", "Telemetry"]);
    const again = boardsFromList(entries, top);
    assert.deepEqual(again.map((b) => [b.name, b.root, b.node]), found.map((b) => [b.name, b.root, b.node]));
});

test("cubeToolDirs: STM32Cube bundles, the GCC the build was configured with first", () => {
    const bundles = fs.mkdtempSync(path.join(os.tmpdir(), "arttu-cube-"));
    for (const dir of ["gnu-tools-for-stm32/13.3.1+st.9/bin", "gnu-tools-for-stm32/14.3.1+st.2/bin", "ninja/1.13.1+st.1/bin"]) {
        fs.mkdirSync(path.join(bundles, dir), { recursive: true });
    }
    assert.deepEqual(cubeToolDirs(bundles), [
        path.join(bundles, "gnu-tools-for-stm32/14.3.1+st.2/bin"),
        path.join(bundles, "ninja/1.13.1+st.1/bin"),
    ]);
    const cache = `CMAKE_C_COMPILER_AR:FILEPATH=${bundles}/gnu-tools-for-stm32/13.3.1+st.9/bin/arm-none-eabi-gcc-ar\n`;
    assert.equal(cubeToolDirs(bundles, cache)[0], path.join(bundles, "gnu-tools-for-stm32/13.3.1+st.9/bin"));
    assert.deepEqual(cubeToolDirs(path.join(bundles, "missing")), []);
    assert.equal(cubeBundlesDir("/Users/x", "darwin"), "/Users/x/Library/Application Support/stm32cube/bundles");
});

test("checkBoard: ready, needs a rebuild, no OTA in the repo", () => {
    const top = makeTeamFolder();
    const byName = new Map(discoverBoards([top]).map((b) => [b.name, b]));
    const ecu = checkBoard(byName.get("ECU")!);
    assert.equal(ecu.readiness, "ready");
    assert.equal(ecu.bin, path.join(top, "ECU", "build/Debug/ECU.bin"));
    assert.equal(checkBoard(byName.get("Telemetry")!).readiness, "noBin");
    const gateway = checkBoard(byName.get("CAN-Gateway GF")!);
    assert.equal(gateway.readiness, "noTool");
    assert.match(gateway.detail, /submodule/);

    fs.rmSync(path.join(top, "ECU", "build"), { recursive: true });
    assert.equal(checkBoard(byName.get("ECU")!).readiness, "notBuilt");
});
