/**
 * Turns ota_flash.py error codes into messages people can act on.
 * Pure (no vscode imports) so it can be unit tested.
 */

import { ErrorEvent } from "./protocol";

export type FixAction =
    | "retryCatch"        // node did not answer: power-cycle and catch the bootloader
    | "selectAdapter"
    | "installDependencies"
    | "selectTarget"
    | "showLog"
    | "updateCommon";

export interface Explained {
    message: string;
    actions: FixAction[];
}

export function explainError(err: ErrorEvent, node: string): Explained {
    const detail = err.message;
    switch (err.code) {
        case "NO_RESPONSE":
            return {
                message: `${node} did not answer on the CAN bus. Check the adapter, bitrate and that the board is powered. ` +
                    `If its app has no OTA hook yet, power-cycle it to catch the bootloader.`,
                actions: ["retryCatch", "selectAdapter", "showLog"],
            };
        case "TIMEOUT":
            return { message: `${node} stopped answering: ${detail}. Flash again; the bootloader keeps the node safe.`, actions: ["showLog"] };
        case "ERR_NOT_SAFE":
            return {
                message: `${node} refused to reboot: its firmware says it is not safe right now (tractive system on?). ` +
                    `Make the car safe and try again.`,
                actions: [],
            };
        case "WRONG_NODE":
            return {
                message: `This image is built for ${String(err.image_node ?? "another node")} (${String(err.image_board ?? "")}), ` +
                    `not ${node}. Nothing was sent. Check the selected target and build preset.`,
                actions: ["selectTarget"],
            };
        case "UNTAGGED_IMAGE":
            return {
                message: `The image has no board tag, and this repo requires one. Add OTA_IMAGE_TAG_DEFINE() to the app (see common/ota/README.md).`,
                actions: [],
            };
        case "PROTOCOL_MISMATCH":
            return { message: `${detail}.`, actions: ["updateCommon"] };
        case "BAD_IMAGE":
            return { message: `The image cannot go to ${node}: ${detail}.`, actions: ["showLog"] };
        case "NO_IMAGE":
            return { message: `No image to flash: ${detail}.`, actions: [] };
        case "ERR_SIZE":
            return { message: `The image does not fit ${node}'s app area: ${detail}.`, actions: [] };
        case "ERR_CRC":
        case "ERR_VERIFY":
        case "ERR_WRITE":
        case "ERR_ERASE":
            return {
                message: `${node} reported ${err.code} while writing. The node stays in its bootloader; flash again. ` +
                    `If it repeats, check the bus wiring and termination.`,
                actions: ["showLog"],
            };
        case "MISSING_DEPENDENCY":
            return {
                message: `The Python package ${String(err.package ?? "python-can")} is missing in the selected interpreter.`,
                actions: ["installDependencies"],
            };
        case "ADAPTER":
        case "NO_ADAPTER":
            return {
                message: `Cannot open the CAN adapter: ${detail}.${err.hint ? ` ${String(err.hint)}` : ""}`,
                actions: ["selectAdapter"],
            };
        case "BUS_ERROR":
            return {
                message: `The adapter cannot send: nobody acknowledges on the bus. Check that the car's CAN is powered, ` +
                    `the bitrate matches, and the bus is terminated.`,
                actions: ["selectAdapter"],
            };
        case "CANCELLED":
            return { message: `Cancelled. ${node} stays in its bootloader until you flash again or start the app.`, actions: [] };
        default:
            return { message: `${node}: ${detail}`, actions: ["showLog"] };
    }
}

export const ACTION_LABELS: Record<FixAction, string> = {
    retryCatch: "Retry with power-cycle",
    selectAdapter: "Select adapter",
    installDependencies: "Reinstall Python packages",
    selectTarget: "Pick board",
    showLog: "Show log",
    updateCommon: "How to update",
};
