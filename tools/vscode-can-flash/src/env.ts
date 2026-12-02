/**
 * Finds the Python interpreter and this repo's own ota_flash.py.
 */

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { ToolLocation } from "./tool";

/** Where ota_flash.py lives: in a board repo (common as submodule) and in common itself. */
const TOOL_CANDIDATES = [
    "Drivers/common/ota/tools/ota_flash.py",
    "common/ota/tools/ota_flash.py",
    "ota/tools/ota_flash.py",
];

export class SetupError extends Error {
    constructor(message: string, readonly fix?: "pythonPath" | "toolPath" | "updateCommon") {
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

/** arttuCan.pythonPath, else the Python extension's interpreter for this folder, else python3/py on PATH. */
export async function findPython(folder: vscode.WorkspaceFolder): Promise<{ python: string; pythonArgs: string[] }> {
    const configured = vscode.workspace.getConfiguration("arttuCan", folder.uri).get<string>("pythonPath", "");
    if (configured !== "") {
        return { python: configured, pythonArgs: [] };
    }
    const ext = vscode.extensions.getExtension<PythonExtensionApi>("ms-python.python");
    if (ext !== undefined) {
        try {
            const api = ext.isActive ? ext.exports : await ext.activate();
            const active = api.environments?.getActiveEnvironmentPath(folder.uri);
            if (active !== undefined) {
                const env = await api.environments?.resolveEnvironment(active);
                const exe = env?.executable.uri?.fsPath;
                if (exe !== undefined && exe !== "") {
                    return { python: exe, pythonArgs: [] };
                }
            }
        } catch {
            /* fall back to PATH */
        }
    }
    return process.platform === "win32" ? { python: "py", pythonArgs: ["-3"] } : { python: "python3", pythonArgs: [] };
}

export async function locateTool(folder: vscode.WorkspaceFolder): Promise<ToolLocation> {
    const [script, py] = await Promise.all([findToolScript(folder), findPython(folder)]);
    return { script, python: py.python, pythonArgs: py.pythonArgs };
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
