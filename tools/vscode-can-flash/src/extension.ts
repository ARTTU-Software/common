/**
 * ART TU CAN Flash: build and flash STM32 boards over CAN from VS Code.
 *
 * All CAN work is done by the board repo's own common/ota/tools/ota_flash.py
 * (python-can), driven through its --json event stream. This file is UI:
 * boards, commands, status bar, progress, and turning failures into next steps.
 *
 * Works with one board repo open, or with the folder that holds all of them
 * ("ARTTU Software Dev"): the boards are found automatically (or listed in
 * arttuCan.boards) and the selected one follows the file you are editing.
 */

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import {
    Board, BoardEntry, boardsFromList, boardsInRepo, checkBoard, discoverBoards, findSharedTool, isCmakeProject,
    nodesFromName, toEntry,
} from "./boards";
import { BoardItem, BoardsView } from "./boardsView";
import { BuildError, boardLabel, buildBoard, isStale, resolveImage } from "./build";
import { SetupError, initPythonEnv, locateTool, repoSetting, resetManagedPython, usesOwnPython } from "./env";
import { ACTION_LABELS, FixAction, explainError } from "./messages";
import { NodesView } from "./nodes";
import { loadPresets, visibleBuildPresets } from "./presets";
import {
    AdapterConfig, AdapterEvent, AdapterMissingEvent, ErrorEvent, ImageEvent, InfoEvent, NODE_NAMES, NODE_TITLES,
    NodeMode, NodeName, ResultEvent, WarningEvent, adapterArgs, formatBytes,
} from "./protocol";
import { BusyError, RunResult, ToolIncompatibleError, ToolLocation, ToolRunner } from "./tool";

const MANUAL_INTERFACES = ["slcan", "pcan", "gs_usb", "kvaser", "socketcan", "vector", "ixxat"];
const CHANNEL_EXAMPLES: Record<string, string> = {
    slcan: process.platform === "win32" ? "COM6, or auto" : "/dev/tty.usbmodem1, or auto",
    pcan: "PCAN_USBBUS1",
    gs_usb: "0",
    kvaser: "0",
    socketcan: "can0",
    vector: "0",
    ixxat: "0",
};
const BOARD_KEY = "arttuCan.board";

interface NodeArg { node: string }
interface FlashOptions { build: boolean; catch?: boolean }

let output: vscode.OutputChannel;
let runner: ToolRunner;
let nodesView: NodesView;
let boardsView: BoardsView;
let state: vscode.Memento;
let boards: Board[] = [];
let sharedTool: string | undefined;
const status: { adapter?: vscode.StatusBarItem; target?: vscode.StatusBarItem; flash?: vscode.StatusBarItem } = {};
let warnedUntagged = false;
const warnedBorrowed = new Set<string>();

export function activate(context: vscode.ExtensionContext): void {
    output = vscode.window.createOutputChannel("ART TU CAN");
    runner = new ToolRunner((line) => output.appendLine(line));
    initPythonEnv(context, (line) => output.appendLine(line));
    nodesView = new NodesView();
    boardsView = new BoardsView();
    state = context.workspaceState;

    status.flash = vscode.window.createStatusBarItem("arttuCan.flash", vscode.StatusBarAlignment.Left, 50);
    status.target = vscode.window.createStatusBarItem("arttuCan.target", vscode.StatusBarAlignment.Left, 51);
    status.adapter = vscode.window.createStatusBarItem("arttuCan.adapter", vscode.StatusBarAlignment.Left, 52);
    status.adapter.name = "ART TU CAN adapter";
    status.target.name = "ART TU board";
    status.flash.name = "ART TU flash over CAN";

    const command = (id: string, fn: (...args: never[]) => unknown) =>
        context.subscriptions.push(vscode.commands.registerCommand(id, fn));

    command("arttuCan.buildAndFlash", () => flashSelected({ build: true }));
    command("arttuCan.flash", () => flashSelected({ build: false }));
    command("arttuCan.flashCatch", () => flashSelected({ build: false, catch: true }));
    command("arttuCan.flashAll", flashSeveral);
    command("arttuCan.flashNode", (item: NodeArg) => flashNode(item));
    command("arttuCan.selectAdapter", selectAdapter);
    command("arttuCan.selectTarget", () => pickBoard());
    command("arttuCan.selectBoardItem", (item: BoardItem) => selectBoard(item.board));
    command("arttuCan.flashBoardItem", (item: BoardItem) => flashBoard(item.board, { build: true }));
    command("arttuCan.flashBoardItemNoBuild", (item: BoardItem) => flashBoard(item.board, { build: false }));
    command("arttuCan.openBoardFolder", (item: BoardItem) =>
        vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(item.board.root), { forceNewWindow: true }));
    command("arttuCan.addBoard", addBoard);
    command("arttuCan.saveBoards", saveBoardList);
    command("arttuCan.refreshBoards", () => { reloadBoards(); boardsView.refresh(); });
    command("arttuCan.scan", scan);
    command("arttuCan.info", (item?: NodeArg) => nodeCommand("info", item));
    command("arttuCan.enterBootloader", (item?: NodeArg) => nodeCommand("enter", item));
    command("arttuCan.reset", (item?: NodeArg) => nodeCommand("reset", item));
    command("arttuCan.cancel", () => {
        if (!runner.cancel()) {
            void vscode.window.showInformationMessage("Nothing to cancel.");
        }
    });
    command("arttuCan.showLog", () => output.show(true));
    command("arttuCan.installDependencies", installDependencies);

    // A repo's own settings or presets changing can add, remove or rename boards.
    const watcher = vscode.workspace.createFileSystemWatcher("**/{.vscode/settings.json,CMakePresets.json,CMakeLists.txt}");
    const onFiles = () => reloadBoards();
    watcher.onDidCreate(onFiles);
    watcher.onDidChange(onFiles);
    watcher.onDidDelete(onFiles);

    context.subscriptions.push(
        output, watcher,
        status.adapter, status.target, status.flash,
        vscode.window.createTreeView("arttuCan.boards", { treeDataProvider: boardsView }),
        vscode.window.createTreeView("arttuCan.nodes", { treeDataProvider: nodesView, showCollapseAll: false }),
        vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("arttuCan")) { reloadBoards(); } }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => reloadBoards()),
        vscode.window.onDidChangeActiveTextEditor(() => followEditor()),
        vscode.window.onDidChangeWindowState((e) => { if (e.focused) { boardsView.refresh(); refreshStatus(); } }),
    );
    reloadBoards();
    followEditor();
}

