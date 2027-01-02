/**
 * The module manifest (`pocket.json` in the module's folder, or `package.json#piPocket`; types in `api/manifest.ts`,
 * design §2.3): it reads and checks a declared manifest, derives 1 for a beta 4 module from its literal forms, draws
 * the approval card's lines from it, and checks the code that loads against it. Nothing here runs module code: a
 * manifest is JSON, and a derived one comes from the parsed source.
 *
 * A declared manifest binds the code: code that asks for more (a wider access, a power, a table, a service) does not
 * load, and the error names the manifest line to change (`checkManifestPart`). A derived manifest only describes a
 * beta 4 module for its card: the beta 4 checks stay its checks. A module whose declarations cannot be derived
 * statically takes the beta 4 path ("no manifest").
 */
import { closeSync, existsSync, fstatSync, lstatSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { dataReadRule, dataTier, type DataReadRule } from "./api/data.ts";
import type { DataField, DataReadSpec, DataTableSchema, DataTier } from "./api/data.ts";
import { MANIFEST_API, MANIFEST_FILE, MANIFEST_KEYS } from "./api/manifest.ts";
import type { ManifestNativeAddon, ModuleManifest } from "./api/manifest.ts";
import type { PocketBuildManifest } from "./api/dep-builder.ts";
import { buildManifest, LIBRARY, MAX_LIBRARIES, type NativePrebuild } from "./dep-manifest.ts";
import { parseCode } from "./dropin-code.ts";
import { PLATFORMS } from "./dep-lockfile.ts";
import { HttpError } from "./errors.ts";
import { DEFAULT_QUOTA_MIB } from "./owned-store-quota.ts";
import { CAPABILITY, OLDEST_POCKET_API, type WebPart } from "./extension-web.ts";
import { openNoFollowSync } from "./no-follow.ts";
import type { Staged } from "./staged-dropins.ts";
import { pathKey } from "./path-key.ts";

/** A module version that loads: its folder, its file, and the staged files when it is a staged change. */
export interface ManifestSource {
    readonly module: string;
    readonly directory: string;
    readonly file: string;
    /** The staged change: read its manifest from these files, not from the live folder. */
    readonly staged?: Staged;
}

/** Where a manifest came from. */
export type ManifestOrigin = "pocket.json" | "package.json#piPocket" | "derived";

/** A module's manifest, or why it has none (the beta 4 path: its card says "no manifest"). */
export type ManifestFound =
    | { readonly manifest: ModuleManifest; readonly origin: ManifestOrigin }
    | { readonly manifest: undefined; readonly origin: "none"; readonly reason: string };

/** The largest manifest file that is read. */
const MAX_MANIFEST_BYTES = 64 * 1024;
/** The largest server file a derivation reads, and how many it reads at most. */
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_SOURCES = 256;

const MODULE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TABLE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TOOL = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
const SERVER_ENTRY = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const BROWSER_ENTRY = /\.m?js$/;
const SERVICE = /^(?:cap:[a-z][a-z0-9-]{0,63}|[a-z0-9][a-z0-9_-]{0,63})(?:@\d+)?$/;
const SCREEN = /^core:[a-z][a-z0-9:-]{0,63}$/;
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const BINARY = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*\.node$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const GIT_SOURCE = /^git\+https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9._~/-]+#[0-9a-f]{40}$/;
const NPM_SOURCE = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(.+)$/;
const SCALARS: ReadonlySet<string> = new Set(["str", "int", "num", "bool", "json"]);
const ACCESS = ["owner", "steer", "view"] as const;
const MAX_LIST = 64;
const MAX_TABLES = 64;
const MAX_FIELDS = 128;
const MAX_ADDONS = 8;
const MAX_TIMEOUT_MS = 30 * 60_000;

// ─── Errors that name the manifest line ───────────────────────────────────────

/** A manifest that is refused, or code that asks for more than it: names the manifest line to change. */
export class ManifestError extends HttpError {
    readonly path: string;
    readonly line: number | undefined;

    constructor(where: string, path: readonly (string | number)[], message: string, text?: string) {
        const key = path.join(".");
        const line = text === undefined ? undefined : lineOf(text, path);

        super(
            400,
            `${where}${line === undefined ? "" : ` line ${line}`}${key === "" ? "" : ` (${key})`}: ${message}`,
        );
        this.path = key;
        this.line = line;
    }
}

/** The 1-based line of a key path in a JSON text: each key is looked for after the one before. */
function lineOf(text: string, path: readonly (string | number)[]): number | undefined {
    let at = -1;

    for (const segment of path) {
        if (typeof segment === "number") {
            continue;
        }

        const found = text.indexOf(JSON.stringify(segment), at + 1);

        if (found === -1) {
            break;
        }

        at = found;
    }

    return at === -1 ? undefined : text.slice(0, at).split("\n").length;
}

// ─── Parse and check a declared manifest ──────────────────────────────────────

type Path = readonly (string | number)[];

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

interface Checker {
    fail(path: Path, message: string): never;
}

function keysOf(
    check: Checker,
    value: unknown,
    path: Path,
    known: readonly string[],
): Readonly<Record<string, unknown>> {
    if (!isObject(value)) {
        check.fail(path, `give an object with ${known.join(", ")}`);
    }

    for (const key of Object.keys(value)) {
        if (!known.includes(key)) {
            check.fail([...path, key], `unknown key; use ${known.join(", ")}`);
        }
    }

    return value;
}

function text(check: Checker, value: unknown, path: Path, pattern: RegExp, what: string): string {
    if (typeof value !== "string" || !pattern.test(value) || value.includes("..")) {
        check.fail(path, `give ${what}`);
    }

    return value;
}

function flag(check: Checker, value: unknown, path: Path): boolean | undefined {
    if (value !== undefined && typeof value !== "boolean") {
        check.fail(path, "give true or false");
    }

    return value;
}

function list(
    check: Checker,
    value: unknown,
    path: Path,
    pattern: RegExp,
    what: string,
    max = MAX_LIST,
): string[] {
    if (!Array.isArray(value) || value.length > max) {
        check.fail(path, `give a list of up to ${max} ${what}`);
    }

    value.forEach((item, index) => text(check, item, [...path, index], pattern, what));

    const twice = value.find((item, index) => value.indexOf(item) !== index);

    if (twice !== undefined) {
        check.fail(path, `${String(twice)} is listed twice`);
    }

    return value as string[];
}

