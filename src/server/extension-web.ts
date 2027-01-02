/**
 * Extensions' web parts. While a module loads, the `web` its default export gets registers its routes (under
 * `/api/x/<module>/`), its browser module (served from `/x/<module>/<rev>/`), its commands for the message box, and how
 * its own inputs show. They count only once the module installed, and they replace the previous version's in one step,
 * as its extensions do; turning the module off removes them. The browser module loads in the tabs of the people its
 * access lets in, and gets the events the module sends.
 */
import { createHash, randomUUID } from "node:crypto";
import {
    type Dirent,
    type FSWatcher,
    type Stats,
    lstatSync,
    readdirSync,
    realpathSync,
    statSync,
    watch,
} from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { editRefusal } from "./api/module-edits.ts";
import type { User } from "./config.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type {
    ConversationRecords,
    RecordFields,
    RecordRecipient,
    ToolCallRef,
} from "../../types/pocket.d.ts";
import { declaration, SETS } from "./record-schema.ts";
import { nativeTree } from "./sharing-docs.ts";
import { linkedCollections } from "./record-references.ts";
import { adoption, RawWrites, trackPrimary } from "./record-adoption.ts";
import {
    RecordStores,
    type ManagedAccess,
    type RecordAccess,
    type RecordBinding,
    type RecordChange,
} from "./record-stores.ts";
import { describe, FeatureUnavailable, HttpError } from "./errors.ts";
import { readChecked } from "./http/io.ts";
import { serverBundle } from "./npm-server-bundle.ts";
import type {
    CommandInfo,
    ConversationWebRequest,
    ExtensionCommand,
    ExtensionWeb,
    PublicLinks as ModuleLinks,
    PublicPageHandler,
    WebAccess,
    WebHandler,
    WebMethod,
    WebRequest,
} from "./host.ts";
import {
    checkPresentation,
    compilePresentations,
    EMPTY_PRESENTATIONS,
    type EntryPresentations,
    prefixesOverlap,
    type RegisteredPresentation,
    samePresentations,
} from "./entry-presentation.ts";
import {
    checkSettings,
    type SettingField,
    type SettingValue,
    settingValue,
} from "./extension-settings.ts";
import type { PublicLinks } from "./public-links.ts";
import { checkComponentSpec, type RegisteredComponent } from "./surfaces/components.ts";
import { DEPTH_OFF, type DepthFlags } from "./depth-flags.ts";
import type { LoaderHooks } from "./loader-hooks.ts";
import { registerOwnedStoreOnWeb, type OwnedStores } from "./owned-store-web.ts";
import { registerAgentFacetOnWeb, type AgentFacets } from "./agent-facet-web.ts";
import { FACET_KEY, type FacetRegistration } from "./agent-facet-host.ts";
import { registerKnotsOnWeb } from "./knot-web.ts";
import type { Knots } from "./knot-mesh.ts";
import { type DataService, webData } from "./data-web.ts";

/** The depth services that add to `web` (`depth-contracts.md`). One is there only while its flag is on. */
export interface DepthWebServices {
    readonly flags: DepthFlags;
    readonly ownedStores?: OwnedStores;
    readonly agentFacets?: AgentFacets;
    readonly knots?: Knots;
}

/** What a depth registration (`registerOwnedStoreOnWeb`, ...) gets of the module version that loads. */
export interface DepthWebPart {
    readonly module: string;
    readonly file: string;
    readonly directory: string;
    /** The loading version: what it registers goes with it. Keep a track's own state in `part.depth`. */
    readonly part: WebPart;
    /** Throws unless the module still loads and has a web name: call it first in each registering member. */
    open(what: string): void;
    /** The registry of web parts, for request checks (`request`, `identity`). */
    readonly webs: ExtensionWebs;
}

/**
 * The version of the extension API: the server's `web` and the app's `pocket`. It goes up only when something modules
 * use changes in a way that breaks them; additions keep it. 2 since 0.19.0: Pi Durable 1.2 renamed a tool result's
 * `content` to `output`, which breaks a hook or a wrap that returns `content`.
 */
export const POCKET_API = 2;
/** The oldest version that modules can still be written for: they load (rule A9 of api-stability.md). */
export const OLDEST_POCKET_API = 1;

// Older clients show these controls by extension name. Never an authority, a tool, or a shipped identity.
const CLIENT_FEATURES = [
    "goals",
    "memory",
    "gallery",
    "transcript-recall",
    "agent-teams",
    "subagents",
    "artifacts",
    "things",
    "background",
];

export const CAPABILITY = /^[a-z][a-z0-9-]{0,63}$/;

type Dispose = Parameters<ExtensionWeb["onDispose"]>[0];
type DisposeReason = Parameters<Dispose>[0];

const METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const ACCESS: ReadonlySet<string> = new Set(["owner", "steer", "view"]);
/** A module with a web part needs a name that is one part of an address as it is. */
const MODULE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** The app's own modules. */
const SHIPPED = fileURLToPath(new URL("./extensions/", import.meta.url));
/**
 * The app's own modules whose browser part draws what everyone in a session sees, people invited to only that session
 * too. Core says which, never a module or its declaration: a new one goes here once it is known that those people see
 * its screen already. It gives them the files alone, no route of the module; core's own routes check each request.
 */
const SHIPPED_SCREENS: ReadonlySet<string> = new Set([
    "browser",
    "diagrams",
    "goals",
    "memory",
    "plan",
    "pocket-artifact-views",
    "pocket-automations",
    "pocket-composer",
    "pocket-diff-fences",
    "pocket-files",
    "pocket-home",
    "pocket-navigation",
    "pocket-peeks",
    "pocket-progress",
    "pocket-running",
    "pocket-sessions",
    "pocket-topbar",
    "pocket-transcript",
    "pocket-widget-views",
    "pocket-workspace",
]);
const SEGMENT = /^(?::[A-Za-z_][A-Za-z0-9_]*|[A-Za-z0-9._~-]+)$/;
/** A browser module's file or folder: a name that is one part of an address as it is. */
const ENTRY = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const EVENT = /^[A-Za-z0-9._:-]{1,64}$/;
/** An event's data, as JSON, at most: the app's event streams carry it to every tab it is for. */
const MAX_EVENT = 256 * 1024;
/** How many events, and how many bytes of them, a module may send each second; more are dropped and logged. */
const MAX_EVENTS_PER_SECOND = 100;
const MAX_EVENT_BYTES_PER_SECOND = 1024 * 1024;

/** The largest file a browser module serves: each request reads it whole, and anyone it is for may ask often. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** How many served files of a browser module's folder count for its version; more are not looked at. */
export const MAX_FILES = 2000;
/** How many folders of it are looked through for them. */
export const MAX_FOLDERS = 500;
/** How many of a browser module's folders are watched for edits; deeper or more are seen at the module's next load. */
const MAX_WATCHED = 64;
/** How many versions of a browser module are told apart by `disk` alone, for each load; later ones get a number. */
const MAX_KNOWN_VERSIONS = 64;

/** The bytes of browser files kept in memory, for all modules together. Past it, a file is kept as its digest alone. */
export const MAX_KEPT_BYTES = 4 * MAX_FILE_BYTES;

/**
 * The message box's own commands: a module's command may not take their names, whether they show now or not. Keep it
 * the same as `COMMANDS` in `web/commands.js`. They are one word each, and a module's command names have a `-`, so a new
 * built-in never takes a module's name.
 */
export const BUILT_IN_COMMANDS: ReadonlySet<string> = new Set([
    "compact",
    "reset",
    "instructions",
    "model",
    "thinking",
    "new",
    "name",
    "cwd",
    "plan",
    "schedule",
    "remember",
    "until",
    "watch",
    "stop",
    "copy",
    "find",
    "session",
    "export",
    "resume",
    "chat",
    "browser",
    "files",
    "changes",
    "branch",
    "pip",
    "peek",
    "artifacts",
    "login",
    "settings",
    "trust",
    "theme",
]);
/** A module's command name: lowercase, starting with a letter, with at least one `-` (`clock-zone`). */
const COMMAND_NAME = /^(?=[^-]*-)[a-z][a-z0-9_-]{0,63}$/;

/** The most commands a module may register, and the longest description or `args` hint each may have. */
const MAX_COMMANDS = 50;
const MAX_COMMAND_TEXT = 200;

/** A command with its handler and its module's file, which stay on the server. */
export type RegisteredCommand = CommandInfo & Pick<ExtensionCommand, "handler"> & { file: string };

/** Marks the errors a module made with `web.error`: only their status and words reach the browser as they are. */
const EXPOSED = Symbol("pocket.webError");

/** An error a module made with `web.error`, to answer with: its status and its words, for whoever asked. */
export function exposedError(error: unknown): { status: number; message: string } | undefined {
    if (typeof error !== "object" || error === null || !(EXPOSED in error)) {
        return undefined;
    }

    const { status, message } = error as { status?: unknown; message?: unknown };

    return typeof status === "number"
        ? { status, message: typeof message === "string" ? message : "The extension failed." }
        : undefined;
}

/** The files a browser module's folder serves, by type. Never `.ts`: server code can hold secrets. */
export const WEB_FILE_TYPES: Readonly<Record<string, string>> = {
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
    ".wasm": "application/wasm",
};

/** Whether someone may use a web part open to `access`. The owner always may; people invited to one session never. */
export function mayUse(user: Pick<User, "role" | "sessions">, access: WebAccess): boolean {
    if (user.role === "owner") {
        return true;
    }

    if (user.sessions !== undefined) {
        return false;
    }

    return access === "view" || (access === "steer" && user.role === "guest");
}

/** Service calls and their browser invalidations use the same policy on the actual caller. */
export function recordServiceAccess(binding: RecordBinding, consumer: string, ownerOnly: boolean) {
    const permission = (set: RecordBinding) =>
        set.services === "read" ? "read" : set.services?.[consumer];

    for (const set of linkedCollections(binding)) {
        if (!permission(set) || (!ownerOnly && !set.reader.grants)) {
            return undefined;
        }
    }

    return permission(binding);
}

/** The narrower of two audiences: whoever is in both. */
function narrower(one: WebAccess, other: WebAccess): WebAccess {
    const order: WebAccess[] = ["owner", "steer", "view"];

    return order[Math.min(order.indexOf(one), order.indexOf(other))]!;
}

/**
 * Whether the version that runs is the app's own: where its file is says so, never its name or itself. The owner's edit
 * of one stays in its place (`module-edits.ts`), which only the loader says.
 */
function isShipped(part: WebPart): boolean {
    return part.edit !== undefined || join(part.directory, part.file) === join(SHIPPED, part.file);
}

/** Whether a browser module is one of the app's own screens (`SHIPPED_SCREENS`), from the app's own folder. */
function isShippedScreen(part: WebPart): boolean {
    const client = part.client;

    return (
        client !== undefined &&
        SHIPPED_SCREENS.has(part.module) &&
        isShipped(part) &&
        // The owner's own code is for people of the whole app. Someone invited to 1 session gets the app's plain screen.
        part.edit === undefined &&
        client.name === part.module &&
        client.folder &&
        client.access === "view"
    );
}

/** Session invitations allow the app's own screens, but not extension routes. */
function mayUseClient(part: WebPart, user: Pick<User, "role" | "sessions">): boolean {
    const client = part.client;

    return (
        client !== undefined &&
        (mayUse(user, client.access) || (user.sessions !== undefined && isShippedScreen(part)))
    );
}

/** A module's name, from its file: `server-status.ts` is `server-status`. */
function moduleName(file: string): string {
    return file.replace(/\.ts$/, "");
}

interface Route {
    method: WebMethod;
    /** The path as registered, for the Extensions sheet. */
    path: string;
    segments: string[];
    access: WebAccess;
    handle: WebHandler | ((request: ConversationWebRequest) => unknown);
    conversation?: string;
}

