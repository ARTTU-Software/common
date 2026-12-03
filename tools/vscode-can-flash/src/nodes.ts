/**
 * "CAN bus" side panel: what answered the last scan, the nodes of the boards here first.
 */

import * as vscode from "vscode";
import { InfoEvent, NODE_NAMES, NodeMode, formatBytes } from "./protocol";

interface NodeState {
    mode?: NodeMode | "silent";
    info?: InfoEvent;
}

type Item = { kind: "node"; node: string } | { kind: "detail"; label: string; value: string };

export class NodesView implements vscode.TreeDataProvider<Item> {
    private readonly states = new Map<string, NodeState>();
    private targets: string[] = [];
    private scanned = false;
    private readonly changed = new vscode.EventEmitter<Item | undefined>();
    readonly onDidChangeTreeData = this.changed.event;

    setTargets(nodes: string[]): void {
        this.targets = nodes;
        this.changed.fire(undefined);
    }

    /** Replace everything with a scan result. Targets that did not answer show as silent. */
    setScan(found: Map<string, NodeMode>): void {
        this.scanned = true;
        for (const name of NODE_NAMES) {
            const state = this.states.get(name) ?? {};
            state.mode = found.get(name) ?? "silent";
            if (state.mode !== "bootloader") {
                state.info = undefined;
            }
            this.states.set(name, state);
        }
        this.changed.fire(undefined);
    }

    setMode(node: string, mode: NodeMode | "silent"): void {
        const state = this.states.get(node) ?? {};
        state.mode = mode;
        if (mode !== "bootloader") {
            state.info = undefined;
        }
        this.states.set(node, state);
        this.changed.fire(undefined);
    }

    setInfo(info: InfoEvent): void {
        this.states.set(info.node, { mode: info.mode, info: info.mode === "bootloader" ? info : undefined });
        this.changed.fire(undefined);
    }

    getTreeItem(item: Item): vscode.TreeItem {
        if (item.kind === "detail") {
            const t = new vscode.TreeItem(item.label);
            t.description = item.value;
            return t;
        }
        const state = this.states.get(item.node) ?? {};
        const isTarget = this.targets.includes(item.node);
        const t = new vscode.TreeItem(item.node,
            state.info ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
        const mode = state.mode === undefined ? "not scanned" : state.mode === "silent" ? "no answer" : state.mode;
        t.description = isTarget ? `${mode} · board here` : mode;
        t.contextValue = isTarget ? "node.target" : "node.other";
        t.iconPath = new vscode.ThemeIcon(
            state.mode === "app" ? "pass" : state.mode === "bootloader" ? "debug-pause" : "circle-slash",
            new vscode.ThemeColor(state.mode === "app" ? "testing.iconPassed"
                : state.mode === "bootloader" ? "testing.iconQueued" : "disabledForeground"));
        t.tooltip = state.mode === "bootloader"
            ? `${item.node} is in its bootloader: flash it, or Start application.`
            : state.mode === "app" ? `${item.node} is running its application.`
                : `${item.node} did not answer OTA PING.`;
        return t;
    }

    getChildren(item?: Item): Item[] {
        if (item === undefined) {
            if (!this.scanned && this.targets.length === 0) {
                return []; // welcome view with "Select adapter" / "Scan"
            }
            const others = NODE_NAMES.filter((n) => !this.targets.includes(n)
                && (this.states.get(n)?.mode === "app" || this.states.get(n)?.mode === "bootloader"));
            return [...this.targets, ...others].map((node) => ({ kind: "node", node }));
        }
        if (item.kind !== "node") {
            return [];
        }
        const info = this.states.get(item.node)?.info;
        if (info === undefined) {
            return [];
        }
        const hex = (n?: number) => (n === undefined ? "?" : `0x${n.toString(16).toUpperCase().padStart(8, "0")}`);
        const flags = [info.vector_ok ? "vector ok" : "no valid app", info.committed ? "committed" : "not committed",
            info.interrupted ? "update interrupted" : ""].filter((s) => s !== "").join(", ");
        return [
            { kind: "detail", label: "bootloader", value: `v${info.bootloader_version ?? "?"}` },
            { kind: "detail", label: "app area", value: `${hex(info.app_start)}, ${formatBytes(info.app_max_size ?? 0)}` },
            { kind: "detail", label: "committed", value: `${formatBytes(info.app_size ?? 0)}, CRC ${hex(info.app_crc)}` },
            { kind: "detail", label: "state", value: flags },
        ];
    }
}
