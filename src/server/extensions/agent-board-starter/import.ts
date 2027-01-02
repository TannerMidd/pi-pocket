/** Import a private, owner-selected JSON export. No widget access, scripts or background sync. */
import { createHash } from "node:crypto";
import { defineDoc, ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import {
    bool,
    compile,
    int,
    map,
    obj,
    opt,
    str,
    unknown,
    type Static,
} from "@earendil-works/pi-schema";
import type { Host, Web, WebRequest } from "pi-pocket";
import { secretKinds } from "pi-pocket/api/secrets";
import { BoardDoc, type Board, type Thread } from "./storage.ts";

const at = int({ minimum: 0, maximum: 8_640_000_000_000_000 });
const from = obj({ id: str(), name: str(), model: opt(str()), human: opt(bool()) });
const post = { at, from, text: str({ minLength: 1 }) };
const topic = obj({
    ...post,
    title: opt(str()),
    kind: str(),
    area: opt(str()),
    state: opt(str()),
    stateAt: opt(at),
    stateBy: opt(str()),
});
const reply = obj({ ...post, topic: str() });
const vote = obj({ at, name: str(), model: str() });
const schemas = { topic: compile(topic), reply: compile(reply), me: compile(vote) };
const envelope = compile(
    obj({
        revision: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        value: map(unknown()),
        sha256: opt(str()),
    }),
);

type Value = Static<typeof topic> | Static<typeof reply> | Static<typeof vote>;
type Row = { key: string; value: Value; seq: number; topic: string };
type History = { rows: Row[]; revision: number };

// The source is at most 990,000 bytes. Keep its fields (including vote and decision metadata)
// exactly once. Every read uses these rows directly; later edits live with all other board activity.
export const Imported = defineDoc<History>({
    kind: "x.agent-board-starter.import",
    scope: "session",
    version: 1,
    initial: () => ({ rows: [], revision: 0 }),
    checkpointWhen: () => true,
});

function canonical(value: unknown): string {
    return JSON.stringify(value, (_key, node) =>
        node && typeof node === "object" && !Array.isArray(node)
            ? Object.fromEntries(
                  Object.keys(node)
                      .sort()
                      .map((key) => [key, node[key]]),
              )
            : node,
    );
}

function receipt(rows: Row[]) {
    const value = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    const sha256 = createHash("sha256").update(canonical(value)).digest("hex");
    const counts = { topics: 0, messages: 0, replies: 0, votes: 0 };

    for (const row of rows) {
        if ("kind" in row.value) {
            counts[row.value.kind === "message" ? "messages" : "topics"]++;
        } else if ("topic" in row.value) {
            counts.replies++;
        } else {
            counts.votes++;
        }
    }

    return { sha256, ...counts };
}

function parse(host: Host, web: Web, input: unknown) {
    const invalid = () =>
        web.error(400, "Invalid board export. Check the records and their thread IDs.");
    const parsed = envelope.validate(input);

    if (!parsed.ok) {
        throw invalid();
    }

    const { revision, value, sha256 } = parsed.value;
    const rows: Row[] = [];

    for (const [key, raw] of Object.entries(value)) {
        const match = /^(topic|reply|me):([\w.-]+)(?::([\w.-]+))?$/.exec(key);

        if (!match || (match[1] === "me") !== Boolean(match[3])) {
            throw invalid();
        }

        const result = schemas[match[1] as keyof typeof schemas].validate(raw);

        if (!result.ok) {
            throw invalid();
        }

        const record = result.value;
        const id = "topic" in record ? record.topic.replace(/^topic:/, "") : match[2]!;

        if (
            !Object.hasOwn(value, `topic:${id}`) ||
            ("kind" in record &&
                (!record.kind || (record.kind === "message") === Boolean(record.title)))
        ) {
            throw invalid();
        }

        const fields = [
            key,
            ...Object.values(record),
            ...("from" in record ? Object.values(record.from) : []),
        ];

        for (const field of fields) {
            if (
                typeof field === "string" &&
                (secretKinds(field).length ||
                    host.redactHidden(field, ROOT_CONVERSATION_ID) !== field)
            ) {
                throw web.error(
                    400,
                    "The export may contain a credential or hidden value. Keep the original and review it privately.",
                );
            }
        }

        rows.push({ key, value: record, seq: 0, topic: `import:${id}` });
    }

    if (!rows.length) {
        throw invalid();
    }

    if (Buffer.byteLength(JSON.stringify({ revision, value })) > 990_000) {
        throw web.error(413, "Choose a board export of at most 990,000 bytes.");
    }

    const counts = receipt(rows);

    if (sha256 !== undefined && counts.sha256 !== sha256) {
        throw web.error(409, "The file changed. Preview it again before importing.");
    }

    return { revision, rows, counts, confirm: sha256 !== undefined };
}

/** Compare every original field. Never replace a changed row, or resurrect a deletion. */
function additions(
    web: Web,
    board: Board | undefined,
    history: History | undefined,
    source: ReturnType<typeof parse>,
) {
    const conflict = () =>
        web.error(
            409,
            "The boards differ. Keep both copies and reconcile changes before retiring the old board.",
        );
    const previous = history?.rows ?? [];
    const remaining = new Map(source.rows.map((row) => [row.key, row]));

    if (board?.importHash !== (previous.length ? receipt(previous).sha256 : undefined)) {
        throw conflict();
    }

    for (const row of previous) {
        const next = remaining.get(row.key);

        if (!next || row.topic !== next.topic || canonical(row.value) !== canonical(next.value)) {
            throw conflict();
        }

        remaining.delete(row.key);
    }

    if (history && previous.length && remaining.size && source.revision <= history.revision) {
        throw conflict();
    }

    return [...remaining.values()].sort((a, b) => a.value.at - b.value.at);
}

export function registerImport(host: Host, web: Web) {
    web.route("POST", "import", async (request) => {
        const source = parse(host, web, request.body);

        const preview = async () => {
            const board = await request.snapshot(BoardDoc, request.context);
            const history = await request.snapshot(Imported, request.context);
            const pending = additions(web, board, history, source);

            if (pending.length || !history) {
                return { ...source.counts, revision: source.revision, verified: false };
            }

            // Compute the proof from what we read back, not from the uploaded file or stored hash.
            const stored = receipt(history.rows);

            if (canonical(stored) !== canonical(source.counts)) {
                throw web.error(409, "Readback did not match. Keep both copies.");
            }

            return { ...stored, revision: history.revision, verified: true };
        };

        if (!source.confirm) {
            return preview();
        }

        const changed = await request.commit(async (tx) => {
            const board = await tx.doc(BoardDoc);
            const history = await tx.doc(Imported);
            const pending = additions(web, board, history, source);

            for (const row of pending) {
                history.rows.push({ ...row, seq: ++board.seq });
            }

            if (pending.length) {
                history.revision = source.revision;
                board.importHash = source.counts.sha256;
            }

            return Boolean(pending.length);
        });

        if (changed) {
            web.send("changed");
        }

        return preview();
    });
}

export async function removeImport(tx: Tx, board: Board, id: string) {
    const history = await tx.doc(Imported);

    history.rows = history.rows.filter((row) => row.topic !== id);
    board.importHash = "closed";
}

export async function importedThreads(reader: Tx | WebRequest, board: Board) {
    if (!board.importHash) {
        return [];
    }

    const history =
        "snapshot" in reader
            ? await reader.snapshot(Imported, reader.context)
            : await reader.doc(Imported);

    if (!history) {
        throw new Error("Missing board history. Keep the original export.");
    }

    const result = new Map<string, Thread>();
    const identity = (id: string) => `Imported ${id}`;
    const content = (row: Row, value: Static<typeof topic> | Static<typeof reply>) => ({
        source: "import" as const,
        originalId: row.key.slice(row.key.indexOf(":") + 1),
        seq: row.seq,
        at: value.at,
        text: value.text,
        by: identity(value.from.id),
        author: value.from.name,
        ...(value.from.model !== undefined ? { model: value.from.model } : {}),
    });

    for (const row of history.rows) {
        const root = row.value;

        if ("kind" in root) {
            result.set(row.topic, {
                ...content(row, root),
                id: row.topic,
                title: root.title ?? "",
                area: root.area ?? "",
                kind: root.kind,
                status: root.state ?? "open",
                decision: root.stateAt ? row.seq : 0,
                decisionAt: root.stateAt ?? 0,
                affected: !root.from.human && root.from.id ? [identity(root.from.id)] : [],
                replies: [],
            });
        }
    }

    for (const row of history.rows) {
        const root = result.get(row.topic)!;

        if ("topic" in row.value) {
            root.replies.push(content(row, row.value));
        } else if (!("kind" in row.value)) {
            const by = identity(row.key.slice(row.key.lastIndexOf(":") + 1));

            if (!root.affected.includes(by)) {
                root.affected.push(by);
            }
        }
    }

    return [...result.values()];
}