export function deactivate(): void {
    runner?.cancel();
}

// ── boards ────────────────────────────────────────────────────────────────────

function roots(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

function boardListSetting(): BoardEntry[] {
    return vscode.workspace.getConfiguration("arttuCan").get<BoardEntry[]>("boards", []) ?? [];
}

/** Boards from arttuCan.boards when set, else found in the opened folders. */
function reloadBoards(): void {
    const r = roots();
    const list = boardListSetting();
    boards = list.length > 0 && r.length > 0 ? boardsFromList(list, r[0]) : discoverBoards(r);
    sharedTool = findSharedTool(r);
    void vscode.commands.executeCommand("setContext", "arttuCan.active", boards.length > 0 || sharedTool !== undefined);
    void vscode.commands.executeCommand("setContext", "arttuCan.hasBoards", boards.length > 0);
    void vscode.commands.executeCommand("setContext", "arttuCan.boardsFromList", list.length > 0);
    nodesView.setTargets([...new Set(boards.map((b) => b.node))]);
    refreshStatus();
}

function isInside(file: string, dir: string): boolean {
    const rel = path.relative(dir, file);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** The board whose repo holds the file in the active editor (the side picked last for two-sided repos). */
function boardForEditor(): Board | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri === undefined || uri.scheme !== "file") {
        return undefined;
    }
    const matches = boards.filter((b) => isInside(uri.fsPath, b.root)).sort((a, b) => b.root.length - a.root.length);
    if (matches.length === 0) {
        return undefined;
    }
    const sameRoot = matches.filter((b) => b.root === matches[0].root);
    const remembered = state.get<string>(`arttuCan.boardOf:${matches[0].root}`);
    return sameRoot.find((b) => b.id === remembered) ?? sameRoot[0];
}

/** The board Flash acts on: picked last, else the active editor's, else the only one. */
function currentBoard(): Board | undefined {
    const id = state.get<string>(BOARD_KEY);
    return boards.find((b) => b.id === id) ?? boardForEditor() ?? (boards.length === 1 ? boards[0] : undefined);
}

/** Opening a file of another board repo makes that board the current one. */
function followEditor(): void {
    const fromEditor = boardForEditor();
    if (fromEditor !== undefined && currentBoard()?.root !== fromEditor.root) {
        void state.update(BOARD_KEY, fromEditor.id).then(() => refreshStatus());
        return;
    }
    refreshStatus();
}

async function selectBoard(board: Board): Promise<void> {
    await state.update(BOARD_KEY, board.id);
    await state.update(`arttuCan.boardOf:${board.root}`, board.id);
    refreshStatus();
}

type BoardPick = vscode.QuickPickItem & { board?: Board; action?: "add" | "save" | "edit" };

/** Board picker: every board with what it still needs, plus add / save the list. */
async function pickBoard(placeHolder = "Board to build and flash"): Promise<Board | undefined> {
    const current = currentBoard();
    const editor = boardForEditor();
    const items: BoardPick[] = boards.map((b) => {
        const st = checkBoard(b);
        const notes = [b.id === current?.id ? "selected" : undefined, b.root === editor?.root ? "open file" : undefined]
            .filter((s) => s !== undefined);
        return {
            label: `${st.readiness === "noTool" || st.readiness === "noPreset" ? "$(warning)" : "$(circuit-board)"} ${b.name}`,
            description: [`${b.node} (${NODE_TITLES[b.node]})`, st.short, ...notes].join(" · "),
            detail: st.detail,
            board: b,
        };
    });
    const fromList = boardListSetting().length > 0;
    items.push(
        { label: "", kind: vscode.QuickPickItemKind.Separator },
        { label: "$(add) Add a board...", description: "a repo folder and its node", action: "add" },
        fromList
            ? { label: "$(gear) Edit the board list", description: "arttuCan.boards in settings", action: "edit" }
            : { label: "$(save) Save this list to settings", description: "to rename boards or change their node", action: "save" },
    );
    const pick = await vscode.window.showQuickPick(items, {
        placeHolder: boards.length > 0 ? placeHolder : "No board repos found here. Add one.",
        matchOnDescription: true,
        matchOnDetail: true,
    });
    if (pick?.action === "add") {
        return addBoard();
    }
    if (pick?.action === "save") {
        await saveBoardList();
        return undefined;
    }
    if (pick?.action === "edit") {
        await openBoardListSettings();
        return undefined;
    }
    if (pick?.board) {
        await selectBoard(pick.board);
    }
    return pick?.board;
}

