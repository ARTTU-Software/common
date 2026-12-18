/**
 * The extension's own Python environment: a venv in the extension's storage
 * folder with ota_flash.py's requirements installed. Created on first use,
 * reinstalled only when requirements.txt changes (hash stamp). No vscode
 * imports, so it can be unit tested.
 */

import { spawn } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface PythonCommand {
    python: string;
    args: string[];
}

export interface VenvOptions {
    /** Folder for the venv (created if missing). */
    dir: string;
    /** requirements.txt to install. */
    requirements: string;
    /** Interpreters to create the venv with, tried in order. */
    baseCandidates: PythonCommand[];
    log: (line: string) => void;
    /** Called once when real work (create/install) starts, for a progress message. */
    onWork?: (what: string) => void;
}

export class PythonSetupError extends Error {
    constructor(message: string, readonly reason: "noPython" | "venv" | "pip") {
        super(message);
    }
}

const MIN_PYTHON = [3, 9];
const STAMP = ".art-tu-requirements.sha256";

export function venvPython(dir: string): string {
    return process.platform === "win32" ? path.join(dir, "Scripts", "python.exe") : path.join(dir, "bin", "python");
}

/** Runs a command, streaming its output to log. Resolves with the exit code (null if it could not start). */
export function runProcess(cmd: string, args: string[], log: (line: string) => void): Promise<number | null> {
    return new Promise((resolve) => {
        let proc;
        try {
            proc = spawn(cmd, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
        } catch {
            resolve(null);
            return;
        }
        const forward = (chunk: Buffer) => chunk.toString("utf8").split(/\r?\n/).filter((l) => l.trim() !== "").forEach(log);
        proc.stdout.on("data", forward);
        proc.stderr.on("data", forward);
        proc.on("error", () => resolve(null));
        proc.on("close", (code) => resolve(code));
    });
}

async function usableBase(candidates: PythonCommand[], log: (line: string) => void): Promise<PythonCommand | undefined> {
    const check = `import sys; sys.exit(0 if sys.version_info[:2] >= (${MIN_PYTHON.join(", ")}) else 3)`;
    for (const c of candidates) {
        const code = await runProcess(c.python, [...c.args, "-c", check], () => undefined);
        if (code === 0) {
            return c;
        }
        log(code === 3 ? `${c.python}: older than Python ${MIN_PYTHON.join(".")}, skipped`
            : `${c.python}: not usable (${code === null ? "not found" : `exit ${code}`})`);
    }
    return undefined;
}

function hashFile(file: string): string {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * Returns the venv's python, creating the venv and installing requirements
 * when needed. Fast path (venv exists, requirements unchanged): two stat calls.
 */
export async function ensureVenv(opts: VenvOptions): Promise<string> {
    const py = venvPython(opts.dir);
    const stampPath = path.join(opts.dir, STAMP);
    const wanted = hashFile(opts.requirements);
    if (fs.existsSync(py) && fs.existsSync(stampPath) && fs.readFileSync(stampPath, "utf8").trim() === wanted) {
        return py;
    }

    if (!fs.existsSync(py)) {
        opts.onWork?.("Setting up Python for CAN flashing (first time only)");
        const base = await usableBase(opts.baseCandidates, opts.log);
        if (base === undefined) {
            throw new PythonSetupError(
                `Python ${MIN_PYTHON.join(".")} or newer was not found. Install it from python.org, then try again.`, "noPython");
        }
        fs.mkdirSync(path.dirname(opts.dir), { recursive: true });
        opts.log(`Creating ${opts.dir} with ${base.python}`);
        const code = await runProcess(base.python, [...base.args, "-m", "venv", opts.dir], opts.log);
        if (code !== 0 || !fs.existsSync(py)) {
            fs.rmSync(opts.dir, { recursive: true, force: true });
            throw new PythonSetupError("Creating the Python environment failed (see log).", "venv");
        }
    } else {
        opts.onWork?.("Updating Python packages for CAN flashing");
    }

    opts.log(`Installing ${opts.requirements}`);
    const code = await runProcess(py,
        ["-m", "pip", "install", "--disable-pip-version-check", "--no-input", "-r", opts.requirements], opts.log);
    if (code !== 0) {
        throw new PythonSetupError(
            "Installing the CAN packages failed (see log). Check the internet connection, then try again.", "pip");
    }
    fs.writeFileSync(stampPath, wanted);
    return py;
}

export function removeVenv(dir: string): void {
    fs.rmSync(dir, { recursive: true, force: true });
}
