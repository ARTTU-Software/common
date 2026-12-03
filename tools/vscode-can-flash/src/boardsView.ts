/**
 * "Boards" side panel: every board repo in the opened folder, whether it can be
 * flashed yet, and what the bus said about its node.
 */

import * as path from "path";
import * as vscode from "vscode";
import { Board, BoardStatus, checkBoard } from "./boards";
import { NodeMode } from "./protocol";

export interface BoardItem { kind: "board"; board: Board }

export class BoardsView implements vscode.TreeDataProvider<BoardItem> {
    private boards: Board[] = [];
    private currentId: string | undefined;
    private readonly modes = new Map<string, NodeMode | "silent">();
    private readonly changed = new vscode.EventEmitter<BoardItem | undefined>();
    readonly onDidChangeTreeData = this.changed.event;

    setBoards(boards: Board[], currentId: string | undefined): void {
        this.boards = boards;
        this.currentId = currentId;
        this.changed.fire(undefined);
    }

    setMode(node: string, mode: NodeMode | "silent"): void {
        this.modes.set(node, mode);
        this.changed.fire(undefined);
    }

    /** Re-check files on disk (after a build or flash). */
    refresh(): void {
        this.changed.fire(undefined);
    }

    getTreeItem(item: BoardItem): vscode.TreeItem {
        const b = item.board;
        const status: BoardStatus = checkBoard(b);
        const mode = this.modes.get(b.node);
        const busText = mode === "app" ? "running" : mode === "bootloader" ? "in bootloader" : mode === "silent" ? "no answer" : undefined;
        const current = b.id === this.currentId;
        const t = new vscode.TreeItem(b.name, vscode.TreeItemCollapsibleState.None);
        t.description = [b.node, status.short, busText, current ? "selected" : undefined].filter((s) => s !== undefined).join(" · ");
        const ok = status.readiness === "ready" || status.readiness === "notBuilt" || status.readiness === "noBin";
        t.iconPath = current
            ? new vscode.ThemeIcon("target", new vscode.ThemeColor(ok ? "charts.green" : "charts.yellow"))
            : new vscode.ThemeIcon(ok ? "circuit-board" : "warning", ok ? undefined : new vscode.ThemeColor("charts.yellow"));
        t.contextValue = "board";
        t.command = { command: "arttuCan.selectBoardItem", title: "Select board", arguments: [item] };
        const md = new vscode.MarkdownString(undefined, true);
        md.appendMarkdown(`**${b.name}**, node ${b.node}${b.preset ? `, preset ${b.preset}` : status.preset ? `, preset ${status.preset}` : ""}\n\n`);
        md.appendMarkdown(`${status.detail}\n\n`);
        md.appendMarkdown(`Folder: \`${b.root}\`\n\n`);
        md.appendMarkdown(b.source === "list" ? "From the arttuCan.boards setting."
            : b.source === "repo" ? `From arttuCan.targets in ${path.basename(b.root)}/.vscode/settings.json.`
                : "Node guessed from the folder name. Save the board list to change it.");
        t.tooltip = md;
        return t;
    }

    getChildren(item?: BoardItem): BoardItem[] {
        return item === undefined ? this.boards.map((board) => ({ kind: "board", board })) : [];
    }
}
