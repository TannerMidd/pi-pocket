/** Public card vocabulary and the capability of one Durable tool call. No stored document, actor, or relay route. */
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi, ToolPark } from "@earendil-works/pi-durable";

export type JsonObject = { [key: string]: JsonValue };
export type Component = { type: string } & JsonObject;
export type Who = "owner" | "requester" | "steer" | "anyone";
export type SurfaceStatus = "open" | "done" | "closed" | "expired" | "cancelled";
export type Acted = { name: string; by: string; at: number; values: JsonValue };

/** Errors safe for the tool's caller. */
export class SurfaceError extends Error {}

export function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Control characters (not line breaks or tabs), zero-width and bidi characters, the byte order mark. */
const UNSEEN =
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

export function cleanString(text: string): string {
    return text.replace(UNSEEN, "");
}

/** The server enforces these limits even if a tool does not check them. */
export const LIMITS = Object.freeze({
    surfaces: 40,
    open: 12,
    bytes: 48 * 1024,
    components: 200,
    depth: 8,
    actions: 20,
    items: 500,
    string: 2000,
    text: 4000,
    title: 80,
    label: 40,
    fieldLabel: 120,
    ops: 50,
    url: 2000,
    image: 64 * 1024,
    context: 16 * 1024,
    rowsKeys: 40,
    minutes: 7 * 24 * 60,
});

/** The layout a tool proposes. Core flattens and validates the entire card on each write. */
export type CardInput = {
    title: string;
    components: readonly { type: string; [key: string]: unknown }[];
    root?: string;
    data?: Record<string, unknown>;
    computed?: Record<string, unknown>;
    who?: Who;
    /** Replaces that card in place. The original call and requester keep it. */
    id?: string;
    /** When set, wait for the first action for this many minutes. */
    minutes?: number;
    /** A2UI source for partial updates. Only a matching source may preserve a parked wait. */
    a2ui?: { name: string; raw: Record<string, Record<string, unknown>>; revision?: number };
};

/** Inputs for an A2UI upsert. A copy, not the stored record. */
export type CardSource = {
    id: string;
    revision: number;
    title: string;
    data: JsonObject;
    root: string;
    components: Record<string, Component>;
    raw?: Record<string, JsonObject>;
};

export type CardDetails = { surface: string; title: string; status: SurfaceStatus; text: string };
export type CardResult = { kind: "card"; details: CardDetails; revision: number; final?: string };
export type CardSleep = Extract<ToolPark, { kind: "sleep" }>;
export type CardWake =
    | CardSleep
    | { kind: "gone" }
    | { kind: "cancelled"; reason: string }
    | { kind: "expired"; details: CardDetails }
    | { kind: "action"; details: CardDetails; action: Acted; text: string; a2ui?: string };

export interface CardCall {
    source(name: string): Promise<CardSource | undefined>;
    show(input: CardInput): Promise<CardResult | CardSleep>;
    patch(id: string, ops: readonly { op: string; [key: string]: unknown }[]): Promise<CardResult>;
    wait(id: string, minutes: number): Promise<CardResult | CardSleep>;
    close(id: string, note?: string): Promise<CardResult>;
    /** Resume only this call's parked wait. Return a sleep to Durable unchanged. */
    resume(): Promise<CardWake>;
    /** Release only this call's wait. A card it created also closes. */
    cancel(): Promise<void>;
}

export interface CardsApi {
    readonly types: readonly string[];
    readonly functions: readonly string[];
    forTool(api: ToolExecutionApi, context: Context): CardCall;
}
