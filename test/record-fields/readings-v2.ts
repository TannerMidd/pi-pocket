/** Readings keeps a shared list of measurements for each session, with a unit, a note, and a correction. */
import { randomUUID } from "node:crypto";
import { defineDoc } from "@earendil-works/pi-durable";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Host, Web, WebRequest } from "pi-pocket";
import { FieldsError, recordFields } from "./readings/record-fields.ts";

type Reading = { id: string; name: string; value: number };

export const pocketApi = 2;

// As the version before has it: the measurements, and which ones there are.
const Readings = defineDoc<{ rows: Reading[] }>({
    kind: "x.readings.list",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    checkpointWhen: () => false,
    initial: () => ({ rows: [] }),
});

// What this version adds. A correction names the measurement it is for, and never replaces it.
const fields = recordFields(
    obj({
        unit: opt(str({ minLength: 1, maxLength: 20 })),
        note: opt(str({ minLength: 1, maxLength: 500 })),
        corrected: opt(obj({ value: num(), of: num() })),
    }),
);
const Extra = fields.document("x.readings.extra.v1", Readings);
const NAMES = ["unit", "note", "corrected"] as const;

// Pi Durable 1.11's words for a document that later code stored. It has no error class for this.
const LATER = /^Document [1-9]\d* \(x\.readings\.extra\.v1\) has newer version (\d+) than 1$/;

/** Whether the extra fields are there but this version cannot read them. Any other error is not about that. */
const unreadable = (error: unknown) =>
    error instanceof FieldsError
        ? error.reason === "stored"
        : error instanceof Error && Number(LATER.exec(error.message)?.[1]) > 1;

export default function setup(_host: Host, web: Web) {
    const sessionOf = (request: WebRequest) => {
        const found = request.sessions().find(({ id }) => String(id) === request.params.id);

        if (found === undefined) {
            throw web.error(404, "No such session");
        }

        return found.id as ConversationId;
    };

    /** For a change that needs the extra fields. The 409 is thrown in the commit, so it undoes both documents. */
    const openExtra = async (tx: Tx, id: ConversationId) => {
        try {
            return fields.edit(await tx.doc(Extra, id));
        } catch (error) {
            if (!unreadable(error)) {
                throw error;
            }

            throw web.error(409, "The extra fields cannot be read. Nothing was saved.");
        }
    };

    web.route(
        "GET",
        "list/:id",
        async (request) => {
            const id = sessionOf(request);
            const { rows } = (await request.snapshot(Readings, id, request.context)) ?? {
                rows: [],
            };

            let extra: ReturnType<typeof fields.read>;

            try {
                extra = fields.read(await request.snapshot(Extra, id, request.context));
            } catch (error) {
                if (!unreadable(error)) {
                    throw error;
                }

                // The measurements still show. The page says that the rest is there but cannot be read.
                return { rows, extras: "unavailable" };
            }

            return {
                rows: rows.map((row) => {
                    const { corrected, ...more } = extra.get(row.id) ?? {};

                    return {
                        ...row,
                        ...more,
                        // The version before can change a measurement after its correction.
                        ...(corrected && {
                            corrected: { ...corrected, stale: corrected.of !== row.value },
                        }),
                    };
                }),
            };
        },
        { access: "view" },
    );

    // 1 change to 1 reading: { add }, { row, value, name, unit, note, corrected }, or { row, remove }.
    web.route(
        "POST",
        "row/:id",
        async (request) => {
            const id = sessionOf(request);
            const { row, remove, name, value, ...rest } = request.body;
            const patch = Object.entries(rest).filter(([, item]) => item !== undefined);

            if (
                (name !== undefined && typeof name !== "string") ||
                (value !== undefined && !Number.isFinite(value)) ||
                (row === undefined && (name === undefined || value === undefined)) ||
                patch.some(([field]) => !(NAMES as readonly string[]).includes(field))
            ) {
                throw web.error(400, "A reading has a name and a number.");
            }

            return request.commit(async (tx) => {
                const doc = await tx.doc(Readings, id);
                // Before the first change, and only when this change needs it.
                const extra =
                    remove === true || patch.length > 0 ? await openExtra(tx, id) : undefined;
                let found = doc.rows.find((each) => each.id === row);

                if (row === undefined) {
                    doc.rows.push({ id: randomUUID(), name: "", value: 0 });
                    found = doc.rows.at(-1);
                }

                if (found === undefined) {
                    throw web.error(404, "That reading is gone.");
                }

                const key = found.id;

                if (remove === true) {
                    doc.rows.splice(doc.rows.indexOf(found), 1);
                    extra?.delete(key);

                    return { row: key };
                }

                found.name = (name as string | undefined) ?? found.name;
                found.value = (value as number | undefined) ?? found.value;

                if (extra !== undefined) {
                    const next = { ...extra.get(key), ...Object.fromEntries(patch) };
                    const kept = Object.entries(next).filter(([, item]) => item !== null);

                    try {
                        extra.set(key, Object.fromEntries(kept));
                    } catch (error) {
                        if (!(error instanceof FieldsError)) {
                            throw error;
                        }

                        throw web.error(error.reason === "full" ? 409 : 400, error.message);
                    }

                    if (rest.corrected && extra.get(key)?.corrected?.of !== found.value) {
                        throw web.error(409, "The measurement changed. Nothing was saved.");
                    }
                }

                return { row: key };
            });
        },
        { access: "steer" },
    );
}