async function openBoardListSettings(): Promise<void> {
    await vscode.commands.executeCommand("workbench.action.openWorkspaceSettingsFile");
}

/** Writes the boards as they are now into arttuCan.boards (workspace settings), so they can be edited. */
async function saveBoardList(extra?: BoardEntry): Promise<boolean> {
    const r = roots();
    if (r.length === 0) {
        void vscode.window.showErrorMessage("Open a folder first.");
        return false;
    }
    const entries = boards.map((b) => toEntry(b, r[0]))
        .filter((e) => extra === undefined || !(path.resolve(r[0], e.path) === path.resolve(r[0], extra.path) && e.node === extra.node));
    if (extra !== undefined) {
        entries.push(extra);
    }
    await vscode.workspace.getConfiguration("arttuCan").update("boards", entries, vscode.ConfigurationTarget.Workspace);
    reloadBoards();
    if (extra === undefined) {
        const pick = await vscode.window.showInformationMessage(
            `Saved ${entries.length} board${entries.length === 1 ? "" : "s"} to arttuCan.boards in this folder's settings. ` +
            "Edit names, nodes and presets there; delete the setting to go back to finding boards automatically.",
            "Open settings");
        if (pick === "Open settings") {
            await openBoardListSettings();
        }
    }
    return true;
}

/** Repo folders in the opened folders that could be boards: CMake projects. */
function candidateFolders(): string[] {
    const out: string[] = [];
    for (const root of roots()) {
        if (isCmakeProject(root)) {
            out.push(root);
            continue;
        }
        try {
            for (const d of fs.readdirSync(root, { withFileTypes: true })) {
                const full = path.join(root, d.name);
                if (d.isDirectory() && !d.name.startsWith(".") && isCmakeProject(full)) {
                    out.push(full);
                }
            }
        } catch {
            /* unreadable folder */
        }
    }
    return out;
}

/** Add a board: pick its repo folder, its node and (if the repo has several) its build preset. */
async function addBoard(): Promise<Board | undefined> {
    const r = roots();
    if (r.length === 0) {
        void vscode.window.showErrorMessage("Open a board repo, or the folder that holds the board repos, first.");
        return undefined;
    }
    const folderItems: Array<vscode.QuickPickItem & { dir?: string }> = candidateFolders().map((dir) => ({
        label: `$(folder) ${path.basename(dir)}`,
        description: boards.filter((b) => b.root === dir).map((b) => b.node).join(", ") || undefined,
        dir,
    }));
    folderItems.push({ label: "$(folder-opened) Browse..." });
    const folderPick = await vscode.window.showQuickPick(folderItems, { placeHolder: "Repo folder of the board" });
    if (!folderPick) {
        return undefined;
    }
    let dir = folderPick.dir;
    if (dir === undefined) {
        const chosen = await vscode.window.showOpenDialog({
            canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
            defaultUri: vscode.Uri.file(r[0]), openLabel: "Use this board repo",
        });
        dir = chosen?.[0]?.fsPath;
        if (dir === undefined) {
            return undefined;
        }
    }
    const guess = nodesFromName(path.basename(dir));
    const nodePick = await vscode.window.showQuickPick(
        [...guess, ...NODE_NAMES.filter((n) => !guess.includes(n))].map((n) => ({
            label: n, description: NODE_TITLES[n] + (guess.includes(n) ? " · from the folder name" : ""),
        })),
        { placeHolder: `Which node does ${path.basename(dir)} flash?` });
    if (!nodePick) {
        return undefined;
    }
    const node = nodePick.label as NodeName;

    let preset: string | undefined;
    const presets = (() => { try { return loadPresets(dir); } catch { return undefined; } })();
    const names = presets ? visibleBuildPresets(presets) : [];
    if (names.length > 1) {
        const presetPick = await vscode.window.showQuickPick(
            [{ label: "Default", description: `CMake Tools' active preset, else ${names[0]}`, preset: undefined as string | undefined },
                ...names.map((n) => ({ label: n, description: undefined, preset: n as string | undefined }))],
            { placeHolder: `Build preset for ${node} (pick a different one per side for Gateway and GI)` });
        if (!presetPick) {
            return undefined;
        }
        preset = presetPick.preset;
    }

    const folders = vscode.workspace.workspaceFolders ?? [];
    const isRepoFolder = folders.length === 1 && path.resolve(folders[0].uri.fsPath) === path.resolve(dir);
    if (isRepoFolder) {
        // The repo itself is open: save in its own .vscode/settings.json, to commit for the team.
        const existing = boardsInRepo(dir).filter((b) => b.source === "repo")
            .map((b) => ({ node: b.node, ...(b.preset ? { preset: b.preset } : {}), ...(b.binary ? { binary: b.binary } : {}) }))
            .filter((t) => !(t.node === node && t.preset === preset));
        const targets = [...existing, { node, ...(preset ? { preset } : {}) }];
        await vscode.workspace.getConfiguration("arttuCan", folders[0].uri)
            .update("targets", targets, vscode.ConfigurationTarget.WorkspaceFolder);
        void vscode.window.showInformationMessage(
            `Saved ${node} in ${path.basename(dir)}/.vscode/settings.json (arttuCan.targets). Commit it so the team gets it.`);
    } else {
        const rel = path.relative(r[0], dir);
        const entry: BoardEntry = { path: !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : dir, node, ...(preset ? { preset } : {}) };
        if (!(await saveBoardList(entry))) {
            return undefined;
        }
        void vscode.window.showInformationMessage(`Added ${path.basename(dir)} (${node}) to arttuCan.boards in this folder's settings.`);
    }
    reloadBoards();
    const added = boards.find((b) => path.resolve(b.root) === path.resolve(dir) && b.node === node && b.preset === preset)
        ?? boards.find((b) => path.resolve(b.root) === path.resolve(dir) && b.node === node);
    if (added) {
        await selectBoard(added);
    }
    return added;
}

