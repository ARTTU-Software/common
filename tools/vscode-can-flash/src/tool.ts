/**
 * Runs ota_flash.py --json as a child process, one at a time.
 *
 * One process at a time on purpose: an slcan/PCAN adapter can only be opened
 * once, so a scan while flashing would fail or, worse, steal frames.
 * Cancel writes "cancel" to the tool's stdin (works on Windows, where a child
 * gets no SIGTERM); the tool sends ABORT to the node and exits. If it is
 * still running after a grace period it is killed.
 * Pure Node (no vscode imports).
 */

import { ChildProcess, spawn } from "child_process";
import * as path from "path";
import { DoneEvent, ErrorEvent, EventLineParser, SUPPORTED_JSON_API, ToolEvent, VersionEvent } from "./protocol";

export interface ToolLocation {
    python: string;
    /** Extra interpreter arguments placed before the script (e.g. ["-3"] for the Windows py launcher). */
    pythonArgs?: string[];
    script: string;
}

export interface RunResult {
    ok: boolean;
    exitCode: number | null;
    cancelled: boolean;
    error?: ErrorEvent;
    events: ToolEvent[];
}

export class BusyError extends Error {
    constructor(readonly current: string) {
        super(`Busy: ${current}`);
    }
}

export class ToolIncompatibleError extends Error {}

const CANCEL_GRACE_MS = 4000;

export class ToolRunner {
    private current?: { label: string; proc: ChildProcess; cancelled: boolean };
    private readonly compatible = new Map<string, VersionEvent>();

    constructor(private readonly log: (line: string) => void) {}

    get busy(): string | undefined {
        return this.current?.label;
    }

    /**
     * Runs one command. args are the tool arguments after --json
     * (adapter options first, then the subcommand).
     */
    run(tool: ToolLocation, args: string[], label: string, onEvent: (e: ToolEvent) => void = () => undefined): Promise<RunResult> {
        if (this.current !== undefined) {
            return Promise.reject(new BusyError(this.current.label));
        }
        const argv = [...(tool.pythonArgs ?? []), "-u", tool.script, "--json", ...args];
        this.log(`$ ${tool.python} ${argv.join(" ")}`);
        const proc = spawn(tool.python, argv, {
            cwd: path.dirname(tool.script),
            env: { ...process.env, PYTHONIOENCODING: "utf-8" },
            windowsHide: true,
        });
        const state = { label, proc, cancelled: false };
        this.current = state;

        const events: ToolEvent[] = [];
        let error: ErrorEvent | undefined;
        const parser = new EventLineParser(
            (e) => {
                events.push(e);
                if (e.event === "error") {
                    error = e;
                }
                this.logEvent(e);
                onEvent(e);
            },
            (line) => this.log(line),
        );
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => parser.push(chunk));
        proc.stderr.setEncoding("utf8");
        proc.stderr.on("data", (chunk: string) => chunk.split(/\r?\n/).filter((l) => l.length > 0).forEach((l) => this.log(l)));
        proc.stdin.on("error", () => undefined); // tool exited before reading "cancel"

        return new Promise<RunResult>((resolve) => {
            const finish = (exitCode: number | null, spawnError?: Error) => {
                parser.end();
                if (this.current === state) {
                    this.current = undefined;
                }
                if (spawnError !== undefined && error === undefined) {
                    error = { event: "error", code: "SPAWN", message: `cannot start ${tool.python}: ${spawnError.message}` };
                    this.log(error.message);
                }
                const done = events.find((e): e is DoneEvent => e.event === "done");
                resolve({
                    ok: done?.ok ?? exitCode === 0,
                    exitCode,
                    cancelled: state.cancelled || error?.code === "CANCELLED",
                    error,
                    events,
                });
            };
            proc.on("error", (err) => finish(null, err));
            proc.on("close", (code) => finish(code));
        });
    }

    /** Ask the running command to stop. Resolves when the request was delivered (not when it exited). */
    cancel(): boolean {
        const cur = this.current;
        if (cur === undefined) {
            return false;
        }
        cur.cancelled = true;
        this.log("Cancelling...");
        cur.proc.stdin?.write("cancel\n");
        const timer = setTimeout(() => {
            if (this.current === cur) {
                this.log("Tool did not stop in time, killing it.");
                cur.proc.kill();
            }
        }, CANCEL_GRACE_MS);
        cur.proc.once("close", () => clearTimeout(timer));
        return true;
    }

    /**
     * Checks once per script that it speaks our JSON API. A tool from an older
     * common submodule has no --json and fails argparse with exit code 2.
     */
    async ensureCompatible(tool: ToolLocation): Promise<VersionEvent> {
        const key = `${tool.python}\u0000${tool.script}`;
        const cached = this.compatible.get(key);
        if (cached !== undefined) {
            return cached;
        }
        const result = await this.run(tool, ["version"], "checking ota_flash.py");
        const version = result.events.find((e): e is VersionEvent => e.event === "version");
        if (version === undefined) {
            if (result.error?.code === "SPAWN") {
                throw new ToolIncompatibleError(result.error.message);
            }
            throw new ToolIncompatibleError(
                `${tool.script} does not support --json. This repo's common submodule is older than the extension: update it.`);
        }
        if (version.json_api !== SUPPORTED_JSON_API) {
            throw new ToolIncompatibleError(
                `${tool.script} speaks JSON API ${version.json_api}, this extension ${SUPPORTED_JSON_API}. ` +
                (version.json_api > SUPPORTED_JSON_API ? "Update the extension." : "Update the common submodule."));
        }
        this.compatible.set(key, version);
        return version;
    }

    private logEvent(e: ToolEvent): void {
        switch (e.event) {
            case "progress":
                return; // too chatty for the log; shown in the progress notification
            case "log":
                this.log(e.message);
                return;
            case "done":
                this.log(`(exit ${e.exit_code})`);
                return;
            default: {
                const { event, ...rest } = e as unknown as Record<string, unknown>;
                this.log(`[${String(event)}] ${JSON.stringify(rest)}`);
            }
        }
    }
}
