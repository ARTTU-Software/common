/**
 * Boards: a board repo plus the node it flashes. Found automatically in the
 * opened folder (the folder itself, or the repos inside it, such as
 * "ARTTU Software Dev/ECU"), or taken from the arttuCan.boards list.
 * Pure Node (no vscode imports), so it is unit tested.
 */

import * as fs from "fs";
import * as path from "path";
import { NODE_NAMES, NodeName } from "./protocol";
import { buildDirOf, findImage, loadPresets, visibleBuildPresets } from "./presets";

/** Where ota_flash.py lives: in a board repo (common as submodule) and in common itself. */
export const TOOL_CANDIDATES = [
    "Drivers/common/ota/tools/ota_flash.py",
    "common/ota/tools/ota_flash.py",
    "ota/tools/ota_flash.py",
];

/** One entry of the arttuCan.boards setting. */
export interface BoardEntry {
    /** Repo folder, relative to the opened folder or absolute. */
    path: string;
    node: string;
    name?: string;
    preset?: string;
    binary?: string;
}

export interface Board {
    /** Stable key: root + node + preset. */
    id: string;
    name: string;
    /** Absolute path of the board repo. */
    root: string;
    node: NodeName;
    preset?: string;
    binary?: string;
    /** How it was found: the arttuCan.boards list, the repo's own arttuCan.targets, or the folder name. */
    source: "list" | "repo" | "name";
}

// ── settings files ────────────────────────────────────────────────────────────