// ── state ─────────────────────────────────────────────────────────────────────

function config(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration("arttuCan");
}

function currentAdapter(): AdapterConfig | undefined {
    const a = config().get<AdapterConfig | null>("adapter", null);
    return a !== null && a !== undefined && a.interface && a.channel ? a : undefined;
}

function adapterLabel(a: AdapterConfig): string {
    return a.label ? `${a.label} (${a.channel})` : `${a.interface} ${a.channel}`;
}

function refreshStatus(progressText?: string): void {
    if (!status.adapter || !status.target || !status.flash) {
        return;
    }
    const busy = runner?.busy;
    if (busy) {
        status.flash.text = `$(sync~spin) ${progressText ?? busy}`;
        status.flash.tooltip = "Click to cancel";
        status.flash.command = "arttuCan.cancel";
    }
    if (progressText !== undefined) {
        return; // progress updates only touch the flash item
    }
    if (boards.length === 0 && sharedTool === undefined) {
        status.adapter.hide();
        status.target.hide();
        status.flash.hide();
        return;
    }
    const adapter = currentAdapter();
    status.adapter.text = adapter ? `$(plug) ${adapterLabel(adapter)}` : "$(plug) No CAN adapter";
    status.adapter.tooltip = adapter ? "CAN adapter on this computer. Click to change."
        : "No adapter saved yet. Plug in a CANable and it is used automatically, or click to pick one.";
    status.adapter.command = "arttuCan.selectAdapter";
    status.adapter.show();

    const board = currentBoard();
    if (board) {
        const st = checkBoard(board);
        const problem = st.readiness === "noTool" || st.readiness === "noPreset";
        status.target.text = `${problem ? "$(warning)" : "$(circuit-board)"} ${board.name} · ${board.node}`;
        status.target.tooltip = `${board.root}\n${st.detail}\nClick to pick another board.`;
    } else {
        status.target.text = boards.length > 0 ? "$(circuit-board) Pick a board" : "$(add) Add a board";
        status.target.tooltip = boards.length > 0 ? `${boards.length} boards in this folder. Click to pick one.`
            : "No board repo found in the opened folder. Click to add one.";
    }
    status.target.command = "arttuCan.selectTarget";
    status.target.show();

    if (!busy) {
        status.flash.text = "$(zap) Flash";
        status.flash.tooltip = board ? `Build ${board.name} and flash it to ${board.node} over CAN` : "Build and flash over CAN";
        status.flash.command = "arttuCan.buildAndFlash";
    }
    status.flash.show();
    boardsView.setBoards(boards, board?.id);
}

function setNodeMode(node: string, mode: NodeMode | "silent"): void {
    nodesView.setMode(node, mode);
    boardsView.setMode(node, mode);
}

// ── shared steps ──────────────────────────────────────────────────────────────

/**
 * The adapter to use: the saved one; else, if exactly one CANable is plugged in,
 * that one without asking; else the picker.
 */
async function requireAdapter(tool: ToolLocation): Promise<AdapterConfig | undefined> {
    const saved = currentAdapter();
    if (saved) {
        return saved;
    }
    const auto = await detectSingleCanable(tool);
    if (auto) {
        await saveAdapter(auto);
        vscode.window.setStatusBarMessage(`$(plug) Using ${auto.label} (found automatically)`, 5000);
        return auto;
    }
    return pickAdapter(tool);
}

/** Exactly one CANable plugged in → it, as channel "auto" (survives COM port changes). Instant. */
async function detectSingleCanable(tool: ToolLocation): Promise<AdapterConfig | undefined> {
    const found: AdapterEvent[] = [];
    const res = await runTool(tool, ["adapters", "--quick"], "looking for a CANable",
        (e) => { if (e.event === "adapter") { found.push(e); } });
    if (!res?.ok || found.length !== 1) {
        return undefined;
    }
    return { interface: "slcan", channel: "auto", label: found[0].label };
}

