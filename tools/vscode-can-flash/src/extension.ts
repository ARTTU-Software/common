/**
 * ART TU CAN Flash: build and flash STM32 boards over CAN from VS Code.
 *
 * All CAN work is done by the repo's own common/ota/tools/ota_flash.py
 * (python-can), driven through its --json event stream. This file is UI:
 * commands, status bar, progress, and turning failures into next steps.
 */

import * as path from "path";
import * as vscode from "vscode";
import { BuildError, FlashTarget, buildTarget, isStale, readTargets, resolveImage, targetLabel } from "./build";
import { SetupError, activeFolder, initPythonEnv, locateTool, resetManagedPython, usesOwnPython } from "./env";
import { ACTION_LABELS, FixAction, explainError } from "./messages";
import { NodesView } from "./nodes";
import {
    AdapterConfig, AdapterEvent, AdapterMissingEvent, ErrorEvent, ImageEvent, InfoEvent, NODE_NAMES, NodeMode,
    NodeName, ResultEvent, WarningEvent, adapterArgs, formatBytes,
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

interface NodeArg { node: string }
interface FlashOptions { build: boolean; catch?: boolean }

let output: vscode.OutputChannel;
let runner: ToolRunner;
let nodesView: NodesView;
let state: vscode.Memento;
const status: { adapter?: vscode.StatusBarItem; target?: vscode.StatusBarItem; flash?: vscode.StatusBarItem } = {};
let warnedUntagged = false;

export function activate(context: vscode.ExtensionContext): void {
    output = vscode.window.createOutputChannel("ART TU CAN");
    runner = new ToolRunner((line) => output.appendLine(line));
    initPythonEnv(context, (line) => output.appendLine(line));
    nodesView = new NodesView();
    state = context.workspaceState;

    status.flash = vscode.window.createStatusBarItem("arttuCan.flash", vscode.StatusBarAlignment.Left, 50);
    status.target = vscode.window.createStatusBarItem("arttuCan.target", vscode.StatusBarAlignment.Left, 51);
    status.adapter = vscode.window.createStatusBarItem("arttuCan.adapter", vscode.StatusBarAlignment.Left, 52);
    status.adapter.name = "ART TU CAN adapter";
    status.target.name = "ART TU flash target";
    status.flash.name = "ART TU flash over CAN";

    const command = (id: string, fn: (...args: never[]) => unknown) =>
        context.subscriptions.push(vscode.commands.registerCommand(id, fn));

    command("arttuCan.buildAndFlash", () => flashSelected({ build: true }));
    command("arttuCan.flash", () => flashSelected({ build: false }));
    command("arttuCan.flashCatch", () => flashSelected({ build: false, catch: true }));
    command("arttuCan.flashAll", flashAll);
    command("arttuCan.flashNode", (item: NodeArg) => flashNode(item));
    command("arttuCan.selectAdapter", selectAdapter);
    command("arttuCan.selectTarget", selectTarget);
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

    context.subscriptions.push(
        output,
        status.adapter, status.target, status.flash,
        vscode.window.createTreeView("arttuCan.nodes", { treeDataProvider: nodesView, showCollapseAll: false }),
        vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("arttuCan")) { refreshStatus(); } }),
        vscode.window.onDidChangeActiveTextEditor(() => refreshStatus()),
    );
    void vscode.commands.executeCommand("setContext", "arttuCan.active", true);
    refreshStatus();
}

export function deactivate(): void {
    runner?.cancel();
}

// ── state ─────────────────────────────────────────────────────────────────────

function config(folder?: vscode.WorkspaceFolder): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration("arttuCan", folder?.uri);
}

function currentAdapter(): AdapterConfig | undefined {
    const a = config().get<AdapterConfig | null>("adapter", null);
    return a !== null && a !== undefined && a.interface && a.channel ? a : undefined;
}

function adapterLabel(a: AdapterConfig): string {
    return a.label ? `${a.label} (${a.channel})` : `${a.interface} ${a.channel}`;
}

function selectedTarget(folder: vscode.WorkspaceFolder): FlashTarget | undefined {
    const targets = readTargets(folder);
    if (targets.length === 0) {
        return undefined;
    }
    const index = state.get<number>(`arttuCan.target:${folder.uri.toString()}`, 0);
    return targets[Math.min(Math.max(index, 0), targets.length - 1)];
}

