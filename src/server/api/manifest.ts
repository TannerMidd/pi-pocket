/**
 * The module manifest (beta 5 design §2.3): `pocket.json` in the module's folder, or the same object as
 * `package.json#piPocket`. It says what a module is and needs, for every source (drop-in, npm, gallery, build,
 * built-in). The host draws the approval card only from the manifest and the file hashes, and runs no code for it. Also
 * the input of Pi's change tool in beta 5 (`change` and `look`, §2.9).
 *
 * Types only, frozen after Day 0: a change goes through the lead as a seam change. Track B1 reads and checks manifests
 * (`module-manifest.ts`); a module with no manifest gets one derived from its beta 4 literal forms.
 */
import type { DataReads, DataSpec } from "./data.ts";
import type { SupportedPlatformArch } from "./dep-builder.ts";

/** The `api` of a manifest that uses the beta 5 model. API 1 and 2 modules keep loading (with or with no manifest). */
export const MANIFEST_API = 3;

/** The manifest file in a module's folder. */
export const MANIFEST_FILE = "pocket.json";

/** The manifest's top-level keys. Any other key is refused, with its name. */
export const MANIFEST_KEYS = Object.freeze([
    "name",
    "app",
    "api",
    "server",
    "browser",
    "agent",
    "data",
    "knots",
    "requires",
    "provides",
    "companions",
    "build",
    "pip",
] as const);

/** `browser`: the module's browser entry and what it may reach. Editor and screen access are 2 lines on the card. */
export interface ManifestBrowser {
    /** The browser entry, relative to the module's folder, such as `notes/index.js`. */
    readonly entry?: string;
    /** Whose tabs load it. Default `"owner"`, as `web.client` in beta 4. */
    readonly access?: "owner" | "steer" | "view";
    readonly transcript?: boolean;
    readonly editor?: boolean;
    /** The screens it may replace (`core:<screen>`), or `true` for all. */
    readonly screens?: boolean | readonly string[];
    /** The tables, and their fields, that `pocket.data` reads (only in the owner's tabs, for a table with no grants). */
    readonly reads?: DataReads;
}

/** `agent`: the module's agent entry, which runs in each session's agent process. */
export interface ManifestAgent {
    /** Relative to the module's folder, such as `notes/agent.ts`. */
    readonly entry?: string;
    /** Load in subagent sessions too. Default false. */
    readonly subagents?: boolean;
    /**
     * The names of the agent entry's tools (without the `<module>__` prefix). They are the module's own tools: in the
     * browser's `pocket.toolCall` from the staged trial on, before any agent entry code runs. A tool that the entry
     * serves but does not list here fails its load check; a listed name that it does not serve answers
     * `feature_unavailable`. With no manifest, the beta 4 behavior stays.
     */
    readonly tools?: readonly string[];
    /** Services (a module name or `cap:<name>`) that `ctx.use` may call. */
    readonly uses?: readonly string[];
    /** The tables, fields, knot rules and tools of `ctx.data` reads. None by default. */
    readonly reads?: DataReads;
    /** Per-call timeout in ms of a tool and of a server call. */
    readonly timeoutMs?: number;
}

/** An action of a knot type, as the host's knot inspector shows it. */
export interface ManifestKnotAction {
    /** Shown in the inspector. Default false: the action is only in the module's own screens. */
    readonly inspector?: boolean;
    /** A host confirmation with this text before the action runs, in the inspector too. */
    readonly danger?: string;
}

/** A knot type of the module, by its short name. */
export interface ManifestKnotType {
    readonly liveHub?: boolean;
    readonly actions?: Readonly<Record<string, ManifestKnotAction>>;
}

/** A native addon of a build: its prebuilds and the sidecar libraries kept beside the `.node`. */
export interface ManifestNativeAddon {
    /** 8 or higher. */
    readonly minNapiVersion: number;
    readonly platforms: Readonly<
        Partial<
            Record<
                SupportedPlatformArch,
                {
                    readonly package: string;
                    readonly binary: string;
                    /** Sidecar libraries kept next to the `.node`, hashed on the card, counted in the native limit. */
                    readonly libraries?: readonly string[];
                }
            >
        >
    >;
}

/** `build`: today's `piPocket.build`, under the same manifest. */
export interface ManifestBuild {
    readonly native?: Readonly<Record<string, ManifestNativeAddon>>;
}

export interface ModuleManifest {
    /** The module's name: letters, digits, `-` and `_`. */
    readonly name: string;
    /** Proposes the set of the first card. Never an identity: the host's key (`name#hash`) is (§2.7). */
    readonly app?: string;
    /** `MANIFEST_API` for the beta 5 model. */
    readonly api: number;
    /** The server entry, relative to the module's folder or package. */
    readonly server?: string;
    readonly browser?: ManifestBrowser;
    readonly agent?: ManifestAgent;
    readonly data?: DataSpec;
    readonly knots?: Readonly<Record<string, ManifestKnotType>>;
    /** Services this module needs, such as `cap:sql-engine@1`. */
    readonly requires?: readonly string[];
    /** Services this module gives, such as `cap:sql-engine@1`. */
    readonly provides?: readonly string[];
    /**
     * Each other member of the app and its exact source: a pinned commit (`git+https://…#<sha>`) or an exact npm
     * version. The first card proposes them all and binds their sources.
     */
    readonly companions?: Readonly<Record<string, string>>;
    readonly build?: ManifestBuild;
    /** Whether PiP may call its tools. */
    readonly pip?: boolean;
}

// ─── Pi's change tool (§2.9) ──────────────────────────────────────────────────

/** `kind: "change"`: the only way new code goes live: draft, 1 card, trial, live, Undo. */
export interface ChangeToolInput {
    readonly kind: "change";
    readonly action: "begin" | "apply" | "undo" | "off" | "list";
    /** The app's name; the host finds its key. Give 1 of `app`, `file` or `package`. */
    readonly app?: string;
    /** A drop-in file or a built-in module file. */
    readonly file?: string;
    /** An npm name (`name[@version]`) or `git+https://…#<ref>`. */
    readonly package?: string;
}

/** `kind: "look"`: a theme or a layout item. No code and no card. */
export interface LookToolInput {
    readonly kind: "look";
    readonly action: "show" | "hide" | "earlier" | "later";
    /** A theme id, or a layout item id with `slot`. */
    readonly id?: string;
    readonly theme?: string;
    readonly slot?: "topbar" | "rail" | "places" | "status" | "composer" | "reply";
}

/**
 * The beta 5 input of `apply_customization`. The old kinds (`extension_staged`, `extension`, `npm`, `build`,
 * `extension_group`, `extension_check`, `extensions`, `theme`, `layout`) stay accepted, not advertised.
 */
export type CustomizationToolInput = ChangeToolInput | LookToolInput;