async function saveAdapter(adapter: AdapterConfig): Promise<void> {
    await config().update("adapter", adapter, vscode.ConfigurationTarget.Global);
    refreshStatus();
}

function busArgs(root: string | undefined, adapter: AdapterConfig): string[] {
    return adapterArgs(adapter, repoSetting(root, "bitrate", 500000));
}

const ADAPTER_ERRORS = new Set(["ADAPTER", "NO_ADAPTER"]);

/**
 * Runs a command that opens the adapter. If the saved adapter cannot be opened
 * (unplugged, other port) and exactly one CANable is plugged in, switches to it
 * and runs once more, so a replugged adapter never needs the picker.
 */
async function runOnBus(
    tool: ToolLocation, root: string | undefined, adapter: AdapterConfig, command: string[], label: string,
    onEvent?: Parameters<ToolRunner["run"]>[3],
): Promise<RunResult | undefined> {
    const res = await runTool(tool, [...busArgs(root, adapter), ...command], label, onEvent);
    if (res === undefined || res.ok || !res.error || !ADAPTER_ERRORS.has(res.error.code)) {
        return res;
    }
    const alt = await detectSingleCanable(tool);
    if (!alt || (alt.interface === adapter.interface && alt.channel === adapter.channel)) {
        return res;
    }
    await saveAdapter(alt);
    void vscode.window.showInformationMessage(`${adapterLabel(adapter)} is not available, switched to ${alt.label}.`);
    return runTool(tool, [...busArgs(root, alt), ...command], label, onEvent);
}

/**
 * The ota_flash.py for a board (its repo's own copy), or with no board any copy
 * in the opened folders. Checked once to speak our JSON API.
 */
async function requireTool(board?: Board): Promise<ToolLocation | undefined> {
    try {
        const tool = await locateTool(board?.root, sharedTool);
        if (tool.borrowed && board !== undefined && !warnedBorrowed.has(board.root)) {
            warnedBorrowed.add(board.root);
            output.appendLine(`${board.name} has no ota_flash.py of its own (Drivers/common/ota); using ${tool.script}.`);
        }
        await runner.ensureCompatible(tool);
        return tool;
    } catch (err) {
        if (err instanceof BusyError) {
            void vscode.window.showWarningMessage(`Wait: already ${err.current}.`);
            return undefined;
        }
        if (err instanceof SetupError || err instanceof ToolIncompatibleError) {
            const pick = await vscode.window.showErrorMessage(err.message, "Show log", "Settings");
            if (pick === "Show log") {
                output.show(true);
            } else if (pick === "Settings") {
                void vscode.commands.executeCommand("workbench.action.openSettings", "arttuCan");
            }
            return undefined;
        }
        throw err;
    }
}

/** Runs the tool; turns "busy" into a message instead of an exception. */
async function runTool(
    tool: ToolLocation, args: string[], label: string, onEvent?: Parameters<ToolRunner["run"]>[3],
): Promise<RunResult | undefined> {
    try {
        const pending = runner.run(tool, args, label, onEvent);
        refreshStatus();
        return await pending;
    } catch (err) {
        if (err instanceof BusyError) {
            void vscode.window.showWarningMessage(`Wait: already ${err.current}.`);
            return undefined;
        }
        throw err;
    } finally {
        refreshStatus();
    }
}

async function reportFailure(err: ErrorEvent | undefined, node: string, retryCatch?: () => unknown): Promise<void> {
    const error = err ?? { event: "error", code: "UNKNOWN", message: "the tool failed without saying why (see log)" };
    const { message, actions } = explainError(error, node);
    if (error.code === "CANCELLED") {
        void vscode.window.showInformationMessage(message);
        return;
    }
    const usable = actions.filter((a) => a !== "retryCatch" || retryCatch !== undefined);
    const pick = await vscode.window.showErrorMessage(message, ...usable.map((a) => ACTION_LABELS[a]));
    const action = usable.find((a) => ACTION_LABELS[a] === pick) as FixAction | undefined;
    switch (action) {
        case "retryCatch":
            await retryCatch?.();
            break;
        case "selectAdapter":
            await selectAdapter();
            break;
        case "installDependencies":
            await installDependencies();
            break;
        case "selectTarget":
            await pickBoard();
            break;
        case "showLog":
            output.show(true);
            break;
        case "updateCommon":
            void vscode.window.showInformationMessage(
                "Update the common submodule: git submodule update --remote Drivers/common, then rebuild.");
            break;
        default:
            break;
    }
}

async function confirmDebugSession(node: string): Promise<boolean> {
    if (vscode.debug.activeDebugSession === undefined) {
        return true;
    }
    const pick = await vscode.window.showWarningMessage(
        `A debug session is running. If it has ${node} halted, the node cannot answer on CAN.`,
        { modal: true }, "Flash anyway");
    return pick === "Flash anyway";
}

// ── flashing ──────────────────────────────────────────────────────────────────

async function flashSelected(opts: FlashOptions): Promise<void> {
    const board = currentBoard() ?? (await pickBoard());
    if (board) {
        await flashBoard(board, opts);
    }
}

