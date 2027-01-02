/** Public creation values. Content hashes, task ids, durable documents and other people's state never cross this boundary. */
import { posix } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationWebRequest } from "pi-pocket";

/** Look up `cap:artifacts` when applying the wrap, not when the consumer loads. */
export interface ArtifactsService {
    withoutInline(tool: ToolRegistration): ToolRegistration;
}

export const MAX_BYTES = 2_000_000;
export const MAX_ASSET_BYTES = 5_000_000;
export const MAX_ASSETS_BYTES = 20_000_000;
export const MAX_ASSETS = 200;
export type ArtifactType = "html" | "markdown" | "svg";
export interface ArtifactSummary {
    title: string;
    type: ArtifactType;
    group?: string;
    kind?: "page" | "deck";
    versions: { version: number; createdAt: number; size: number; restoredFrom?: number }[];
}
export interface DesignBundle {
    meta: ArtifactSummary;
    version: number;
    content: string;
    assets: { name: string; type: string; bytes: Buffer }[];
}
export interface Publication {
    id: string;
    title: string;
    type: ArtifactType;
    /** `content` or `path`. A local path uses the agent's file policy, never the browser's. */
    content?: string;
    path?: string;
    /** A path without an explicit type keeps the current type if another call published first. */
    inferred?: boolean;
    inline?: boolean;
    base?: number;
    group?: string;
    kind?: "page" | "deck";
    assets?: { name: string; content?: string; path?: string }[];
    removeAssets?: string[];
    /** Resolve optional links not supplied or removed by this call, before writing the version. */
    links?: { names: string[]; resolve(wanted: string[]): Promise<Record<string, string>> };
}
export interface ToolArtifacts {
    status(
        id: string,
    ): Promise<{ type: ArtifactType; latest?: number; replay?: number } | undefined>;
    body(id: string, version: number): Promise<string | undefined>;
    bundle(id: string, version?: number): Promise<DesignBundle>;
    publish(input: Publication): Promise<number>;
}
export interface DesignComment {
    id: string;
    version: number;
    target: JsonValue;
    text: string;
    by: string;
    byName: string;
    at: number;
    resolved?: { by: string; at: number };
}
export type Tweaks = Record<string, string | number | boolean>;
export interface DesignNotes {
    comments: DesignComment[];
    tweaks: Tweaks | null;
    accepted: Record<
        string,
        { by: string; byName: string; at: number; rule: string; message: string }
    >;
}
export interface RouteArtifacts {
    list(): Promise<Record<string, ArtifactSummary>>;
    bundle(id: string, version?: number): Promise<DesignBundle>;
    notes(id: string): Promise<DesignNotes>;
    add(id: string, version: number, text: string, target: JsonValue): Promise<DesignComment>;
    edit(
        id: string,
        comment: string,
        change: { text?: string; resolved?: boolean },
    ): Promise<DesignComment>;
    remove(id: string, comment: string): Promise<void>;
    resolve(id: string, comments: string[]): Promise<number>;
    accept(
        id: string,
        finding: string,
        detail: { rule: string; message: string } | null,
    ): Promise<void>;
    tweak(id: string, values: Tweaks | null): Promise<void>;
    restore(id: string, version: number, key: string): Promise<number>;
    previousFix(id: string, key: string): Promise<number | undefined>;
    revise(
        id: string,
        version: number,
        key: string,
        content: string,
        replacements: Record<string, string>,
    ): Promise<number>;
    page(
        id: string,
        key: string,
        title: string,
        content: string,
        assets: Record<string, string>,
    ): Promise<number>;
    state(id: string): Promise<{ value: JsonValue; at: number; schema?: string } | undefined>;
    budget(id: string): number;
    save(
        id: string,
        value: JsonValue,
        schema: string | undefined,
        count: number,
        check: () => void,
    ): Promise<{ at: number | null }>;
}
export interface Artifacts {
    tool(api: ToolExecutionApi, context: Context): ToolArtifacts;
    route(request: ConversationWebRequest): RouteArtifacts;
}

export function assetName(name: string): boolean {
    return (
        name.length > 0 &&
        name.length <= 200 &&
        name
            .split("/")
            .every((part) => /^[A-Za-z0-9._-]+$/.test(part) && part !== "." && part !== "..")
    );
}

/** Safe bundle MIME types, shared with isolated design rendering. Unknown extensions must remain binary. */
export const ASSET_TYPES: Readonly<Record<string, string>> = Object.freeze({
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".txt": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".pdf": "application/pdf",
    ".wasm": "application/wasm",
});

/** The extension, never file bytes or model input, decides the response type. */
export function assetType(name: string): string {
    return ASSET_TYPES[posix.extname(name).toLowerCase()] ?? "application/octet-stream";
}