interface Client {
    access: WebAccess;
    transcript?: true;
    editor?: true;
    screens?: true;
    /** The entry file's or the folder's name, right beside the module. */
    name: string;
    /** The entry file, or the folder everything is served from. */
    root: string;
    folder: boolean;
    /** The entry's path in the browser module's address: `index.js` in a folder, else the file's name. */
    entry: string;
    /**
     * The version in its address: the load of the server's part that it belongs to, then `disk`, and a number when that
     * was an address before (`#nextRev`). So browsers import it again after each load and each edit, and ask the routes
     * of the version that runs.
     */
    rev: string;
    /** The one publication that installed this exact address with others, local to this run. */
    groupId?: number;
    /** Changes with the files on disk (`revision`); "gone" when there is nothing to serve. */
    disk: string;
    /** The files that belong to the running version, by their path in the address. An edit on disk can wait. */
    files: ReadonlyMap<string, KeptFile>;
    /** More files or folders than count for a version: those past the limits are served as they are on disk. */
    partial: boolean;
}

/** A browser file as it was when its version went live: its bytes, or only their digest past `MAX_KEPT_BYTES`. */
interface KeptFile {
    file: string;
    dev: number;
    ino: number;
    sha256: string;
    bytes?: Buffer;
}

/** A browser file to serve: `bytes` when they are kept, else the file on disk, which must match `sha256` if given. */
export interface ServedFile {
    file: string;
    type: string;
    dev: number;
    ino: number;
    sha256?: string;
    bytes?: Buffer;
    /** It is of a version that is not live: no cache keeps it. */
    tried?: boolean;
}

/**
 * What a look at a drop-in's sources found, for `apply_customization`'s check: those on disk are the ones that run
 * ("current"), they differ ("stale"), or it cannot tell.
 */
export type SourceProbe = { state: "current"; url: string } | { state: "stale" | "unknown" };

/** A browser module's files as they were read (`#read`). */
type FilesRead = Pick<Client, "disk" | "partial"> & {
    files: Map<string, KeptFile>;
    incomplete: boolean;
};

/** What the loader knows of an edited version: its name, and the digest of each of its files. */
type PartEdit = { readonly revision: string; readonly hashes: ReadonlyMap<string, string> };

/** The files of a version that is tried before they are in place (`staged-dropins.ts`), by path beside the module. */
type StagedFiles = ReadonlyMap<string, Buffer>;

/** What one version of a module registered. Nothing counts until the loader commits it. */
export class WebPart {
    readonly file: string;
    readonly module: string;
    readonly title: string;
    readonly directory: string;
    /** The version of the owner's edit that this is, in the place of the installed module. */
    readonly edit: PartEdit | undefined;
    /** Its files, when it was made aside: its browser module is served from them until it is live. */
    staged: StagedFiles | undefined;
    /**
     * Of a load from the folder: the manifest file as the check before the import read it. What reads this version's
     * manifest later reads these bytes, as a staged version's staged files (`staged ?? checked`).
     */
    checked: StagedFiles | undefined;
    /** The files of all modules that change in the same step as it, when there are several. */
    readonly with: ReadonlySet<string>;
    readonly routes: Route[] = [];
    records?: RecordBinding[];
    writes?: RawWrites;
    client: Client | undefined;
    /** What draws the module's public pages (`web.publicPage`), for anyone with one of its links. */
    page: PublicPageHandler | undefined;
    /** What the module offers other modules (`web.provide`), and the settings it declares (`web.settings`). */
    service: object | undefined;
    capability: string | undefined;
    serviceOrder = 0;
    settings: SettingField[] | undefined;
    /** Who of the browser module's audience reads those settings, when the module says: else all of it. */
    settingsAccess: WebAccess | undefined;
    preferences: SettingField[] | undefined;
    /** What the module listens to: other modules' services, and its own settings. They go with this version. */
    readonly serviceListeners: { module: string; listener: () => void }[] = [];
    readonly settingsListeners: (() => void)[] = [];
    readonly commands: RegisteredCommand[] = [];
    /** How this module's own inputs show (`web.presentEntry`). Gone when this version goes. */
    readonly presentations: RegisteredPresentation[] = [];
    /** The surface components it added (`web.surfaceComponent`). Gone when this version goes. */
    readonly surfaceComponents: RegisteredComponent[] = [];
    /** The tools the module installed with this version: its browser module may describe only their calls. */
    tools: readonly string[] = [];
    readonly disposers: Dispose[] = [];
    reason: DisposeReason = "reload";
    /** The browser module's folders that are watched, by path. */
    readonly watchers = new Map<string, { identity: string; watcher: FSWatcher }>();
    /** Registering ends when the module's default export returns. */
    sealed = false;
    disposed = false;
    /** What `web.send` already logged for this version, so a module in a loop does not fill the log. */
    readonly warned = new Set<string>();
    /** This second's sending, for the limit on events. */
    sending = { second: 0, events: 0, bytes: 0 };
    /** What the depth tracks registered for this version, by track (`DepthWebPart`). Empty while every flag is off. */
    readonly depth = new Map<string, unknown>();

    constructor(
        file: string,
        directory: string,
        title: string,
        edit?: PartEdit,
        staged?: StagedFiles,
        group: ReadonlySet<string> = new Set(),
    ) {
        this.with = group;
        this.edit = edit;
        this.staged = staged;
        this.file = file;
        this.module = moduleName(file);
        this.directory = directory;
        this.title = title;
    }

    /** Whether it added nothing to the app: no routes, browser module, public pages, commands, or presentations (cleanups do not count). */
    get empty(): boolean {
        return (
            this.routes.length === 0 &&
            this.client === undefined &&
            this.page === undefined &&
            this.service === undefined &&
            this.settings === undefined &&
            this.preferences === undefined &&
            this.commands.length === 0 &&
            this.presentations.length === 0 &&
            this.surfaceComponents.length === 0 &&
            this.depth.size === 0
        );
    }
}

/** The routes a request to a module could mean. */
export type RouteMatch =
    { route: Route; part: WebPart; params: Record<string, string> } | { allow: WebMethod[] };

type RecordCall = { access: () => ManagedAccess; close: () => void };

interface Options {
    recordTool?: (api: ToolCallRef, name: string, context: Context) => RecordCall;
    recordRecipient?: (id: string, source?: ConversationId) => boolean;
    recordRecipients?: (source?: ConversationId) => RecordRecipient[];
    recordViewer?: (id: string) => boolean;
    recordChanged?: (change: RecordChange) => void;
    serviceChanged?: (name: string) => void;
    /** Browser modules changed: each affected tab must hear which to load. */
    changed?: (access: WebAccess[] | "all") => void;
    /** Send a browser module's event to the tabs it loads in (`to`: one person's). */
    deliver?: (part: WebPart, access: WebAccess, event: string, data: unknown, to?: string) => void;
    log?: (message: string) => void;
    /** Tell the owner something wrong with a module that they can mend (its browser module gone, say). */
    warn?: (message: string) => void;
    /** The modules' commands changed: tabs must hear the new list. */
    commandsChanged?: () => void;
    /** How modules show their own inputs changed: open transcripts must project again. */
    presentationsChanged?: () => void;
    /** The most bytes of browser files to keep in memory (`MAX_KEPT_BYTES`); tests make it small. */
    maxKeptBytes?: number;
    /** Where public links are kept (`public-links.ts`). Without it, `web.links` refuses. */
    links?: PublicLinks;
    /** The owner's values for modules' settings (config.json). Without it, every setting has its default. */
    settings?: (module: string) => Record<string, SettingValue>;
}

export class ExtensionWebs {
    /** The web part of every module that has one, by module name. */
    readonly #parts = new Map<string, WebPart>();
    readonly stores: RecordStores;
    readonly #raw = new Map<string, RawWrites>();
    #serviceOrder = 0;
    #groupId = 0;
    readonly #identities = new WeakMap<ExtensionWeb, WebPart>();
    readonly #recordHandles = new WeakMap<RecordBinding, ConversationRecords>();
    readonly #recordCalls = new WeakMap<
        ToolCallRef,
        { part: WebPart; name: string; readOnly: boolean; call: RecordCall }
    >();
    readonly #requests = new WeakMap<
        WebRequest,
        {
            part: WebPart;
            access: WebAccess;
            current: () => User;
            source: ConversationId | undefined;
            // Capture the actual methods and verb before code can change request properties.
            documents: Pick<WebRequest, "snapshot" | "context" | "commit" | "method"> &
                Pick<RecordAccess, "primary">;
        }
    >();
    /** The installed parts' presentations, compiled once for each change of them (`#notePresentations`). */
    #presentations: EntryPresentations | undefined;
    readonly #options: Options;
    /** Set by the loader: a browser module's files changed, so what tabs said of the version before is over. */
    clientChanged: () => void = () => {};
    /**
     * Set by the loader: whether the server's part that runs is the one on disk, with no load of it to come. Only then
     * does an edit of the browser module go live by itself; otherwise it waits for that load, and goes live with it.
     */
    runsLatest: (file: string) => boolean = () => true;
    /** A save of an app member's browser module waits for the owner's card when this names its app (`reload.ts`). */
    holdSave: ((file: string) => string | undefined) | undefined;
    /**
     * Right before a browser module's save is published (`reload.ts`): undefined when it waits for a card, else what
     * records its files as the approved ones once it is published.
     */
    gateBrowser: ((file: string) => (() => void) | undefined) | undefined;
    /** How often each module with a browser module was installed. Kept when it goes, so no address comes back. */
    readonly #generations = new Map<string, number>();
    /** The versions of the present load that went live, by module, so that none gets an earlier one's address. */
    readonly #published = new Map<string, { disks: Set<string>; again: number }>();
    #watching = false;
    #closed = false;
    readonly #timers = new Map<WebPart, NodeJS.Timeout>();
    /** Versions still loading: the server stopping runs their cleanups too. */
    readonly #staged = new Set<WebPart>();
    /** Cleanups that wait, still running (of a version replaced or turned off): the server stopping waits for them. */
    readonly #settling = new Set<Promise<void>>();
    /** Set by the app: the depth services, each only while its flag is on (`depth-flags.ts`). */
    depth: DepthWebServices = { flags: DEPTH_OFF };
    /** Set by the loader: the depth tracks' hooks (`loader-hooks.ts`). None while every flag is off. */
    loaderHooks: LoaderHooks | undefined;
    /** Set by the app: the beta 5 data engine (`data-web.ts`). None until Track A1 lands it. */
    data: DataService | undefined;
    /** Set by the app: `host.loadNativeAddon`, for `web.native`. None while machine builds are off. */
    native: ((web: ExtensionWeb, addonName: string) => unknown) | undefined;

    constructor(options: Options = {}) {
        this.#options = options;
        this.stores = new RecordStores(
            (change) => this.#options.recordChanged?.(change),
            (module) => this.recordBindings(module),
        );
    }

