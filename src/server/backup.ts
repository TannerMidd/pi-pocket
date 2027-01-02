/**
 * `pi-pocket backup --verify` (design §2.2 step 1, contract 3): with the server stopped, copy the data folder, open the
 * copy read-only, and check it against the live folder: every file byte for byte (the data engine's tier pins
 * `data-tiers.json` too), every Durable document by a SHA-256 of its value, and the knot, link and grant counts. Only a copy that passes gets the marker `backup-verified.json` in the
 * live folder (`BackupMarker`). Beta 5 moves knots to the host tables only with a marker that still matches the live
 * catalog (`knot-migration.ts`); with none, knots stay read-only. The desktop updater runs the same step.
 */
import { createHash } from "node:crypto";
import {
    chmodSync,
    copyFileSync,
    createReadStream,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { apply, type Op } from "@earendil-works/chord/delta";
import type { DocumentRecord } from "@earendil-works/pi-durable";
import { type BackupMarker, KNOT_STORE } from "./api/data.ts";
import { takeLock } from "./lock.ts";

/** Names the newest copy that the check refused: written into the data folder and into that copy. */
const REFUSED = "backup-refused.json";

/**
 * What the copy leaves out, at the top of the data folder: the server's locks, the marker itself, `REFUSED`, and the working
 * folders of agents (scratch space and git worktrees, which belong to their repositories).
 */
const LEFT_OUT = new Set([
    "harness.lock",
    "harness.lock.identity",
    "launcher.lock",
    "launcher.lock.identity",
    KNOT_STORE.backupMarker,
    REFUSED,
    "scratch",
    "worktrees",
]);

/** JSON with the keys of every object in order: the same value always gives the same text. */
export function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
    }

    if (typeof value === "object" && value !== null) {
        return `{${Object.keys(value)
            .sort()
            .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
            .map(
                (key) =>
                    `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
            )
            .join(",")}}`;
    }

    return JSON.stringify(value);
}

/** The SHA-256 (hex) of a document's value. */
export const documentHash = (value: unknown) =>
    createHash("sha256").update(canonicalJson(value)).digest("hex");

/** A document's address in the marker: its scope, its kind, and its key for a family member. */
export function documentAddress(record: DocumentRecord): string {
    const scope =
        record.scope.kind === "session"
            ? "session"
            : record.scope.kind === "conversation"
              ? `conversation:${record.scope.conversationId}`
              : `task:${record.scope.taskId}`;

    return `${scope}/${record.kind}${record.key === undefined ? "" : `#${record.key}`}`;
}

/** The address of the beta 4 knot catalog in the marker. */
export const CATALOG_ADDRESS = "session/pocket.knot-catalog";

/** What a data folder holds, as the marker counts it. */
export type Inspection = Omit<BackupMarker, "version" | "path" | "at">;

type Value = Record<string, unknown>;

const size = (value: unknown) =>
    typeof value === "object" && value !== null ? Object.keys(value).length : 0;

/** The knot, link and grant counts of the authority: the host tables after the switch, else the beta 4 catalog. */
export function knotCounts(values: ReadonlyMap<string, Value>): {
    knots: number;
    links: number;
    grants: number;
} {
    const table = (kind: string) => size(values.get(`session/${kind}`)?.rows);

    if (values.get("session/pocket.knot-store")?.version === 2) {
        return {
            knots: table("pocket.record-app.@pocket.knots"),
            links: table("pocket.record-app.@pocket.knot-links"),
            grants: table("pocket.record-app.@pocket.knot-subjects"),
        };
    }

    const catalog = values.get(CATALOG_ADDRESS);
    const items = (catalog?.items ?? {}) as Record<string, Value>;

    return {
        knots: size(items),
        links: size(catalog?.links),
        grants: Object.values(items).reduce(
            (sum, row) => sum + size(row.grants) + size(row.groupGrants),
            0,
        ),
    };
}

/**
 * Opens `pocket.sqlite` of a data folder read-only (it writes nothing, not even a schema step), and reads every current
 * Durable document as Pi Durable stores it: its last base, then the deltas after it.
 */
export function inspectData(data: string): Inspection {
    const file = join(data, "pocket.sqlite");

    if (!existsSync(file)) {
        return { knots: 0, links: 0, grants: 0, documents: {} };
    }

    const db = new DatabaseSync(file, { readOnly: true });

    try {
        db.exec("BEGIN");

        const rows = db
            .prepare("SELECT id, record FROM documents WHERE retired_at IS NULL ORDER BY id")
            .all() as { id: number; record: string }[];
        const base = db.prepare(
            "SELECT seq, version, content FROM document_revisions WHERE document_id = ? AND kind = 'base' ORDER BY seq DESC LIMIT 1",
        );
        const tail = db.prepare(
            "SELECT kind, version, content FROM document_revisions WHERE document_id = ? AND seq > ? ORDER BY seq",
        );
        const values = new Map<string, Value>();
        const documents: Record<string, string> = {};

        for (const { id, record } of rows) {
            const first = base.get(id) as
                { seq: number; version: number; content: string } | undefined;

            if (first === undefined) {
                throw new Error(`Document ${id} has no base: the database is damaged.`);
            }

            let value = JSON.parse(first.content) as Value;

            for (const revision of tail.all(id, first.seq) as {
                kind: string;
                version: number;
                content: string;
            }[]) {
                if (revision.kind !== "delta" || revision.version !== first.version) {
                    throw new Error(`Document ${id} crosses a version with no base.`);
                }

                value = apply(value, JSON.parse(revision.content) as Op[]);
            }

            const address = documentAddress(JSON.parse(record) as DocumentRecord);

            values.set(address, value);
            documents[address] = documentHash(value);
        }

        db.exec("COMMIT");

        return { ...knotCounts(values), documents };
    } finally {
        db.close();
    }
}

/** Every file below `root` (symbolic links as links), by path from `root`, without the left-out names at the top. */
function files(root: string): string[] {
    const found: string[] = [];

    const walk = (folder: string) => {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
            const path = join(folder, entry.name);

            if (folder === root && LEFT_OUT.has(entry.name)) {
                continue;
            }

            if (entry.isDirectory()) {
                walk(path);
            } else {
                found.push(relative(root, path));
            }
        }
    };

    walk(root);

    return found.sort();
}

async function fileHash(path: string): Promise<string> {
    if (lstatSync(path).isSymbolicLink()) {
        return `link:${readlinkSync(path)}`;
    }

    const hash = createHash("sha256");

    for await (const chunk of createReadStream(path)) {
        hash.update(chunk as Buffer);
    }

    return hash.digest("hex");
}

/**
 * The copy: every file of the data folder, links as links, folders made as needed. The data folder holds private chats,
 * so only the owner can read the copy: folders 0700 and files 0600 (0700 for a program, which must run after a restore).
 */
function copyFolder(from: string, to: string): void {
    for (const path of files(from)) {
        const source = join(from, path);
        const target = join(to, path);

        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });

        const stat = lstatSync(source);

        if (stat.isSymbolicLink()) {
            symlinkSync(readlinkSync(source), target);
        } else {
            copyFileSync(source, target);
            chmodSync(target, 0o600 | (stat.mode & 0o100));
        }
    }
}

/**
 * Checks a copy against its data folder: the same files with the same bytes, and the same Durable documents and knot
 * counts when each is opened read-only. Throws the first difference.
 */
export async function verifyCopy(data: string, copy: string): Promise<Inspection> {
    const want = files(data);
    const have = files(copy);

    if (want.join("\n") !== have.join("\n")) {
        const missing = want.find((path) => !have.includes(path));
        const extra = have.find((path) => !want.includes(path));

        throw new Error(`The copy has other files than the data folder: ${missing ?? extra}.`);
    }

    for (const path of want) {
        if ((await fileHash(join(data, path))) !== (await fileHash(join(copy, path)))) {
            throw new Error(`The copy of ${path} is not the same, byte for byte.`);
        }
    }

    const [live, copied] = [inspectData(data), inspectData(copy)];

    for (const name of ["knots", "links", "grants"] as const) {
        if (live[name] !== copied[name]) {
            throw new Error(`The copy has ${copied[name]} ${name}, the data folder ${live[name]}.`);
        }
    }

    for (const address of new Set([
        ...Object.keys(live.documents),
        ...Object.keys(copied.documents),
    ])) {
        if (live.documents[address] !== copied.documents[address]) {
            throw new Error(`The document ${address} of the copy is not the same.`);
        }
    }

    return copied;
}

/** The marker in a data folder, when it is there and well formed. */
export function readBackupMarker(data: string): BackupMarker | undefined {
    try {
        const marker = JSON.parse(
            readFileSync(join(data, KNOT_STORE.backupMarker), "utf8"),
        ) as BackupMarker;

        return marker.version === 1 &&
            typeof marker.documents === "object" &&
            marker.documents !== null &&
            [marker.knots, marker.links, marker.grants].every(Number.isSafeInteger)
            ? marker
            : undefined;
    } catch {
        return undefined;
    }
}

/** `written` is the time of the copy's database when it was refused. */
type Refused = { path: string; at: string; written: number };

function readRefused(folder: string): Refused | undefined {
    try {
        return JSON.parse(readFileSync(join(folder, REFUSED), "utf8")) as Refused;
    } catch {
        return undefined;
    }
}

/**
 * Of the copies that the check refused, only the newest stays: repeated starts must not fill the disk. The one before is
 * deleted only while it is still that copy: it holds the same record, and no server has used it.
 */
function keepNewestRefused(data: string, copy: string, at: string): void {
    const before = readRefused(data);

    if (before !== undefined) {
        const old = resolve(before.path);
        const apart = old !== data && !old.startsWith(data + sep) && !data.startsWith(old + sep);

        if (
            apart &&
            lstatSync(old, { throwIfNoEntry: false })?.isDirectory() &&
            JSON.stringify(readRefused(old)) === JSON.stringify(before) &&
            !existsSync(join(old, "harness.lock")) &&
            statSync(join(old, "pocket.sqlite")).mtimeMs === before.written
        ) {
            rmSync(old, { recursive: true, force: true });
        }
    }

    const written = statSync(join(copy, "pocket.sqlite")).mtimeMs;
    const record = `${JSON.stringify({ path: copy, at, written } satisfies Refused)}\n`;

    writeFileSync(join(copy, REFUSED), record, { mode: 0o600 });
    writeFileSync(join(data, REFUSED), record, { mode: 0o600 });
}

export type BackupOptions = {
    /** The data folder (default: `PI_POCKET_DIR`, else `~/.pi-pocket`). */
    readonly data: string;
    /** The backup's folder; it must not exist. Default: `<data>-backup-<time>` beside the data folder. */
    readonly to?: string;
    /** Check the copy, and write the marker only when it passes. */
    readonly verify: boolean;
    readonly now?: () => Date;
};

/**
 * Copies the data folder with the server stopped (it holds the server's lock while it works), and with `verify`, checks
 * the copy and writes the marker. A copy that fails its check stays until the next one fails, and no marker is written.
 */
export async function backupDataFolder(options: BackupOptions): Promise<BackupMarker | undefined> {
    const data = resolve(options.data);
    const now = (options.now ?? (() => new Date()))();
    const to = resolve(options.to ?? `${data}-backup-${now.toISOString().replace(/[:.]/g, "-")}`);

    if (!existsSync(join(data, "pocket.sqlite"))) {
        throw new Error(`${data} is not a Pi Pocket data folder: it has no pocket.sqlite.`);
    }

    if (to === data || to.startsWith(data + sep) || existsSync(to)) {
        throw new Error(`Give a backup folder that does not exist yet and is not in ${data}.`);
    }

    // While the copy is made, no server can start on the folder; a running one refuses it.
    const release = takeLock(join(data, "harness.lock"));

    try {
        const partial = `${to}.partial`;

        mkdirSync(dirname(partial), { recursive: true, mode: 0o700 });
        // Not recursive: it fails on a folder that is there already, so a failure removes only this run's copy.
        mkdirSync(partial, { mode: 0o700 });

        try {
            copyFolder(data, partial);
            renameSync(partial, to);
        } catch (error) {
            rmSync(partial, { recursive: true, force: true });

            throw error;
        }

        if (!options.verify) {
            return undefined;
        }

        let checked: Inspection;

        try {
            checked = await verifyCopy(data, to);
        } catch (error) {
            try {
                keepNewestRefused(data, to, now.toISOString());
            } catch {
                // The check's error is the one to report.
            }

            throw error;
        }

        const marker: BackupMarker = {
            version: 1,
            path: to,
            at: now.toISOString(),
            knots: checked.knots,
            links: checked.links,
            grants: checked.grants,
            documents: checked.documents,
        };
        const file = join(data, KNOT_STORE.backupMarker);

        writeFileSync(`${file}.tmp`, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
        renameSync(`${file}.tmp`, file);

        return marker;
    } finally {
        release();
    }
}

const USAGE = `Usage: pi-pocket backup --verify [--to <folder>] [--data <folder>]