async function flashNode(item: NodeArg): Promise<void> {
    const current = currentBoard();
    const board = current?.node === item.node ? current : boards.find((b) => b.node === item.node);
    if (board) {
        await flashBoard(board, { build: true });
    } else {
        void vscode.window.showWarningMessage(`No board repo for ${item.node} in this folder. Add one first.`, "Add board")
            .then((pick) => (pick ? addBoard() : undefined));
    }
}

/** Pick several boards and build and flash them one after the other. */
async function flashSeveral(): Promise<void> {
    if (boards.length === 0) {
        await pickBoard();
        return;
    }
    const current = currentBoard();
    const items = boards.map((b) => {
        const st = checkBoard(b);
        return {
            label: b.name, description: `${b.node} · ${st.short}`, board: b,
            picked: current !== undefined && b.root === current.root,
        };
    });
    const picks = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: "Boards to build and flash, in this order" });
    if (!picks || picks.length === 0) {
        return;
    }
    for (const [i, pick] of picks.entries()) {
        if (!(await flashBoard(pick.board, { build: true }))) {
            const rest = picks.slice(i + 1).map((p) => p.board.name);
            if (rest.length > 0) {
                void vscode.window.showWarningMessage(`Stopped at ${pick.board.name}; not flashed: ${rest.join(", ")}.`);
            }
            return;
        }
    }
    if (picks.length > 1) {
        void vscode.window.showInformationMessage(`Flashed ${picks.map((p) => p.board.name).join(", ")}.`);
    }
}

/** Build (optionally) and flash one board. Returns true when the node runs the new image. */
async function flashBoard(board: Board, opts: FlashOptions): Promise<boolean> {
    if (runner.busy) {
        void vscode.window.showWarningMessage(`Wait: already ${runner.busy}.`);
        return false;
    }
    await selectBoard(board);
    const tool = await requireTool(board);
    const adapter = tool ? await requireAdapter(tool) : undefined;
    if (!adapter || !tool || !(await confirmDebugSession(board.node))) {
        return false;
    }

    try {
        if (opts.build && repoSetting(board.root, "buildBeforeFlash", true)) {
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Window, title: `Building ${boardLabel(board)}` },
                () => buildBoard(board));
        }
    } catch (err) {
        if (err instanceof BuildError) {
            void vscode.window.showErrorMessage(err.message);
            return false;
        }
        throw err;
    } finally {
        boardsView.refresh();
        refreshStatus();
    }

    let image;
    try {
        image = await resolveImage(board);
    } catch (err) {
        if (err instanceof BuildError) {
            const pick = await vscode.window.showErrorMessage(err.message, ...(opts.build ? [] : ["Build and flash"]));
            if (pick === "Build and flash") {
                return flashBoard(board, { ...opts, build: true });
            }
            return false;
        }
        throw err;
    }
    if (isStale(image)) {
        const pick = await vscode.window.showWarningMessage(
            `${path.basename(image.bin)} is older than ${path.basename(image.elf ?? "the .elf")}: ` +
            "the .bin was not regenerated, so this would flash old firmware.", { modal: true }, "Flash old image");
        if (pick !== "Flash old image") {
            return false;
        }
    }

    output.appendLine(`${board.name}: flashing ${image.bin} to ${board.node}`);
    const args = [
        "flash", "--node", board.node, "--bin", image.bin,
        ...(opts.catch ? ["--catch"] : []),
        ...(repoSetting(board.root, "requireImageTag", false) ? ["--require-tag"] : []),
    ];
    const warnings: WarningEvent[] = [];
    let imageEvent: ImageEvent | undefined;
    let resultEvent: ResultEvent | undefined;
    let inBootloader = false;
    const started = Date.now();

    const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `${board.name} → ${board.node}`, cancellable: true },
        async (progress, token) => {
            token.onCancellationRequested(() => runner.cancel());
            let reported = 0;
            return runOnBus(tool, board.root, adapter, args, `flashing ${board.node}`, (e) => {
                switch (e.event) {
                    case "image":
                        imageEvent = e;
                        break;
                    case "phase":
                        inBootloader = inBootloader || e.phase === "flash";
                        progress.report({ message: e.phase === "catch" ? `${e.message} (waiting up to 30 s)` : e.message });
                        if (e.phase === "catch") {
                            void vscode.window.showInformationMessage(`Power-cycle or reset ${board.node} now.`);
                        }
                        break;
                    case "progress": {
                        const pct = (100 * e.written) / e.size;
                        progress.report({
                            increment: pct - reported,
                            message: `${formatBytes(e.written)} / ${formatBytes(e.size)} · ${(e.rate / 1024).toFixed(1)} KB/s`,
                        });
                        reported = pct;
                        refreshStatus(`${board.node} ${Math.floor(pct)}%`);
                        break;
                    }
                    case "warning":
                        warnings.push(e);
                        break;
                    case "result":
                        resultEvent = e;
                        break;
                    default:
                        break;
                }
            });
        });
    if (result === undefined) {
        return false;
    }

    if (!result.ok) {
        if (inBootloader) {
            setNodeMode(board.node, "bootloader"); // a failed or cancelled write leaves it there
        }
        await reportFailure(result.error, board.node, () => flashBoard(board, { build: false, catch: true }));
        return false;
    }

    const running = resultEvent?.app_running ?? false;
    setNodeMode(board.node, running ? "app" : "bootloader");
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const size = imageEvent ? formatBytes(imageEvent.size) : "image";
    void vscode.window.showInformationMessage(running
        ? `${board.name} flashed to ${board.node} (${size}, ${secs} s) and running.`
        : `${board.name} flashed to ${board.node} (${size}), but the app did not answer yet.`);

    const untagged = warnings.find((w) => w.code === "UNTAGGED_IMAGE");
    if (untagged && !warnedUntagged) {
        warnedUntagged = true;
        void vscode.window.showWarningMessage(
            `The ${board.name} image has no board tag, so a wrong-board image would not be caught. ` +
            "Add OTA_IMAGE_TAG_DEFINE() to the app (common/ota/README.md).");
    }
    return true;
}

