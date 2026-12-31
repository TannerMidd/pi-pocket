/**
 * A child process that copies an owned store off the server's thread (`owned-store-snapshot.ts`): `VACUUM INTO` on a
 * read-only connection (one read transaction, so the copy is one consistent cut while the server goes on writing), then
 * the facts of the copy itself: its last seq (`chord_meta`), its table versions, the intents it holds, the newest op it
 * recorded as applied, its size, and its SHA-256. It prints them as one line of JSON.
 *
 * `node owned-store-snapshot-worker.ts <source> <destination> <object name>`
 */
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const [source, destination, object] = process.argv.slice(2);

if (source === undefined || destination === undefined || object === undefined) {
    console.error("usage: owned-store-snapshot-worker.ts <source> <destination> <object>");
    process.exit(2);
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

const live = new DatabaseSync(source, { readOnly: true, timeout: 5000 });

try {
    live.prepare("VACUUM INTO ?").run(destination);
} finally {
    live.close();
}

const copy = new DatabaseSync(destination, { readOnly: true });
const prefix = `${object}:`;
let facts: Record<string, unknown>;

try {
    const tables = new Set(
        (
            copy.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
                name: string;
            }[]
        ).map(({ name }) => name),
    );
    const meta = tables.has("chord_meta")
        ? (copy.prepare("SELECT last_seq FROM chord_meta").get() as
              { last_seq: number } | undefined)
        : undefined;
    const versions: Record<string, number> = {};

    if (tables.has("chord_tables")) {
        for (const { name, definition } of copy
            .prepare("SELECT name, definition FROM chord_tables")
            .all() as { name: string; definition: string }[]) {
            if (name.startsWith(prefix) && !name.startsWith(`${prefix}_pocket_`)) {
                versions[name.slice(prefix.length)] = (
                    JSON.parse(definition) as { version: number }
                ).version;
            }
        }
    }

    const intents = `${prefix}_pocket_intents`;
    const applied = `${prefix}_pocket_applied_ops`;

    facts = {
        storeLastSeq: Number(meta?.last_seq ?? 0),
        tables: versions,
        pendingIntentOps: tables.has(intents)
            ? (
                  copy.prepare(`SELECT op, opSeq FROM ${quoted(intents)} ORDER BY opSeq`).all() as {
                      op: string;
                      opSeq: number;
                  }[]
              ).map(({ op, opSeq }) => ({ op, opSeq: Number(opSeq) }))
            : [],
        maxAppliedOpSeq: tables.has(applied)
            ? Number(
                  (
                      copy.prepare(`SELECT max(opSeq) AS seq FROM ${quoted(applied)}`).get() as {
                          seq: number | null;
                      }
                  ).seq ?? 0,
              )
            : 0,
        integrity: (copy.prepare("PRAGMA quick_check").get() as { quick_check: string })
            .quick_check,
    };
} finally {
    copy.close();
}

const hash = createHash("sha256");

for await (const chunk of createReadStream(destination)) {
    hash.update(chunk as Buffer);
}

console.log(
    JSON.stringify({ ...facts, bytes: statSync(destination).size, sha256: hash.digest("hex") }),
);