    /** What a module registers while `file` (in `directory`) loads, and the `web` its default export gets. */
    stage(
        file: string,
        directory: string,
        title: string,
        edit?: PartEdit,
        staged?: StagedFiles,
        group: ReadonlySet<string> = new Set(),
    ): { part: WebPart; web: ExtensionWeb } {
        const part = new WebPart(file, directory, title, edit, staged, group);

        this.#staged.add(part);

        const sealed = (what: string) => {
            if (part.sealed) {
                throw new Error(
                    `web.${what}: register routes, the browser module, commands, and presentations while the module loads`,
                );
            }
        };

        const open = (what: string) => {
            sealed(what);

            if (!MODULE_NAME.test(part.module)) {
                throw new Error(
                    `web.${what}: rename ${file}: a module with a web part needs a name of letters, digits, - and _`,
                );
            }
        };

        const sharingLoad = randomUUID();
        const sharing = (input: WebRequest) =>
            this.stores.sharing(
                {
                    module: nativeTree,
                    app: true,
                    load: sharingLoad,
                    access: (write) => {
                        const user = this.request(input, write ? "steer" : "view", web);
                        const { documents, source, access } = this.#requests.get(input)!;

                        if (write && documents.method === "GET") {
                            throw new HttpError(403, "Use a non-GET request to change sharing.");
                        }

                        return this.sharingAccess(user, access === "owner", {
                            ...documents,
                            source,
                        });
                    },
                },
                [],
            );
        const seam: DepthWebPart = { module: part.module, file, directory, part, open, webs: this };
        const web: ExtensionWeb = {
            api: POCKET_API,
            module: part.module,
            // Beta 5 seams (`beta5-contracts.md`): stubs until their tracks land them.
            data: webData(seam, this.data, () => web),
            native: (addonName) => {
                if (this.native === undefined) {
                    throw new FeatureUnavailable("web.native", "machine builds are off");
                }

                return this.native(web, addonName) as never;
            },
            route: (method, path, handle, options) => {
                open("route");
                part.routes.push(checkRoute(part, method, path, handle, options?.access));
            },
            conversationRoute: (method, path, handle, options) => {
                open("conversationRoute");

                const route = checkRoute(part, method, path, handle, options?.access);
                const parameter = options?.conversation;

                if (typeof parameter !== "string" || !route.segments.includes(`:${parameter}`)) {
                    throw new Error(
                        "web.conversationRoute: conversation must name a path parameter",
                    );
                }

                route.conversation = parameter;
                part.routes.push(route);
            },
            sharing: {
                read: (request) => sharing(request).read(),
                change: (request, revision, change) => sharing(request).change(revision, change),
            },
            records: (name, versions) => {
                open("records");

                const binding = declaration(name, versions);
                const sets = (part.records ??= []);

                if (
                    sets.length >= SETS ||
                    sets[0]?.token ||
                    sets.some(({ reader }) => reader.name === name)
                ) {
                    throw new Error(
                        `web.records: declare up to ${SETS} distinct names, without an adoption bridge`,
                    );
                }

                sets.push(binding);

                const handle = this.stores.handle(part.module, sets, binding, (input, set, write) =>
                    this.#managedAccess(input, part, set, write),
                );

                // Keep the original methods even if the module decorates its own handle.
                this.#recordHandles.set(binding, { ...handle, sharing: { ...handle.sharing } });

                // declaration() checked and detached the exact schema from which the author type is inferred.
                return handle as ConversationRecords<RecordFields<typeof versions>>;
            },
            saveRecords: (input, batch) =>
                this.stores.save(part.module, part.records ?? [], batch, (set, write) =>
                    this.#managedAccess(input, part, set, write),
                ),
            adoptRecords: (name, token, versions) => {
                open("adoptRecords");

                if (part.records) {
                    throw new Error("web.adoptRecords: declare one record set per drop-in");
                }

                const binding = adoption(part.module, name, token, versions);

                part.records = [binding];

                return this.stores.adopt(part.module, binding, (input, write) =>
                    this.#recordAccess(input, web, write),
                );
            },
            client: (entry, options) => {
                open("client");

                if (part.client !== undefined) {
                    throw new Error("web.client: a module has one browser module");
                }

                part.client = checkClient(part, entry, options?.access);

                for (const key of ["transcript", "editor", "screens"] as const) {
                    if (options && Object.hasOwn(options, key) && options[key] === true) {
                        part.client[key] = true;
                    }
                }

                if (part.staged !== undefined) {
                    this.#keepStaged(part, part.client, part.staged);

                    return;
                }

                // Now, not at the commit: what is saved while this version loads belongs to the next one.
                this.#keep(part, part.client);
            },
            // Never throws: it is mostly called from timers, where a throw would take the whole server down. What it
            // cannot send goes to the log.
            send: (event, data, options) => {
                try {
                    this.#send(part, event, data, options);
                } catch (error) {
                    try {
                        this.#warn(part, "failed", `web.send failed: ${safeDescribe(error)}`);
                    } catch {
                        // Nothing to tell it with: it still must not throw.
                    }
                }
            },
            error: (status, message) => {
                if (!Number.isInteger(status) || status < 400 || status > 599) {
                    throw new Error(`web.error: a status is from 400 to 599, not ${status}`);
                }

                const words =
                    typeof message === "string" || typeof message === "number"
                        ? String(message)
                        : "The extension failed.";

                return Object.assign(new Error(words), { status, [EXPOSED]: true });
            },
            command: (name, command) => {
                sealed("command");
                part.commands.push(this.#checkCommand(part, name, command));
            },
            presentEntry: (spec) => {
                open("presentEntry");

                const registered = checkPresentation(part.module, spec, part.presentations.length);

                if (part.presentations.some((each) => each.kind === registered.kind)) {
                    throw new Error(`web.presentEntry: ${registered.kind} is registered twice`);
                }

                const prefix = registered.userPrefix;

                if (
                    prefix !== undefined &&
                    part.presentations.some(
                        (each) =>
                            each.userPrefix !== undefined &&
                            prefixesOverlap(each.userPrefix, prefix),
                    )
                ) {
                    throw new Error(
                        "web.presentEntry: that userPrefix starts, or starts with, one already registered",
                    );
                }

                this.#presentationClash(part, registered);
                part.presentations.push(registered);
            },
            surfaceComponent: (spec) => {
                open("surfaceComponent");

                const registered = checkComponentSpec(part.module, spec);

                if (part.surfaceComponents.some((each) => each.type === registered.type)) {
                    throw new Error(`web.surfaceComponent: ${registered.type} is registered twice`);
                }

                if (part.surfaceComponents.length >= 20) {
                    throw new Error(
                        "web.surfaceComponent: a module registers 20 components at most",
                    );
                }

                part.surfaceComponents.push(registered);
            },
            publicPage: (handle) => {
                open("publicPage");

                if (typeof handle !== "function") {
                    throw new Error("web.publicPage: give it a function that draws the page");
                }

                if (part.page !== undefined) {
                    throw new Error("web.publicPage: a module has one public page handler");
                }

                part.page = handle;
            },
            links: this.#links(part),
            provide: (service, options) => {
                open("provide");

                if (typeof service !== "object" || service === null) {
                    throw new Error("web.provide: give it an object of what the module offers");
                }

                if (part.service !== undefined) {
                    throw new Error("web.provide: a module provides one service");
                }

                const capability = options?.capability;

                if (
                    options !== undefined &&
                    (typeof capability !== "string" || !CAPABILITY.test(capability))
                ) {
                    throw new Error(
                        "web.provide: use a lowercase capability name of up to 64 letters, digits and hyphens, starting with a letter",
                    );
                }

                if (capability !== undefined) {
                    part.capability = `cap:${capability}`;
                }

                part.service = service;
            },
            use: <T = unknown>(module: string) => {
                if (typeof module !== "string") {
                    throw new Error("web.use: name a module");
                }

                // Only a version that is on: one still loading, or replaced, offers nothing.
                return part.disposed ? undefined : (this.serviceOf(module) as T | undefined);
            },
            onService: (module, listener) => {
                if (typeof module !== "string" || typeof listener !== "function") {
                    throw new Error("web.onService: name a module, and give a function");
                }

                const entry = { module, listener };

                if (part.disposed) {
                    return () => {};
                }

                part.serviceListeners.push(entry);

                return () => {
                    const at = part.serviceListeners.indexOf(entry);

                    if (at >= 0) {
                        part.serviceListeners.splice(at, 1);
                    }
                };
            },
            settings: (fields, options) => {
                open("settings");

                const access = options?.access;

                if (access !== undefined && !ACCESS.has(access)) {
                    throw new Error('web.settings: access is "owner", "steer", or "view"');
                }

                if (part.settings !== undefined) {
                    throw new Error("web.settings: declare a module's settings once");
                }

                part.settings = checkSettings(fields);
                part.settingsAccess = access;
            },
            preferences: (fields) => {
                open("preferences");

                if (part.preferences !== undefined) {
                    throw new Error("web.preferences: declare a module's preferences once");
                }

                part.preferences = checkSettings(fields, "preferences");
            },
            setting: (name) => {
                const field = part.settings?.find((each) => each.name === name);

                if (field === undefined) {
                    throw new Error(
                        `web.setting: ${String(name)} is not one of the module's settings`,
                    );
                }

                return settingValue(field, this.#options.settings?.(part.module) ?? {});
            },
            onSettings: (listener) => {
                if (typeof listener !== "function") {
                    throw new Error("web.onSettings: give it a function");
                }

                if (part.disposed) {
                    return () => {};
                }

                part.settingsListeners.push(listener);

                return () => {
                    const at = part.settingsListeners.indexOf(listener);

                    if (at >= 0) {
                        part.settingsListeners.splice(at, 1);
                    }
                };
            },
            onDispose: (dispose) => {
                if (typeof dispose !== "function") {
                    throw new Error("web.onDispose: give it a function");
                }

                // After it went: at once, and a stop waits for it too.
                if (part.disposed) {
                    this.#track(runDispose(dispose, part, this.#options.log));

                    return;
                }

                part.disposers.push(dispose);
            },
        };

        this.#depthOnWeb(web, seam);
        this.#identities.set(web, part);

        return { part, web: Object.freeze(web) };
    }

    /** The depth members of `web`, each only while its flag is on: with all off, `web` is as in 1.0.0-beta.3. */
    #depthOnWeb(web: ExtensionWeb, seam: DepthWebPart): void {
        const { flags, ownedStores, agentFacets, knots } = this.depth;

        if (flags.ownedStores && ownedStores !== undefined) {
            registerOwnedStoreOnWeb(web, seam, ownedStores);
        }

        if (flags.agentFacets && agentFacets !== undefined) {
            registerAgentFacetOnWeb(web, seam, agentFacets);
        }

        if (flags.universalKnots && knots !== undefined) {
            registerKnotsOnWeb(web, seam, knots);
        }
    }

    /** The loader, not the caller's fields, identifies this version. Available while registering, too. */
    identity(web: ExtensionWeb): string {
        const part = this.#identities.get(web);

        if (
            this.#closed ||
            !part ||
            part.disposed ||
            (!this.#staged.has(part) && this.#parts.get(part.module) !== part)
        ) {
            throw new HttpError(403, "This module is not active.");
        }

        return part.module;
    }

    /** The files of a version that sets up before its files are live (`WebPart.staged`), else undefined. */
    stagedFiles(web: ExtensionWeb): ReadonlyMap<string, Buffer> | undefined {
        const part = this.#identities.get(web);

        return part !== undefined && !part.disposed && this.#staged.has(part)
            ? part.staged
            : undefined;
    }

    /** Under the module's activation fence only. Do not let a legacy commit enter after the drain starts. */
    drainRecordWrites(part: WebPart) {
        const previous = this.#parts.get(part.module);
        const writes = this.#raw.get(part.module);

        if (!writes || (!part.records?.[0]?.token && !previous?.records?.[0]?.token)) {
            return;
        }

        writes.closed = true;

        return {
            ready: Promise.allSettled(writes.pending).then(() => {}),
            release: () => {
                if (this.#raw.get(part.module) === writes) {
                    writes.closed = false;
                }
            },
        };
    }

    /** Only the HTTP dispatcher binds an input to the checked route and the live session. */
    bindRequest(
        input: WebRequest,
        part: WebPart,
        access: WebAccess,
        current: () => User,
        source?: ConversationId,
    ): void {
        const { snapshot, context, commit, method } = input;
        const adopted = part.records?.[0];
        const primary =
            adopted?.token && source !== undefined
                ? trackPrimary(input, source, { token: adopted.token, reader: adopted.reader })
                : undefined;

        // Keep host commits on the existing records fence. Track only the raw capability exposed to handlers.
        if (part.writes) {
            Object.assign(input, { commit: part.writes.track(commit) });
        }

        this.#requests.set(input, {
            part,
            access,
            current,
            source,
            documents: { snapshot, context, commit, method, primary },
        });
    }

    /** Only execute's actual api, for the duration of this tool call. Never accept a copied task or actor. */
    bindRecordTool(
        part: WebPart,
        name: string,
        api: ToolCallRef,
        context: Context,
        readOnly: boolean,
    ) {
        if (!this.#options.recordTool || !part.records?.some((set) => set.tools?.[name])) {
            return;
        }

        const call = this.#options.recordTool(api, name, context);

        this.#recordCalls.set(api, { part, name, readOnly, call });

        return () => {
            this.#recordCalls.delete(api);
            call.close();
        };
    }