// ── nodes ─────────────────────────────────────────────────────────────────────

async function scan(): Promise<void> {
    const board = currentBoard();
    const tool = await requireTool(board);
    const adapter = tool ? await requireAdapter(tool) : undefined;
    if (!adapter || !tool) {
        return;
    }
    const found = new Map<string, NodeMode>();
    const result = await vscode.window.withProgress(
        { location: { viewId: "arttuCan.nodes" }, title: "Scanning" },
        () => runOnBus(tool, board?.root, adapter, ["scan"], "scanning the bus",
            (e) => { if (e.event === "node") { found.set(e.node, e.mode); } }));
    if (result === undefined) {
        return;
    }
    if (!result.ok) {
        await reportFailure(result.error, "CAN bus");
        return;
    }
    nodesView.setScan(found);
    for (const name of NODE_NAMES) {
        boardsView.setMode(name, found.get(name) ?? "silent");
    }
    if (found.size === 0) {
        void vscode.window.showWarningMessage(
            "No node answered. Check that the car is powered, the adapter is on the right bus, and the bitrate " +
            `(${repoSetting(board?.root, "bitrate", 500000) / 1000} kbit/s).`);
    }
}

async function pickNode(placeHolder: string): Promise<string | undefined> {
    const mine = [...new Set(boards.map((b) => b.node))];
    const items = [...mine, ...NODE_NAMES.filter((n) => !mine.includes(n))]
        .map((n) => ({ label: n, description: NODE_TITLES[n] + (mine.includes(n) ? " · board in this folder" : "") }));
    return (await vscode.window.showQuickPick(items, { placeHolder }))?.label;
}

async function nodeCommand(cmd: "info" | "enter" | "reset", item?: NodeArg): Promise<void> {
    const node = item?.node ?? (await pickNode(`Node to ${cmd === "info" ? "query" : cmd === "enter" ? "put in its bootloader" : "start"}`));
    if (!node) {
        return;
    }
    const board = boards.find((b) => b.node === node) ?? currentBoard();
    const tool = await requireTool(board);
    const adapter = tool ? await requireAdapter(tool) : undefined;
    if (!adapter || !tool) {
        return;
    }
    if (cmd === "enter") {
        const pick = await vscode.window.showWarningMessage(
            `${node} will stop its application and wait in the bootloader until you flash it or start it again.`,
            { modal: true }, "Enter bootloader");
        if (pick !== "Enter bootloader") {
            return;
        }
    }
    let info: InfoEvent | undefined;
    let result: ResultEvent | undefined;
    const res = await vscode.window.withProgress(
        { location: { viewId: "arttuCan.nodes" } },
        () => runOnBus(tool, board?.root, adapter, [cmd, "--node", node],
            `${cmd} ${node}`, (e) => {
                if (e.event === "info") { info = e; }
                if (e.event === "result") { result = e; }
                if (e.event === "node") { setNodeMode(e.node, e.mode); }
            }));
    if (res === undefined) {
        return;
    }
    if (!res.ok) {
        await reportFailure(res.error, node);
        return;
    }
    if (info) {
        nodesView.setInfo(info);
        boardsView.setMode(info.node, info.mode);
        if (info.mode === "app") {
            void vscode.window.showInformationMessage(`${node} is running its application. Bootloader details show once it is in the bootloader.`);
        }
    }
    if (result) {
        setNodeMode(node, result.app_running ? "app" : "bootloader");
        void vscode.window.showInformationMessage(result.app_running ? `${node} is running its application.`
            : `${node} was reset but its application did not answer.`);
    }
}

// ── adapter ───────────────────────────────────────────────────────────────────

type AdapterPick = vscode.QuickPickItem & { adapter?: AdapterConfig; missing?: AdapterMissingEvent; manual?: boolean };

/** Command: always opens the picker, even with an adapter saved. */
async function selectAdapter(): Promise<AdapterConfig | undefined> {
    const tool = await requireTool(currentBoard());
    return tool ? pickAdapter(tool) : undefined;
}

const SEARCH_LABEL = "looking for adapters";

/**
 * Adapter picker that opens at once and fills in while the search runs:
 * CANables appear immediately, vendor drivers (PCAN, Kvaser, ...) within ~2 s.
 * Picking before the search ends stops it. The refresh button searches again
 * (after plugging something in).
 */
