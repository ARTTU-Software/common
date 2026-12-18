/**
 * Finds the Python interpreter and the ota_flash.py to run.
 */

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { readRepoSettings, toolInRepo } from "./boards";
import { PythonCommand, PythonSetupError, ensureVenv, removeVenv } from "./pyenv";
import { ToolLocation } from "./tool";

export class SetupError extends Error {
    constructor(message: string, readonly fix?: "pythonPath" | "toolPath" | "updateCommon" | "showLog") {
        super(message);
    }
}

/**
 * A setting for one board repo. The repo's own .vscode/settings.json wins, so
 * a board opened from a parent folder ("ARTTU Software Dev") still uses what
 * its repo commits; then VS Code's user/workspace value; then the default.
 */
export function repoSetting<T>(root: string | undefined, key: string, fallback: T): T {
    if (root !== undefined) {
        const own = readRepoSettings(root)[`arttuCan.${key}`];
        if (own !== undefined && own !== null && own !== "") {
            return own as T;
        }
    }
    const scope = root !== undefined ? vscode.Uri.file(root) : undefined;
    return vscode.workspace.getConfiguration("arttuCan", scope).get<T>(key, fallback);
}

/**
 * The ota_flash.py for a board repo: arttuCan.toolPath, else the repo's own copy
 * (Drivers/common/ota/tools, so it matches the bootloader the repo builds), else
 * `shared` (an ota_flash.py elsewhere in the opened folders, e.g. the common repo).
 */
export function findToolScript(root: string | undefined, shared: string | undefined): { script: string; borrowed: boolean } {
    const configured = repoSetting(root, "toolPath", "");
    if (configured !== "") {
        const full = path.isAbsolute(configured) || root === undefined ? configured : path.join(root, configured);
        if (!fs.existsSync(full)) {
            throw new SetupError(`arttuCan.toolPath points to ${full}, which does not exist.`, "toolPath");
        }
        return { script: full, borrowed: false };
    }
    const own = root !== undefined ? toolInRepo(root) : undefined;
    if (own !== undefined) {
        return { script: own, borrowed: false };
    }
    if (shared !== undefined) {
        return { script: shared, borrowed: root !== undefined };
    }
    throw new SetupError(
        root !== undefined
            ? `${path.basename(root)} has no Drivers/common/ota/tools/ota_flash.py. Update the common submodule, or set arttuCan.toolPath.`
            : "No ota_flash.py in the opened folders. Open a board repo, or the folder that holds the board repos and common.",
        "updateCommon");
}

interface PythonExtensionApi {
    environments?: {
        getActiveEnvironmentPath(resource?: vscode.Uri): { path: string } | undefined;
        resolveEnvironment(env: { path: string } | string): Promise<{ executable: { uri?: vscode.Uri } } | undefined>;
    };
}

let storageDir: string | undefined;
let bundledRequirements: string | undefined;
let log: (line: string) => void = () => undefined;
let setup: Promise<string> | undefined;

/** Called once from activate(): where the managed venv lives and where to log. */
export function initPythonEnv(context: vscode.ExtensionContext, logLine: (line: string) => void): void {
    storageDir = path.join(context.globalStorageUri.fsPath, "python");
    bundledRequirements = path.join(context.extensionPath, "resources", "requirements.txt");
    log = logLine;
}

/** True when the user picked their own interpreter (arttuCan.pythonPath) instead of the managed venv. */
export function usesOwnPython(root?: string): boolean {
    return repoSetting(root, "pythonPath", "") !== "";
}

/** Interpreters that can create the venv: the Python extension's choice first, then PATH. */
async function baseInterpreters(root?: string): Promise<PythonCommand[]> {
    const out: PythonCommand[] = [];
    const ext = vscode.extensions.getExtension<PythonExtensionApi>("ms-python.python");
    if (ext !== undefined) {
        try {
            const api = ext.isActive ? ext.exports : await ext.activate();
            const active = api.environments?.getActiveEnvironmentPath(root !== undefined ? vscode.Uri.file(root) : undefined);
            if (active !== undefined) {
                const env = await api.environments?.resolveEnvironment(active);
                const exe = env?.executable.uri?.fsPath;
                if (exe !== undefined && exe !== "") {
                    out.push({ python: exe, args: [] });
                }
            }
        } catch {
            /* PATH below */
        }
    }
    if (process.platform === "win32") {
        out.push({ python: "py", args: ["-3"] }, { python: "python", args: [] });
    } else {
        out.push({ python: "python3", args: [] }, { python: "python", args: [] });
    }
    return out;
}

/**
 * arttuCan.pythonPath if set; otherwise the extension's own venv, created or
 * updated here (with a progress notification) when needed.
 */
export async function findPython(root: string | undefined, script: string): Promise<PythonCommand> {
    const configured = repoSetting(root, "pythonPath", "");
    if (configured !== "") {
        return { python: configured, args: [] };
    }
    if (storageDir === undefined || bundledRequirements === undefined) {
        throw new SetupError("Python environment not initialised.");
    }
    // The tool's own requirements win, so a newer common can add packages; else the bundled copy.
    const toolRequirements = path.join(path.dirname(script), "requirements.txt");
    const requirements = fs.existsSync(toolRequirements) ? toolRequirements : bundledRequirements;
    const dir = storageDir;
    const bases = await baseInterpreters(root);
    // One setup at a time, even if two commands ask at once.
    setup ??= (async () => {
        let progressResolve: (() => void) | undefined;
        try {
            return await ensureVenv({
                dir, requirements, baseCandidates: bases, log,
                onWork: (what) => {
                    void vscode.window.withProgress(
                        { location: vscode.ProgressLocation.Notification, title: `ART TU: ${what}...` },
                        () => new Promise<void>((r) => { progressResolve = r; }));
                },
            });
        } catch (err) {
            if (err instanceof PythonSetupError) {
                throw new SetupError(err.message, err.reason === "noPython" ? "pythonPath" : "showLog");
            }
            throw err;
        } finally {
            progressResolve?.();
            setup = undefined;
        }
    })();
    return { python: await setup, args: [] };
}

/** Script and interpreter for a board repo (or, with no board, any tool in the opened folders). */
export async function locateTool(root: string | undefined, shared: string | undefined): Promise<ToolLocation & { borrowed: boolean }> {
    const { script, borrowed } = findToolScript(root, shared);
    const py = await findPython(root, script);
    return { script, python: py.python, pythonArgs: py.args, borrowed };
}

/** Deletes the managed venv so the next command rebuilds it. */
export function resetManagedPython(): void {
    if (storageDir !== undefined) {
        removeVenv(storageDir);
    }
}