function relativePath(check: Checker, value: unknown, path: Path, ending: RegExp, what: string) {
    if (typeof value !== "string" || value.length > 200 || value.startsWith("/")) {
        check.fail(path, `give ${what}, relative to the module's folder`);
    }

    const plain = value.replace(/^\.\//, "");

    if (!PATH.test(plain) || plain.split("/").includes("..") || !ending.test(plain)) {
        check.fail(path, `give ${what}, relative to the module's folder`);
    }

    return plain;
}

function checkField(check: Checker, value: unknown, path: Path): void {
    if (typeof value === "string") {
        if (!SCALARS.has(value)) {
            check.fail(path, "give str, int, num, bool or json, or { type, optional } or { ref }");
        }

        return;
    }

    if (isObject(value) && "ref" in value) {
        keysOf(check, value, path, ["ref", "optional"]);
        text(check, value.ref, [...path, "ref"], TABLE, "the name of a table of this manifest");
        flag(check, value.optional, [...path, "optional"]);

        return;
    }

    const field = keysOf(check, value, path, ["type", "optional"]);

    if (typeof field.type !== "string" || !SCALARS.has(field.type)) {
        check.fail([...path, "type"], "give str, int, num, bool or json");
    }

    flag(check, field.optional, [...path, "optional"]);
}

function checkTable(check: Checker, value: unknown, path: Path): void {
    const table = keysOf(check, value, path, [
        "version",
        "key",
        "fields",
        "indexes",
        "share",
        "scope",
        "live",
    ]);

    if (
        typeof table.version !== "number" ||
        !Number.isInteger(table.version) ||
        table.version < 1
    ) {
        check.fail([...path, "version"], "give a whole number from 1");
    }

    if (!isObject(table.fields) || Object.keys(table.fields).length > MAX_FIELDS) {
        check.fail([...path, "fields"], `give an object of up to ${MAX_FIELDS} fields`);
    }

    for (const [name, field] of Object.entries(table.fields)) {
        text(check, name, [...path, "fields", name], FIELD, "a field name: letters, digits, _");
        checkField(check, field, [...path, "fields", name]);
    }

    // The host makes `id` when the table gives no key.
    const columns = new Set([...Object.keys(table.fields), ...(table.key ? [] : ["id"])]);

    const known = (names: string[], at: Path) => {
        const unknown = names.find((name) => !columns.has(name));

        if (unknown !== undefined) {
            check.fail(at, `${unknown} is not a field of this table`);
        }
    };

    if (table.key !== undefined) {
        known(list(check, table.key, [...path, "key"], FIELD, "field names", 8), [...path, "key"]);
    }

    if (table.indexes !== undefined) {
        if (!isObject(table.indexes) || Object.keys(table.indexes).length > 16) {
            check.fail([...path, "indexes"], "give an object of up to 16 named indexes");
        }

        for (const [name, fields] of Object.entries(table.indexes)) {
            text(check, name, [...path, "indexes", name], FIELD, "an index name");
            known(list(check, fields, [...path, "indexes", name], FIELD, "field names", 8), [
                ...path,
                "indexes",
                name,
            ]);
        }
    }

    if (table.share !== undefined && table.share !== "rows") {
        check.fail([...path, "share"], 'give "rows", or leave it out');
    }

    if (table.scope !== undefined && table.scope !== "app" && table.scope !== "conversation") {
        check.fail([...path, "scope"], 'give "app" or "conversation"');
    }

    if (table.live !== undefined && table.live !== "deltas" && table.live !== "changes") {
        check.fail([...path, "live"], 'give "deltas" or "changes"');
    }
}

function checkReads(
    check: Checker,
    value: unknown,
    path: Path,
    manifest: Readonly<Record<string, unknown>>,
    side: "agent" | "browser",
): void {
    if (!isObject(value) || Object.keys(value).length > MAX_TABLES) {
        check.fail(path, `give an object of up to ${MAX_TABLES} tables`);
    }

    const data = isObject(manifest.data) ? manifest.data : {};
    const tables = isObject(data.tables) ? data.tables : {};
    const retired = Array.isArray(data.retired) ? (data.retired as unknown[]) : [];
    const agent = isObject(manifest.agent) ? manifest.agent : {};
    const tools = Array.isArray(agent.tools) ? (agent.tools as unknown[]) : [];

    for (const [name, spec] of Object.entries(value)) {
        const at = [...path, name];

        if (retired.includes(name)) {
            check.fail(at, `${name} is retired: it cannot be read`);
        }

        const table = tables[name];

        if (!isObject(table) || !isObject(table.fields)) {
            check.fail(at, `${name} is not a table of data.tables`);
        }

        const columns = new Set([...Object.keys(table.fields), ...(table.key ? [] : ["id"])]);
        const read = Array.isArray(spec)
            ? { fields: spec }
            : keysOf(
                  check,
                  spec,
                  at,
                  side === "agent" ? ["fields", "knot", "tools"] : ["fields", "knot"],
              );
        const fieldsAt = Array.isArray(spec) ? at : [...at, "fields"];

        for (const field of list(check, read.fields, fieldsAt, FIELD, "field names", MAX_FIELDS)) {
            if (!columns.has(field)) {
                check.fail(fieldsAt, `${field} is not a field of ${name}`);
            }
        }

        if (read.knot !== undefined) {
            const knot = keysOf(check, read.knot, [...at, "knot"], ["field", "capability"]);

            if (typeof knot.field !== "string" || !columns.has(knot.field)) {
                check.fail(
                    [...at, "knot", "field"],
                    `give a field of ${name} that holds a knot id`,
                );
            }

            text(check, knot.capability, [...at, "knot", "capability"], TOOL, "a capability name");
        }

        if (read.tools !== undefined) {
            for (const tool of list(check, read.tools, [...at, "tools"], TOOL, "tool names")) {
                if (!tools.includes(tool)) {
                    check.fail([...at, "tools"], `${tool} is not in agent.tools`);
                }
            }
        }
    }
}

function checkNative(check: Checker, value: unknown, path: Path): void {
    if (!isObject(value) || Object.keys(value).length > MAX_ADDONS) {
        check.fail(path, `name up to ${MAX_ADDONS} addons`);
    }

    for (const [addon, spec] of Object.entries(value)) {
        const at = [...path, addon];

        text(check, addon, at, /^[a-z0-9][a-z0-9_-]{0,63}$/, "an addon name");

        const native = keysOf(check, spec, at, ["minNapiVersion", "platforms"]);

        if (
            typeof native.minNapiVersion !== "number" ||
            !Number.isInteger(native.minNapiVersion) ||
            native.minNapiVersion < 8
        ) {
            check.fail([...at, "minNapiVersion"], "give 8 or higher");
        }

        if (!isObject(native.platforms)) {
            check.fail([...at, "platforms"], `give prebuilds for ${PLATFORMS.join(", ")}`);
        }

        for (const [platform, prebuild] of Object.entries(native.platforms)) {
            const place = [...at, "platforms", platform];

            if (!(PLATFORMS as readonly string[]).includes(platform)) {
                check.fail(place, `use the platforms ${PLATFORMS.join(", ")}`);
            }

            const build = keysOf(check, prebuild, place, ["package", "binary", "libraries"]);

            text(check, build.package, [...place, "package"], PACKAGE, "an npm package name");

            if (
                typeof build.binary !== "string" ||
                build.binary.length > 200 ||
                !BINARY.test(build.binary.replace(/^\.\//, "")) ||
                build.binary.split("/").includes("..")
            ) {
                check.fail([...place, "binary"], "give the relative path of the .node file");
            }

            if (build.libraries !== undefined) {
                list(
                    check,
                    build.libraries,
                    [...place, "libraries"],
                    LIBRARY,
                    "library file names right beside the .node (.dylib, .so or .dll)",
                    MAX_LIBRARIES,
                );
            }
        }
    }
}

/**
 * Check a manifest object. `where` names it in errors (`pocket.json`, `package.json#piPocket`), and `text` is its
 * JSON, to name the line. `module`: the module it must name. Throws `ManifestError`.
 */
export function parseManifest(
    value: unknown,
    options: { readonly where?: string; readonly text?: string; readonly module?: string } = {},
): ModuleManifest {
    const where = options.where ?? MANIFEST_FILE;
    const check: Checker = {
        fail(path, message) {
            throw new ManifestError(where, path, message, options.text);
        },
    };
    const manifest = keysOf(check, value, [], MANIFEST_KEYS);

    text(check, manifest.name, ["name"], MODULE, "the module's name: a-z, 0-9, - and _");

    if (options.module !== undefined && manifest.name !== options.module) {
        check.fail(["name"], `the module is ${options.module}: name it so`);
    }

    if (manifest.app !== undefined) {
        text(check, manifest.app, ["app"], MODULE, "an app name: a-z, 0-9, - and _");
    }

    if (
        typeof manifest.api !== "number" ||
        !Number.isInteger(manifest.api) ||
        manifest.api < OLDEST_POCKET_API ||
        manifest.api > MANIFEST_API
    ) {
        check.fail(["api"], `give ${OLDEST_POCKET_API} to ${MANIFEST_API}`);
    }

    if (manifest.server !== undefined) {
        relativePath(check, manifest.server, ["server"], SERVER_ENTRY, "a .ts or .js file");
    }

    if (manifest.browser !== undefined) {
        const browser = keysOf(
            check,
            manifest.browser,
            ["browser"],
            ["entry", "access", "transcript", "editor", "screens", "reads"],
        );

        if (browser.entry !== undefined) {
            relativePath(check, browser.entry, ["browser", "entry"], BROWSER_ENTRY, "a .js file");
        }

        if (
            browser.access !== undefined &&
            !(ACCESS as readonly unknown[]).includes(browser.access)
        ) {
            check.fail(["browser", "access"], 'give "owner", "steer" or "view"');
        }

        flag(check, browser.transcript, ["browser", "transcript"]);
        flag(check, browser.editor, ["browser", "editor"]);

        if (browser.screens !== undefined && typeof browser.screens !== "boolean") {
            list(check, browser.screens, ["browser", "screens"], SCREEN, "screens (core:<screen>)");
        }

        if (browser.reads !== undefined) {
            checkReads(check, browser.reads, ["browser", "reads"], manifest, "browser");
        }
    }

    if (manifest.agent !== undefined) {
        const agent = keysOf(
            check,
            manifest.agent,
            ["agent"],
            ["entry", "subagents", "tools", "uses", "reads", "timeoutMs"],
        );

        if (agent.entry !== undefined) {
            relativePath(check, agent.entry, ["agent", "entry"], SERVER_ENTRY, "a .ts or .js file");
        }

        flag(check, agent.subagents, ["agent", "subagents"]);

        if (agent.tools !== undefined) {
            list(check, agent.tools, ["agent", "tools"], TOOL, "tool names (no module prefix)");

            if (agent.entry === undefined) {
                check.fail(["agent", "tools"], "give agent.entry: the tools are its tools");
            }
        }

        if (agent.uses !== undefined) {
            list(check, agent.uses, ["agent", "uses"], SERVICE, "module names or cap:<name>");
        }

        if (
            agent.timeoutMs !== undefined &&
            (typeof agent.timeoutMs !== "number" ||
                !Number.isInteger(agent.timeoutMs) ||
                agent.timeoutMs < 1 ||
                agent.timeoutMs > MAX_TIMEOUT_MS)
        ) {
            check.fail(["agent", "timeoutMs"], `give 1 to ${MAX_TIMEOUT_MS} ms`);
        }

        if (agent.reads !== undefined) {
            checkReads(check, agent.reads, ["agent", "reads"], manifest, "agent");
        }
    }

    if (manifest.data !== undefined) {
        const data = keysOf(check, manifest.data, ["data"], ["quotaMiB", "tables", "retired"]);

        if (
            data.quotaMiB !== undefined &&
            (typeof data.quotaMiB !== "number" ||
                !Number.isInteger(data.quotaMiB) ||
                data.quotaMiB < 1 ||
                data.quotaMiB > 64 * 1024)
        ) {
            check.fail(["data", "quotaMiB"], "give a whole number of MiB from 1");
        }

        const tables = data.tables ?? {};

        if (!isObject(tables) || Object.keys(tables).length > MAX_TABLES) {
            check.fail(["data", "tables"], `give an object of up to ${MAX_TABLES} tables`);
        }

        for (const [name, table] of Object.entries(tables)) {
            text(check, name, ["data", "tables", name], TABLE, "a table name");

            if (name.startsWith("_pocket_")) {
                check.fail(["data", "tables", name], "the _pocket_ prefix is the host's");
            }

            checkTable(check, table, ["data", "tables", name]);

            for (const [field, spec] of Object.entries((table as DataTableSchema).fields)) {
                if (isObject(spec) && "ref" in spec && !Object.hasOwn(tables, spec.ref as string)) {
                    check.fail(
                        ["data", "tables", name, "fields", field, "ref"],
                        `${String(spec.ref)} is not a table of data.tables`,
                    );
                }
            }
        }

        if (data.retired !== undefined) {
            for (const name of list(check, data.retired, ["data", "retired"], TABLE, "tables")) {
                if (Object.hasOwn(tables, name)) {
                    check.fail(["data", "retired"], `${name} is in data.tables too`);
                }
            }
        }
    }

    if (manifest.knots !== undefined) {
        if (!isObject(manifest.knots) || Object.keys(manifest.knots).length > 32) {
            check.fail(["knots"], "give an object of up to 32 knot types");
        }

        for (const [type, spec] of Object.entries(manifest.knots)) {
            text(check, type, ["knots", type], /^[a-z][a-z0-9-]{0,63}$/, "a knot type name");

            const knot = keysOf(check, spec, ["knots", type], ["liveHub", "actions"]);

            flag(check, knot.liveHub, ["knots", type, "liveHub"]);

            if (knot.actions !== undefined) {
                if (!isObject(knot.actions)) {
                    check.fail(["knots", type, "actions"], "give an object of actions");
                }

                for (const [name, action] of Object.entries(knot.actions)) {
                    const at = ["knots", type, "actions", name];

                    text(check, name, at, TOOL, "an action name");

                    const each = keysOf(check, action, at, ["inspector", "danger"]);

                    flag(check, each.inspector, [...at, "inspector"]);

                    if (
                        each.danger !== undefined &&
                        (typeof each.danger !== "string" ||
                            each.danger.trim() === "" ||
                            each.danger.length > 200)
                    ) {
                        check.fail([...at, "danger"], "give the confirmation text (200 at most)");
                    }
                }
            }
        }
    }

    for (const key of ["requires", "provides"] as const) {
        if (manifest[key] !== undefined) {
            list(check, manifest[key], [key], SERVICE, "module names or cap:<name>@<major>");
        }
    }

    if (manifest.companions !== undefined) {
        if (!isObject(manifest.companions) || Object.keys(manifest.companions).length > 16) {
            check.fail(["companions"], "give an object of up to 16 members");
        }

        for (const [member, source] of Object.entries(manifest.companions)) {
            text(check, member, ["companions", member], MODULE, "a module name");

            if (member === manifest.name) {
                check.fail(["companions", member], "a module is not its own companion");
            }

            const npm = typeof source === "string" ? NPM_SOURCE.exec(source) : null;

            if (
                typeof source !== "string" ||
                !(GIT_SOURCE.test(source) || (npm !== null && EXACT_VERSION.test(npm[2]!)))
            ) {
                check.fail(
                    ["companions", member],
                    "give an exact source: git+https://…#<40-hex commit> or <npm name>@<exact version>",
                );
            }
        }
    }

    if (manifest.build !== undefined) {
        const build = keysOf(check, manifest.build, ["build"], ["native"]);

        if (build.native !== undefined) {
            checkNative(check, build.native, ["build", "native"]);
        }
    }

    flag(check, manifest.pip, ["pip"]);

    return manifest as unknown as ModuleManifest;
}

/** Parse a manifest's JSON text. Throws `ManifestError`. */
export function parseManifestText(
    text: string,
    options: { readonly where?: string; readonly module?: string } = {},
): ModuleManifest {
    let value: unknown;

    try {
        value = JSON.parse(text);
    } catch (error) {
        throw new ManifestError(
            options.where ?? MANIFEST_FILE,
            [],
            `it is not JSON (${(error as Error).message})`,
        );
    }

    return parseManifest(value, { ...options, text });
}

/** Whether `package.json#piPocket` is a beta 5 manifest (it has `name`), not the beta 4 fields (`module`). */
export function isModuleManifest(piPocket: unknown): boolean {
    return isObject(piPocket) && "name" in piPocket && !("module" in piPocket);
}

// ─── Read ──────────────────────────────────────────────────────────────────────

/** What a module's files are: from a staged change, a files map, or the folder on disk. */
interface Files {
    read(path: string, max: number): Buffer | undefined;
    has(path: string): boolean;
    hasFolder(path: string): boolean;
}

function filesOf(files: ReadonlyMap<string, Buffer>): Files {
    // 1 path key: a case variant of a path is that path, as on the volume (Neon round 7).
    const keyed = new Map([...files].map(([path, bytes]) => [pathKey(path), bytes]));

    return {
        read: (path, max) => {
            const bytes = keyed.get(pathKey(path));

            return bytes === undefined || bytes.length > max ? undefined : bytes;
        },
        has: (path) => keyed.has(pathKey(path)),
        hasFolder: (path) => [...keyed.keys()].some((each) => each.startsWith(`${pathKey(path)}/`)),
    };
}

function folderOf(directory: string): Files {
    return {
        read: (path, max) => {
            let fd: number;

            try {
                fd = openNoFollowSync(join(directory, ...path.split("/")));
            } catch {
                return undefined;
            }

            try {
                const stats = fstatSync(fd);

                if (!stats.isFile() || stats.size > max) {
                    return undefined;
                }

                return readFileSync(fd);
            } finally {
                closeSync(fd);
            }
        },
        has: (path) => existsSync(join(directory, ...path.split("/"))),
        hasFolder: (path) => {
            try {
                return lstatSync(join(directory, ...path.split("/"))).isDirectory();
            } catch {
                return false;
            }
        },
    };
}

/** The manifest path beside a module: `<module>/pocket.json`. */
export function manifestPath(module: string): string {
    return `${module}/${MANIFEST_FILE}`;
}

function declaredIn(module: string, files: Files): ModuleManifest | undefined {
    const path = manifestPath(module);
    const bytes = files.read(path, MAX_MANIFEST_BYTES);

    if (bytes === undefined) {
        if (files.has(path)) {
            throw new ManifestError(
                path,
                [],
                `it must be a file of ${MAX_MANIFEST_BYTES / 1024} KiB at most`,
            );
        }

        return undefined;
    }

    return parseManifestText(bytes.toString("utf8"), { where: path, module });
}

/**
 * The declared manifest of a module version (`<module>/pocket.json`, also for an npm release, whose
 * `package.json#piPocket` is kept there at install), or undefined when it has none (the beta 4 path). A manifest that
 * is refused throws `ManifestError`: the module does not load. It reads only the manifest file, and runs no code.
 */
export function readManifest(source: ManifestSource): ModuleManifest | undefined {
    return declaredIn(
        source.module,
        source.staged === undefined ? folderOf(source.directory) : filesOf(source.staged.files),
    );
}

/**
 * The inspector and danger settings that the manifest gives the actions of knot type `type` (`knots.<type>.actions`,
 * design §2.2). `staged`: a staged version's files, else the module's folder. None with no manifest. Runs no code.
 */
export function manifestKnotActions(
    module: string,
    directory: string,
    staged: ReadonlyMap<string, Buffer> | undefined,
    type: string,
): Readonly<Record<string, { readonly inspector?: boolean; readonly danger?: string }>> {
    const manifest = declaredIn(
        module,
        staged === undefined ? folderOf(directory) : filesOf(staged),
    );

    return manifest?.knots?.[type]?.actions ?? {};
}

/**
 * The agent entry's tools that the manifest lists (`agent.tools`), as `<module>__<name>` (design §2.5). The loader
 * adds them to the version's tools before the staged trial and before it publishes the browser part, with no agent
 * entry code run. No manifest: none, as in beta 4.
 */
export function manifestAgentTools(source: ManifestSource): string[] {
    const names = readManifest(source)?.agent?.tools ?? [];

    return names.map((name) => `${source.module}__${name}`);
}

/**
 * The manifest of a module for its card: the declared one, else the one derived from its beta 4 literal forms, else
 * none with the reason. `files`: the version's files by path beside the module (a staged change, a download), or the
 * folder to read. Runs no module code.
 */
export function findManifest(
    module: string,
    files: ReadonlyMap<string, Buffer> | string,
): ManifestFound {
    const from = typeof files === "string" ? folderOf(files) : filesOf(files);
    const declared = declaredIn(module, from);

    if (declared !== undefined) {
        return { manifest: declared, origin: "pocket.json" };
    }

    return deriveFrom(module, from);
}

// ─── Derive a manifest from a beta 4 module ───────────────────────────────────

type Node = { readonly type: string; readonly [key: string]: unknown };

const isNode = (value: unknown): value is Node =>
    typeof value === "object" && value !== null && typeof (value as Node).type === "string";

function walk(node: unknown, visit: (node: Node) => void): void {
    if (Array.isArray(node)) {
        for (const item of node) {
            walk(item, visit);
        }

        return;
    }

    if (!isNode(node)) {
        return;
    }

    visit(node);

    for (const [key, value] of Object.entries(node)) {
        if (key !== "type" && typeof value === "object" && value !== null) {
            walk(value, visit);
        }
    }
}

const nameOf = (node: unknown): string | undefined =>
    isNode(node) && node.type === "Identifier" ? (node.name as string) : undefined;

const keyOf = (node: Node): string | undefined =>
    node.computed === true
        ? undefined
        : (nameOf(node.key) ??
          (isNode(node.key) && node.key.type === "Literal" && typeof node.key.value === "string"
              ? node.key.value
              : undefined));

const memberName = (node: Node): string | undefined =>
    node.computed === true
        ? isNode(node.property) &&
          node.property.type === "Literal" &&
          typeof node.property.value === "string"
            ? node.property.value
            : undefined
        : nameOf(node.property);

/** Not derivable: the module takes the beta 4 path. */
class NotStatic extends Error {}

/** The JSON value of a literal expression: objects, arrays, strings, numbers, booleans, null. Else `NotStatic`. */
function json(
    node: unknown,
    what: string,
    constants?: ReadonlyMap<string, unknown>,
    depth = 0,
): unknown {
    if (depth > 32) {
        throw new NotStatic(`${what} is too deep to read`);
    }

    const inner = (each: unknown) => json(each, what, constants, depth + 1);

    if (!isNode(node)) {
        throw new NotStatic(`${what} is not a literal`);
    }

    switch (node.type) {
        case "Literal":
            if (node.value instanceof RegExp || typeof node.value === "bigint") {
                break;
            }

            return node.value;
        case "TemplateLiteral":
            if ((node.expressions as unknown[]).length === 0) {
                return ((node.quasis as Node[])[0]?.value as { cooked?: string }).cooked;
            }

            break;
        case "UnaryExpression":
            if (node.operator === "-") {
                const value = inner(node.argument);

                if (typeof value === "number") {
                    return -value;
                }
            }

            break;

        case "Identifier": {
            const bound = constants?.get(node.name as string);

            if (bound !== undefined) {
                return inner(bound);
            }

            break;
        }

        case "ArrayExpression":
            return (node.elements as unknown[]).map(inner);

        case "ObjectExpression": {
            const out: Record<string, unknown> = {};

            for (const property of node.properties as Node[]) {
                // `...policy`, with `policy` a `const` object literal of the file.
                if (property.type === "SpreadElement") {
                    const spread = inner(property.argument);

                    if (!isObject(spread)) {
                        throw new NotStatic(`${what} is not a literal`);
                    }

                    Object.assign(out, spread);
                    continue;
                }

                const key = property.type === "Property" ? keyOf(property) : undefined;

                if (key === undefined || property.kind !== "init" || property.method === true) {
                    throw new NotStatic(`${what} is not a literal`);
                }

                out[key] = inner(property.value);
            }

            return out;
        }
    }

    throw new NotStatic(`${what} is not a literal`);
}

/** The server files of a module: its entry and what it imports by a relative path, inside the module. */
function serverSources(
    module: string,
    files: Files,
    entry: string,
    whole: boolean,
): Map<string, Node> {
    const found = new Map<string, Node>();
    const queue = [entry];

    while (queue.length > 0) {
        const path = queue.shift()!;

        if (found.has(path)) {
            continue;
        }

        if (found.size >= MAX_SOURCES) {
            throw new NotStatic("the module has too many server files to read");
        }

        const bytes = files.read(path, MAX_SOURCE_BYTES);

        if (bytes === undefined) {
            throw new NotStatic(`${path} cannot be read`);
        }

        let program: Node;

        try {
            program = parseCode(path, bytes.toString("utf8"), 400).program as unknown as Node;
        } catch {
            throw new NotStatic(`${path} cannot be parsed`);
        }

        found.set(path, program);

        walk(program, (node) => {
            const source =
                (node.type === "ImportDeclaration" ||
                    node.type === "ExportNamedDeclaration" ||
                    node.type === "ExportAllDeclaration") &&
                isNode(node.source) &&
                node.importKind !== "type"
                    ? node.source.value
                    : undefined;

            if (typeof source !== "string" || !/^\.\.?\//.test(source)) {
                return;
            }

            const next = posix.normalize(posix.join(posix.dirname(path), source));

            // Only the module's own server code (a package: all of it): browser files and assets are not read here.
            if (
                /\.(?:[cm]?ts)$/.test(next) &&
                !next.startsWith("../") &&
                (whole || next === `${module}.ts` || next.startsWith(`${module}/`))
            ) {
                queue.push(next);
            }
        });
    }

    return found;
}

/** The module's powers that a beta 4 module asks for on `web`. */
const POWERS: ReadonlySet<string> = new Set([
    "client",
    "records",
    "adoptRecords",
    "store",
    "agentFacet",
    "provide",
    "defineKnotType",
]);

/** The names of `web` in the entry: its default export's second parameter, and names set to it. */
function webNames(program: Node): Set<string> {
    const names = new Set<string>();
    const functions = new Map<string, Node>();
    const bindings = new Map<string, unknown>();

    walk(program, (node) => {
        if (node.type === "FunctionDeclaration" && nameOf(node.id) !== undefined) {
            functions.set(nameOf(node.id)!, node);
        } else if (node.type === "VariableDeclarator" && nameOf(node.id) !== undefined) {
            bindings.set(nameOf(node.id)!, node.init);
        }
    });

    walk(program, (node) => {
        if (node.type !== "ExportDefaultDeclaration") {
            return;
        }

        let setup: unknown = node.declaration;
        const name = nameOf(setup);

        if (name !== undefined) {
            setup = functions.get(name) ?? bindings.get(name);
        }

        if (isNode(setup) && Array.isArray(setup.params)) {
            const param = setup.params[1] as unknown;
            const target = isNode(param) && param.type === "AssignmentPattern" ? param.left : param;

            if (nameOf(target) !== undefined) {
                names.add(nameOf(target)!);
            } else if (target !== undefined) {
                throw new NotStatic("the default export takes web apart");
            }
        }
    });

    for (let size = -1; size !== names.size;) {
        size = names.size;

        for (const [name, init] of bindings) {
            if (names.has(nameOf(init) ?? "")) {
                names.add(name);
            }
        }
    }

    return names;
}

interface PowerCall {
    readonly power: string;
    readonly args: readonly unknown[];
}

/** Every call of a power on `web` in the entry. A power reached in any other way: `NotStatic`. */
function powerCalls(entry: string, sources: ReadonlyMap<string, Node>): PowerCall[] {
    const names = webNames(sources.get(entry)!);
    const calls: PowerCall[] = [];
    // A power on web as a callee, or under `typeof` (a beta 4 check that the member is there).
    const seen = new Set<Node>();

    for (const [path, program] of sources) {
        walk(program, (node) => {
            if (node.type === "CallExpression" && isNode(node.callee)) {
                seen.add(node.callee);
            } else if (
                node.type === "UnaryExpression" &&
                node.operator === "typeof" &&
                isNode(node.argument)
            ) {
                seen.add(node.argument);
            }
        });

        walk(program, (node) => {
            // `web` taken apart: what it calls cannot be read.
            if (
                path === entry &&
                node.type === "VariableDeclarator" &&
                isNode(node.id) &&
                node.id.type === "ObjectPattern" &&
                names.has(nameOf(node.init) ?? "")
            ) {
                throw new NotStatic("web is taken apart");
            }

            if (node.type === "CallExpression" && isNode(node.callee)) {
                const callee = node.callee;

                if (
                    path === entry &&
                    callee.type === "MemberExpression" &&
                    names.has(nameOf(callee.object) ?? "")
                ) {
                    const power = memberName(callee);

                    if (power !== undefined && POWERS.has(power)) {
                        calls.push({ power, args: node.arguments as unknown[] });
                    }
                }

                return;
            }

            if (node.type !== "MemberExpression") {
                return;
            }

            const onWeb = path === entry && names.has(nameOf(node.object) ?? "");
            const power = memberName(node);

            if (onWeb && power === undefined) {
                throw new NotStatic("web is read with a computed key");
            }

            if (power === undefined || !POWERS.has(power)) {
                return;
            }

            if (onWeb && !seen.has(node)) {
                throw new NotStatic(`web.${power} is used without a call`);
            }

            // `store` and `provide` are common names of other objects; the other powers are web's alone.
            if (!onWeb && power !== "store" && power !== "provide") {
                throw new NotStatic(`${path} reaches .${power} on something other than web`);
            }
        });
    }

    return calls;
}

const RECORD_TYPES: Readonly<Record<string, DataField>> = {
    string: "str",
    number: "num",
    boolean: "bool",
};

/** A beta 4 record field as a manifest field. */
function recordField(value: unknown): DataField {
    if (typeof value === "string" && RECORD_TYPES[value] !== undefined) {
        return RECORD_TYPES[value];
    }

    if (isObject(value)) {
        const optional = value.optional === true;

        if (typeof value.ref === "string") {
            return optional ? { ref: value.ref, optional } : { ref: value.ref };
        }

        const type = Array.isArray(value.enum)
            ? "str"
            : typeof value.type === "string"
              ? RECORD_TYPES[value.type]
              : undefined;

        if (typeof type === "string") {
            return optional ? { type: type as "str", optional } : type;
        }
    }

    throw new NotStatic("a record field is not a literal type");
}

/** A `web.records` or `web.adoptRecords` declaration as a manifest table: its last version. */
function recordTable(
    versions: unknown,
    options: { readonly scope?: unknown; readonly grants?: unknown },
): DataTableSchema {
    const last = Array.isArray(versions) ? (versions.at(-1) as unknown) : undefined;

    if (!isObject(last) || typeof last.version !== "number" || !isObject(last.fields)) {
        throw new NotStatic("a record declaration has no literal versions");
    }

    const fields: Record<string, DataField> = {};

    for (const [name, field] of Object.entries(last.fields)) {
        fields[name] = recordField(field);
    }

    return {
        version: last.version,
        fields,
        ...(isObject(last.indexes) && {
            indexes: last.indexes as Readonly<Record<string, readonly string[]>>,
        }),
        ...(options.grants === true && { share: "rows" as const }),
        scope: options.scope === "app" ? "app" : "conversation",
        // A beta 4 record set is records-tier: its watches get row deltas.
        live: "deltas",
    };
}

const COLUMNS: Readonly<Record<string, string>> = {
    str: "str",
    int: "int",
    num: "num",
    bool: "bool",
    json: "json",
    obj: "json",
};

/** The local names of `pi-pocket/store` helpers in a file (`table`, `str`, `opt`, …), by what they export. */
function storeImports(program: Node): Map<string, string> {
    const found = new Map<string, string>();

    walk(program, (node) => {
        if (
            node.type !== "ImportDeclaration" ||
            !isNode(node.source) ||
            node.source.value !== "pi-pocket/store"
        ) {
            return;
        }

        for (const specifier of node.specifiers as Node[]) {
            const imported =
                nameOf(specifier.imported) ??
                (isNode(specifier.imported) ? (specifier.imported.value as string) : undefined);
            const local = nameOf(specifier.local);

            if (imported !== undefined && local !== undefined) {
                found.set(local, imported);
            }
        }
    });

    return found;
}

/** A column call (`str()`, `opt(int())`) as a manifest field. */
function column(node: unknown, helpers: ReadonlyMap<string, string>): DataField {
    const callee = isNode(node) && node.type === "CallExpression" ? nameOf(node.callee) : undefined;
    const helper = callee === undefined ? undefined : helpers.get(callee);

    if (helper === "opt") {
        const inner = column(((node as Node).arguments as unknown[])[0], helpers);

        if (typeof inner === "string") {
            return { type: inner as "str", optional: true };
        }
    } else if (helper !== undefined && COLUMNS[helper] !== undefined) {
        return COLUMNS[helper] as DataField;
    }

    throw new NotStatic("a store column is not a literal column");
}

/** The store tables of a `web.store` declaration, read from the server files. */
function storeTables(
    spec: unknown,
    entry: string,
    sources: ReadonlyMap<string, Node>,
): { tables: Record<string, DataTableSchema>; quotaMiB: number | undefined } {
    if (!isNode(spec) || spec.type !== "ObjectExpression") {
        throw new NotStatic("the store declaration is not a literal");
    }

    const property = (object: Node, key: string): unknown =>
        (object.properties as Node[]).find(
            (each) => each.type === "Property" && keyOf(each) === key,
        )?.value;
    const quota = property(spec, "quotaMiB");
    const quotaMiB = quota === undefined ? undefined : json(quota, "quotaMiB");

    if (quotaMiB !== undefined && typeof quotaMiB !== "number") {
        throw new NotStatic("the store quota is not a literal number");
    }

    const listed = property(spec, "tables");

    if (!isNode(listed) || listed.type !== "ArrayExpression") {
        throw new NotStatic("the store's tables are not a literal list");
    }

    const bindings = new Map<string, Map<string, unknown>>();
    const imports = new Map<string, Map<string, { source: string; name: string }>>();

    for (const [path, program] of sources) {
        const own = new Map<string, unknown>();
        const imported = new Map<string, { source: string; name: string }>();

        walk(program, (node) => {
            if (node.type === "VariableDeclarator" && nameOf(node.id) !== undefined) {
                own.set(nameOf(node.id)!, node.init);
            } else if (
                node.type === "ImportDeclaration" &&
                isNode(node.source) &&
                typeof node.source.value === "string"
            ) {
                for (const specifier of node.specifiers as Node[]) {
                    const name = nameOf(specifier.imported);
                    const local = nameOf(specifier.local);

                    if (name !== undefined && local !== undefined) {
                        imported.set(local, { source: node.source.value, name });
                    }
                }
            }
        });
        bindings.set(path, own);
        imports.set(path, imported);
    }

    const resolve = (name: string, path: string, depth = 0): { node: unknown; path: string } => {
        if (depth > 16) {
            throw new NotStatic("a store table cannot be found");
        }

        const local = bindings.get(path)?.get(name);

        if (local !== undefined) {
            return { node: local, path };
        }

        const from = imports.get(path)?.get(name);

        if (from === undefined || !/^\.\.?\//.test(from.source)) {
            throw new NotStatic(`the store table ${name} is not a literal of the module`);
        }

        return resolve(
            from.name,
            posix.normalize(posix.join(posix.dirname(path), from.source)),
            depth + 1,
        );
    };

    const table = (
        node: unknown,
        path: string,
        depth = 0,
    ): { name: string; schema: DataTableSchema } => {
        if (depth > 16) {
            throw new NotStatic("a store table is too deep to read");
        }

        const bound = nameOf(node);

        if (bound !== undefined) {
            const found = resolve(bound, path);

            return table(found.node, found.path, depth + 1);
        }

        const helpers = storeImports(sources.get(path)!);
        const callee =
            isNode(node) && node.type === "CallExpression" ? nameOf(node.callee) : undefined;
        const helper = callee === undefined ? undefined : helpers.get(callee);
        const args = isNode(node) ? ((node.arguments as unknown[]) ?? []) : [];

        if (helper === "defineTable" || helper === "table") {
            const name = json(args[0], "a store table name");
            const options = args[1];

            if (
                typeof name !== "string" ||
                !isNode(options) ||
                options.type !== "ObjectExpression"
            ) {
                throw new NotStatic("a store table is not a literal");
            }

            const version = json(property(options, "version"), "a store table version");
            const columns = property(options, "columns");
            const key = property(options, "key");
            const indexes = property(options, "indexes");

            if (
                typeof version !== "number" ||
                !isNode(columns) ||
                columns.type !== "ObjectExpression"
            ) {
                throw new NotStatic("a store table is not a literal");
            }

            const fields: Record<string, DataField> = {};

            for (const each of columns.properties as Node[]) {
                const field = each.type === "Property" ? keyOf(each) : undefined;

                if (field === undefined) {
                    throw new NotStatic("a store column name is not a literal");
                }

                fields[field] = column(each.value, helpers);
            }

            return {
                name,
                schema: {
                    version,
                    ...(key !== undefined && { key: json(key, "a store key") as string[] }),
                    fields,
                    ...(indexes !== undefined && {
                        indexes: json(indexes, "store indexes") as Record<string, string[]>,
                    }),
                },
            };
        }

        if (helper === "evolveTable") {
            const base = table(args[0], path, depth + 1);
            const change = args[1];
            let body =
                isNode(change) && change.type === "ArrowFunctionExpression"
                    ? change.body
                    : undefined;
            const fields = { ...base.schema.fields };
            const added: [string, DataField][] = [];

            // `(t) => t.add("name", column()).add(…)`: only added columns can be read.
            while (isNode(body) && body.type === "CallExpression") {
                const callee = body.callee;
                const add = isNode(callee) && callee.type === "MemberExpression";

                if (!add || memberName(callee) !== "add") {
                    break;
                }

                const name = json((body.arguments as unknown[])[0], "a store column name");

                if (typeof name !== "string") {
                    throw new NotStatic("a store column name is not a literal");
                }

                added.unshift([name, column((body.arguments as unknown[])[1], helpers)]);
                body = callee.object;
            }

            if (!isNode(body) || body.type !== "Identifier") {
                throw new NotStatic("a store table change is not a literal list of added columns");
            }

            for (const [name, field] of added) {
                fields[name] = field;
            }

            return {
                name: base.name,
                schema: { ...base.schema, version: base.schema.version + 1, fields },
            };
        }

        throw new NotStatic("a store table is not a literal table(…) call");
    };

    const tables: Record<string, DataTableSchema> = {};

    for (const element of listed.elements as unknown[]) {
        const { name, schema } = table(element, entry);

        tables[name] = schema;
    }

    return { tables, quotaMiB };
}

/** What a module exports as a literal (`pocketApi`, `pip`), or undefined. */
function exported(program: Node, name: string): { value: unknown } | undefined {
    let found: { value: unknown } | undefined;

    walk(program, (node) => {
        if (node.type !== "ExportNamedDeclaration" || !isNode(node.declaration)) {
            return;
        }

        for (const each of (node.declaration.declarations as Node[] | undefined) ?? []) {
            if (nameOf(each.id) === name) {
                found = { value: json(each.init, `the ${name} export`) };
            }
        }
    });

    return found;
}

function deriveFrom(module: string, files: Files, entry?: string, whole = false): ManifestFound {
    try {
        return { manifest: derive(module, files, entry, whole), origin: "derived" };
    } catch (error) {
        if (error instanceof NotStatic) {
            return { manifest: undefined, origin: "none", reason: error.message };
        }

        throw error;
    }
}

/** The `const` bindings of a file, for spreads and names in literal declarations. A name bound twice is left out. */
function constantsOf(program: Node): Map<string, unknown> {
    const found = new Map<string, unknown>();
    const twice = new Set<string>();

    walk(program, (node) => {
        if (node.type !== "VariableDeclaration") {
            return;
        }

        for (const each of node.declarations as Node[]) {
            const name = nameOf(each.id);

            if (name === undefined) {
                continue;
            }

            if (found.has(name) || node.kind !== "const") {
                twice.add(name);
            }

            found.set(name, each.init);
        }
    });

    for (const name of twice) {
        found.delete(name);
    }

    return found;
}

function derive(
    module: string,
    files: Files,
    entry = `${module}.ts`,
    whole = false,
): ModuleManifest {
    if (!MODULE.test(module)) {
        throw new NotStatic("the module's name cannot be a manifest name");
    }

    const sources = serverSources(module, files, entry, whole);
    const program = sources.get(entry)!;
    const constants = constantsOf(program);
    const literal = (node: unknown, what: string) => json(node, what, constants);
    const api = exported(program, "pocketApi")?.value ?? OLDEST_POCKET_API;
    const pip = exported(program, "pip")?.value;

    if (typeof api !== "number" || (pip !== undefined && typeof pip !== "boolean")) {
        throw new NotStatic("pocketApi or pip is not a literal");
    }

    const manifest: {
        -readonly [K in keyof ModuleManifest]: ModuleManifest[K];
    } = { name: module, api, server: entry };
    const tables: Record<string, DataTableSchema> = {};
    const knots: Record<string, { liveHub?: boolean }> = {};
    let knotsStatic = true;

    const table = (name: unknown, schema: DataTableSchema) => {
        if (typeof name !== "string" || Object.hasOwn(tables, name)) {
            throw new NotStatic("a table name is not a literal, or is used twice");
        }

        tables[name] = schema;
    };

    for (const { power, args } of powerCalls(entry, sources)) {
        switch (power) {
            case "client": {
                const name = literal(args[0], "the browser module's name");
                const options = args[1] === undefined ? {} : literal(args[1], "web.client options");

                if (typeof name !== "string" || !isObject(options) || manifest.browser) {
                    throw new NotStatic("web.client is not a literal call");
                }

                // A folder serves its index.js.
                manifest.browser = {
                    entry: files.hasFolder(name) ? `${name}/index.js` : name,
                    access: (options.access as "owner" | "steer" | "view" | undefined) ?? "owner",
                    ...(options.transcript === true && { transcript: true }),
                    ...(options.editor === true && { editor: true }),
                    ...(options.screens === true && { screens: true }),
                };
                break;
            }

            case "records": {
                const name = literal(args[0], "a record set name");
                const options = literal(args[1], "a record declaration");

                table(
                    name,
                    Array.isArray(options)
                        ? recordTable(options, {})
                        : isObject(options)
                          ? recordTable(options.versions, options)
                          : recordTable(undefined, {}),
                );
                break;
            }

            case "adoptRecords":
                table(
                    literal(args[0], "a record set name"),
                    recordTable(literal(args[2], "versions"), {}),
                );
                break;

            case "store": {
                const store = storeTables(args[0], entry, sources);

                for (const [name, schema] of Object.entries(store.tables)) {
                    table(name, schema);
                }

                if (store.quotaMiB !== undefined) {
                    manifest.data = { quotaMiB: store.quotaMiB };
                }

                break;
            }

            case "agentFacet": {
                const path = literal(args[0], "the agent entry");
                const options =
                    args[1] === undefined ? {} : literal(args[1], "web.agentFacet options");

                if (typeof path !== "string" || !isObject(options) || manifest.agent) {
                    throw new NotStatic("web.agentFacet is not a literal call");
                }

                manifest.agent = {
                    entry: path.replace(/^\.\//, ""),
                    ...(options.subagents === true && { subagents: true }),
                    ...(Array.isArray(options.services) && {
                        uses: options.services as string[],
                    }),
                    ...(typeof options.timeoutMs === "number" && {
                        timeoutMs: options.timeoutMs,
                    }),
                };
                break;
            }

            case "provide": {
                const options =
                    args[1] === undefined ? {} : literal(args[1], "web.provide options");

                if (!isObject(options)) {
                    throw new NotStatic("web.provide options are not a literal");
                }

                manifest.provides = [
                    typeof options.capability === "string" && CAPABILITY.test(options.capability)
                        ? `cap:${options.capability}`
                        : module,
                ];
                break;
            }

            case "defineKnotType": {
                // A knot type is not a power: its name goes on the card when it is a literal.
                const spec = args[0];
                const name = isNode(spec)
                    ? (spec.properties as Node[] | undefined)?.find(
                          (each) => each.type === "Property" && keyOf(each) === "name",
                      )?.value
                    : undefined;
                const hub = isNode(spec)
                    ? (spec.properties as Node[] | undefined)?.find(
                          (each) => each.type === "Property" && keyOf(each) === "liveHub",
                      )?.value
                    : undefined;
                let type: unknown;

                try {
                    type = literal(name, "a knot type name");
                } catch {
                    knotsStatic = false;
                }

                if (typeof type === "string") {
                    let live = false;

                    try {
                        live = hub !== undefined && literal(hub, "liveHub") === true;
                    } catch {
                        // Not a literal: the card does not say it.
                    }

                    knots[type] = live ? { liveHub: true } : {};
                } else {
                    knotsStatic = false;
                }

                break;
            }
        }
    }

    if (Object.keys(tables).length > 0) {
        manifest.data = { ...manifest.data, tables };
    }

    // Only a whole list of knot types: 1 that the card cannot name would make the rest a part.
    if (knotsStatic && Object.keys(knots).length > 0) {
        manifest.knots = knots;
    }

    if (pip !== undefined) {
        manifest.pip = pip;
    }

    return canonicalManifest(manifest);
}

/**
 * The machine build of a `package.json#piPocket`, in either form: the beta 4 `build` fields (`buildManifest`), or a
 * beta 5 manifest, whose entries are `server`, `browser.entry` and `agent.entry`, and whose addons are `build.native`
 * (`binary` is the beta 4 `binaryPath`). Each prebuild keeps its sidecar `libraries`. Throws in words for the author.
 */
export function buildOfPackage(piPocket: unknown): PocketBuildManifest {
    if (!isModuleManifest(piPocket)) {
        return buildManifest(isObject(piPocket) ? piPocket.build : undefined);
    }

    const manifest = parseManifest(piPocket, { where: "package.json#piPocket" });
    const nativeAddons: Record<string, { minNapiVersion: number; platforms: object }> = {};

    for (const [addon, native] of Object.entries(manifest.build?.native ?? {})) {
        const platforms: Record<string, NativePrebuild> = {};

        for (const [platform, prebuild] of Object.entries(native.platforms)) {
            if (prebuild !== undefined) {
                platforms[platform] = {
                    package: prebuild.package,
                    binaryPath: prebuild.binary.replace(/^\.\//, ""),
                    ...(prebuild.libraries !== undefined && { libraries: prebuild.libraries }),
                };
            }
        }

        nativeAddons[addon] = { minNapiVersion: native.minNapiVersion, platforms };
    }

    // The beta 4 check of entries and prebuilds, on the same facts.
    return buildManifest({
        serverEntry: manifest.server ?? `${manifest.name}.ts`,
        ...(manifest.agent?.entry !== undefined && { agentEntry: manifest.agent.entry }),
        ...(manifest.browser?.entry !== undefined && { clientEntry: manifest.browser.entry }),
        ...(Object.keys(nativeAddons).length > 0 && { nativeAddons }),
    });
}

/**
 * The manifest of a machine build as it is installed: the build bundles its entries beside the module
 * (`dep-builder.ts`): the server to `<module>.ts`, the browser part to `<module>/index.js`, and the agent entry to
 * `<module>/agent.ts`. The build keeps this as `<module>/pocket.json`, so the load check reads the built paths.
 */
export function builtManifest(manifest: ModuleManifest): ModuleManifest {
    const module = manifest.name;

    return canonicalManifest({
        ...manifest,
        server: `${module}.ts`,
        ...(manifest.browser !== undefined && {
            browser: { ...manifest.browser, entry: `${module}/index.js` },
        }),
        ...(manifest.agent?.entry !== undefined && {
            agent: { ...manifest.agent, entry: `${module}/agent.ts` },
        }),
    });
}

/** A manifest with its top-level keys in the order of `MANIFEST_KEYS`: the same manifest always prints the same. */
export function canonicalManifest(manifest: ModuleManifest): ModuleManifest {
    const ordered: Record<string, unknown> = {};

    for (const key of MANIFEST_KEYS) {
        if (manifest[key] !== undefined) {
            ordered[key] = manifest[key];
        }
    }

    return ordered as unknown as ModuleManifest;
}

/**
 * The manifest of an npm package or of a machine build's source, from its `package.json`: `piPocket` when it is a beta
 * 5 manifest, else 1 derived from the beta 4 fields (`module`, `api`, `build`) and the code of the server entry.
 * `files`: the package's files by path, or its folder. Runs no package code.
 */
export function findPackageManifest(files: ReadonlyMap<string, Buffer> | string): ManifestFound {
    const from = typeof files === "string" ? folderOf(files) : filesOf(files);
    const bytes = from.read("package.json", MAX_MANIFEST_BYTES * 4);
    let pack: unknown;

    try {
        pack = bytes === undefined ? undefined : JSON.parse(bytes.toString("utf8"));
    } catch {
        pack = undefined;
    }

    const pocket = isObject(pack) ? pack.piPocket : undefined;

    if (!isObject(pocket)) {
        return { manifest: undefined, origin: "none", reason: "package.json has no piPocket" };
    }

    if (isModuleManifest(pocket)) {
        return {
            manifest: parseManifest(pocket, { where: "package.json#piPocket" }),
            origin: "package.json#piPocket",
        };
    }

    const module = pocket.module;
    let build: PocketBuildManifest | undefined;

    try {
        build = pocket.build === undefined ? undefined : buildManifest(pocket.build);
    } catch (error) {
        return { manifest: undefined, origin: "none", reason: (error as Error).message };
    }

    if (typeof module !== "string") {
        return { manifest: undefined, origin: "none", reason: "piPocket.module is not a name" };
    }

    const found = deriveFrom(module, from, build?.serverEntry ?? `${module}.ts`, true);

    if (found.manifest === undefined || build === undefined) {
        return found;
    }

    const native: Record<string, ManifestNativeAddon> = {};

    for (const [addon, spec] of Object.entries(build.nativeAddons ?? {})) {
        const platforms: Record<string, { package: string; binary: string }> = {};

        for (const [platform, prebuild] of Object.entries(spec.platforms) as [
            string,
            NativePrebuild,
        ][]) {
            platforms[platform] = {
                package: prebuild.package,
                binary: prebuild.binaryPath,
                ...(prebuild.libraries !== undefined && { libraries: prebuild.libraries }),
            };
        }

        native[addon] = { minNapiVersion: spec.minNapiVersion, platforms };
    }

    return {
        manifest: canonicalManifest({
            ...found.manifest,
            // A build's entries are its sources: the build puts them beside the module (`builtManifest`).
            ...(found.manifest.browser !== undefined &&
                build.clientEntry !== undefined && {
                    browser: { ...found.manifest.browser, entry: build.clientEntry },
                }),
            ...(build.agentEntry !== undefined && {
                agent: { ...found.manifest.agent, entry: build.agentEntry },
            }),
            ...(Object.keys(native).length > 0 && { build: { native } }),
        }),
        origin: "derived",
    };
}

// ─── Check the code against the manifest ──────────────────────────────────────

const AUDIENCE: Readonly<Record<string, number>> = { owner: 0, steer: 1, view: 2 };

/** What a module exports that the manifest covers (`pip`). */
export interface ManifestExports {
    readonly pip?: unknown;
}

/**
 * Check what a version registered while it loaded against its declared manifest: code that asks for more (a browser
 * part, a wider access, transcript, editor or screen access, a table, a row share, an agent entry, a service, PiP)
 * does not load. The error names the manifest line to change. `text`: the manifest's JSON, for the line.
 */
export function checkManifestPart(
    manifest: ModuleManifest,
    part: Pick<WebPart, "client" | "records" | "service" | "capability" | "depth" | "module">,
    options: { readonly exports?: ManifestExports; readonly text?: string } = {},
): void {
    const where = manifestPath(part.module);

    const refuse: (path: Path, message: string) => never = (path, message) => {
        throw new ManifestError(where, path, `the code asks for more: ${message}`, options.text);
    };

    const client = part.client;

    if (client !== undefined) {
        const browser = manifest.browser;

        if (browser === undefined) {
            refuse(["browser"], `it adds the browser module ${client.name}; declare browser`);
        }

        const access = browser.access ?? "owner";

        if (AUDIENCE[client.access]! > AUDIENCE[access]!) {
            refuse(
                ["browser", "access"],
                `its browser module loads for "${client.access}", and the manifest says "${access}"`,
            );
        }

        if (browser.entry !== undefined && browser.entry.split("/")[0] !== client.name) {
            refuse(["browser", "entry"], `its browser module is ${client.name}`);
        }

        for (const key of ["transcript", "editor"] as const) {
            if (client[key] === true && browser[key] !== true) {
                refuse(["browser", key], `${key} access; set browser.${key} to true`);
            }
        }

        if (
            client.screens === true &&
            (browser.screens === undefined ||
                browser.screens === false ||
                (Array.isArray(browser.screens) && browser.screens.length === 0))
        ) {
            refuse(["browser", "screens"], "screen access; list the screens in browser.screens");
        }
    }

    const tables = manifest.data?.tables ?? {};
    const retired = manifest.data?.retired ?? [];

    const table = (name: string, share: boolean, scope: "app" | "conversation" | undefined) => {
        if (retired.includes(name)) {
            refuse(["data", "retired"], `${name} is retired, and the code declares it`);
        }

        const schema = tables[name];

        if (schema === undefined) {
            refuse(["data", "tables"], `the table ${name}; declare it in data.tables`);
        }

        if (share && schema.share !== "rows") {
            refuse(["data", "tables", name, "share"], `row grants on ${name}; set share to "rows"`);
        }

        if (scope !== undefined && (schema.scope ?? "app") !== scope) {
            refuse(["data", "tables", name, "scope"], `${name} has the scope ${scope}`);
        }
    };

    for (const binding of part.records ?? []) {
        // A retired name that the host keeps for its stored rows (`data.retired`, `data-web.ts`): kept, not declared.
        if (binding.retired === true) {
            continue;
        }

        table(
            binding.reader.name,
            binding.reader.grants === true,
            binding.reader.scope === "app" ? "app" : "conversation",
        );
    }

    const store = part.depth.get("owned-stores") as
        { spec?: { tables?: readonly { name: string }[]; quotaMiB?: number } } | undefined;

    for (const each of store?.spec?.tables ?? []) {
        table(each.name, false, undefined);
    }

    const quota = store?.spec?.quotaMiB;

    // With no quota in the manifest, the card says the default one: a larger one asks for more.
    if (quota !== undefined && quota > (manifest.data?.quotaMiB ?? DEFAULT_QUOTA_MIB)) {
        refuse(["data", "quotaMiB"], `a store quota of ${quota} MiB`);
    }

    const facet = (
        part.depth.get("agentFacets") as
            | {
                  facet?: {
                      entry: string;
                      options?: { services?: readonly string[]; subagents?: boolean };
                  };
              }
            | undefined
    )?.facet;

    if (facet !== undefined) {
        const entry = facet.entry.replace(/^\.\//, "");

        if (manifest.agent?.entry === undefined) {
            refuse(["agent"], `the agent entry ${entry}; declare agent.entry`);
        }

        if (manifest.agent.entry !== entry) {
            refuse(["agent", "entry"], `the agent entry ${entry}`);
        }

        // The options of web.agentFacet ask for no more than the manifest declares (Astra 8).
        const uses = (manifest.agent.uses ?? []).map((each) => each.replace(/@\d+$/, ""));

        for (const service of facet.options?.services ?? []) {
            if (!uses.includes(service.replace(/@\d+$/, ""))) {
                refuse(["agent", "uses"], `its agent entry uses ${service}; list it in agent.uses`);
            }
        }

        if (facet.options?.subagents === true && manifest.agent.subagents !== true) {
            refuse(["agent", "subagents"], "its agent entry in subagents; set agent.subagents");
        }
    }

    if (part.service !== undefined) {
        const offered = part.capability ?? part.module;
        const provides = (manifest.provides ?? []).map((each) => each.replace(/@\d+$/, ""));

        if (!provides.includes(offered)) {
            refuse(["provides"], `it provides ${offered}; list it in provides`);
        }
    }

    if (options.exports?.pip === true && manifest.pip !== true) {
        refuse(["pip"], "PiP calls; set pip to true");
    }
}

// ─── Reads, for the data engine and the agent entry ───────────────────────────

/** 1 declared read, as the host admits it (`beta5-contracts.md` contract 1). */
export interface DeclaredRead {
    readonly table: string;
    readonly fields: readonly string[];
    readonly rule: DataReadRule;
    readonly knot?: { readonly field: string; readonly capability: string };
    /** Agent side: the tools that may read it. Undefined: any tool of the agent entry. */
    readonly tools?: readonly string[];
}

/** The reads that 1 side declares, by table. None by default. */
export function declaredReads(
    manifest: ModuleManifest | undefined,
    side: "agent" | "browser",
): ReadonlyMap<string, DeclaredRead> {
    const found = new Map<string, DeclaredRead>();
    const reads = manifest?.[side]?.reads ?? {};

    for (const [table, spec] of Object.entries(reads) as [string, DataReadSpec][]) {
        const schema = manifest?.data?.tables?.[table];

        if (schema === undefined) {
            continue;
        }

        const read = (Array.isArray(spec) ? { fields: spec } : spec) as {
            readonly fields: readonly string[];
            readonly knot?: { readonly field: string; readonly capability: string };
            readonly tools?: readonly string[];
        };

        found.set(table, {
            table,
            fields: read.fields,
            rule: dataReadRule(schema, spec),
            ...(read.knot !== undefined && { knot: read.knot }),
            ...(read.tools !== undefined && { tools: read.tools }),
        });
    }

    return found;
}

// ─── Powers, for the check before an import ───────────────────────────────────

/**
 * The powers that a module's manifest asks for, 1 string each (design §2.4 rule 7, §3): a version whose list has a string
 * that the approved list does not have asks for more, and waits for a card before its import. Fewer or the same: no
 * card. A browser part for the owner's tabs only is no power, as in `wider()`. An access allows the narrower ones too, so
 * that a narrower access is a subset. A knot action that no longer asks first is a new power. `quota:<MiB>` compares by
 * size (`widerPowers`). With no manifest: 1 string, so a manifest that appears asks.
 */
export function manifestPowers(found: ManifestFound): string[] {
    if (found.manifest === undefined) {
        return ["no manifest"];
    }

    const manifest = found.manifest;
    const powers = new Set<string>();
    const add = (...each: string[]) => each.forEach((power) => powers.add(power));
    const browser = manifest.browser;

    // A declared manifest binds the code; a derived one only describes beta 4 code.
    if (found.origin !== "derived") {
        add("manifest:declared");
    }

    if (browser !== undefined) {
        const access = browser.access ?? "owner";

        if (access !== "owner") {
            add("browser:steer", ...(access === "view" ? ["browser:view"] : []));
        }

        if (browser.editor === true) {
            add("editor");
        }

        if (browser.transcript === true) {
            add("transcript");
        }

        // A list of screens grants every screen (`manifest-entries.ts`): the card says so.
        if (
            browser.screens === true ||
            (Array.isArray(browser.screens) && browser.screens.length > 0)
        ) {
            add("screen:*");
        }
    }

    const agent = manifest.agent;

    if (agent?.entry !== undefined) {
        add(`agent:${agent.entry}`, ...(agent.subagents === true ? ["agent:subagents"] : []));
    }

    add(...(agent?.tools ?? []).map((tool) => `agent-tool:${tool}`));
    add(...(agent?.uses ?? []).map((service) => `agent-uses:${service}`));

    for (const side of ["agent", "browser"] as const) {
        for (const read of declaredReads(manifest, side).values()) {
            const rule =
                read.rule === "per-row"
                    ? read.knot === undefined
                        ? "rows"
                        : `knot:${read.knot.field}:${read.knot.capability}`
                    : "owner";
            const tools = read.tools ?? ["*"];

            for (const field of read.fields) {
                for (const tool of side === "agent" ? tools : ["*"]) {
                    add(`read:${side}:${read.table}.${field}:${rule}:${tool}`);
                }
            }
        }
    }

    for (const [name, schema] of Object.entries(manifest.data?.tables ?? {})) {
        // A new version of a table is a data change: it asks too.
        add(
            `table:${name}`,
            `table:${name}@${schema.version}`,
            ...(schema.share === "rows" ? [`table:${name}:rows`] : []),
        );
    }

    if (manifest.data?.quotaMiB !== undefined) {
        add(`quota:${manifest.data.quotaMiB}`);
    }

    for (const [type, knot] of Object.entries(manifest.knots ?? {})) {
        add(`knot:${type}`, ...(knot.liveHub === true ? [`knot:${type}:hub`] : []));

        for (const [action, spec] of Object.entries(knot.actions ?? {})) {
            add(`knot-action:${type}.${action}`);

            if (spec.danger === undefined) {
                add(`knot-action:${type}.${action}:unasked`);
            }
        }
    }

    add(...(manifest.requires ?? []).map((service) => `requires:${service}`));
    add(...(manifest.provides ?? []).map((service) => `provides:${service}`));

    for (const [member, source] of Object.entries(manifest.companions ?? {})) {
        add(`member:${member}:${source}`);
    }

    for (const [addon, native] of Object.entries(manifest.build?.native ?? {}) as [
        string,
        ManifestNativeAddon,
    ][]) {
        for (const [platform, prebuild] of Object.entries(native.platforms)) {
            add(`native:${addon}:${platform}:${JSON.stringify(prebuild)}`);
        }
    }

    if (manifest.pip === true) {
        add("pip");
    }

    return [...powers].sort();
}

/** What `next` asks for that `approved` does not (both from `manifestPowers`). */
export function widerPowers(approved: readonly string[], next: readonly string[]): string[] {
    const quota = (list: readonly string[]) =>
        Math.max(
            0,
            ...list
                .filter((each) => each.startsWith("quota:"))
                .map((each) => Number(each.slice(6))),
        );

    // The beta 4 path (no manifest, or one derived from beta 4 code) has no powers to compare: its reach is checked
    // when it loads. A declared manifest that appears is more.
    if (approved.includes("no manifest") && !next.includes("manifest:declared")) {
        return [];
    }

    // A table's version: only a higher one than approved is more (a migration); an earlier one is not (an Undo).
    const version = /^table:(.+)@(\d+)$/;
    const highest = (table: string) =>
        Math.max(
            0,
            ...approved.flatMap((each) => {
                const found = version.exec(each);

                return found?.[1] === table ? [Number(found[2])] : [];
            }),
        );
    const more = next.filter((power) => {
        const found = version.exec(power);

        if (found !== null) {
            return Number(found[2]) > highest(found[1]!);
        }

        return !power.startsWith("quota:") && !approved.includes(power);
    });

    return quota(next) > quota(approved) ? [...more, `quota:${quota(next)}`] : more;
}

// ─── The card ─────────────────────────────────────────────────────────────────

/** Whether a table of the manifest is the target of a `ref` of another of its tables. */
function targeted(manifest: ModuleManifest, name: string): boolean {
    return Object.values(manifest.data?.tables ?? {}).some((table) =>
        Object.values(table.fields).some(
            (field) => typeof field === "object" && "ref" in field && field.ref === name,
        ),
    );
}

const WHO: Readonly<Record<string, string>> = {
    owner: "the owner's tabs",
    steer: "the tabs of people who can steer",
    view: "the tabs of everyone who can view",
};

function readLine(side: string, manifest: ModuleManifest, read: DeclaredRead): string {
    const who =
        read.rule === "per-row"
            ? read.knot === undefined
                ? "each row by its own grants"
                : `each row by ${read.knot.capability} on the knot in ${read.knot.field}`
            : side === "Agent"
              ? "only when the owner alone sees the session"
              : "only in the owner's tabs";
    const tools = read.tools === undefined ? "" : `; tools ${read.tools.join(", ")}`;

    return `${side} reads ${read.table} (${read.fields.join(", ")}): ${who}${tools}`;
}

/**
 * The approval card's lines of a module, drawn only from its manifest (design §2.3, §2.4 rule 4): what runs where,
 * who loads the browser part, editor access and screen access as 2 lines, the other powers, the data, the knots, the
 * services, the app's other members and the native build. With no manifest: 1 line that says so, and the card is drawn
 * as in beta 4. `stored`: the tier of a table name that already has data, which pins it. Runs no module code.
 */
export function manifestLines(
    found: ManifestFound,
    stored: (table: string) => DataTier | undefined = () => undefined,
): string[] {
    if (found.manifest === undefined) {
        return [`No manifest: ${found.reason}. The card is drawn as in beta 4.`];
    }

    const manifest = found.manifest;
    const lines: string[] = [
        found.origin === "derived"
            ? "Manifest: derived from the beta 4 code."
            : `Manifest: ${found.origin}.`,
    ];

    if (manifest.app !== undefined) {
        lines.push(`App: ${manifest.app}.`);
    }

    lines.push(
        `Server: ${manifest.server ?? `${manifest.name}.ts`} runs once, with the owner's rights.`,
    );

    const browser = manifest.browser;

    if (browser !== undefined) {
        lines.push(
            `Browser: ${browser.entry ?? manifest.name} loads in ${WHO[browser.access ?? "owner"]}, with the rights of each person.`,
        );
        lines.push(`Editor access: ${browser.editor === true ? "yes" : "no"}.`);
        // A list names the screens that it replaces, and the access is to every screen (`manifest-entries.ts`).
        lines.push(
            `Screen access: ${
                browser.screens === true
                    ? "every screen"
                    : Array.isArray(browser.screens) && browser.screens.length > 0
                      ? `every screen (it replaces ${browser.screens.join(", ")})`
                      : "no"
            }.`,
        );

        if (browser.transcript === true) {
            lines.push("Transcript access: the browser part reads the transcript.");
        }
    }

    const agent = manifest.agent;

    if (agent?.entry !== undefined) {
        lines.push(
            `Agent: ${agent.entry} runs in each session's agent process${agent.subagents === true ? ", subagents too" : ""}.`,
        );
    }

    if (agent?.tools !== undefined && agent.tools.length > 0) {
        lines.push(`Agent tools: ${agent.tools.join(", ")}.`);
    }

    if (agent?.uses !== undefined && agent.uses.length > 0) {
        lines.push(`Agent services: ${agent.uses.join(", ")}.`);
    }

    for (const read of declaredReads(manifest, "agent").values()) {
        lines.push(`${readLine("Agent", manifest, read)}.`);
    }

    for (const read of declaredReads(manifest, "browser").values()) {
        lines.push(`${readLine("Browser", manifest, read)}.`);
    }

    const data = manifest.data;
    const tables = Object.entries(data?.tables ?? {});

    if (tables.length > 0 || data?.quotaMiB !== undefined) {
        lines.push(
            `Data: ${tables.length} ${tables.length === 1 ? "table" : "tables"}${data?.quotaMiB === undefined ? "" : `, store quota ${data.quotaMiB} MiB`}.`,
        );
    }

    for (const [name, schema] of tables) {
        const tier = dataTier(schema, {
            stored: stored(name),
            targeted: targeted(manifest, name),
        });
        const share = schema.share === "rows" ? ", rows shared by grant" : "";
        const scope = schema.scope === "conversation" ? ", 1 for each session" : "";

        lines.push(
            `Table ${name}: ${tier === "records" ? "records" : "store"} tier, version ${schema.version}${share}${scope}.`,
        );
    }

    if (data?.retired !== undefined && data.retired.length > 0) {
        lines.push(`Retired tables, rows kept: ${data.retired.join(", ")}.`);
    }

    for (const [type, knot] of Object.entries(manifest.knots ?? {})) {
        lines.push(`Knot type ${type}${knot.liveHub === true ? ", with a live hub" : ""}.`);

        for (const [action, spec] of Object.entries(knot.actions ?? {})) {
            if (spec.danger !== undefined) {
                lines.push(`Knot action ${type}.${action} asks first: ${spec.danger}`);
            }
        }
    }

    if (manifest.requires !== undefined && manifest.requires.length > 0) {
        lines.push(`Needs: ${manifest.requires.join(", ")}.`);
    }

    if (manifest.provides !== undefined && manifest.provides.length > 0) {
        lines.push(`Provides: ${manifest.provides.join(", ")}.`);
    }

    for (const [member, source] of Object.entries(manifest.companions ?? {})) {
        lines.push(`App member ${member}: ${source}.`);
    }

    for (const [addon, native] of Object.entries(manifest.build?.native ?? {}) as [
        string,
        ManifestNativeAddon,
    ][]) {
        for (const [platform, prebuild] of Object.entries(native.platforms)) {
            const libraries =
                prebuild?.libraries !== undefined && prebuild.libraries.length > 0
                    ? `, with ${prebuild.libraries.join(", ")}`
                    : "";

            lines.push(
                `Native addon ${addon} (${platform}): ${prebuild?.binary} from ${prebuild?.package}${libraries}.`,
            );
        }
    }

    if (manifest.pip === true) {
        lines.push("PiP may call its tools.");
    }

    return lines;
}
