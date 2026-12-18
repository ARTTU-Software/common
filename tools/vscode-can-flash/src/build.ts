/**
 * Building a board and finding the image to flash.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { Board, cubeBundlesDir, cubeToolDirs } from "./boards";
import { repoSetting } from "./env";
import { buildDirOf, configurePresetOf, findImage, loadPresets, visibleBuildPresets } from "./presets";

export class BuildError extends Error {}

export function boardLabel(b: Board): string {
    return b.preset ? `${b.name} (${b.preset})` : b.name;
}

/**
 * True when CMake Tools builds this board's repo: the repo is a workspace folder
 * and the one CMake Tools works on (the only folder, or the active editor's).
 */
export function cmakeToolsOwns(board: Board): boolean {
    if (vscode.extensions.getExtension("ms-vscode.cmake-tools") === undefined) {
        return false;
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    const folder = folders.find((f) => path.resolve(f.uri.fsPath) === path.resolve(board.root));
    if (folder === undefined) {
        return false;
    }
    if (folders.length === 1) {
        return true;
    }
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri !== undefined && vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === folder.uri.toString();
}

/** CMake Tools' active build preset, when CMake Tools is installed and uses presets. */
async function activeBuildPreset(): Promise<string | undefined> {
    try {
        const name = await vscode.commands.executeCommand<string>("cmake.activeBuildPresetName");
        return typeof name === "string" && name !== "" && name !== "__defaultBuildPreset__" ? name : undefined;
    } catch {
        return undefined;
    }
}

function cmakeExecutable(board: Board): string {
    const own = repoSetting(board.root, "cmakePath", "");
    if (own !== "") {
        return own;
    }
    return vscode.workspace.getConfiguration("cmake", vscode.Uri.file(board.root)).get<string>("cmakePath", "") || "cmake";
}

/**
 * PATH for a build outside CMake Tools: the user's PATH, then the STM32Cube
 * toolchain bundles, so a build configured by the STM32Cube extension still
 * finds arm-none-eabi-gcc/objcopy and Ninja.
 */
function buildEnv(buildDir: string | undefined): Record<string, string> {
    let cache: string | undefined;
    try {
        cache = buildDir !== undefined ? fs.readFileSync(path.join(buildDir, "CMakeCache.txt"), "utf8") : undefined;
    } catch {
        cache = undefined;
    }
    const extra = cubeToolDirs(cubeBundlesDir(os.homedir()), cache);
    if (extra.length === 0) {
        return {};
    }
    const key = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    return { [key]: [process.env[key] ?? "", ...extra].filter((p) => p !== "").join(path.delimiter) };
}

function runTask(board: Board, name: string, command: string, args: string[], buildDir: string | undefined): Promise<number | undefined> {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(board.root));
    const task = new vscode.Task(
        { type: "arttuCan", task: name }, folder ?? vscode.TaskScope.Workspace, `${name} (${board.name})`, "ART TU CAN",
        new vscode.ShellExecution(command, args, { cwd: board.root, env: buildEnv(buildDir) }), []);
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

/** Which build preset a board uses: its own, CMake Tools' active one, else the repo's first. */
export async function presetFor(board: Board): Promise<string | undefined> {
    if (board.preset) {
        return board.preset;
    }
    if (cmakeToolsOwns(board)) {
        const active = await activeBuildPreset();
        if (active !== undefined) {
            return active;
        }
    }
    const presets = loadPresets(board.root);
    return presets !== undefined ? visibleBuildPresets(presets)[0] : undefined;
}

/**
 * Builds the board. Uses CMake Tools when it owns the repo and the board's preset
 * is the active one (same toolchain environment as the user's normal builds),
 * otherwise runs `cmake --build --preset` as a task in the repo (configuring
 * first if the build directory has no cache yet).
 */
export async function buildBoard(board: Board): Promise<void> {
    const preset = await presetFor(board);
    if (cmakeToolsOwns(board)) {
        const active = await activeBuildPreset();
        if (active !== undefined && preset === active) {
            const code = await vscode.commands.executeCommand<number | undefined>("cmake.build");
            if (typeof code === "number" && code !== 0) {
                throw new BuildError(`Build failed (exit ${code}). See the CMake/Build output.`);
            }
            return;
        }
    }
    const presets = loadPresets(board.root);
    if (presets === undefined || preset === undefined) {
        throw new BuildError(`${board.name} has no CMakePresets.json build preset to build. ` +
            "Set \"preset\" for it, or turn off arttuCan.buildBeforeFlash.");
    }
    const cmake = cmakeExecutable(board);
    const buildDir = buildDirOf(presets, preset, board.root);
    const configure = configurePresetOf(presets, preset);
    if (buildDir !== undefined && configure !== undefined && !fs.existsSync(path.join(buildDir, "CMakeCache.txt"))) {
        const code = await runTask(board, `Configure ${configure}`, cmake, ["--preset", configure], buildDir);
        if (code !== 0) {
            throw new BuildError(`CMake configure of ${board.name} (preset ${configure}) failed (exit ${code ?? "?"}). ` +
                "See the terminal. If CMake is only available through the STM32Cube extension, set arttuCan.cmakePath.");
        }
    }
    const code = await runTask(board, `Build ${preset}`, cmake, ["--build", "--preset", preset], buildDir);
    if (code !== 0) {
        throw new BuildError(`Build of ${board.name} (preset ${preset}) failed (exit ${code ?? "?"}). See the terminal.`);
    }
}

export interface ResolvedImage {
    bin: string;
    elf?: string;
}

/** The .bin to flash for a board, with an explanation when there is none. */
export async function resolveImage(board: Board): Promise<ResolvedImage> {
    const preset = await presetFor(board);
    const presets = loadPresets(board.root);
    const buildDir = presets !== undefined && preset !== undefined ? buildDirOf(presets, preset, board.root) : undefined;

    if (board.binary) {
        const bin = board.binary
            .replace(/\$\{workspaceFolder\}/g, board.root)
            .replace(/\$\{buildDir\}/g, buildDir ?? "");
        const full = path.isAbsolute(bin) ? bin : path.join(board.root, bin);
        if (!fs.existsSync(full)) {
            throw new BuildError(`${full} does not exist. Build first, or fix "binary" for ${board.name}.`);
        }
        return { bin: full };
    }
    if (buildDir === undefined) {
        throw new BuildError(`Cannot tell where ${board.name}'s build output is (no CMakePresets.json build preset). ` +
            "Set \"binary\" for it.");
    }
    const image = findImage(buildDir);
    if (image === undefined) {
        throw new BuildError(`No .elf in ${buildDir}. Build ${board.name} (preset ${preset ?? "?"}) first.`);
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
