/**
 * An exact set of running drop-ins, optionally with shared helpers, changed as 1 step. This file has what
 * the loader (`reload.ts`) needs to know of it: the seam to the staged folders and their journal, and which helpers the
 * server's part of a drop-in can reach.
 *
 * The journal keeps the bytes, and says what drifted. It decides nothing about who is affected: the loader does, from
 * what runs, and it refuses when it cannot tell.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import { types } from "node:util";
import { ERRORS } from "./dropin-status.ts";
import { HttpError } from "./errors.ts";
import { sharedHelper } from "./extension-document-imports.ts";
import { MAX_FILES, MAX_FILE_BYTES } from "./extension-web.ts";
import { MAX_TOTAL_BYTES } from "./module-edits.ts";
import type { Host } from "pi-pocket";
import type { Staged } from "./staged-dropins.ts";
import type { StagedGroup } from "./staged-groups.ts";

/** The synchronous source store. It does not load code or grant permission. */
export type GroupStore = typeof import("./staged-groups.ts");

/** Whether the files may be of 2 versions now, and only a start puts them in order: the journal says so on its error. */
export function groupBlocked(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        (error as { groupBlocked?: unknown }).groupBlocked === true
    );
}

export type GroupTarget = Parameters<NonNullable<Host["stageGroup"]>>[0];

export type GroupPhase =
    | "validate"
    | "reach"
    | "static-walk"
    | "server-load"
    | "records"
    | "browser-prepare"
    | "fence"
    | "registry"
    | "commit"
    | "undo"
    | "rollback";

/** Only host-chosen words. Do not forward the exception, candidate addresses or names of other consumers. */
export class GroupRefusal extends HttpError {
    constructor(
        module: string | undefined,
        phase: GroupPhase,
        reason: string,
        errorClass?: string,
        location?: { file: string; line: number; column: number },
    ) {
        super(
            409,
            JSON.stringify({
                module: module && /^[\w.-]{1,160}\.[jt]s$/.test(module) ? module : undefined,
                phase,
                reason,
                errorClass,
                location,
            }),
        );
    }
}

/** A candidate can throw private text or invent its own stack. Give no words of either to the tool or the card.
 * Accept coordinates only for a safe source name, this exact load, and a position inside its captured bytes. */
export function memberFailure(
    error: unknown,
    stage: Staged,
    entry: string,
    phase: "import" | "setup",
): Error {
    let kind = "exception";
    let location: { file: string; line: number; column: number } | undefined;

    try {
        if (types.isNativeError(error)) {
            kind = ERRORS.find((name) => error instanceof globalThis[name]) ?? "Error";

            const root = new URL("./", entry).href;
            const version = new URL(entry).search;
            const stack = error.stack;
            const message: unknown = Object.getOwnPropertyDescriptor(error, "message")?.value;
            const header =
                typeof message === "string" && message.length > 0
                    ? `${kind}: ${message}\n`
                    : `${kind}\n`;
            // Strip the *whole* message first: it can contain lines that look just like stack frames.
            const frames =
                typeof stack === "string" && stack.startsWith(header)
                    ? stack.slice(header.length, 8192).split("\n", 16)
                    : [];

            for (const frame of frames) {
                const match = /^    at [^\n]*?(file:\/\/[^\s()]+):(\d{1,7}):(\d{1,7})\)?$/.exec(
                    frame,
                );

                if (!match || !match[1]!.startsWith(root) || !match[1]!.endsWith(version)) {
                    continue;
                }

                const path = match[1]!.slice(root.length, -version.length);
                const bytes = stage.files.get(path) ?? stage.shared.get(path);
                const line = Number(match[2]);
                const column = Number(match[3]);

                if (bytes && /^[\w./-]{1,160}\.m?[jt]s$/.test(path) && line && column) {
                    const text = bytes.toString("utf8").split(/\r\n?|\n/, line)[line - 1];

                    if (text !== undefined && column <= text.length + 1) {
                        location = { file: path, line, column };
                        break;
                    }
                }
            }
        }
    } catch {
        // Even reading an error can throw.
    }

    return new GroupRefusal(stage.file, "server-load", phase, kind, location);
}

