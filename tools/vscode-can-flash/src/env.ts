/**
 * Finds the Python interpreter and this repo's own ota_flash.py.
 */

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { PythonCommand, PythonSetupError, ensureVenv, removeVenv } from "./pyenv";
import { ToolLocation } from "./tool";

/** Where ota_flash.py lives: in a board repo (common as submodule) and in common itself. */
const TOOL_CANDIDATES = [
    "Drivers/common/ota/tools/ota_flash.py",
    "common/ota/tools/ota_flash.py",
    "ota/tools/ota_flash.py",
];

export class SetupError extends Error {
    constructor(message: string, readonly fix?: "pythonPath" | "toolPath" | "updateCommon" | "showLog") {
        super(message);
    }
}

export async function findToolScript(folder: vscode.WorkspaceFolder): Promise<string> {
    const configured = vscode.workspace.getConfiguration("arttuCan", folder.uri).get<string>("toolPath", "");
    if (configured !== "") {
        const full = path.isAbsolute(configured) ? configured : path.join(folder.uri.fsPath, configured);
        if (!fs.existsSync(full)) {
            throw new SetupError(`arttuCan.toolPath points to ${full}, which does not exist.`, "toolPath");
        }
        return full;
    }
    for (const rel of TOOL_CANDIDATES) {
        const full = path.join(folder.uri.fsPath, rel);
        if (fs.existsSync(full)) {
            return full;
        }
    }
    const found = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder, "**/ota/tools/ota_flash.py"), "**/{build,node_modules,.git}/**", 2);
    if (found.length > 0) {
        return found[0].fsPath;
    }
    throw new SetupError(
        "This repo has no ota/tools/ota_flash.py. Add or update the common submodule (Drivers/common), " +
        "or set arttuCan.toolPath.", "updateCommon");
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

export function managedVenvDir(): string | undefined {
    return storageDir;
}

/** True when the user picked their own interpreter (arttuCan.pythonPath) instead of the managed venv. */
export function usesOwnPython(folder: vscode.WorkspaceFolder): boolean {
    return vscode.workspace.getConfiguration("arttuCan", folder.uri).get<string>("pythonPath", "") !== "";
}

/** Interpreters that can create the venv: the Python extension's choice first, then PATH. */
async function baseInterpreters(folder: vscode.WorkspaceFolder): Promise<PythonCommand[]> {
    const out: PythonCommand[] = [];
    const ext = vscode.extensions.getExtension<PythonExtensionApi>("ms-python.python");
    if (ext !== undefined) {
        try {
            const api = ext.isActive ? ext.exports : await ext.activate();
            const active = api.environments?.getActiveEnvironmentPath(folder.uri);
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
export async function findPython(folder: vscode.WorkspaceFolder, script: string): Promise<PythonCommand> {
    const configured = vscode.workspace.getConfiguration("arttuCan", folder.uri).get<string>("pythonPath", "");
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
    const bases = await baseInterpreters(folder);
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

export async function locateTool(folder: vscode.WorkspaceFolder): Promise<ToolLocation> {
    const script = await findToolScript(folder);
    const py = await findPython(folder, script);
    return { script, python: py.python, pythonArgs: py.args };
}

/** Deletes the managed venv so the next command rebuilds it. */
export function resetManagedPython(): void {
    if (storageDir !== undefined) {
        removeVenv(storageDir);
    }
}

/** The workspace folder to act on: the active editor's, else the first one with the tool. */
export function activeFolder(): vscode.WorkspaceFolder | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const fromEditor = uri !== undefined ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
    if (fromEditor !== undefined) {
        return fromEditor;
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders.find((f) => TOOL_CANDIDATES.some((rel) => fs.existsSync(path.join(f.uri.fsPath, rel)))) ?? folders[0];
}