function refreshStatus(progressText?: string): void {
    const folder = activeFolder();
    const adapter = currentAdapter();
    if (!status.adapter || !status.target || !status.flash) {
        return;
    }
    status.adapter.text = adapter ? `$(plug) ${adapterLabel(adapter)}` : "$(plug) No CAN adapter";
    status.adapter.tooltip = "CAN adapter on this computer. Click to change.";
    status.adapter.command = "arttuCan.selectAdapter";
    status.adapter.show();

    const target = folder ? selectedTarget(folder) : undefined;
    status.target.text = `$(circuit-board) ${target ? targetLabel(target) : "No target"}`;
    status.target.tooltip = "Node this repo flashes. Click to change.";
    status.target.command = "arttuCan.selectTarget";
    status.target.show();

    const busy = runner?.busy;
    if (busy) {
        status.flash.text = `$(sync~spin) ${progressText ?? busy}`;
        status.flash.tooltip = "Click to cancel";
        status.flash.command = "arttuCan.cancel";
    } else {
        status.flash.text = "$(zap) Flash";
        status.flash.tooltip = "Build and flash over CAN";
        status.flash.command = "arttuCan.buildAndFlash";
    }
    status.flash.show();
    if (folder) {
        nodesView.setTargets(readTargets(folder).map((t) => t.node));
    }
}

// ── shared steps ──────────────────────────────────────────────────────────────

function requireFolder(): vscode.WorkspaceFolder | undefined {
    const folder = activeFolder();
    if (folder === undefined) {
        void vscode.window.showErrorMessage("Open a board repository folder first.");
    }
    return folder;
}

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

function busArgs(folder: vscode.WorkspaceFolder, adapter: AdapterConfig): string[] {
    return adapterArgs(adapter, config(folder).get<number>("bitrate", 500000));
}

const ADAPTER_ERRORS = new Set(["ADAPTER", "NO_ADAPTER"]);

/**
 * Runs a command that opens the adapter. If the saved adapter cannot be opened
 * (unplugged, other port) and exactly one CANable is plugged in, switches to it
 * and runs once more, so a replugged adapter never needs the picker.
 */
async function runOnBus(
    tool: ToolLocation, folder: vscode.WorkspaceFolder, adapter: AdapterConfig, command: string[], label: string,
    onEvent?: Parameters<ToolRunner["run"]>[3],
): Promise<RunResult | undefined> {
    const res = await runTool(tool, [...busArgs(folder, adapter), ...command], label, onEvent);
    if (res === undefined || res.ok || !res.error || !ADAPTER_ERRORS.has(res.error.code)) {
        return res;
    }
    const alt = await detectSingleCanable(tool);
    if (!alt || (alt.interface === adapter.interface && alt.channel === adapter.channel)) {
        return res;
    }
    await saveAdapter(alt);
    void vscode.window.showInformationMessage(`${adapterLabel(adapter)} is not available, switched to ${alt.label}.`);
    return runTool(tool, [...busArgs(folder, alt), ...command], label, onEvent);
}