type Digests = Readonly<Record<string, string>>;

/**
 * What the owner's yes holds for: the exact call and visit, operation, generations and tagged states. Include the
 * member and shared digests on both sides, including shared code that was not edited.
 */
export function consentTo(
    group: StagedGroup,
    binding: string,
    generations: readonly number[],
): string {
    const sorted = (each: Digests) => Object.entries(each).sort(([a], [b]) => (a < b ? -1 : 1));

    return createHash("sha256")
        .update(
            JSON.stringify([
                "extension_group",
                group.schema,
                group.undo ? "undo" : "apply",
                group.id,
                group.reverses,
                binding,
                generations,
                group.members,
                helperOperations(group),
                group.states,
                group.helper,
                group.version,
                sorted(group.baseShared),
                sorted(group.stages[0]!.sharedDigests),
                group.stages.map(({ file, base, digests }) => [
                    file,
                    sorted(base),
                    sorted(digests),
                ]),
            ]),
        )
        .digest("hex");
}

/** Absence is a separate state. A shared helper can disappear only in the inverse of its own creation. */
export function helperOperations(group: StagedGroup) {
    return (group.helpers ?? [group.helper]).map((file) => {
        const operation = !Object.hasOwn(group.baseShared, file)
            ? ("create" as const)
            : Object.hasOwn(group.stages[0]!.sharedDigests, file)
              ? ("edit" as const)
              : ("remove-created" as const);

        return { file, operation };
    });
}

/** Whether `back` puts exactly what `group` made live back to what was there before it. */
export function reverses(back: StagedGroup, group: StagedGroup): boolean {
    const same = (one: Digests, other: Digests) =>
        Object.keys(one).length === Object.keys(other).length &&
        Object.entries(one).every(([path, digest]) => other[path] === digest);

    return (
        back.undo &&
        !group.undo &&
        back.appliedVersion === group.version &&
        back.helper === group.helper &&
        back.reverses === group.id &&
        JSON.stringify(back.helpers) === JSON.stringify(group.helpers) &&
        String(back.members) === String(group.members) &&
        back.stages.every((stage, at) => {
            const was = group.stages[at]!;

            return (
                same(stage.base, was.digests) &&
                same(stage.digests, was.base) &&
                same(back.baseShared, was.sharedDigests) &&
                same(stage.sharedDigests, group.baseShared)
            );
        })
    );
}

