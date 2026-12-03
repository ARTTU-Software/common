/**
 * The --json event stream of ota_flash.py (see common/ota/README.md).
 * No vscode imports here, so it runs under plain `node --test`.
 */

/** Must equal JSON_API in ota_flash.py. */
export const SUPPORTED_JSON_API = 1;

export const NODE_NAMES = ["ECU", "GF", "GR", "GIL", "GIR", "DASH", "TELEM", "LVSOC", "PDM", "TEMP"] as const;
export type NodeName = (typeof NODE_NAMES)[number];

/** What each node is, for pickers. */
export const NODE_TITLES: Record<NodeName, string> = {
    ECU: "ECU", GF: "Gateway F", GR: "Gateway R", GIL: "GI L", GIR: "GI R", DASH: "Dashboard",
    TELEM: "Telemetry", LVSOC: "LV SoC", PDM: "PDM", TEMP: "Temp sensor",
};

export type NodeMode = "app" | "bootloader";

export interface VersionEvent { event: "version"; protocol: number; json_api: number; nodes: Record<string, number> }
export interface LogEvent { event: "log"; message: string }
export interface WarningEvent { event: "warning"; code: string; message: string }
export interface PhaseEvent { event: "phase"; phase: "enter" | "catch" | "flash" | "reset"; message: string }
export interface ProgressEvent { event: "progress"; written: number; size: number; rate: number }
export interface ImageEvent {
    event: "image"; path: string; size: number; crc: number;
    tagged: boolean; board: string | null; image_node: string | null;
}
export interface NodeEvent { event: "node"; node: string; id: number; mode: NodeMode }
export interface InfoEvent {
    event: "info"; node: string; mode: NodeMode;
    bootloader_version?: string; app_start?: number; app_max_size?: number;
    app_size?: number; app_crc?: number; vector_ok?: boolean; committed?: boolean; interrupted?: boolean;
}
export interface ResultEvent { event: "result"; app_running: boolean }
export interface AdapterEvent {
    event: "adapter"; interface: string; channel: string; label: string; args: Record<string, string | number | boolean | null>;
}
export interface AdapterMissingEvent { event: "adapter_missing"; interface: string; hint: string }
export interface ErrorEvent { event: "error"; code: string; message: string; [detail: string]: unknown }
export interface DoneEvent { event: "done"; ok: boolean; exit_code: number }

export type ToolEvent =
    | VersionEvent | LogEvent | WarningEvent | PhaseEvent | ProgressEvent | ImageEvent | NodeEvent
    | InfoEvent | ResultEvent | AdapterEvent | AdapterMissingEvent | ErrorEvent | DoneEvent;

/**
 * Splits a byte stream into lines and parses each as a ToolEvent.
 * Lines that are not JSON objects with an "event" field go to onText
 * (Python tracebacks, prints from an older tool).
 */
export class EventLineParser {
    private buffer = "";

    constructor(
        private readonly onEvent: (e: ToolEvent) => void,
        private readonly onText: (line: string) => void,
    ) {}

    push(chunk: string): void {
        this.buffer += chunk;
        let nl: number;
        while ((nl = this.buffer.indexOf("\n")) >= 0) {
            this.line(this.buffer.slice(0, nl).replace(/\r$/, ""));
            this.buffer = this.buffer.slice(nl + 1);
        }
    }

    end(): void {
        if (this.buffer.length > 0) {
            this.line(this.buffer);
            this.buffer = "";
        }
    }

    private line(text: string): void {
        if (text.trim() === "") {
            return;
        }
        try {
            const value: unknown = JSON.parse(text);
            if (value !== null && typeof value === "object" && typeof (value as { event?: unknown }).event === "string") {
                this.onEvent(value as ToolEvent);
                return;
            }
        } catch {
            /* not JSON: fall through */
        }
        this.onText(text);
    }
}

/** python-can command-line arguments for an adapter selection. */
export interface AdapterConfig {
    interface: string;
    channel: string;
    args?: Record<string, string | number | boolean | null>;
    label?: string;
}

export function adapterArgs(adapter: AdapterConfig, bitrate: number): string[] {
    const out = ["-i", adapter.interface, "-c", adapter.channel, "-b", String(bitrate)];
    for (const [key, value] of Object.entries(adapter.args ?? {})) {
        if (value !== null && value !== undefined && value !== "") {
            out.push("-a", `${key}=${value}`);
        }
    }
    return out;
}

export function formatBytes(n: number): string {
    return n >= 1024 ? `${(n / 1024).toFixed(n >= 10240 ? 0 : 1)} KB` : `${n} B`;
}