/** The repo's ota_flash.py, checked once to speak our JSON API. */
async function requireTool(folder: vscode.WorkspaceFolder): Promise<ToolLocation | undefined> {
    try {
        const tool = await locateTool(folder);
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
            await selectTarget();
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
    const folder = requireFolder();
    if (!folder) {
        return;
    }
    const target = selectedTarget(folder) ?? (await askForTarget(folder));
    if (target) {
        await flashTarget(folder, target, opts);
    }
}

async function flashNode(item: NodeArg): Promise<void> {
    const folder = requireFolder();
    const target = folder ? readTargets(folder).find((t) => t.node === item.node) : undefined;
    if (folder && target) {
        await flashTarget(folder, target, { build: true });
    }
}

async function flashAll(): Promise<void> {
    const folder = requireFolder();
    if (!folder) {
        return;
    }
    const targets = readTargets(folder);
    if (targets.length === 0) {
        await askForTarget(folder);
        return;
    }
    for (const target of targets) {
        if (!(await flashTarget(folder, target, { build: true }))) {
            void vscode.window.showWarningMessage(`Stopped at ${targetLabel(target)}; the remaining targets were not flashed.`);
            return;
        }
    }
}

/** Build (optionally) and flash one target. Returns true when the node runs the new image. */
async function flashTarget(folder: vscode.WorkspaceFolder, target: FlashTarget, opts: FlashOptions): Promise<boolean> {
    if (runner.busy) {
        void vscode.window.showWarningMessage(`Wait: already ${runner.busy}.`);
        return false;
    }
    const tool = await requireTool(folder);
    const adapter = tool ? await requireAdapter(tool) : undefined;
    if (!adapter || !tool || !(await confirmDebugSession(target.node))) {
        return false;
    }

    try {
        if (opts.build && config(folder).get<boolean>("buildBeforeFlash", true)) {
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Window, title: `Building ${targetLabel(target)}` },
                () => buildTarget(folder, target));
        }
    } catch (err) {
        if (err instanceof BuildError) {
            void vscode.window.showErrorMessage(err.message);
            return false;
        }
        throw err;
    }

    let image;
    try {
        image = await resolveImage(folder, target);
    } catch (err) {
        if (err instanceof BuildError) {
            void vscode.window.showErrorMessage(err.message);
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

    const args = [
        "flash", "--node", target.node, "--bin", image.bin,
        ...(opts.catch ? ["--catch"] : []),
        ...(config(folder).get<boolean>("requireImageTag", false) ? ["--require-tag"] : []),
    ];
    const warnings: WarningEvent[] = [];
    let imageEvent: ImageEvent | undefined;
    let resultEvent: ResultEvent | undefined;
    let inBootloader = false;
    const started = Date.now();

    const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `${target.node}`, cancellable: true },
        async (progress, token) => {
            token.onCancellationRequested(() => runner.cancel());
            let reported = 0;
            return runOnBus(tool, folder, adapter, args, `flashing ${target.node}`, (e) => {
                switch (e.event) {
                    case "image":
                        imageEvent = e;
                        break;
                    case "phase":
                        inBootloader = inBootloader || e.phase === "flash";
                        progress.report({ message: e.phase === "catch" ? `${e.message} (waiting up to 30 s)` : e.message });
                        if (e.phase === "catch") {
                            void vscode.window.showInformationMessage(`Power-cycle or reset ${target.node} now.`);
                        }
                        break;
                    case "progress": {
                        const pct = (100 * e.written) / e.size;
                        progress.report({
                            increment: pct - reported,
                            message: `${formatBytes(e.written)} / ${formatBytes(e.size)} · ${(e.rate / 1024).toFixed(1)} KB/s`,
                        });
                        reported = pct;
                        refreshStatus(`${target.node} ${Math.floor(pct)}%`);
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
            nodesView.setMode(target.node, "bootloader"); // a failed or cancelled write leaves it there
        }
        await reportFailure(result.error, target.node, () => flashTarget(folder, target, { build: false, catch: true }));
        return false;
    }

    const running = resultEvent?.app_running ?? false;
    nodesView.setMode(target.node, running ? "app" : "bootloader");
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const size = imageEvent ? formatBytes(imageEvent.size) : "image";
    void vscode.window.showInformationMessage(running
        ? `${target.node} flashed (${size}, ${secs} s) and running.`
        : `${target.node} flashed (${size}), but the app did not answer yet.`);

    const untagged = warnings.find((w) => w.code === "UNTAGGED_IMAGE");
    if (untagged && !warnedUntagged) {
        warnedUntagged = true;
        void vscode.window.showWarningMessage(
            `The ${target.node} image has no board tag, so a wrong-board image would not be caught. ` +
            "Add OTA_IMAGE_TAG_DEFINE() to the app (common/ota/README.md).");
    }
    return true;
}

// ── nodes ─────────────────────────────────────────────────────────────────────

async function scan(): Promise<void> {
    const folder = requireFolder();
    const tool = folder ? await requireTool(folder) : undefined;
    const adapter = tool ? await requireAdapter(tool) : undefined;
    if (!folder || !adapter || !tool) {
        return;
    }
    const found = new Map<string, NodeMode>();
    const result = await vscode.window.withProgress(
        { location: { viewId: "arttuCan.nodes" }, title: "Scanning" },
        () => runOnBus(tool, folder, adapter, ["scan"], "scanning the bus",
            (e) => { if (e.event === "node") { found.set(e.node, e.mode); } }));
    if (result === undefined) {
        return;
    }
    if (!result.ok) {
        await reportFailure(result.error, "CAN bus");
        return;
    }
    nodesView.setScan(found);
    if (found.size === 0) {
        void vscode.window.showWarningMessage(
            "No node answered. Check that the car is powered, the adapter is on the right bus, and the bitrate " +
            `(${config(folder).get<number>("bitrate", 500000) / 1000} kbit/s).`);
    }
}

async function pickNode(placeHolder: string): Promise<string | undefined> {
    const folder = activeFolder();
    const targets = folder ? readTargets(folder).map((t) => t.node) : [];
    const items = [...targets, ...NODE_NAMES.filter((n) => !targets.includes(n))]
        .map((n) => ({ label: n, description: targets.includes(n) ? "this repo" : undefined }));
    return (await vscode.window.showQuickPick(items, { placeHolder }))?.label;
}

async function nodeCommand(cmd: "info" | "enter" | "reset", item?: NodeArg): Promise<void> {
    const folder = requireFolder();
    const node = item?.node ?? (await pickNode(`Node to ${cmd === "info" ? "query" : cmd === "enter" ? "put in its bootloader" : "start"}`));
    const tool = folder && node ? await requireTool(folder) : undefined;
    const adapter = tool ? await requireAdapter(tool) : undefined;
    if (!folder || !node || !adapter || !tool) {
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
        () => runOnBus(tool, folder, adapter, [cmd, "--node", node],
            `${cmd} ${node}`, (e) => {
                if (e.event === "info") { info = e; }
                if (e.event === "result") { result = e; }
                if (e.event === "node") { nodesView.setMode(e.node, e.mode); }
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
        if (info.mode === "app") {
            void vscode.window.showInformationMessage(`${node} is running its application. Bootloader details show once it is in the bootloader.`);
        }
    }
    if (result) {
        nodesView.setMode(node, result.app_running ? "app" : "bootloader");
        void vscode.window.showInformationMessage(result.app_running ? `${node} is running its application.`
            : `${node} was reset but its application did not answer.`);
    }
}

// ── selection ─────────────────────────────────────────────────────────────────

type AdapterPick = vscode.QuickPickItem & { adapter?: AdapterConfig; missing?: AdapterMissingEvent; manual?: boolean };

/** Command: always opens the picker, even with an adapter saved. */
async function selectAdapter(): Promise<AdapterConfig | undefined> {
    const folder = requireFolder();
    const tool = folder ? await requireTool(folder) : undefined;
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

async function askForTarget(folder: vscode.WorkspaceFolder): Promise<FlashTarget | undefined> {
    const node = await vscode.window.showQuickPick([...NODE_NAMES], {
        placeHolder: `Which node does ${folder.name} build firmware for?`,
    });
    if (!node) {
        return undefined;
    }
    const target: FlashTarget = { node: node as NodeName };
    await config(folder).update("targets", [target], vscode.ConfigurationTarget.WorkspaceFolder);
    void vscode.window.showInformationMessage(
        `Saved ${node} as this repo's target in .vscode/settings.json. Commit it so the team gets it. ` +
        "Boards with two sides (Gateway, GI) list one target per CMake preset there.");
    refreshStatus();
    return target;
}

async function selectTarget(): Promise<void> {
    const folder = requireFolder();
    if (!folder) {
        return;
    }
    const targets = readTargets(folder);
    if (targets.length === 0) {
        await askForTarget(folder);
        return;
    }
    const items = [
        ...targets.map((t, index) => ({ label: targetLabel(t), index })),
        { label: "$(gear) Edit targets in settings", index: -1 },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: "Target for Build and flash" });
    if (!pick) {
        return;
    }
    if (pick.index < 0) {
        void vscode.commands.executeCommand("workbench.action.openWorkspaceSettingsFile");
        return;
    }
    await state.update(`arttuCan.target:${folder.uri.toString()}`, pick.index);
    refreshStatus();
}

// ── setup ─────────────────────────────────────────────────────────────────────

/**
 * Managed Python (default): delete the extension's venv and build it again.
 * Own Python (arttuCan.pythonPath): pip install the requirements into it, in a terminal.
 */
async function installDependencies(): Promise<void> {
    const folder = requireFolder();
    if (!folder) {
        return;
    }
    if (runner.busy) {
        void vscode.window.showWarningMessage(`Wait: already ${runner.busy}.`);
        return;
    }
    if (!usesOwnPython(folder)) {
        resetManagedPython();
        try {
            await locateTool(folder); // rebuilds the venv, with its own progress notification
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
        tool = await locateTool(folder);
    } catch (err) {
        void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
        return;
    }
    const requirements = path.join(path.dirname(tool.script), "requirements.txt");
    const task = new vscode.Task(
        { type: "arttuCan", task: "pip install" }, folder, "Install CAN flash packages", "ART TU CAN",
        new vscode.ProcessExecution(tool.python, [...(tool.pythonArgs ?? []), "-m", "pip", "install", "-r", requirements]), []);
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always };
    await vscode.tasks.executeTask(task);
}
