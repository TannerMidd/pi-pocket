/**
 * What Pi Pocket's own modules declare about themselves, in `extensions/<name>/plugin.json`: the title, the place in the
 * install order, whether the module starts on, the modules it needs, the tool names it keeps, and its row in the library.
 *
 * A declaration is read without running the module. It is data, not permission. What is always on (`REQUIRED` in
 * `reload.ts`), who may load a browser module, and who may call a route stay in core, and a declaration that tries to
 * say so is refused. Only the app's own folder is read: a drop-in's `plugin.json` means nothing.
 */
import { closeSync, constants, fstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { arr, compile, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { describe } from "./errors.ts";
import { openNoFollowSync } from "./no-follow.ts";

/** The declaration's file, in the module's own folder. */
export const PLUGIN_FILE = "plugin.json";
/** The largest declaration that is read. */
const MAX_BYTES = 16 * 1024;

const NAME = "^[a-z0-9][a-z0-9-]{0,63}$";
const line = (maxLength: number) => str({ minLength: 1, maxLength });

const validator = compile(
    obj({
        title: line(60),
        /** Its place in the install order: the order of hooks and prompt sections. No two modules share one. */
        order: int({ minimum: 0 }),
        /**
         * Whether it is on while the owner has not chosen: in every profile, only in those from before 0.37.0, or in
         * none. A saved choice always wins.
         */
        default: oneOf(["on", "on-in-old-profiles", "off"]),
        /** Modules it cannot work without, by name. */
        needs: opt(arr(str({ pattern: NAME }), { maxItems: 20 })),
        /** Tool names that are its own, on or off: a drop-in cannot take them. */
        tools: opt(arr(str({ pattern: "^[a-z][a-z0-9_]{0,63}$" }), { maxItems: 50 })),
        /**
         * The message box commands its browser module adds, by name. Only words: while none of them is there, the
         * message box can say which module is off, or still loading. They add no command, and keep no name.
         */
        commands: opt(arr(str({ pattern: "^[a-z][a-z0-9_-]{0,63}$" }), { maxItems: 20 })),
        /** Its row in the extension library. */
        library: obj({
            group: line(60),
            icon: line(40),
            line: line(160),
            order: int({ minimum: 0 }),
        }),
    }),
);

export type PluginMetadata = {
    title: string;
    order: number;
    default: "on" | "on-in-old-profiles" | "off";
    needs?: string[];
    /** Tool names that no drop-in may have, also while the module is off. The loader keeps a running module's others. */
    tools?: string[];
    /** Commands that its browser module adds to the message box: words for people, never a claim. */
    commands?: string[];
    library: { group: string; icon: string; line: string; order: number };
};

/** A declaration's text, checked. Throws an error that says what is wrong with it. */
export function parsePluginMetadata(text: string): PluginMetadata {
    const result = validator.validate(JSON.parse(text));

    if (!result.ok) {
        const [first] = result.errors;

        throw new Error(`${first?.path || "the declaration"} ${first?.message ?? "is not valid"}`);
    }

    return result.value as PluginMetadata;
}

function readDeclaration(path: string): PluginMetadata | undefined {
    let file: number;

    try {
        file = openNoFollowSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;

        if (code === "ENOENT" || code === "ENOTDIR") {
            return undefined;
        }

        throw error;
    }

    try {
        const stats = fstatSync(file);

        if (!stats.isFile() || stats.size > MAX_BYTES) {
            throw new Error(`it must be a file of ${MAX_BYTES} bytes at most`);
        }

        return parsePluginMetadata(readFileSync(file, "utf8"));
    } finally {
        closeSync(file);
    }
}

/** Extension modules in a folder: `.ts` files, except tests and files starting with `_`. A missing folder has none. */
export function moduleFiles(directory: string): string[] {
    try {
        return readdirSync(directory).filter(
            (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("_"),
        );
    } catch {
        return [];
    }
}

const nameOf = (file: string) => file.replace(/\.ts$/, "");

/** The declarations of the app's own modules, read once. */
export class PluginCatalog {
    readonly #files: readonly string[];
    readonly #entries = new Map<string, PluginMetadata>();
    /** What is wrong with the declarations, by module file. */
    readonly problems: ReadonlyMap<string, string>;

    /** `directory` is the app's own folder of modules, and `files` the modules in it (`goals.ts`). */
    constructor(directory: string, files: readonly string[]) {
        this.#files = files;

        const problems = new Map<string, string>();
        const places = new Map<number, string>();
        const owners = new Map<string, string>();

        for (const file of [...files].sort()) {
            try {
                const entry = readDeclaration(join(directory, nameOf(file), PLUGIN_FILE));

                if (entry === undefined) {
                    continue;
                }

                this.#entries.set(file, entry);

                const taken = places.get(entry.order);

                if (taken !== undefined) {
                    problems.set(file, `${taken} has the order ${entry.order} too`);
                }

                places.set(entry.order, file);

                for (const tool of entry.tools ?? []) {
                    const owner = owners.get(tool);

                    if (owner !== undefined) {
                        problems.set(file, `the tool ${tool} is ${owner}'s`);
                    }

                    owners.set(tool, file);
                }
            } catch (error) {
                problems.set(file, `${PLUGIN_FILE}: ${describe(error)}`);
            }
        }

        for (const [file, entry] of this.#entries) {
            const missing = entry.needs?.find((name) => !files.includes(`${name}.ts`));

            if (missing !== undefined) {
                problems.set(file, `it needs ${missing}, which is not there`);
            } else if (this.#needsItself(file)) {
                problems.set(file, "it needs itself, through the modules it needs");
            }
        }

        this.problems = problems;
    }

    #needsItself(file: string): boolean {
        const seen = new Set<string>();
        const next = [...this.needs(file)];

        for (let each = next.pop(); each !== undefined; each = next.pop()) {
            if (each === file) {
                return true;
            }

            if (!seen.has(each)) {
                seen.add(each);
                next.push(...this.needs(each));
            }
        }

        return false;
    }

    /** The modules' names, which no drop-in may have: with a declaration that reads or not. */
    names(): Set<string> {
        return new Set(this.#files.map(nameOf));
    }

    get(file: string): PluginMetadata | undefined {
        return this.#entries.get(file);
    }

    /** The files of the modules this one cannot work without. */
    needs(file: string): string[] {
        return (this.#entries.get(file)?.needs ?? []).map((name) => `${name}.ts`);
    }

    /** `files` in install order. A module with no declaration comes after the others, by name. */
    inOrder(files: readonly string[]): string[] {
        const place = (file: string) => this.#entries.get(file)?.order ?? Infinity;

        return [...files].sort((a, b) =>
            place(a) === place(b) ? (a < b ? -1 : 1) : place(a) - place(b),
        );
    }

    /**
     * Whether one of the app's own modules is on while the owner has not chosen. One with no declaration starts as a
     * new file always did: on in an old profile. One whose declaration does not read stays off, as nobody knows what it
     * said.
     */
    startsOn(file: string, cleanSlate: boolean): boolean {
        const entry = this.#entries.get(file);

        if (entry === undefined) {
            return !cleanSlate && !this.problems.has(file);
        }

        return entry.default === "on" || (entry.default === "on-in-old-profiles" && !cleanSlate);
    }

    /** The tool names the app's own modules keep, on or off. */
    tools(): Set<string> {
        return new Set([...this.#entries.values()].flatMap((entry) => entry.tools ?? []));
    }
}

const SHIPPED = fileURLToPath(new URL("./extensions/", import.meta.url));

/** What this Pi Pocket's own modules declare, as it started. */
export const shippedPlugins = new PluginCatalog(SHIPPED, moduleFiles(SHIPPED));
