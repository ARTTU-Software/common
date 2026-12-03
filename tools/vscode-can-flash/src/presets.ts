/**
 * Minimal CMakePresets.json reader: enough to know a build preset's build
 * directory, so the extension can find <project>.bin without asking.
 * Pure Node (no vscode imports).
 */

import * as fs from "fs";
import * as path from "path";

interface ConfigurePreset {
    name: string;
    inherits?: string | string[];
    binaryDir?: string;
    hidden?: boolean;
}

interface BuildPreset {
    name: string;
    configurePreset?: string;
    inherits?: string | string[];
    hidden?: boolean;
}

export interface Presets {
    configure: Map<string, ConfigurePreset>;
    build: Map<string, BuildPreset>;
}

export function loadPresets(sourceDir: string): Presets | undefined {
    const presets: Presets = { configure: new Map(), build: new Map() };
    let found = false;
    for (const file of ["CMakePresets.json", "CMakeUserPresets.json"]) {
        const full = path.join(sourceDir, file);
        if (!fs.existsSync(full)) {
            continue;
        }
        const json = JSON.parse(fs.readFileSync(full, "utf8")) as {
            configurePresets?: ConfigurePreset[];
            buildPresets?: BuildPreset[];
        };
        for (const p of json.configurePresets ?? []) {
            presets.configure.set(p.name, p);
        }
        for (const p of json.buildPresets ?? []) {
            presets.build.set(p.name, p);
        }
        found = true;
    }
    return found ? presets : undefined;
}

export function visibleBuildPresets(presets: Presets): string[] {
    return [...presets.build.values()].filter((p) => !p.hidden).map((p) => p.name);
}

function parents(p: { inherits?: string | string[] }): string[] {
    if (p.inherits === undefined) {
        return [];
    }
    return Array.isArray(p.inherits) ? p.inherits : [p.inherits];
}

/** First value of `key` along the inherits chain (own value wins, then parents in order). */
function inherited<T extends { inherits?: string | string[] }, K extends keyof T>(
    map: Map<string, T>, name: string, key: K, seen = new Set<string>(),
): T[K] | undefined {
    const p = map.get(name);
    if (p === undefined || seen.has(name)) {
        return undefined;
    }
    seen.add(name);
    if (p[key] !== undefined) {
        return p[key];
    }
    for (const parent of parents(p)) {
        const v = inherited(map, parent, key, seen);
        if (v !== undefined) {
            return v;
        }
    }
    return undefined;
}

export function configurePresetOf(presets: Presets, buildPreset: string): string | undefined {
    return inherited(presets.build, buildPreset, "configurePreset");
}

/** Absolute build directory of a build preset, or undefined if it cannot be resolved. */
export function buildDirOf(presets: Presets, buildPreset: string, sourceDir: string): string | undefined {
    const configure = configurePresetOf(presets, buildPreset);
    if (configure === undefined) {
        return undefined;
    }
    const binaryDir = inherited(presets.configure, configure, "binaryDir");
    if (binaryDir === undefined) {
        return undefined;
    }
    const expanded = binaryDir
        .replace(/\$\{sourceDir\}/g, sourceDir)
        .replace(/\$\{sourceParentDir\}/g, path.dirname(sourceDir))
        .replace(/\$\{sourceDirName\}/g, path.basename(sourceDir))
        .replace(/\$\{presetName\}/g, configure)
        .replace(/\$\{dollar\}/g, "$")
        .replace(/\$env\{([^}]+)\}/g, (_m, name: string) => process.env[name] ?? "");
    return path.resolve(sourceDir, expanded);
}

export interface ImageFiles {
    bin: string;
    elf: string;
}

/**
 * The application image in a build directory: the newest top-level *.elf and
 * the .bin beside it (ota_add_app() writes <name>.bin next to <name>.elf).
 * Returns the elf with a missing bin path so the caller can explain.
 */
export function findImage(buildDir: string): ImageFiles | undefined {
    if (!fs.existsSync(buildDir)) {
        return undefined;
    }
    const elfs = fs.readdirSync(buildDir)
        .filter((f) => f.toLowerCase().endsWith(".elf"))
        .map((f) => path.join(buildDir, f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (elfs.length === 0) {
        return undefined;
    }
    const elf = elfs[0];
    return { elf, bin: elf.slice(0, -4) + ".bin" };
}
