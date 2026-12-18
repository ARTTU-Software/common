/**
 * Unit tests for the vscode-free parts: event parsing, adapter arguments,
 * presets, error explanations, and the process runner against the real
 * ota_flash.py (version check) and a fake tool (cancel).
 *
 *   npm test
 */

import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { test } from "node:test";
import { explainError } from "../messages";
import { buildDirOf, configurePresetOf, findImage, loadPresets, visibleBuildPresets } from "../presets";
import { EventLineParser, ToolEvent, adapterArgs } from "../protocol";
import { BusyError, ToolIncompatibleError, ToolRunner } from "../tool";

const REAL_TOOL = path.resolve(__dirname, "../../../../ota/tools/ota_flash.py");
const PYTHON = process.platform === "win32" ? "python" : "python3";

function tmpdir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "arttu-can-"));
}

test("parser splits chunks into events and passes other lines through", () => {
    const events: ToolEvent[] = [];
    const text: string[] = [];
    const p = new EventLineParser((e) => events.push(e), (t) => text.push(t));
    p.push('{"event": "progress", "written": 448, "si');
    p.push('ze": 896, "rate": 100}\r\nTraceback (most recent call last):\n');
    p.push('[1, 2]\n{"event": "done", "ok": true, "exit_code": 0}');
    p.end();
    assert.deepEqual(events.map((e) => e.event), ["progress", "done"]);
    assert.deepEqual(text, ["Traceback (most recent call last):", "[1, 2]"]);
});

test("adapter arguments include python-can extras", () => {
    assert.deepEqual(
        adapterArgs({ interface: "gs_usb", channel: "0", args: { index: 0, bus: null, serial: "" } }, 500000),
        ["-i", "gs_usb", "-c", "0", "-b", "500000", "-a", "index=0"]);
});

test("presets resolve build dir through inherits", () => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, "CMakePresets.json"), JSON.stringify({
        version: 3,
        configurePresets: [
            { name: "default", hidden: true, binaryDir: "${sourceDir}/build/${presetName}" },
            { name: "Debug", inherits: "default" },
            { name: "Debug-GF", inherits: ["Debug"], binaryDir: "${sourceDir}/build/gf" },
        ],
        buildPresets: [
            { name: "Debug", configurePreset: "Debug" },
            { name: "Debug-GF", configurePreset: "Debug-GF" },
            { name: "base", hidden: true, configurePreset: "Debug" },
        ],
    }));
    const presets = loadPresets(dir);
    assert.ok(presets);
    assert.deepEqual(visibleBuildPresets(presets), ["Debug", "Debug-GF"]);
    assert.equal(configurePresetOf(presets, "Debug"), "Debug");
    assert.equal(buildDirOf(presets, "Debug", dir), path.join(dir, "build", "Debug"));
    assert.equal(buildDirOf(presets, "Debug-GF", dir), path.join(dir, "build", "gf"));
    assert.equal(buildDirOf(presets, "nope", dir), undefined);
});

test("findImage picks the newest elf and its bin", () => {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, "old.elf"), "");
    fs.writeFileSync(path.join(dir, "ART_26_ECU.elf"), "");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(dir, "old.elf"), past, past);
    assert.deepEqual(findImage(dir), { elf: path.join(dir, "ART_26_ECU.elf"), bin: path.join(dir, "ART_26_ECU.bin") });
    assert.equal(findImage(path.join(dir, "missing")), undefined);
});

test("errors explain what to do", () => {
    const wrong = explainError({ event: "error", code: "WRONG_NODE", message: "x", image_node: "GR", image_board: "Gateway" }, "ECU");
    assert.match(wrong.message, /built for GR \(Gateway\), not ECU\. Nothing was sent/);
    assert.deepEqual(explainError({ event: "error", code: "NO_RESPONSE", message: "x" }, "ECU").actions,
        ["retryCatch", "selectAdapter", "showLog"]);
    assert.deepEqual(explainError({ event: "error", code: "MISSING_DEPENDENCY", message: "x" }, "ECU").actions,
        ["installDependencies"]);
    assert.match(explainError({ event: "error", code: "ERR_NOT_SAFE", message: "x" }, "PDM").message, /not safe/);
});

test("runner accepts the real ota_flash.py", { skip: !fs.existsSync(REAL_TOOL) }, async () => {
    const runner = new ToolRunner(() => undefined);
    const version = await runner.ensureCompatible({ python: PYTHON, script: REAL_TOOL });
    assert.equal(version.json_api, 1);
    assert.equal(version.nodes.ECU, 1);
});

test("runner rejects a tool without --json", async () => {
    const dir = tmpdir();
    const script = path.join(dir, "ota_flash.py");
    fs.writeFileSync(script, "import sys\nprint('usage: ota_flash.py: error: unrecognized arguments: --json', file=sys.stderr)\nsys.exit(2)\n");
    const runner = new ToolRunner(() => undefined);
    await assert.rejects(runner.ensureCompatible({ python: PYTHON, script }), ToolIncompatibleError);
});

test("runner cancels through stdin and allows one run at a time", async () => {
    const dir = tmpdir();
    const script = path.join(dir, "fake.py");
    fs.writeFileSync(script, [
        "import json, sys",
        "print(json.dumps({'event': 'phase', 'phase': 'flash', 'message': 'Writing image'}), flush=True)",
        "for line in sys.stdin:",
        "    if line.strip() == 'cancel':",
        "        print(json.dumps({'event': 'error', 'code': 'CANCELLED', 'message': 'cancelled'}), flush=True)",
        "        print(json.dumps({'event': 'done', 'ok': False, 'exit_code': 130}), flush=True)",
        "        sys.exit(130)",
    ].join("\n"));
    const runner = new ToolRunner(() => undefined);
    let sawPhase!: () => void;
    const phase = new Promise<void>((r) => { sawPhase = r; });
    const running = runner.run({ python: PYTHON, script }, [], "flashing ECU", (e) => { if (e.event === "phase") { sawPhase(); } });
    await phase;
    assert.equal(runner.busy, "flashing ECU");
    await assert.rejects(runner.run({ python: PYTHON, script }, [], "scan"), BusyError);
    assert.ok(runner.cancel());
    const result = await running;
    assert.equal(result.cancelled, true);
    assert.equal(result.exitCode, 130);
    assert.equal(result.error?.code, "CANCELLED");
    assert.equal(runner.busy, undefined);
});
