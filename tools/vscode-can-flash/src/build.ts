/**
 * Flash targets of a repo, building them, and finding the image to flash.
 */

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { NODE_NAMES, NodeName } from "./protocol";
import { buildDirOf, configurePresetOf, findImage, loadPresets, visibleBuildPresets } from "./presets";

export interface FlashTarget {
    node: NodeName;
    /** CMake build preset; empty: the active CMake Tools preset. */
    preset?: string;
    /** Image path; empty: <buildDir>/<project>.bin. */
    binary?: string;
}

export class BuildError extends Error {}

export function readTargets(folder: vscode.WorkspaceFolder): FlashTarget[] {
    const raw = vscode.workspace.getConfiguration("arttuCan", folder.uri).get<FlashTarget[]>("targets", []);
    return raw.filter((t) => (NODE_NAMES as readonly string[]).includes(t.node));
}

export function targetLabel(t: FlashTarget): string {
    return t.preset ? `${t.node} (${t.preset})` : t.node;
}

/** CMake Tools' active build preset, when CMake Tools is installed and uses presets. */
async function activeBuildPreset(): Promise<string | undefined> {
    if (vscode.extensions.getExtension("ms-vscode.cmake-tools") === undefined) {
        return undefined;
    }
    try {
        const name = await vscode.commands.executeCommand<string>("cmake.activeBuildPresetName");
        return typeof name === "string" && name !== "" && name !== "__defaultBuildPreset__" ? name : undefined;
    } catch {
        return undefined;
    }
}

function cmakeExecutable(folder: vscode.WorkspaceFolder): string {
    const own = vscode.workspace.getConfiguration("arttuCan", folder.uri).get<string>("cmakePath", "");
    if (own !== "") {
        return own;
    }
    return vscode.workspace.getConfiguration("cmake", folder.uri).get<string>("cmakePath", "") || "cmake";
}

function runTask(folder: vscode.WorkspaceFolder, name: string, command: string, args: string[]): Promise<number | undefined> {
    const task = new vscode.Task(
        { type: "arttuCan", task: name }, folder, name, "ART TU CAN",
        new vscode.ShellExecution(command, args, { cwd: folder.uri.fsPath }), []);
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Silent, clear: true, showReuseMessage: false };
    return new Promise((resolve, reject) => {
        let execution: vscode.TaskExecution | undefined;
        const sub = vscode.tasks.onDidEndTaskProcess((e) => {
            if (e.execution === execution) {
                sub.dispose();
                resolve(e.exitCode);
            }
        });
        vscode.tasks.executeTask(task).then((exec) => { execution = exec; }, (err) => { sub.dispose(); reject(err); });
    });
}

/** Which build preset a target uses. */
export async function presetFor(folder: vscode.WorkspaceFolder, target: FlashTarget): Promise<string | undefined> {
    if (target.preset) {
        return target.preset;
    }
    const active = await activeBuildPreset();
    if (active !== undefined) {
        return active;
    }
    const presets = loadPresets(folder.uri.fsPath);
    return presets !== undefined ? visibleBuildPresets(presets)[0] : undefined;
}

/**
 * Builds the target. Uses CMake Tools when the target's preset is the active
 * one (same toolchain environment as the user's normal builds, e.g. cube-cmake),
 * otherwise runs `cmake --build --preset` as a task (configuring first if the
 * build directory has no cache yet).
 */
export async function buildTarget(folder: vscode.WorkspaceFolder, target: FlashTarget): Promise<void> {
    const preset = await presetFor(folder, target);
    const active = await activeBuildPreset();
    if (active !== undefined && (preset === undefined || preset === active)) {
        const code = await vscode.commands.executeCommand<number | undefined>("cmake.build");
        if (typeof code === "number" && code !== 0) {
            throw new BuildError(`Build failed (exit ${code}). See the CMake/Build output.`);
        }
        return;
    }
    const presets = loadPresets(folder.uri.fsPath);
    if (presets === undefined || preset === undefined) {
        throw new BuildError("No CMakePresets.json build preset to build. Set \"preset\" in arttuCan.targets or turn off arttuCan.buildBeforeFlash.");
    }
    const cmake = cmakeExecutable(folder);
    const buildDir = buildDirOf(presets, preset, folder.uri.fsPath);
    const configure = configurePresetOf(presets, preset);
    if (buildDir !== undefined && configure !== undefined && !fs.existsSync(path.join(buildDir, "CMakeCache.txt"))) {
        const code = await runTask(folder, `Configure ${configure}`, cmake, ["--preset", configure]);
        if (code !== 0) {
            throw new BuildError(`CMake configure for preset ${configure} failed (exit ${code ?? "?"}). ` +
                "If CMake is only available through the STM32Cube extension, set arttuCan.cmakePath.");
        }
    }
    const code = await runTask(folder, `Build ${preset}`, cmake, ["--build", "--preset", preset]);
    if (code !== 0) {
        throw new BuildError(`Build of preset ${preset} failed (exit ${code ?? "?"}). See the terminal.`);
    }
}

export interface ResolvedImage {
    bin: string;
    elf?: string;
}

/** The .bin to flash for a target, with an explanation when there is none. */
export async function resolveImage(folder: vscode.WorkspaceFolder, target: FlashTarget): Promise<ResolvedImage> {
    const preset = await presetFor(folder, target);
    const presets = loadPresets(folder.uri.fsPath);
    const buildDir = presets !== undefined && preset !== undefined ? buildDirOf(presets, preset, folder.uri.fsPath) : undefined;

    if (target.binary) {
        const bin = target.binary
            .replace(/\$\{workspaceFolder\}/g, folder.uri.fsPath)
            .replace(/\$\{buildDir\}/g, buildDir ?? "");
        const full = path.isAbsolute(bin) ? bin : path.join(folder.uri.fsPath, bin);
        if (!fs.existsSync(full)) {
            throw new BuildError(`${full} does not exist. Build first, or fix "binary" in arttuCan.targets.`);
        }
        return { bin: full };
    }
    if (buildDir === undefined) {
        throw new BuildError("Cannot tell where the build output is (no CMakePresets.json build preset). " +
            "Set \"binary\" in arttuCan.targets.");
    }
    const image = findImage(buildDir);
    if (image === undefined) {
        throw new BuildError(`No .elf in ${buildDir}. Build preset ${preset ?? "?"} first.`);
    }
    if (!fs.existsSync(image.bin)) {
        throw new BuildError(`${path.basename(image.elf)} has no .bin next to it. Use ota_add_app() from the current ` +
            "common submodule (it writes the .bin), or add an objcopy -O binary POST_BUILD step.");
    }
    return image;
}

/** A .bin older than its .elf was not rebuilt (objcopy step missing or failed). */
export function isStale(image: ResolvedImage): boolean {
    if (image.elf === undefined) {
        return false;
    }
    return fs.statSync(image.elf).mtimeMs > fs.statSync(image.bin).mtimeMs + 1000;
}