async function pickAdapter(tool: ToolLocation): Promise<AdapterConfig | undefined> {
    const qp = vscode.window.createQuickPick<AdapterPick>();
    const refresh: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("refresh"), tooltip: "Search again" };
    qp.matchOnDetail = true;
    qp.buttons = [refresh];
    qp.ignoreFocusOut = true;
    const current = currentAdapter();
    let found: AdapterEvent[] = [];
    let missing: AdapterMissingEvent[] = [];
    let search: Promise<RunResult | undefined> = Promise.resolve(undefined);

    const render = () => {
        const isCurrent = (a: AdapterEvent) =>
            current !== undefined && current.interface === a.interface
            && (current.channel === a.channel || (a.interface === "slcan" && current.channel === "auto"));
        qp.items = [
            ...found.map((a) => ({
                label: `$(plug) ${a.label}`,
                description: a.channel + (isCurrent(a) ? " · current" : ""),
                detail: a.interface,
                adapter: { interface: a.interface, channel: a.channel, args: a.args, label: a.label },
            })),
            ...(missing.length > 0 ? [{ label: "Not found", kind: vscode.QuickPickItemKind.Separator }] : []),
            ...missing.map((m) => ({ label: `$(warning) ${m.interface}`, description: "not available", detail: m.hint, missing: m })),
            { label: "", kind: vscode.QuickPickItemKind.Separator },
            { label: "$(edit) Enter adapter manually...", manual: true },
        ];
        qp.placeholder = qp.busy ? "Looking for CAN adapters..."
            : found.length > 0 ? "Select the CAN adapter plugged into this computer"
                : "No adapter found. Plug one in and press refresh, or enter it manually.";
    };
    const startSearch = () => {
        if (runner.busy) {
            return;
        }
        found = [];
        missing = [];
        qp.busy = true;
        render();
        search = runTool(tool, ["adapters"], SEARCH_LABEL, (e) => {
            if (e.event === "adapter") { found.push(e); render(); }
            if (e.event === "adapter_missing") { missing.push(e); render(); }
        });
        void search.then((res) => {
            qp.busy = false;
            render();
            if (res && !res.ok && res.error?.code !== "CANCELLED") {
                qp.hide();
                void reportFailure(res.error, "Adapter search");
            }
        });
    };

    qp.onDidTriggerButton((b) => { if (b === refresh) { startSearch(); } });
    startSearch();
    qp.show();
    const pick = await new Promise<AdapterPick | undefined>((resolve) => {
        qp.onDidAccept(() => resolve(qp.selectedItems[0]));
        qp.onDidHide(() => resolve(undefined));
    });
    qp.dispose();
    if (runner.busy === SEARCH_LABEL) {
        runner.cancel();
    }
    await search;

    if (!pick) {
        return undefined;
    }
    if (pick.missing) {
        void vscode.window.showInformationMessage(pick.missing.hint);
        return undefined;
    }
    let adapter = pick.manual ? await enterAdapterManually() : pick.adapter;
    if (adapter?.interface === "slcan" && found.filter((a) => a.interface === "slcan").length === 1) {
        adapter = { ...adapter, channel: "auto" }; // the only CANable: follow it if its port changes
    }
    if (adapter) {
        await saveAdapter(adapter);
    }
    return adapter;
}

async function enterAdapterManually(): Promise<AdapterConfig | undefined> {
    const iface = await vscode.window.showQuickPick(MANUAL_INTERFACES, { placeHolder: "python-can interface" });
    if (!iface) {
        return undefined;
    }
    const channel = await vscode.window.showInputBox({
        prompt: `Channel for ${iface}`,
        placeHolder: CHANNEL_EXAMPLES[iface] ?? "channel",
        validateInput: (v) => (v.trim() === "" ? "Enter a channel" : undefined),
    });
    return channel ? { interface: iface, channel: channel.trim() } : undefined;
}

// ── setup ─────────────────────────────────────────────────────────────────────

/**
 * Managed Python (default): delete the extension's venv and build it again.
 * Own Python (arttuCan.pythonPath): pip install the requirements into it, in a terminal.
 */
async function installDependencies(): Promise<void> {
    if (runner.busy) {
        void vscode.window.showWarningMessage(`Wait: already ${runner.busy}.`);
        return;
    }
    const root = currentBoard()?.root;
    if (!usesOwnPython(root)) {
        resetManagedPython();
        try {
            await locateTool(root, sharedTool); // rebuilds the venv, with its own progress notification
            void vscode.window.showInformationMessage("ART TU: Python environment for CAN flashing is ready.");
        } catch (err) {
            const pick = await vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err), "Show log");
            if (pick === "Show log") {
                output.show(true);
            }
        }
        return;
    }
    let tool: ToolLocation;
    try {
        tool = await locateTool(root, sharedTool);
    } catch (err) {
        void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        return;
    }
    const requirements = path.join(path.dirname(tool.script), "requirements.txt");
    const task = new vscode.Task(
        { type: "arttuCan", task: "pip install" }, vscode.TaskScope.Workspace, "Install CAN flash packages", "ART TU CAN",
        new vscode.ProcessExecution(tool.python, [...(tool.pythonArgs ?? []), "-m", "pip", "install", "-r", requirements]), []);
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always };
    await vscode.tasks.executeTask(task);
}