    #managedAccess(
        input: WebRequest | ToolCallRef,
        part: WebPart,
        binding: RecordBinding,
        write: boolean,
    ): ManagedAccess {
        const denied = () => new HttpError(403, "This call cannot use these records.");
        const permits = (limit?: "read" | "edit") =>
            limit === "edit" || (!write && limit === "read");

        if (this.#closed || part.disposed || this.#parts.get(part.module) !== part) {
            throw denied();
        }

        const tool = this.#recordCalls.get(input as ToolCallRef);

        if (tool) {
            const sets = linkedCollections(binding);
            const needsOwner = sets.some((set) => !set.reader.grants);

            if (
                tool.part !== part ||
                (write && tool.readOnly) ||
                !permits(binding.tools?.[tool.name]) ||
                sets.some((set) => !set.tools?.[tool.name])
            ) {
                throw denied();
            }

            const access = tool.call.access();

            if (needsOwner && (!access.audience.owner || access.audience.others?.length)) {
                throw denied();
            }

            return access;
        }

        const request = input as WebRequest;
        const user = this.request(request, write ? "steer" : "view");
        const { part: caller, source, documents, access } = this.#requests.get(request)!;
        const own = caller === part;
        const owner = user.role === "owner";

        if (
            (write && documents.method === "GET") ||
            (binding.reader.scope !== "app" && source === undefined) ||
            (!own &&
                (!part.service ||
                    !permits(recordServiceAccess(binding, caller.module, access === "owner"))))
        ) {
            throw denied();
        }

        const manage = own && owner && access === "owner";
        const delegate = own && user.role === "guest";
        const recipientScope = binding.reader.scope === "app" ? undefined : source;

        return {
            ...documents,
            source,
            audience: {
                actor: user.id,
                owner,
                manage,
                declaring: own,
                delegate,
                eligible: (id) => this.#options.recordRecipient?.(id, recipientScope) ?? false,
            },
            delegate,
            viewer: this.#options.recordViewer,
            directory:
                own && binding.reader.grants
                    ? () => this.#options.recordRecipients?.(recipientScope) ?? []
                    : undefined,
            recipients:
                manage && binding.reader.grants
                    ? () => this.#options.recordRecipients?.(recipientScope) ?? []
                    : undefined,
        };
    }

    #recordAccess(input: ConversationWebRequest, web: ExtensionWeb, write: boolean): RecordAccess {
        this.request(input, write ? "steer" : "view", web);
        const source = this.source(input);
        const { documents } = this.#requests.get(input)!;

        if (write && documents.method === "GET") {
            throw new HttpError(
                403,
                "Use the module's conversation route and a non-GET request for changes.",
            );
        }

        return { source, ...documents };
    }

    /** Get the actual actor, not the mutable request payload. Require both a sufficiently narrow route and current access. */
    request(input: WebRequest, access: WebAccess, web?: ExtensionWeb): User {
        const entry = this.#requests.get(input);

        if (
            this.#closed ||
            !entry ||
            this.#parts.get(entry.part.module) !== entry.part ||
            entry.part.disposed ||
            (web !== undefined && this.#identities.get(web) !== entry.part) ||
            !ACCESS.has(access) ||
            narrower(entry.access, access) !== entry.access
        ) {
            throw new HttpError(403, "This extension request is not authorized.");
        }

        const user = entry.current();

        if (!mayUse(user, access)) {
            throw new HttpError(403, "You no longer have access to this extension route.");
        }

        return user;
    }

    /** Only a live conversation route has a source. Recheck visibility, including after a wait. */
    source(input: ConversationWebRequest): ConversationId {
        this.request(input, "view");
        const source = this.#requests.get(input)?.source;

        if (source === undefined) {
            throw new HttpError(403, "This request has no source conversation.");
        }

        return source;
    }

    /** An owner action on a broad route is not an owner-only request. No caller chooses the actor. */
    sharingAccess(
        user: User,
        ownerOnly: boolean,
        documents: Omit<RecordAccess, "source"> & { source?: ConversationId },
    ): ManagedAccess {
        return {
            ...documents,
            audience: {
                actor: user.id,
                owner: user.role === "owner",
                manage: ownerOnly && user.role === "owner",
                eligible: (id) => this.#options.recordRecipient?.(id) ?? false,
            },
            delegate: user.role === "guest",
            viewer: this.#options.recordViewer,
            directory: () => this.#options.recordRecipients?.() ?? [],
        };
    }

    recordBindings(module: string) {
        return this.#parts.get(module)?.records ?? [];
    }

    /** Live module, binding and declaring handle for host-managed record sharing. */
    recordHandle(
        module: string,
        collection: string,
    ): { part: WebPart; binding: RecordBinding; handle: ConversationRecords } | undefined {
        if (this.#closed) {
            return undefined;
        }

        const part = this.#parts.get(module);

        if (!part || part.disposed) {
            return undefined;
        }

        const binding = part.records?.find((each) => each.reader.name === collection);
        const handle = binding && this.#recordHandles.get(binding);

        return binding && handle ? { part, binding, handle } : undefined;
    }

    /** A live module that currently serves a browser module. */
    clientPart(module: string): WebPart | undefined {
        if (this.#closed) {
            return undefined;
        }

        const part = this.#parts.get(module);

        return part && !part.disposed && part.client !== undefined ? part : undefined;
    }

    /**
     * A module's public links: only its own, and only while this version runs. A version that went makes, lists, and ends
     * none, as a turned-off module's links answer nothing.
     */
    #links(part: WebPart): ModuleLinks {
        const store = (what: string): PublicLinks => {
            if (part.disposed) {
                throw new Error(`web.links.${what}: this version of the module has gone`);
            }

            if (!MODULE_NAME.test(part.module)) {
                throw new Error(
                    `web.links.${what}: rename ${part.file}: a module with a web part needs a name of letters, digits, - and _`,
                );
            }

            const links = this.#options.links;

            if (links === undefined) {
                throw new Error(`web.links.${what}: this server keeps no public links`);
            }

            return links;
        };

        return Object.freeze({
            create: async (request) => store("create").create(part.module, request),
            get: async (token) => store("get").get(part.module, token),
            list: async () => store("list").list(part.module),
            end: async (token) => store("end").end(part.module, token),
        } satisfies ModuleLinks);
    }

    /** The page handler of a module that is on, for a public link it made; none while it is off or has none. */
    publicPage(module: string): { part: WebPart; handle: PublicPageHandler } | undefined {
        const part = this.#parts.get(module);

        return part?.page === undefined ? undefined : { part, handle: part.page };
    }

    #send(part: WebPart, event: unknown, data: unknown, options: unknown): void {
        // Never the event as text when it is not text: an object's own `toString` could throw.
        const name = typeof event === "string" ? event.slice(0, 64) : `a ${typeof event}`;
        const problem = (key: string, why: string) =>
            this.#warn(part, key, `web.send(${name}) sent nothing: ${why}`);

        if (typeof event !== "string" || !EVENT.test(event)) {
            return problem("name", "name the event with up to 64 letters, digits, and . _ : -");
        }

        const to = (options as { to?: unknown } | undefined)?.to;

        if (to !== undefined && typeof to !== "string") {
            return problem("to", "`to` is a person's id");
        }

        // A replaced or removed version sends nothing, and says nothing: its timers may still run for a moment.
        if (part.disposed) {
            return;
        }

        if (!part.sealed || this.#parts.get(part.module) !== part) {
            return problem("loading", "send events once the module has loaded");
        }

        if (part.client === undefined) {
            return problem("client", "the module has no browser module to send them to");
        }

        let json: string | undefined;

        try {
            json = JSON.stringify(data ?? null) as string | undefined;
        } catch (error) {
            return problem("json", `its data is not JSON: ${safeDescribe(error)}`);
        }

        if (json === undefined) {
            return problem("json", "its data is not JSON");
        }

        const bytes = Buffer.byteLength(json);

        if (bytes > MAX_EVENT) {
            return problem("size", `its data is larger than ${MAX_EVENT} bytes`);
        }

        // A module that sends without end would fill every tab's queue: past the limit, events are dropped.
        const second = Math.floor(Date.now() / 1000);

        if (part.sending.second !== second) {
            part.sending = { second, events: 0, bytes: 0 };
        }

        if (
            part.sending.events >= MAX_EVENTS_PER_SECOND ||
            part.sending.bytes + bytes > MAX_EVENT_BYTES_PER_SECOND
        ) {
            return problem(
                "rate",
                `more than ${MAX_EVENTS_PER_SECOND} events, or ${MAX_EVENT_BYTES_PER_SECOND} bytes of them, in a second: the rest of each such second is dropped`,
            );
        }

        part.sending.events++;
        part.sending.bytes += bytes;
        this.#options.deliver?.(part, part.client.access, event, JSON.parse(json), to);
    }

    /** A command as registered, checked: its name must not take a built-in command's, or another module's. */
    #checkCommand(part: WebPart, name: unknown, command: unknown): RegisteredCommand {
        if (typeof name !== "string" || !COMMAND_NAME.test(name)) {
            throw new Error(
                `web.command: ${String(name).slice(0, 64)}: a name is up to 64 lowercase letters, digits, - and _, starting with a letter, with at least one - (clock-zone), without the /`,
            );
        }

        if (typeof command !== "object" || command === null) {
            throw new Error(`web.command: /${name}: give it { description, scope, handler }`);
        }

        const { description, args, scope, handler } = command as Partial<ExtensionCommand>;

        if (typeof description !== "string" || description.trim() === "") {
            throw new Error(`web.command: /${name} needs a description`);
        }

        if (args !== undefined && typeof args !== "string") {
            throw new Error(`web.command: /${name}: args is a hint in words, such as "[zone]"`);
        }

        if (description.length > MAX_COMMAND_TEXT || (args?.length ?? 0) > MAX_COMMAND_TEXT) {
            throw new Error(
                `web.command: /${name}: its description and args are ${MAX_COMMAND_TEXT} characters at most`,
            );
        }

        if (part.commands.length >= MAX_COMMANDS) {
            throw new Error(`web.command: a module has ${MAX_COMMANDS} commands at most`);
        }

        if (scope !== "conversation" && scope !== "global") {
            throw new Error(`web.command: /${name}: scope is "conversation" or "global"`);
        }

        if (typeof handler !== "function") {
            throw new Error(`web.command: /${name} needs a handler`);
        }

        if (BUILT_IN_COMMANDS.has(name)) {
            throw new Error(`web.command: /${name} is one of the app's own commands`);
        }

        if (part.commands.some((each) => each.name === name)) {
            throw new Error(`web.command: /${name} is registered twice`);
        }

        this.#clash(part, name);

        return {
            id: randomUUID(),
            file: part.file,
            name,
            description,
            scope,
            handler,
            ...(args === undefined ? {} : { args }),
        };
    }

    /** What runs beside a version once it is live: not what goes in the same step (`with`), but what comes in it. */
    #others(part: WebPart, beside: readonly WebPart[]): WebPart[] {
        return [
            ...[...this.#parts.values()].filter((other) => !part.with.has(other.file)),
            ...beside,
        ];
    }

    /** Throw when another module has a command named `name`: the first one in keeps it. */
    #clash(part: WebPart, name: string, beside: readonly WebPart[] = []): void {
        for (const other of this.#others(part, beside)) {
            if (other.module !== part.module && other.commands.some((each) => each.name === name)) {
                throw new Error(`web.command: ${other.file} already has a command named /${name}`);
            }
        }
    }

    /**
     * Check a version before it installs: another module may have taken one of its commands' names while it loaded.
     * Throws, so the version before stays. `beside`: the other new versions that go live in the same step.
     */
    check(part: WebPart, beside: readonly WebPart[] = []): void {
        if (part.preferences && !part.client) {
            throw new Error("web.preferences: declare a browser module with web.client");
        }

        for (const command of part.commands) {
            this.#clash(part, command.name, beside);
        }

        for (const spec of part.presentations) {
            this.#presentationClash(part, spec, beside);
        }
    }

    /** Throw when another module already presents this kind, or matches this prefix. */
    #presentationClash(
        part: WebPart,
        spec: RegisteredPresentation,
        beside: readonly WebPart[] = [],
    ): void {
        for (const other of this.#others(part, beside)) {
            if (other.module === part.module) {
                continue;
            }

            for (const each of other.presentations) {
                if (each.kind === spec.kind) {
                    throw new Error(
                        `web.presentEntry: ${other.file} already presents ${spec.kind}`,
                    );
                }

                if (
                    spec.userPrefix !== undefined &&
                    each.userPrefix !== undefined &&
                    prefixesOverlap(each.userPrefix, spec.userPrefix)
                ) {
                    throw new Error(
                        `web.presentEntry: ${other.file} already matches messages that userPrefix would`,
                    );
                }
            }
        }
    }

    /** Tell listeners when the presentations open transcripts must use have changed. */
    #notePresentations(
        before: readonly RegisteredPresentation[],
        after: readonly RegisteredPresentation[],
    ): void {
        const left = compilePresentations([{ presentations: before }]);
        const right = compilePresentations([{ presentations: after }]);

        if (!samePresentations(left, right)) {
            this.#options.presentationsChanged?.();
        }
    }

    /** Every installed module's commands, without their handlers. */
    commands(): CommandInfo[] {
        return [...this.#parts.values()].flatMap((part) =>
            part.commands.map(({ handler: _handler, file: _file, ...info }) => info),
        );
    }

    /** How every module that is on shows its own inputs. Empty when none do. */
    /** The surface components of the modules that are on, by type (`surfaces/components.ts` reads them). */
    surfaceComponents(): ReadonlyMap<string, RegisteredComponent> {
        const found = new Map<string, RegisteredComponent>();

        for (const part of this.#parts.values()) {
            for (const each of part.surfaceComponents) {
                found.set(each.type, each);
            }
        }

        return found;
    }

    presentations(): EntryPresentations {
        if (this.#presentations === undefined) {
            const compiled = compilePresentations(this.#parts.values());

            this.#presentations = compiled.byKind.size === 0 ? EMPTY_PRESENTATIONS : compiled;
        }

        return this.#presentations;
    }

    /** One command by its id: the very version a browser chose, never another module's or a newer version's. */
    command(id: string): RegisteredCommand | undefined {
        for (const part of this.#parts.values()) {
            const found = part.commands.find((each) => each.id === id);

            if (found !== undefined) {
                return found;
            }
        }

        return undefined;
    }

    /** Log a problem with a module's use of `web`, once per version and kind, so a loop does not fill the log. */
    #warn(part: WebPart, key: string, message: string): void {
        if (part.warned.has(key)) {
            return;
        }

        part.warned.add(key);
        this.#options.log?.(`${part.file}: ${message}`);
    }

    /** The module installed, with these tools: what it registered replaces what its previous version had. */
    commit(part: WebPart, tools: readonly string[] = []): void {
        this.place([{ part, tools }])((run) => run());
    }

    /**
     * Put one or several modules that changed in one step in their places. It runs no module's code. What it gives back
     * does: cleanups, listeners, and what tabs hear, each through `each`. So nobody can meet a new version of one beside
     * the version before of another.
     */
    place(
        versions: readonly { part: WebPart; tools: readonly string[] }[],
    ): (each: (run: () => void) => void) => void {
        const parts = versions.map(({ part }) => part);

        for (const { part, tools } of versions) {
            part.sealed = true;
            part.tools = [...tools];
            this.#staged.delete(part);
        }

        // Loaded while the server stopped: it goes at once.
        if (this.#closed) {
            return (each) => {
                for (const part of parts) {
                    each(() => void this.#dispose(part));
                }
            };
        }

        const groupId = parts.length > 1 ? ++this.#groupId : undefined;
        const previous = parts.map((part) => this.#parts.get(part.module));
        const changed = this.#trackProviders(
            ...parts.flatMap((part, at) => [previous[at]?.capability, part.capability]),
        );

        for (const [at, part] of parts.entries()) {
            if (part.client !== undefined) {
                const generation = (this.#generations.get(part.module) ?? 0) + 1;

                this.#generations.set(part.module, generation);
                this.#published.set(part.module, { disks: new Set(), again: 0 });

                // A staged one keeps the address where a tab tried it, so that the tab imports it once.
                const rev = this.#nextRev(part.module, part.client.disk);

                part.client.rev = part.staged === undefined ? rev : part.client.rev;
                part.client.groupId = groupId;
            }

            if (part.capability !== undefined) {
                const before = previous[at];

                // Keep the place of a successful reload. Changing roles queues behind the current provider.
                part.serviceOrder =
                    before?.capability === part.capability
                        ? before.serviceOrder
                        : ++this.#serviceOrder;
            }

            // Old requests keep the closed gate even if the dispatcher binds them after this switch.
            const writes = this.#raw.get(part.module);

            part.writes = !writes || writes.closed ? new RawWrites() : writes;
            this.#raw.set(part.module, part.writes);
            // Kept even when it added nothing to the app: cleanups it adds later run when it goes.
            this.#parts.set(part.module, part);
        }

        this.#presentations = undefined;

        const listed = parts.flatMap((part, at) =>
            clientKey(previous[at]) === clientKey(part) ? [] : [previous[at], part],
        );
        const pairs = parts.map((part, at) => ({ part, before: previous[at] }));

        return (each) => {
            for (const { part } of pairs) {
                each(() => this.#rewatch(part));
            }

            for (const { before } of pairs) {
                if (before !== undefined) {
                    each(() => void this.#dispose(before));
                }
            }

            if (listed.length > 0) {
                each(() => this.#changed(...listed));
            }

            // An edit to the fields or defaults need not change the browser file.
            for (const { part, before } of pairs) {
                if (
                    before &&
                    JSON.stringify(before.preferences) !== JSON.stringify(part.preferences)
                ) {
                    each(() => this.preferencesChanged(part.module));
                }
            }

            if ([...previous, ...parts].some((part) => (part?.commands.length ?? 0) > 0)) {
                each(() => this.#options.commandsChanged?.());
            }

            each(() =>
                this.#notePresentations(
                    previous.flatMap((part) => part?.presentations ?? []),
                    parts.flatMap((part) => part.presentations),
                ),
            );

            for (const { part, before } of pairs) {
                if (before?.service !== undefined || part.service !== undefined) {
                    each(() => this.#serviceChanged(part.module));
                }
            }

            each(changed);
        };
    }

    /** The version of a module that runs now. */
    live(file: string): WebPart | undefined {
        const part = this.#parts.get(moduleName(file));

        return part?.file === file ? part : undefined;
    }

    /** Only notify when the selected version changes. Changes to a standby provider are invisible. */
    #trackProviders(...names: (string | undefined)[]): () => void {
        const before = new Map<string, WebPart | undefined>();

        for (const name of names) {
            if (name !== undefined) {
                before.set(name, this.#provider(name));
            }
        }

        return () => {
            for (const [name, previous] of before) {
                const next = this.#provider(name);

                if (previous !== next) {
                    this.#serviceChanged(name);

                    // Plan needs a fresh hello too, but only the command knows whether its hook can run.
                    if (
                        (!previous || !next) &&
                        (name === "cap:plan" || CLIENT_FEATURES.includes(name.slice(4)))
                    ) {
                        this.#options.changed?.("all");
                    }
                }
            }
        };
    }

    /** Tell the modules that listen that a module's service came, changed, or went. */
    #serviceChanged(module: string): void {
        for (const part of this.#parts.values()) {
            for (const entry of [...part.serviceListeners]) {
                if (entry.module !== module || part.disposed) {
                    continue;
                }

                try {
                    entry.listener();
                } catch (error) {
                    this.#options.log?.(
                        `${part.file}: web.onService(${module}) failed: ${safeDescribe(error)}`,
                    );
                }
            }
        }

        this.#options.serviceChanged?.(module);
    }

    /** The owner changed a module's settings: its version that is on hears it, and the tabs that may read them. */
    settingsChanged(module: string): void {
        const part = this.#parts.get(module);
        const access = this.settingsAccess(module);

        if (part !== undefined && access !== undefined) {
            this.#options.deliver?.(part, access, "pocket:settings", null);
        }

        for (const listener of [...(part?.settingsListeners ?? [])]) {
            try {
                listener();
            } catch (error) {
                this.#options.log?.(`${part!.file}: web.onSettings failed: ${safeDescribe(error)}`);
            }
        }
    }

    /** Personal changes go only to this person's tabs. A change to the declaration goes to all its clients. */
    preferencesChanged(module: string, to?: string): void {
        const part = this.#parts.get(module);

        if (part?.client !== undefined) {
            this.#options.deliver?.(part, part.client.access, "pocket:preferences", null, to);
        }
    }

    /** The browser module's preference fields, only for its audience. */
    preferencesOf(module: string, user: User): SettingField[] | undefined {
        const part = this.#parts.get(module);

        return part?.client && mayUse(user, part.client.access) ? part.preferences : undefined;
    }

    /** Lookup never aliases module identity. Capability selection is local to service discovery. */
    #provider(name: string, unique = false): WebPart | undefined {
        if (this.#closed) {
            return undefined;
        }

        if (!name.startsWith("cap:")) {
            const part = this.#parts.get(name);

            return part?.service === undefined ? undefined : part;
        }

        let selected: WebPart | undefined;

        for (const part of this.#parts.values()) {
            if (part.capability !== name) {
                continue;
            }

            if (unique && selected) {
                throw new HttpError(
                    409,
                    `ambiguous provider for ${name}. Turn on only one of ${selected.file} and ${part.file}.`,
                );
            }

            if (!selected || part.serviceOrder < selected.serviceOrder) {
                selected = part;
            }
        }

        return selected;
    }

    /** A dependency check can require one live match. Ordinary calls keep the first and allow fallback. */
    provider(name: string, options?: { unique: boolean }): string | undefined {
        return this.#provider(name, options?.unique)?.module;
    }

    /** What an installed module offers, if it is on. */
    serviceOf(module: string): unknown {
        return this.#provider(module)?.service;
    }

    /** For hello only. Do not use for grants, policy, ownership or extension lookups. */
    clientExtensions(extensions: readonly string[]): string[] {
        const names = new Set(extensions);

        for (const feature of CLIENT_FEATURES) {
            if (this.provider(`cap:${feature}`) !== undefined) {
                names.add(`pocket-${feature}`);
            }
        }

        return [...names];
    }

    /** The settings a module that is on declares, for the owner's sheet and its browser module. */
    settingsOf(module: string): SettingField[] | undefined {
        return this.#parts.get(module)?.settings;
    }

    /**
     * Who besides the owner may read a module's settings, secrets left out, and hears that they changed: whoever its
     * browser module is for, or fewer when the module says so (`web.settings(fields, { access })`), never more. To
     * load a screen is not to read its settings. Undefined without a browser module: only the owner.
     */
    settingsAccess(module: string): WebAccess | undefined {
        const part = this.#parts.get(module);
        const client = part?.client?.access;

        return client && narrower(client, part?.settingsAccess ?? client);
    }

    /** Whom a version reaches, with the names it has. */
    reach(part: WebPart, names: { extensions: string[]; tools: string[] }, pip: boolean) {
        const routes: Record<string, WebAccess> = {};
        const facet = (part.depth.get(FACET_KEY) as FacetRegistration | undefined)?.facet;

        for (const route of part.routes) {
            // The names of its parameters do not tell two routes apart.
            routes[`${route.method} ${route.path.replace(/:[^/]+/g, ":id")}`] = route.access;
        }

        return {
            routes,
            ...(part.client === undefined ? {} : { client: part.client.access }),
            ...(part.client?.transcript && { transcript: true as const }),
            ...(part.client?.editor && { editor: true as const }),
            ...(part.client?.screens && { screens: true as const }),
            page: part.page !== undefined,
            pip,
            commands: part.commands
                .filter((command) => command.scope === "conversation")
                .map((command) => `/${command.name}`),
            ...names,
            ...(part.service !== undefined && { provides: part.capability ?? part.module }),
            ...(facet !== undefined && {
                facet: {
                    services: [...facet.options.services],
                    ...(facet.options.subagents && { subagents: true as const }),
                },
            }),
        };
    }

    /**
     * The address of a staged version's browser module, for the owner's tab that tries it. It is the one that it has once
     * it is live. Until then only the owner can read it, and no list names it. None when it has no browser module.
     */
    staged(part: WebPart): string | undefined {
        return part.client === undefined ? undefined : addressOf(part.module, part.client);
    }

    /** Whether a file, by its path beside the module, is one that a version's browser module serves. */
    serves(part: WebPart, path: string): boolean {
        const { client } = part;

        return (
            client !== undefined &&
            (client.folder
                ? path.startsWith(`${client.name}/`) &&
                  client.files.has(path.slice(client.name.length + 1))
                : path === client.name)
        );
    }

    /**
     * The files of a staged version are in place: keep them as each other version's are. Throws when they are not the
     * ones that were tried.
     */
    settle(part: WebPart): void {
        const { client } = part;

        if (client === undefined) {
            return;
        }

        const tried = { files: client.files, partial: client.partial };

        // It was made aside, and needs its files no more.
        part.staged = new Map();
        this.#keep(part, client);

        if (!sameFiles(client, tried)) {
            throw new HttpError(409, "The browser module's files changed meanwhile.");
        }
    }

    /**
     * Whether the browser module that runs is these files, by path beside the module and their digests: all that it can
     * serve is known, and nothing newer is on disk.
     */
    runs(file: string, digests: Readonly<Record<string, string>>): boolean {
        const part = this.#parts.get(moduleName(file));
        const client = part?.client;

        if (client === undefined) {
            return part === undefined || part.file === file;
        }

        const under = client.folder ? `${client.name}/` : "";
        const known = Object.keys(digests).filter(
            (path) =>
                (client.folder ? path.startsWith(under) : path === client.name) &&
                WEB_FILE_TYPES[extname(path).toLowerCase()] !== undefined,
        );

        return (
            part!.file === file &&
            !client.partial &&
            known.length === client.files.size &&
            known.every(
                (path) => client.files.get(path.slice(under.length))?.sha256 === digests[path],
            )
        );
    }

    /**
     * Whether a call comes from a page of another load of the module than the one that answers. `load` is what the page
     * says of itself: it is no authority, and an older client says nothing. Only a version that went live as a whole
     * asks: after a save, a page can go on with the new routes as before.
     */
    outdated(part: WebPart, load: unknown): boolean {
        return (
            part.staged !== undefined &&
            part.client !== undefined &&
            typeof load === "string" &&
            load !== part.client.rev.split("-", 1)[0]
        );
    }

    /** The module failed to load: what it registered goes, and the version before stays. */
    discard(part: WebPart): void {
        part.sealed = true;
        this.#staged.delete(part);
        void this.#dispose(part);
    }

    /** The module was turned off or deleted. */
    remove(file: string): void {
        const part = this.#parts.get(moduleName(file));

        if (part === undefined || part.file !== file) {
            return;
        }

        const changed = this.#trackProviders(part.capability);

        this.#parts.delete(part.module);
        this.#presentations = undefined;
        void this.#dispose(part, "off");

        if (part.client !== undefined) {
            this.#changed(part);
        }

        if (part.commands.length > 0) {
            this.#options.commandsChanged?.();
        }

        this.#notePresentations(part.presentations, []);

        if (part.service !== undefined) {
            this.#serviceChanged(part.module);
        }

        changed();
    }

    /**
     * The route a request from `user` to `module` means, the methods its path takes when none matches, or none. Only the
     * routes `user` may use count: of the others they learn nothing, not even that they are there. Of the routes that
     * match, the most specific wins: a fixed part before a `:name` part, from the left.
     */
    match(
        module: string,
        method: string,
        path: readonly string[],
        user: Pick<User, "role" | "sessions">,
    ): RouteMatch | undefined {
        const part = this.#parts.get(module);

        if (part === undefined) {
            return undefined;
        }

        const found = part.routes.flatMap((route) => {
            const params = mayUse(user, route.access) ? matchPath(route.segments, path) : undefined;

            return params === undefined ? [] : [{ route, params }];
        });

        if (found.length === 0) {
            return undefined;
        }

        const best = found
            .filter((each) => each.route.method === method)
            .sort((a, b) => specificity(a.route).localeCompare(specificity(b.route)))[0];

        return best === undefined
            ? { allow: [...new Set(found.map((each) => each.route.method))] }
            : { route: best.route, part, params: best.params };
    }

    /**
     * The browser modules someone's tabs load: each module's name, title, and address, and whether it is the app's own.
     * Only one that is `shipped` may be a default of the app, or stand in for one of its `core:` items.
     */
    clients(user: Pick<User, "role" | "sessions">): {
        module: string;
        title: string;
        url: string;
        groupId?: number;
        shipped?: true;
        transcript?: WebAccess;
        editor?: WebAccess;
        screens?: WebAccess;
        locked?: true;
        edit?: { revision: string };
        preferences?: boolean;
    }[] {
        return [...this.#parts.values()]
            .filter((part) => part.client !== undefined && mayUseClient(part, user))
            .map((part) => ({
                module: part.module,
                title: part.title,
                url: addressOf(part.module, part.client!),
                ...(part.client!.groupId && { groupId: part.client!.groupId }),
                ...(isShipped(part) ? { shipped: true as const } : {}),
                // Its screens and code stay as installed (`EDIT_LOCKED`).
                ...(isShipped(part) && editRefusal(part.file) !== undefined
                    ? { locked: true as const }
                    : {}),
                ...(part.edit ? { edit: { revision: part.edit.revision } } : {}),
                ...(part.client!.transcript && mayUse(user, part.client!.access)
                    ? { transcript: part.client!.access }
                    : {}),
                ...(part.client!.screens && mayUse(user, part.client!.access)
                    ? { screens: part.client!.access }
                    : {}),
                ...(part.client!.editor && mayUse(user, part.client!.access)
                    ? { editor: part.client!.access }
                    : {}),
                ...(part.preferences && mayUse(user, part.client!.access)
                    ? { preferences: true }
                    : {}),
            }));
    }

    /**
     * A file of a module's browser module that someone may load, by its path under the module's address, with its type;
     * none for anything else. A folder serves its own regular files of the web types, never hidden ones or
     * `node_modules`, and nothing reached through a link: a link could lead to a file those rules leave out, or out of
     * the folder. It is the file that belongs to the running version, also when the disk has a newer one. With `rev`,
     * only at the address of that version.
     */
    file(
        module: string,
        path: readonly string[],
        user: Pick<User, "role" | "sessions">,
        rev?: string,
    ): ServedFile | undefined {
        const tried =
            rev === undefined || user.role !== "owner" || user.sessions !== undefined
                ? undefined
                : [...this.#staged].find(
                      (each) =>
                          each.module === module &&
                          each.staged !== undefined &&
                          each.client?.rev === rev,
                  );
        const part = tried ?? this.#parts.get(module);
        const client = part?.client;

        if (
            part === undefined ||
            client === undefined ||
            !mayUseClient(part, user) ||
            path.length === 0 ||
            (rev !== undefined && rev !== client.rev)
        ) {
            return undefined;
        }

        if (
            path.some(
                (each) =>
                    each === "" ||
                    each.startsWith(".") ||
                    each === "node_modules" ||
                    each.includes("\\") ||
                    each.includes("\0"),
            )
        ) {
            return undefined;
        }

        const type = WEB_FILE_TYPES[extname(path.at(-1)!).toLowerCase()];

        if (
            type === undefined ||
            (!client.folder && (path.length > 1 || path[0] !== client.entry))
        ) {
            return undefined;
        }

        const kept = client.files.get(path.join("/"));

        if (kept?.bytes !== undefined) {
            return { ...kept, type, ...(tried === undefined ? {} : { tried: true }) };
        }

        // Never what is on disk in its place.
        if (tried !== undefined) {
            return undefined;
        }

        try {
            // The file or folder itself, right beside the module, then the file in it, with no link on the way.
            const root = join(realpathSync(part.directory), client.name);
            const wanted = client.folder ? join(root, ...path) : root;
            const file = realpathSync(client.folder ? join(client.root, ...path) : client.root);

            const stats = statSync(file);

            // The file as checked, which the one opened must be: a folder on the way swapped for a link after this check
            // would lead to another file.
            if (!isItself(part.directory, client) || file !== wanted || !stats.isFile()) {
                return undefined;
            }

            const found = { file, type, dev: stats.dev, ino: stats.ino };

            // Of an edit, only the bytes that the owner allowed.
            if (part.edit !== undefined) {
                const name = client.folder ? [client.name, ...path].join("/") : client.name;
                const sha256 = part.edit.hashes.get(name);

                return sha256 === undefined ? undefined : { ...found, sha256 };
            }

            // A disk that ignores case (macOS, Windows) finds a file by another spelling of its name too.
            const known =
                kept ??
                client.files.get(
                    relative(realpathSync.native(client.root), realpathSync.native(file))
                        .split(sep)
                        .join("/"),
                );

            if (known !== undefined) {
                return known.bytes === undefined
                    ? { ...found, sha256: known.sha256 }
                    : { ...known, type };
            }

            // One that no version has: past the limits, or too large, which the answer then says. Any other is new on
            // disk, and waits for its version.
            return client.partial || stats.size > MAX_FILE_BYTES ? found : undefined;
        } catch {
            return undefined;
        }
    }

    /** What a module's web part has, for the Extensions sheet. */
    describe(file: string):
        | {
              routes: string[];
              client?: WebAccess;
              transcript?: true;
              editor?: true;
              screens?: true;
              access: WebAccess;
              commands: string[];
              publicPage: boolean;
              service: boolean;
              settings: boolean;
              preferences: boolean;
          }
        | undefined {
        const part = this.#parts.get(moduleName(file));

        if (part === undefined || part.file !== file || part.empty) {
            return undefined;
        }

        // The widest of its routes' and its browser module's: who can reach any of it.
        const reach: WebAccess[] = [
            ...part.routes.map((route) => route.access),
            ...(part.client === undefined ? [] : [part.client.access]),
        ];
        const access = (["view", "steer"] as const).find((each) => reach.includes(each)) ?? "owner";

        return {
            routes: part.routes.map((route) => `${route.method} ${route.path}`),
            ...(part.client === undefined ? {} : { client: part.client.access }),
            ...(part.client?.transcript && { transcript: true }),
            ...(part.client?.editor && { editor: true }),
            ...(part.client?.screens && { screens: true }),
            access,
            commands: part.commands.map((command) => `${command.scope} /${command.name}`),
            publicPage: part.page !== undefined,
            service: part.service !== undefined,
            settings: part.settings !== undefined,
            preferences: part.preferences !== undefined,
        };
    }

    /** While an update moves Pi Pocket's checkout, browser modules' edits reach no tab: the restart after it does. */
    #paused = false;

    pause(paused: boolean): void {
        this.#paused = paused;

        if (paused) {
            for (const timer of this.#timers.values()) {
                clearTimeout(timer);
            }

            this.#timers.clear();
        } else {
            this.#recheckAll();
        }
    }

    /** Look again at browser modules' files when they change: a new version reaches the tabs. */
    watch(): void {
        this.#watching = true;

        for (const part of this.#parts.values()) {
            this.#rewatch(part);
        }

        this.#recheckAll();
    }

    /** What changed while nobody looked: tabs get the files that are kept, not those on disk. */
    #recheckAll(): void {
        for (const part of this.#parts.values()) {
            this.#recheck(part);
        }
    }

    /** The loader is done with a module: an edit of its browser module that waited, or came meanwhile, can go live. */
    look(file: string): void {
        const part = this.#parts.get(moduleName(file));

        if (part?.file === file) {
            this.#recheck(part);
        }
    }

    /** Release directory handles without disposing the installed browser modules. */
    stopWatching(): void {
        this.#watching = false;

        for (const part of this.#parts.values()) {
            for (const { watcher } of part.watchers.values()) {
                watcher.close();
            }

            part.watchers.clear();
        }
    }

    /** Something changed in a folder of modules: a browser module that is that file or folder has a new version. */
    touched(directory: string, name: string): void {
        for (const part of this.#parts.values()) {
            const client = part.client;

            if (client !== undefined && client.root === join(directory, name)) {
                this.#recheck(part);
            }
        }
    }

    /**
     * The server stops: the cleanups of every version run, the ones in force and the ones still loading. Settles once
     * they all finished, the ones that wait included, and the ones of versions that went before still running.
     */
    close(): Promise<void> {
        this.#closed = true;

        const running = [...this.#parts.values(), ...this.#staged].map((part) =>
            this.#dispose(part),
        );

        this.#parts.clear();
        this.#presentations = undefined;
        this.#staged.clear();

        return this.#settled(running);
    }

    /** Wait for these cleanups and every other still running, also those a cleanup adds as it runs, until none is left. */
    async #settled(running: Promise<void>[]): Promise<void> {
        await Promise.allSettled(running);

        while (this.#settling.size > 0) {
            await Promise.allSettled([...this.#settling]);
        }
    }

    /** Tell the tabs of the people who load either part's browser module. */
    #changed(...parts: (WebPart | undefined)[]): void {
        if (parts.some((part) => part !== undefined && isShippedScreen(part))) {
            // The access filter cannot select session-invited users, so refresh every tab list.
            this.#options.changed?.("all");

            return;
        }

        const access = parts.flatMap((part) => (part?.client ? [part.client.access] : []));

        if (access.length > 0) {
            this.#options.changed?.(access);
        }
    }

    /** Keep the browser module's files as they are now, for the version that goes live with them. */
    #keep(part: WebPart, client: Client): void {
        // A version of the owner's edit has its own digests, and its files never change.
        if (part.edit !== undefined) {
            client.disk = revision(client.root, client.folder).disk;

            return;
        }

        const room = (this.#options.maxKeptBytes ?? MAX_KEPT_BYTES) - this.#keptBytes(part.module);
        const { disk, partial, files } = this.#read(part, client, room);

        Object.assign(client, { disk, partial, files });
    }

    /** The same for a version whose files are not in place yet, at the address that it goes live with. */
    #keepStaged(part: WebPart, client: Client, staged: StagedFiles): void {
        const under = client.folder ? `${client.name}/` : "";
        const files = new Map<string, KeptFile>();
        let room = (this.#options.maxKeptBytes ?? MAX_KEPT_BYTES) - this.#keptBytes("");

        for (const [path, bytes] of staged) {
            if (
                (client.folder ? path.startsWith(under) : path === client.name) &&
                WEB_FILE_TYPES[extname(path).toLowerCase()] !== undefined
            ) {
                room -= bytes.length;
                files.set(path.slice(under.length), {
                    file: join(part.directory, ...path.split("/")),
                    dev: 0,
                    ino: 0,
                    sha256: createHash("sha256").update(bytes).digest("hex"),
                    bytes,
                });
            }
        }

        if (room < 0) {
            throw new Error(
                "its browser module is too large to try beside the one that runs: edit it in place",
            );
        }

        // Nothing of the files is in it, and it never comes again: a tab keeps what it imported from an address.
        const load = (this.#generations.get(part.module) ?? 0) + 1;

        client.rev = `${load}-s${randomUUID().replaceAll("-", "").slice(0, 16)}`;
        client.files = files;
    }

    /**
     * The browser module's files as they are on disk: the bytes of those that fit in `room`, and each one's digest.
     * `incomplete`: one of them, or a folder, could not be read, so `files` does not say all.
     */
    #read(part: WebPart, client: Client, room: number): FilesRead {
        return finish(this.#reading(part, client, room));
    }

    /** `#read`, a file at a time. `saw` gets each file's `markOf`, from before it was read. */
    *#reading(
        part: WebPart,
        client: Client,
        room: number,
        saw: (path: string, mark: string) => void = () => {},
    ): Generator<undefined, FilesRead> {
        const files = new Map<string, KeptFile>();
        let missed = false;

        if (!isItself(part.directory, client)) {
            return { disk: "gone", files, partial: false, incomplete: false };
        }

        const root = realpathSync(client.root);

        const found = yield* walkFiles(client.root, client.folder, (path, stats) => {
            const { dev, ino } = stats;
            const inside = relative(client.root, path);
            const file = join(root, inside);

            saw(path, markOf(stats));

            try {
                // A folder on the way became a link: not one of its files.
                if (realpathSync(path) !== file) {
                    missed = true;

                    return;
                }

                const bytes = readChecked({ file, dev, ino }, MAX_FILE_BYTES);
                const fits = bytes.length <= room;

                if (fits) {
                    room -= bytes.length;
                }

                files.set(client.folder ? inside.split(sep).join("/") : client.entry, {
                    file,
                    dev,
                    ino,
                    sha256: createHash("sha256").update(bytes).digest("hex"),
                    ...(fits ? { bytes } : {}),
                });
            } catch {
                // Gone or replaced since: its version is another one, which the next look finds.
                missed = true;
            }
        });

        return { ...found, files, incomplete: found.incomplete || missed };
    }

    /**
     * Whether the files on disk are those of the version that runs, at the address `url`. It only reads: no watch, no
     * timer, no address, and nothing kept changes. "unknown" when it cannot tell, or a look at them is still to come.
     * Others can work between its steps: a file that changed after its bytes were compared counts as "stale".
     */
    *probing(file: string): Generator<undefined, SourceProbe> {
        const part = this.#parts.get(moduleName(file));
        const client = part?.client;

        if (part === undefined || client === undefined || !this.#tracked(part, file)) {
            return { state: "unknown" };
        }

        const { rev } = client;
        const marks = new Map<string, string>();
        const now = yield* this.#reading(part, client, 0, (path, mark) => marks.set(path, mark));

        if (now.incomplete || now.partial) {
            return { state: "unknown" };
        }

        // The bytes kept can be another version's by now: `rev` says so.
        if (client.rev === rev && !sameFiles(now, client)) {
            return { state: "stale" };
        }

        let moved = false;
        let found = 0;
        const again = yield* walkFiles(client.root, client.folder, (path, stats) => {
            found++;
            moved ||= marks.get(path) !== markOf(stats);
        });

        if (again.incomplete || again.partial) {
            return { state: "unknown" };
        }

        if (moved || found !== marks.size || client.rev !== rev) {
            return { state: "stale" };
        }

        return this.#tracked(part, file) && !this.#timers.has(part)
            ? { state: "current", url: addressOf(part.module, client) }
            : { state: "unknown" };
    }

    /** Whether `part` is the version of a drop-in that runs, all of it tracked, with no other on its way. */
    #tracked(part: WebPart, file: string): boolean {
        return (
            !this.#closed &&
            !this.#paused &&
            part.file === file &&
            this.#parts.get(part.module) === part &&
            !part.disposed &&
            part.edit === undefined &&
            part.client?.partial === false &&
            ![...this.#staged].some((each) => each.module === part.module)
        );
    }

    /**
     * Its server's part is byte for byte the one on disk, and it is applied again: "same" when its browser module is
     * too, which then stays as it is, in the tabs too. An edit of it goes live now ("edited"). None when only a load
     * can say what holds: it is gone, or its bytes changed with no trace in its address.
     */
    reapply(file: string): "same" | "edited" | undefined {
        const part = this.#parts.get(moduleName(file));
        const client = part?.client;

        if (part?.file !== file) {
            return undefined;
        }

        if (client === undefined) {
            return "same";
        }

        const now = this.#read(part, client, 0);

        if (!now.files.has(client.entry)) {
            return undefined;
        }

        if (sameFiles(now, client)) {
            // Files that were only touched, or saved as they were: the watches need no look at them either.
            client.disk = now.disk;
            this.#recheck(part);

            return "same";
        }

        if (now.disk === client.disk) {
            return undefined;
        }

        this.#publish(part, client);

        return "edited";
    }

    /** The browser module's files on disk go live, at a new address, with the server's part that runs. */
    #publish(part: WebPart, client: Client): void {
        this.#keep(part, client);
        client.rev = this.#nextRev(part.module, client.disk);
        delete client.groupId;
        this.clientChanged();
        this.#changed(part);
    }

    /**
     * The version in the address of files that go live now: the load, then `disk`. Other bytes can have the size and time
     * of earlier ones, and a tab keeps what it imported from an address: one that this load had already, or may have
     * had, gets a number too. So an unchanged module mostly keeps its address across a restart, and tabs their page.
     */
    #nextRev(module: string, disk: string): string {
        const rev = `${this.#generations.get(module)}-${disk}`;
        const published = this.#published.get(module)!;

        if (published.disks.size < MAX_KNOWN_VERSIONS && !published.disks.has(disk)) {
            published.disks.add(disk);

            return rev;
        }

        return `${rev}-${++published.again}`;
    }

    /** The bytes kept for the other modules, also for their versions still loading. */
    #keptBytes(except: string): number {
        const kept = new Set<KeptFile>();

        for (const part of [...this.#parts.values(), ...this.#staged]) {
            if (part.module !== except) {
                for (const file of part.client?.files.values() ?? []) {
                    kept.add(file);
                }
            }
        }

        return [...kept].reduce((sum, file) => sum + (file.bytes?.length ?? 0), 0);
    }

    #recheck(part: WebPart): void {
        if (
            this.#paused ||
            !this.#watching ||
            part.edit !== undefined ||
            this.holdSave?.(part.file) !== undefined
        ) {
            return;
        }

        clearTimeout(this.#timers.get(part));
        this.#timers.set(
            part,
            setTimeout(() => {
                this.#timers.delete(part);
                const client = part.client;

                if (client === undefined || this.#parts.get(part.module) !== part) {
                    return;
                }

                // Watch first, then look: an edit after the look is seen by the new watches.
                this.#rewatch(part);

                const whole = isItself(part.directory, client);
                const disk = whole ? revision(client.root, client.folder).disk : "gone";

                // Its server's part changed too, or did not load: the loader looks again when that part is done.
                if (disk === client.disk || !this.runsLatest(part.file)) {
                    return;
                }

                // Replaced by a link, or gone: nothing of it is served now, and the owner should know why.
                if (!whole && !part.warned.has("client gone")) {
                    const message = `${part.file}: its browser module ${client.name} is gone or became a link: tabs cannot load it until it is a file or folder again`;

                    // The owner's notice goes to the log too: once is enough.
                    part.warned.add("client gone");

                    if (this.#options.warn === undefined) {
                        this.#options.log?.(message);
                    } else {
                        this.#options.warn(message);
                    }
                }

                // The check before it goes live, bound to it: the files it read are the approved ones once published.
                const published =
                    this.gateBrowser === undefined ? () => {} : this.gateBrowser(part.file);

                if (published === undefined) {
                    return;
                }

                this.#publish(part, client);
                published();
            }, 150),
        );
    }

    /**
     * Watch a browser module's folder and the folders in it, each on its own: a recursive watch would walk and watch
     * everything, `node_modules` included. Keep the watch as long as it is the same folder: on macOS replacing even a
     * single watch can lose events on other watches, including an edit of a helper just after the browser part went live.
     */
    #rewatch(part: WebPart): void {
        const client = part.client;

        if (
            !this.#watching ||
            part.disposed ||
            // A version of an edit never changes.
            part.edit !== undefined ||
            client?.folder !== true ||
            this.#parts.get(part.module) !== part
        ) {
            return;
        }

        const wanted = folders(client.root);

        for (const [folder, { identity, watcher }] of part.watchers) {
            if (wanted.get(folder) !== identity) {
                part.watchers.delete(folder);
                watcher.close();
            }
        }

        for (const [folder, identity] of wanted) {
            if (part.watchers.has(folder)) {
                continue;
            }

            try {
                const watcher = watch(folder);
                const current = () => part.watchers.get(folder)?.watcher === watcher;

                watcher.on("change", () => {
                    if (current()) {
                        this.#recheck(part);
                    }
                });
                // Try again on the next check, not in a loop on a persistent error. Late events belong to the old watch.
                watcher.on("error", () => {
                    if (current()) {
                        part.watchers.delete(folder);
                        watcher.close();
                    }
                });
                watcher.on("close", () => {
                    if (current()) {
                        part.watchers.delete(folder);
                    }
                });
                part.watchers.set(folder, { identity, watcher });
            } catch (error) {
                this.#warn(
                    part,
                    `watch ${folder}`,
                    `its browser module is not reloaded when ${folder} is edited: ${safeDescribe(error)}`,
                );
            }
        }
    }

    /** A version goes: its watches stop and its cleanups run. Settles once the ones that wait finished too. */
    #dispose(
        part: WebPart,
        reason: DisposeReason = this.#closed ? "stop" : "reload",
    ): Promise<void> {
        if (part.disposed) {
            return Promise.resolve();
        }

        part.disposed = true;
        part.reason = reason;
        part.serviceListeners.length = 0;
        part.settingsListeners.length = 0;

        for (const { watcher } of part.watchers.values()) {
            watcher.close();
        }

        part.watchers.clear();
        clearTimeout(this.#timers.get(part));
        this.#timers.delete(part);

        // Old code can hold on to its version for long: not to its files too.
        part.staged &&= new Map();

        if (part.client !== undefined) {
            part.client.files = new Map();
        }

        // Last registered first, as cleanups nest.
        const running = part.disposers
            .splice(0)
            .reverse()
            .map((dispose) => runDispose(dispose, part, this.#options.log));

        if (this.loaderHooks !== undefined) {
            running.push(this.loaderHooks.moduleDisposed(part.module, part.file, reason));
        }

        return this.#track(Promise.allSettled(running).then(() => {}));
    }

    /** Keep a cleanup's promise until it settles: a stop that comes meanwhile waits for it. */
    #track(settled: Promise<void>): Promise<void> {
        this.#settling.add(settled);
        void settled.then(() => this.#settling.delete(settled));

        return settled;
    }
}

/** Run a cleanup, which may wait: never throws, and what fails goes to the log. */
function runDispose(
    dispose: Dispose,
    part: WebPart,
    log?: (message: string) => void,
): Promise<void> {
    const failed = (error: unknown) =>
        log?.(`${part.file}: a cleanup failed: ${safeDescribe(error)}`);

    try {
        const result = dispose(part.reason);

        if (
            typeof result === "object" &&
            result !== null &&
            typeof (result as { then?: unknown }).then === "function"
        ) {
            return Promise.resolve(result).then(() => {}, failed);
        }
    } catch (error) {
        failed(error);
    }

    return Promise.resolve();
}

function checkRoute(
    part: WebPart,
    method: unknown,
    path: unknown,
    handle: unknown,
    access: unknown = "owner",
): Route {
    const verb = typeof method === "string" ? method.toUpperCase() : "";

    if (!METHODS.has(verb)) {
        throw new Error(`web.route: the method is GET, POST, PUT, PATCH, or DELETE, not ${method}`);
    }

    if (typeof path !== "string") {
        throw new Error('web.route: give the path as a string, such as "status" or "items/:id"');
    }

    const segments = path.split("/").filter((segment) => segment !== "");

    if (segments.length === 0) {
        throw new Error('web.route: give the route a path, such as "status"');
    }

    for (const segment of segments) {
        if (
            !SEGMENT.test(segment) ||
            segment === "." ||
            segment === ".." ||
            segment === ":__proto__"
        ) {
            throw new Error(
                `web.route: ${path}: each part of a path is letters, digits, and . _ ~ - (not . or .. alone), or :name`,
            );
        }
    }

    const names = segments.filter((segment) => segment.startsWith(":"));

    if (new Set(names).size !== names.length) {
        throw new Error(`web.route: ${path} names a part twice`);
    }

    if (typeof handle !== "function") {
        throw new Error(`web.route: ${verb} ${path} needs a function to answer it`);
    }

    if (typeof access !== "string" || !ACCESS.has(access)) {
        throw new Error(`web.route: access is "owner", "steer", or "view", not ${String(access)}`);
    }

    const shape = (each: string[]) =>
        each.map((segment) => (segment.startsWith(":") ? ":" : segment)).join("/");

    if (
        part.routes.some(
            (route) => route.method === verb && shape(route.segments) === shape(segments),
        )
    ) {
        throw new Error(`web.route: ${verb} ${path} is registered twice`);
    }

    return {
        method: verb as WebMethod,
        path: segments.join("/"),
        segments,
        access: access as WebAccess,
        handle: handle as WebHandler,
    };
}

function checkClient(part: WebPart, entry: unknown, access: unknown = "owner"): Client {
    // Right beside it, and named so its address needs no escaping: the folder of modules is watched for edits, not
    // what is deeper in it.
    if (typeof entry !== "string" || !ENTRY.test(entry) || entry === "node_modules") {
        throw new Error(
            'web.client: name a file or folder right beside the module, such as "status.js": letters, digits, and . _ -',
        );
    }

    if (typeof access !== "string" || !ACCESS.has(access)) {
        throw new Error(`web.client: access is "owner", "steer", or "view", not ${String(access)}`);
    }

    if (
        /\.mjs$/i.test(entry) &&
        serverBundle(part.directory, entry.slice(0, -4).toLowerCase(), part.staged)
    ) {
        throw new Error("web.client: an npm server bundle is not a browser module");
    }

    const root = join(part.directory, entry);

    // The file or folder itself: links are not served.
    const kind = (path: string) => {
        if (part.staged !== undefined) {
            const name = relative(part.directory, path).split(sep).join("/");

            return part.staged.has(name)
                ? "file"
                : [...part.staged.keys()].some((each) => each.startsWith(`${name}/`))
                  ? "folder"
                  : "none";
        }

        try {
            const stats = lstatSync(path);

            return stats.isSymbolicLink()
                ? "link"
                : stats.isDirectory()
                  ? "folder"
                  : stats.isFile()
                    ? "file"
                    : "other";
        } catch {
            return "none";
        }
    };

    const found = kind(root);

    if (found === "none") {
        throw new Error(`web.client: there is no ${entry} beside the module`);
    }

    if (found === "link") {
        throw new Error(`web.client: ${entry} is a link: give the file or folder itself`);
    }

    const folder = found === "folder";

    if (folder && kind(join(root, "index.js")) !== "file") {
        throw new Error(`web.client: the folder ${entry} has no index.js`);
    }

    if (!folder && (found !== "file" || ![".js", ".mjs"].includes(extname(root).toLowerCase()))) {
        throw new Error(`web.client: ${entry} is not a .js file`);
    }

    return {
        access: access as WebAccess,
        name: entry,
        root,
        folder,
        entry: folder ? "index.js" : entry,
        rev: "",
        disk: "",
        files: new Map(),
        partial: false,
    };
}

/** The address of the version of a browser module that runs. */
function addressOf(module: string, { rev, entry }: Client): string {
    return `/x/${module}/${rev}/${entry}`;
}

/** Whether two looks at a browser module's files found the same ones, byte for byte. */
function sameFiles(
    now: Pick<Client, "files" | "partial">,
    was: Pick<Client, "files" | "partial">,
): boolean {
    return (
        now.partial === was.partial &&
        now.files.size === was.files.size &&
        [...now.files].every(([name, { sha256 }]) => was.files.get(name)?.sha256 === sha256)
    );
}

/** Whether a browser module's file or folder is still itself, right beside its module: not a link, and there. */
function isItself(directory: string, client: Client): boolean {
    try {
        return realpathSync(client.root) === join(realpathSync(directory), client.name);
    } catch {
        return false;
    }
}

/** An error in words, from anything thrown: never a throw itself (an object's own `toString` may throw). */
function safeDescribe(error: unknown): string {
    try {
        return describe(error);
    } catch {
        return "an error that cannot be shown";
    }
}

/** How specific a route is, to sort by: a fixed part sorts before a `:name` part, from the left. */
function specificity(route: Route): string {
    return route.segments.map((segment) => (segment.startsWith(":") ? "1" : "0")).join("");
}

/** The values of a path's `:name` parts, or none when it does not match. */
function matchPath(
    segments: readonly string[],
    path: readonly string[],
): Record<string, string> | undefined {
    if (segments.length !== path.length) {
        return undefined;
    }

    const params: Record<string, string> = {};

    for (const [index, segment] of segments.entries()) {
        if (segment.startsWith(":")) {
            params[segment.slice(1)] = path[index]!;
        } else if (segment !== path[index]) {
            return undefined;
        }
    }

    return params;
}

/**
 * What tabs must know of a module's browser module: whether it loads, for whom, which version, and the tools whose calls
 * it may describe.
 */
function clientKey(part: WebPart | undefined): string {
    const client = part?.client;

    return client === undefined
        ? ""
        : `${client.access}:${!!client.transcript}:${!!client.editor}:${!!client.screens}:${client.rev}:${client.entry}:${part!.tools.join(",")}:${!!part?.preferences}:${part!.edit?.revision ?? ""}`;
}

/** The first `MAX_WATCHED` folders and their identities, excluding links, hidden folders and `node_modules`. */
function folders(root: string): Map<string, string> {
    const found = new Map<string, string>();

    const add = (folder: string) => {
        try {
            const stats = lstatSync(folder, { bigint: true });

            if (stats.isDirectory()) {
                found.set(folder, `${stats.dev}:${stats.ino}`);
            }
        } catch {
            // Gone since the directory was read.
        }
    };

    add(root);

    // The iterator visits the folders added below in turn.
    for (const folder of found.keys()) {
        let entries: Dirent[];

        try {
            entries = readdirSync(folder, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const entry of entries) {
            if (
                entry.isDirectory() &&
                !entry.name.startsWith(".") &&
                entry.name !== "node_modules"
            ) {
                add(join(folder, entry.name));

                if (found.size === MAX_WATCHED) {
                    return found;
                }
            }
        }
    }

    return found;
}

/**
 * A browser module's version: from the sizes and times of the files it serves, so an edit to any of them gives a new
 * one. Other files (a log or a cache the module writes beside them) and links are left out, as they are not served.
 * `each` gets every file that counts. `partial` says that there are more than count, `incomplete` that a file or folder
 * could not be read.
 */
function revision(
    root: string,
    folder: boolean,
    each: (path: string, stats: Stats) => void = () => {},
): FilesFound {
    return finish(walkFiles(root, folder, each));
}

interface FilesFound {
    disk: string;
    partial: boolean;
    incomplete: boolean;
}

/** All the steps of `work` at once. */
function finish<T>(work: Generator<undefined, T>): T {
    for (;;) {
        const step = work.next();

        if (step.done) {
            return step.value;
        }
    }
}

/** What tells that a file was written or replaced, also when its size and time are put back. */
export function markOf({ dev, ino, size, mtimeMs, ctimeMs }: Stats): string {
    return `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;
}

/** `revision`, a file or a folder at a time. */
function* walkFiles(
    root: string,
    folder: boolean,
    each: (path: string, stats: Stats) => void,
): Generator<undefined, FilesFound> {
    const hash = createHash("sha256");
    let files = 0;
    let folders = 0;
    let partial = false;
    let incomplete = false;

    /** Count a file, unless it is too large to serve: then it takes none of the files looked at. */
    const add = (path: string): boolean => {
        try {
            const stats = statSync(path);

            if (stats.size > MAX_FILE_BYTES) {
                return false;
            }

            hash.update(`${path}\0${stats.size}\0${stats.mtimeMs}\0`);
            each(path, stats);
        } catch {
            incomplete = true;
            hash.update(`${path}\0gone\0`);
        }

        return true;
    };

    const walk = function* (directory: string): Generator<undefined, void> {
        let entries: Dirent[];

        try {
            entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
                a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
            );
        } catch {
            incomplete = true;

            return;
        }

        for (const entry of entries) {
            if (entry.name.startsWith(".") || entry.name === "node_modules") {
                continue;
            }

            const path = join(directory, entry.name);

            // Only folders and the files it serves count toward the limits: a thousand logs beside them change nothing.
            if (entry.isDirectory()) {
                if (folders < MAX_FOLDERS) {
                    folders++;
                    yield;
                    yield* walk(path);
                } else {
                    partial = true;
                }
            } else if (entry.isFile() && WEB_FILE_TYPES[extname(entry.name).toLowerCase()]) {
                if (files >= MAX_FILES) {
                    partial = true;
                } else {
                    if (add(path)) {
                        files++;
                    }

                    yield;
                }
            }
        }
    };

    if (folder) {
        yield* walk(root);
    } else {
        add(root);
    }

    return { disk: hash.digest("hex").slice(0, 12), partial, incomplete };
}
