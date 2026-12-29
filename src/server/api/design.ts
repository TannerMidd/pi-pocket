import { workspaceScheme } from "./paths.ts";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ConversationWebRequest } from "pi-pocket";
import type { IsolatedRender, OpenSession } from "./design-render.ts";

export type TokenType =
    | "color"
    | "dimension"
    | "fontFamily"
    | "fontWeight"
    | "duration"
    | "cubicBezier"
    | "number"
    | "shadow"
    | "typography"
    | "border"
    | "transition"
    | "gradient"
    | "strokeStyle";

export type TokenTier = "primitive" | "semantic" | "component";

export interface ModeValue {
    value: unknown;
    css: string;
    literal?: string;
    hex?: string;
    parts?: Record<string, string>;
    alias?: string;
    contrast?: {
        on: string;
        ratio: number;
        min: number;
        pass: boolean;
        exempt?: ContrastExemption;
    };
}

export type ContrastExemption = "disabled" | "decorative";

export interface ResolvedToken {
    path: string[];
    name: string;
    cssVar: string;
    type: TokenType;
    tier: TokenTier;
    description?: string;
    /** True, or a note on what to use instead. */
    deprecated?: boolean | string;
    /** The value in each mode, by mode name. Every mode of the system is present. */
    modes: Record<string, ModeValue>;
    contrast?: { on: string; min: number; exempt?: ContrastExemption };
    /** Every contrast pair the token declares, in order (`contrast` is the first). */
    contrasts?: { on: string; min: number; exempt?: ContrastExemption }[];
    tailwind?: string;
}

export interface ComponentSpec {
    slug: string;
    name: string;
    description: string;
    /** The states the file has a template for, in its order. The first is the default. */
    states: string[];
    /** The markup of each state, by state name. Untrusted: shown only in a sandboxed frame. */
    markup: Record<string, string>;
    /** The component's CSS. Untrusted: shown only in a sandboxed frame. */
    css: string;
    usage?: { do: string[]; dont: string[] };
    tokens: string[];
}

export interface SystemProblem {
    /** An error stops a write, a warning does not, and an `info` (in `DesignSystem.notes` only) needs no action. */
    level: "error" | "warning" | "info";
    file?: string;
    token?: string;
    message: string;
    fix?: string;
}

export interface CompiledFiles {
    css: string;
    tailwind: string;
    json: string;
    components: string;
    modes?: Record<string, string>;
    studio?: string;
    names?: string;
}

export interface DesignSystem {
    name: string;
    description?: string;
    /** Mode names; the first is the default (the one in `tokens.json`). */
    modes: string[];
    schemes: Record<string, "light" | "dark">;
    tokens: ResolvedToken[];
    overrides?: Record<string, string[]>;
    tailwindReset?: string[];
    /** The DTCG draft of the per-mode files, from `$extensions["com.pi-pocket"].format`: `"2021"` (the default) or `"2025.10"`. */
    dtcgFormat?: "2021" | "2025.10";
    components: ComponentSpec[];
    /** `guidelines.md`, bounded. Untrusted project text. */
    guidelines: string;
    problems: SystemProblem[];
    notes?: SystemProblem[];
    compiled: CompiledFiles;
}

// The engine applies the fields in this order: `tokens`, `modes`, `name`/`description`, `set`, `remove`, `components`, `guidelines`.
export interface SystemChange {
    tokens?: unknown;
    modes?: Record<string, unknown | null>;
    name?: string;
    description?: string;
    // A token that is new in the default mode needs a `type` (or a value the engine can read the type from).
    set?: { mode: string; token: string; value: unknown; type?: TokenType; description?: string }[];
    remove?: { mode: string; token: string }[];
    components?: Record<string, string | null>;
    guidelines?: string;
    /**
     * Where the code's tokens came from (a resync), kept on the root of `tokens.json` as
     * `$extensions["com.pi-pocket"].source`: the folder that was scanned, when, and how many tokens it found. The rest of
     * the block stays as it is.
     */
    source?: { path: string; scannedAt: string; tokens: number };
}

export type CheckRule =
    | "off-system-color"
    | "off-system-font"
    | "off-system-size"
    | "contrast"
    | "tap-target"
    | "overflow"
    | "image-alt"
    | "heading-order"
    | "font-fallback"
    | "missing-viewport"
    | "missing-pid"
    | "focus-visible"
    | "reduced-motion"
    | "missing-lang"
    | "missing-main"
    | "form-label"
    | "accessible-name"
    | "input-zoom";

export interface CheckFix {
    kind: "color" | "length" | "font";
    properties: string[];
    literal: string;
    token: string;
    cssVar: string;
    mode: string;
}

export interface CheckFinding {
    // Stable across runs: the rule and a hash of the element (its `data-pid`, else its selector) and the value, so a pin can follow a finding. A second finding with the same hash gets `-2`, `-3`.
    id?: string;
    fix?: CheckFix;
    rule: CheckRule;
    level: "error" | "warning";
    selector: string;
    pid?: string;
    value?: string;
    suggestion?: string;
    message: string;
    rect?: { x: number; y: number; width: number; height: number };
    // `selector`, `pid`, and `rect` are the first element's. Present only when there are two or more.
    elements?: {
        selector: string;
        pid?: string;
        rect?: { x: number; y: number; width: number; height: number };
    }[];
}