Stop the server first. Copies the data folder to <folder> (default: beside it, with the time in its name), opens the
copy read-only, and checks it. Only then it writes ${KNOT_STORE.backupMarker} in the data folder: beta 5 moves knots to
its new tables only after this check. To go back to beta 4 later, restore this backup: do not start beta 4 on data that
beta 5 moved.`;

/** `pi-pocket backup …`: exit code 0 when the copy is made (and, with --verify, checked). */
export async function backupCli(argv: readonly string[]): Promise<number> {
    let data = process.env.PI_POCKET_DIR ?? join(process.env.HOME ?? "", ".pi-pocket");
    let to: string | undefined;
    let verify = false;

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];

        if (arg === "--verify") {
            verify = true;
        } else if ((arg === "--to" || arg === "--data") && argv[index + 1] !== undefined) {
            const value = argv[++index]!;

            if (arg === "--to") {
                to = value;
            } else {
                data = value;
            }
        } else {
            console.error(
                arg === "--help" || arg === "-h" ? USAGE : `Unknown option ${arg}.\n\n${USAGE}`,
            );

            return arg === "--help" || arg === "-h" ? 0 : 2;
        }
    }

    try {
        const marker = await backupDataFolder({
            data,
            verify,
            ...(to === undefined ? {} : { to }),
        });

        if (marker === undefined) {
            console.log(`Copied ${data}. Not checked: run with --verify for the marker.`);
        } else {
            console.log(
                `Backup checked: ${marker.path} (${marker.knots} knots, ${marker.links} links, ${marker.grants} grants, ${Object.keys(marker.documents).length} documents). Marker: ${join(data, KNOT_STORE.backupMarker)}.`,
            );
        }

        return 0;
    } catch (error) {
        console.error(`Backup failed: ${(error as Error).message}`);

        return 1;
    }
}