/** JSON with comments and trailing commas (VS Code settings files). */
export function parseJsonc(text: string): unknown {
    let out = "";
    let inString = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inString) {
            out += c;
            if (c === "\\") {
                out += text[++i] ?? "";
            } else if (c === "\"") {
                inString = false;
            }
        } else if (c === "\"") {
            inString = true;
            out += c;
        } else if (c === "/" && text[i + 1] === "/") {
            while (i < text.length && text[i] !== "\n") {
                i++;
            }
            out += "\n";
        } else if (c === "/" && text[i + 1] === "*") {
            i += 2;
            while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
                i++;
            }
            i++;
        } else {
            out += c;
        }
    }
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** A repo's own .vscode/settings.json, or {} when missing or unreadable. */
export function readRepoSettings(root: string): Record<string, unknown> {
    const file = path.join(root, ".vscode", "settings.json");
    try {
        const json = parseJsonc(fs.readFileSync(file, "utf8"));
        return json !== null && typeof json === "object" ? (json as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

// ── discovery ─────────────────────────────────────────────────────────────────

function isNode(value: unknown): value is NodeName {
    return typeof value === "string" && (NODE_NAMES as readonly string[]).includes(value);
}

/** Folder names that tell the node: exact short names, or a longer word anywhere in the name. */
const EXACT_NAMES: Record<string, NodeName[]> = {
    ecu: ["ECU"], dash: ["DASH"], telem: ["TELEM"], gateway: ["GF", "GR"], gi: ["GIL", "GIR"],
    pdm: ["PDM"], temp: ["TEMP"], lvsoc: ["LVSOC"],
};
const NAME_WORDS: Array<[string, NodeName[]]> = [
    ["telemetry", ["TELEM"]], ["dashboard", ["DASH"]], ["gateway", ["GF", "GR"]],
    ["galvanic", ["GIL", "GIR"]], ["isolator", ["GIL", "GIR"]], ["lvsoc", ["LVSOC"]],
    ["tempsensor", ["TEMP"]], ["temperaturesensor", ["TEMP"]],
];

/** The node(s) a repo folder name suggests: "CAN-Gateway" → GF, GR. */
export function nodesFromName(folderName: string): NodeName[] {
    const key = folderName.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (EXACT_NAMES[key] !== undefined) {
        return EXACT_NAMES[key];
    }
    return NAME_WORDS.find(([word]) => key.includes(word))?.[1] ?? [];
}

export function isCmakeProject(dir: string): boolean {
    return fs.existsSync(path.join(dir, "CMakeLists.txt")) || fs.existsSync(path.join(dir, "CMakePresets.json"));
}

function makeBoard(root: string, node: NodeName, source: Board["source"], extra: Partial<BoardEntry>, several: boolean): Board {
    const folder = path.basename(root);
    return {
        id: `${root}::${node}::${extra.preset ?? ""}`,
        name: extra.name ?? (several ? `${folder} ${node}` : folder),
        root, node, source,
        preset: extra.preset || undefined,
        binary: extra.binary || undefined,
    };
}

/** The boards one repo builds: its own arttuCan.targets, else what its folder name says. */
export function boardsInRepo(root: string): Board[] {
    if (!isCmakeProject(root)) {
        return [];
    }
    const targets = readRepoSettings(root)["arttuCan.targets"];
    if (Array.isArray(targets)) {
        const valid = targets.filter((t): t is BoardEntry => t !== null && typeof t === "object" && isNode((t as BoardEntry).node));
        if (valid.length > 0) {
            return valid.map((t) => makeBoard(root, t.node as NodeName, "repo", t, valid.length > 1));
        }
    }
    const nodes = nodesFromName(path.basename(root));
    return nodes.map((node) => makeBoard(root, node, "name", {}, nodes.length > 1));
}

const SKIP_DIRS = new Set(["node_modules", "build", "out", "dist", ".git", ".vscode"]);

/**
 * Boards in the opened folders: a folder that is a board repo counts as one;
 * otherwise each repo directly inside it is checked (ARTTU Software Dev/ECU, ...).
 */
export function discoverBoards(roots: string[]): Board[] {
    const boards: Board[] = [];
    const seen = new Set<string>();
    const add = (dir: string) => {
        if (!seen.has(dir)) {
            seen.add(dir);
            boards.push(...boardsInRepo(dir));
        }
    };
    for (const root of roots) {
        const own = boardsInRepo(root);
        if (own.length > 0) {
            add(root);
            continue;
        }
        let children: fs.Dirent[] = [];
        try {
            children = fs.readdirSync(root, { withFileTypes: true });
        } catch {
            continue;
        }
        children
            .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !SKIP_DIRS.has(d.name))
            .sort((a, b) => a.name.localeCompare(b.name))
            .forEach((d) => add(path.join(root, d.name)));
    }
    return boards;
}

/** Boards from the arttuCan.boards setting. Entries with an unknown node are skipped. */
export function boardsFromList(entries: BoardEntry[], base: string): Board[] {
    const valid = entries.filter((e) => e !== null && typeof e === "object" && typeof e.path === "string" && isNode(e.node));
    return valid.map((e) => {
        const root = path.resolve(base, e.path);
        const several = valid.filter((o) => path.resolve(base, o.path) === root).length > 1;
        return makeBoard(root, e.node as NodeName, "list", e, several);
    });
}

/** A board as an arttuCan.boards entry, with the path relative to `base` when inside it. */
export function toEntry(board: Board, base: string): BoardEntry {
    const rel = path.relative(base, board.root);
    const entry: BoardEntry = { path: rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : board.root, node: board.node };
    const defaultName = path.basename(board.root);
    if (board.name !== defaultName && board.name !== `${defaultName} ${board.node}`) {
        entry.name = board.name;
    }
    if (board.preset) {
        entry.preset = board.preset;
    }
    if (board.binary) {
        entry.binary = board.binary;
    }
    return entry;
}

// ── STM32Cube tools ───────────────────────────────────────────────────────────

/** Where the STM32Cube VS Code extension keeps its toolchain bundles on this OS. */
export function cubeBundlesDir(home: string, platform: NodeJS.Platform = process.platform, env = process.env): string {
    if (platform === "darwin") {
        return path.join(home, "Library", "Application Support", "stm32cube", "bundles");
    }
    if (platform === "win32") {
        return path.join(env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "stm32cube", "bundles");
    }
    return path.join(home, ".local", "share", "stm32cube", "bundles");
}

function versionKey(v: string): number[] {
    return v.split(/[^0-9]+/).filter((s) => s !== "").map(Number);
}

function newestFirst(a: string, b: string): number {
    const ka = versionKey(a);
    const kb = versionKey(b);
    for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
        const d = (kb[i] ?? 0) - (ka[i] ?? 0);
        if (d !== 0) {
            return d;
        }
    }
    return 0;
}

/**
 * bin folders of the STM32Cube bundles (ARM GCC, Ninja, CMake). Builds run
 * outside the STM32Cube extension need them on PATH: the generated build calls
 * plain arm-none-eabi-gcc and arm-none-eabi-objcopy. The GCC version the build
 * folder was configured with (named in its CMakeCache.txt) comes first.
 */
export function cubeToolDirs(bundlesDir: string, cmakeCache?: string): string[] {
    const dirs: string[] = [];
    for (const bundle of ["gnu-tools-for-stm32", "ninja", "cmake"]) {
        let versions: string[] = [];
        try {
            versions = fs.readdirSync(path.join(bundlesDir, bundle)).sort(newestFirst);
        } catch {
            continue;
        }
        const used = cmakeCache?.match(new RegExp(`${bundle}[\\\\/]([^\\\\/]+)[\\\\/]bin`))?.[1];
        if (used !== undefined && versions.includes(used)) {
            versions = [used, ...versions.filter((v) => v !== used)];
        }
        const bin = versions.map((v) => path.join(bundlesDir, bundle, v, "bin")).find((d) => fs.existsSync(d));
        if (bin !== undefined) {
            dirs.push(bin);
        }
    }
    return dirs;
}

// ── tool and readiness ────────────────────────────────────────────────────────

/** The repo's own ota_flash.py, if it has one. */
export function toolInRepo(root: string): string | undefined {
    return TOOL_CANDIDATES.map((rel) => path.join(root, rel)).find((full) => fs.existsSync(full));
}

/**
 * An ota_flash.py anywhere in the opened folders (usually the common repo next
 * to the board repos). Used for adapter search and scans, and for a board whose
 * own copy of common has no tool.
 */
export function findSharedTool(roots: string[]): string | undefined {
    for (const root of roots) {
        const own = toolInRepo(root);
        if (own !== undefined) {
            return own;
        }
        const common = path.join(root, "common", "ota", "tools", "ota_flash.py");
        if (fs.existsSync(common)) {
            return common;
        }
    }
    return undefined;
}

export type Readiness = "ready" | "notBuilt" | "noBin" | "noTool" | "noPreset";

export interface BoardStatus {
    readiness: Readiness;
    /** A few words for lists: "ready", "not built yet", ... */
    short: string;
    /** One sentence saying what is missing and how to fix it. */
    detail: string;
    preset?: string;
    bin?: string;
}

/**
 * What a board needs before it can be flashed, checked on disk without building.
 * `preset` is the build preset to look at (CMake Tools' active one, if known).
 */
export function checkBoard(board: Board, preset?: string): BoardStatus {
    const tool = toolInRepo(board.root);
    const presets = (() => {
        try {
            return loadPresets(board.root);
        } catch {
            return undefined;
        }
    })();
    const usePreset = board.preset ?? preset ?? (presets ? visibleBuildPresets(presets)[0] : undefined);

    if (tool === undefined) {
        return {
            readiness: "noTool", short: "no OTA in Drivers/common", preset: usePreset,
            detail: `${path.basename(board.root)} has no Drivers/common/ota. Update the common submodule ` +
                "(git submodule update --init --remote Drivers/common), then add ota_add_app() as in common/ota/README.md.",
        };
    }
    if (board.binary) {
        return fs.existsSync(path.resolve(board.root, board.binary))
            ? { readiness: "ready", short: "ready", detail: `Flashes ${board.binary}.`, bin: path.resolve(board.root, board.binary) }
            : { readiness: "notBuilt", short: "not built yet", detail: `${board.binary} does not exist yet. Build first.` };
    }
    const buildDir = presets !== undefined && usePreset !== undefined ? buildDirOf(presets, usePreset, board.root) : undefined;
    if (buildDir === undefined) {
        return {
            readiness: "noPreset", short: "no CMake build preset", preset: usePreset,
            detail: "No CMakePresets.json build preset, so the build folder is unknown. Add presets, or set \"binary\" for this board.",
        };
    }
    const image = findImage(buildDir);
    if (image === undefined) {
        return {
            readiness: "notBuilt", short: "not built yet", preset: usePreset,
            detail: `Nothing built in ${path.relative(board.root, buildDir)} yet. Build and flash builds it first.`,
        };
    }
    if (!fs.existsSync(image.bin)) {
        return {
            readiness: "noBin", short: "no .bin", preset: usePreset,
            detail: `${path.basename(image.elf)} has no .bin next to it. If CMakeLists.txt calls ota_add_app(), rebuild; ` +
                "otherwise add it (common/ota/README.md).",
        };
    }
    return {
        readiness: "ready", short: "ready", preset: usePreset, bin: image.bin,
        detail: `Flashes ${path.relative(board.root, image.bin)}.`,
    };
}