export interface CheckReport {
    viewport: { width: number; height: number };
    colorScheme: "light" | "dark";
    mode?: string;
    findings: CheckFinding[];
    // Not counted as errors or warnings, and not in `byRule`.
    accepted?: CheckFinding[];
    summary: {
        errors: number;
        warnings: number;
        elements: number;
        byRule: Partial<Record<CheckRule, number>>;
        accepted?: number;
        notJudged?: { contrast: { count: number; elements: string[] } };
    };
    withoutSystem: boolean;
}

/** A token that the scan finds and the system lacks. */
export interface AddedToken {
    /** The token's dotted path. */
    token: string;
    /** The whole token to write into `tokens.json`: `{ $value, $type, $description?, $extensions? }`, with its tier. */
    node: Record<string, unknown>;
    /** The value the scan has in each other mode of the system that differs from the default mode's. */
    modes: { mode: string; value: unknown; css: string }[];
    /** The value in the default mode, as CSS, for the report. */
    css: string;
}

/** A new token path that cannot be added: a token of the system is in the way. */
export interface BlockedToken {
    token: string;
    why: string;
}

/** A token whose value differs from the code's, in one mode. */
export interface DifferingToken {
    token: string;
    mode: string;
    /** The value in the system, as CSS. */
    system: string;
    /** The value the code has, as CSS. */
    scan: string;
}

/** What a resync would change, and what it would only list. */
export interface ResyncPlan {
    /** The system's default mode, whose tokens are in `tokens.json`. */
    defaultMode: string;
    /** The token paths the scan finds and the system lacks, in the scan's order. */
    added: AddedToken[];
    /** The new paths that cannot be added, because the system has a token where the path needs a group. */
    blocked: BlockedToken[];
    /** How many token paths the scan finds that the system already has: kept as they are. */
    kept: number;
    /** The tokens whose value differs from the code's, by mode. */
    differs: DifferingToken[];
    /** The tokens the system has and the scan no longer finds, in the system's order. Never deleted. */
    gone: string[];
    /**
     * True when the draft that the scan gave declares more tokens than the engine keeps: a token past the engine's limit
     * is not in `scanned.tokens`, and it is not gone from the code either. A token that the engine drops for another
     * reason (a broken reference, a name it refuses) does not count: the scan did not leave the project unread.
     */
    partial: boolean;
    /** How many tokens the scan found. */
    scanned: number;
    /** The modes the code has and the system lacks: resync adds no mode. */
    modesNotAdded: string[];
}

/** The provenance that an apply writes: where the code's tokens came from. */
export type ResyncSource = NonNullable<SystemChange["source"]>;

/** What the design system and design exports say in a session on a workspace URI: its files are not here. */
export const REMOTE_DESIGN =
    "The design system and design exports are not available for remote workspaces.";

/** A session's folder when it is on this machine: undefined for none, or for a workspace URI (`ssh://…`). */
export function localFolder(cwd: string | undefined): string | undefined {
    return cwd === undefined || workspaceScheme(cwd) !== undefined ? undefined : cwd;
}

/** The file's path, in the session's working directory. */
export const SYSTEM_FILE = join(".pi", "design-system.md");

/** The file's size limit, in bytes: tokens and rules stay short enough to sit in a prompt. */
export const MAX_BYTES = 16_384;

interface TextFile {
    text: string;
    truncated: boolean;
}
export interface Draft {
    tokens: Record<string, unknown>;
    modes: Record<string, Record<string, unknown>>;
}
export interface DesignProject extends IsolatedRender {
    read(): Promise<DesignSystem | undefined>;
    export(path: string, bytes: Buffer): Promise<string>;
}
export interface ToolDesign extends DesignProject {
    text(): Promise<TextFile | undefined>;
    file(name: string): Promise<TextFile | undefined>;
    writeText(content: string): Promise<number>;
    write(change: SystemChange, asNew?: boolean): Promise<DesignSystem>;
    scan(path?: string): Promise<{ draft: Draft; report: string; files: number; partial: boolean }>;
    resync(draft: Draft): Promise<{ system: DesignSystem; plan: ResyncPlan }>;
}
export interface RouteDesign extends DesignProject {
    legacySize(): Promise<number | null>;
    write(
        change: Pick<SystemChange, "set" | "remove" | "modes" | "guidelines">,
    ): Promise<DesignSystem>;
    open: OpenSession;
    /** A live page can outlast its opening request. Check the current role and turn before every delivery. */
    canDrive(): Promise<boolean>;
}
export interface Design {
    tool(api: ToolExecutionApi, context: Context): ToolDesign;
    route(request: ConversationWebRequest): RouteDesign;
    guide(
        conversationId: ConversationId,
        signal?: AbortSignal,
    ): {
        summary(limit: number): Promise<string | undefined>;
        text(): Promise<TextFile | undefined>;
    };
}