const CALL = /(?<![\w$])(?:import|require)\s*\(/g;
const LITERAL = /^\s*(["'`])([^"'`\n]*)\1\s*[,)]/;
const FROM = /\b(?:from|import)\s*(["'])([^"'\n]*)\1/g;
const NEW_URL = /\bnew\s+URL\s*\(\s*(["'`])([^"'`\n]*)\1/g;
/** `const require = createRequire(…)` gives calls that `CALL` sees. Under another name they would be missed. */
const REQUIRE = /\bcreateRequire\b(?!\s*[,}])/g;
const NAMED_REQUIRE = /\b(?:const|let|var)\s+require\s*=\s*(?:\w+\.)?$/;
const TYPES_ONLY = /\b(?:import|export)\s+type\b[^;"'`]*$/;

const unknown = (file: string, path: string, why: string) =>
    new HttpError(
        409,
        `What ${file} imports cannot be checked: ${path} ${why}. A shared helper can only change when each drop-in that is on shows what it uses.`,
    );

/** The relative files that a source names, by path in the drop-in folder. Throws for a name that is made as it runs. */
function namedBy(file: string, path: string, text: string): string[] {
    const found: string[] = [];

    // Fail closed on disguised import syntax. A literal source name must be the one that Node will use.
    if (
        /\b(?:from|require|import)\s*\/[*/]|\b(?:eval|Function)\s*\(/.test(text) ||
        (/['"](?:node:)?module['"]/.test(text) &&
            /\b(?:register|registerHooks|_load|_resolveFilename)\b/.test(text))
    ) {
        throw unknown(file, path, "has an ambiguous import");
    }

    const add = (specifier: string, at: number, mustRun = true) => {
        if (specifier.includes("${") || specifier.includes("\\")) {
            throw unknown(file, path, "puts an import's name together");
        }

        if (/^(?:#|\/|(?!node:)[a-zA-Z][a-zA-Z\d+.-]*:)/.test(specifier)) {
            throw unknown(
                file,
                path,
                "imports by something other than a relative path or a package",
            );
        }

        if (!/^\.\.?\//.test(specifier) || (mustRun && TYPES_ONLY.test(text.slice(0, at)))) {
            return;
        }

        let target: string;

        try {
            target = decodeURIComponent(specifier.replace(/[?#].*$/, ""));
        } catch {
            throw unknown(file, path, "imports a name that is no path");
        }

        target = posix.join(posix.dirname(path), target);

        if (target.startsWith("..") || /[\\:\0]/.test(target)) {
            throw unknown(file, path, "imports a file outside the drop-in folder");
        }

        if (
            (!sharedHelper(target) &&
                target !== file &&
                target !== file.slice(0, -3) + ".js" &&
                !target.startsWith(file.slice(0, -3) + "/")) ||
            !/\.m?[jt]s$/.test(target)
        ) {
            throw unknown(file, path, "names a file outside its ES sources");
        }

        found.push(target);
    };

    for (const { index, 0: call } of text.matchAll(CALL)) {
        const literal = LITERAL.exec(text.slice(index + call.length, index + call.length + 2000));

        if (literal === null) {
            throw unknown(file, path, "puts an import's name together");
        }

        add(literal[2]!, index, false);
    }

    for (const { index, 2: specifier } of text.matchAll(FROM)) {
        add(specifier!, index);
    }

    for (const { index, 2: specifier } of text.matchAll(NEW_URL)) {
        // A file it reads or starts by its address. A folder names none.
        if (!specifier!.endsWith("/")) {
            add(specifier!, index, false);
        }
    }

    for (const { index } of text.matchAll(REQUIRE)) {
        if (!NAMED_REQUIRE.test(text.slice(Math.max(0, index - 80), index))) {
            throw unknown(file, path, "makes a require under another name");
        }
    }

    return found;
}

/**
 * Each file beside the drop-ins that the server's part of `file` can reach: `from`, by path in the folder, and all that
 * the text of those files names. Require the exact case even on disks that ignore it. It runs nothing. `read` gives a file's
 * text, or none for one that is not there: its name counts all the same, as it can come later. A file that a module opens
 * by itself, and a package's own code, are not seen.
 */
export function reaches(
    file: string,
    from: readonly string[],
    read: (path: string) => string | undefined,
): ReadonlySet<string> {
    const seen = new Set<string>();
    const todo = [...from];
    let room = MAX_TOTAL_BYTES;

    for (let path = todo.pop(); path !== undefined; path = todo.pop()) {
        if (!seen.has(path)) {
            seen.add(path);

            const text = /\.[cm]?[jt]s$/i.test(path) ? read(path) : undefined;

            if (
                seen.size > MAX_FILES ||
                text === undefined ||
                (room -= Buffer.byteLength(text)) < 0
            ) {
                throw unknown(file, path, "cannot be verified within the source limits");
            }

            for (const next of namedBy(file, path, text)) {
                todo.push(next);
            }
        }
    }

    return seen;
}

/** Reads the files that are live, for `reaches`. A link leads to a file by a name that nobody looked for. */
export function liveSource(directory: string, file: string) {
    return (path: string): string | undefined => {
        const at = join(directory, ...path.split("/"));
        let real: string;

        try {
            real = realpathSync.native(at);
        } catch {
            return undefined;
        }

        const stat = lstatSync(at);

        if (real !== at || !stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) {
            throw unknown(file, path, "is a link");
        }

        return readFileSync(at, "utf8");
    };
}
