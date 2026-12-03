/**
 * The managed Python environment: created once, reused, updated when the
 * requirements change. Uses the real python3 and an empty requirements file,
 * so it runs offline.
 */

import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { test } from "node:test";
import { PythonSetupError, ensureVenv, venvPython } from "../pyenv";

const BASE = process.platform === "win32" ? [{ python: "py", args: ["-3"] }, { python: "python", args: [] }]
    : [{ python: "python3", args: [] }];

test("venv is created once, reused, and updated when requirements change", { timeout: 120_000 }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "art-tu-venv-"));
    const dir = path.join(root, "python");
    const requirements = path.join(root, "requirements.txt");
    fs.writeFileSync(requirements, "# nothing to install\n");
    const work: string[] = [];
    const opts = { dir, requirements, baseCandidates: BASE, log: () => undefined, onWork: (w: string) => work.push(w) };

    const py = await ensureVenv(opts);
    assert.equal(py, venvPython(dir));
    assert.ok(fs.existsSync(py));
    assert.deepEqual(work, ["Setting up Python for CAN flashing (first time only)"]);

    assert.equal(await ensureVenv(opts), py);
    assert.equal(work.length, 1, "second call must not create or install anything");

    fs.writeFileSync(requirements, "# nothing to install\n# changed\n");
    assert.equal(await ensureVenv(opts), py);
    assert.deepEqual(work.slice(1), ["Updating Python packages for CAN flashing"]);
    fs.rmSync(root, { recursive: true, force: true });
});

test("no usable Python gives a clear error", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "art-tu-venv-"));
    const requirements = path.join(root, "requirements.txt");
    fs.writeFileSync(requirements, "\n");
    await assert.rejects(
        ensureVenv({
            dir: path.join(root, "python"), requirements, log: () => undefined,
            baseCandidates: [{ python: "definitely-not-a-python-art-tu", args: [] }],
        }),
        (err: unknown) => err instanceof PythonSetupError && err.reason === "noPython" && /python\.org/.test(err.message));
    assert.ok(!fs.existsSync(path.join(root, "python")));
    fs.rmSync(root, { recursive: true, force: true });
});

test("bundled requirements match ota/tools/requirements.txt", () => {
    const bundled = path.resolve(__dirname, "../../resources/requirements.txt");
    const tool = path.resolve(__dirname, "../../../../ota/tools/requirements.txt");
    assert.equal(fs.readFileSync(bundled, "utf8"), fs.readFileSync(tool, "utf8"));
});
