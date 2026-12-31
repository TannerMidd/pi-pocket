/** Compare the update's literal declarations with the running readers. Never load either release for a preview. */
import type { AnyNode } from "acorn";
import type { RecordOptions } from "../../types/pocket.d.ts";
import { literal } from "./dropin-code.ts";
import type { WebPart } from "./extension-web.ts";
import { compatible, declaration, history, type History } from "./record-schema.ts";

export interface RecordCall {
    method: "records" | "adoptRecords";
    name?: string;
    reader?: History;
}

/** Only data literals. In particular never resolve identifiers, imports, spreads, getters or computed keys. */
function data(node?: AnyNode | null, depth = 0): unknown {
    if (!node || depth > 8) {
        throw new Error("Not a literal record declaration");
    }

    if (node.type === "ArrayExpression") {
        return node.elements.map((item) => data(item, depth + 1));
    }

    if (node.type === "ObjectExpression") {
        const result: Record<string, unknown> = Object.create(null);

        for (const member of node.properties) {
            if (member.type === "SpreadElement" || member.computed || member.kind !== "init") {
                throw new Error("Not a literal property");
            }

            const key = member.key.type === "Identifier" ? member.key.name : literal(member.key);

            if (typeof key !== "string" || key === "__proto__") {
                throw new Error("Not a record key");
            }

            result[key] = data(member.value, depth + 1);
        }

        return result;
    }

    if (node.type === "UnaryExpression" && node.operator === "-") {
        const value = literal(node.argument);

        if (typeof value === "number") {
            return -value;
        }
    }

    const value = literal(node);

    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        return value;
    }

    throw new Error("Not a record literal");
}

export function recordCall(
    module: string,
    method: RecordCall["method"],
    args: AnyNode[],
): RecordCall {
    const name = literal(args[0]);

    if (typeof name !== "string") {
        return { method };
    }

    try {
        const reader =
            method === "records"
                ? declaration(name, data(args[1]) as RecordOptions).reader
                : history(name, data(args[2]), { module, kind: `x.${module}.${name}` });

        return { method, name, reader };
    } catch {
        // An expression, or not a valid declaration. Real registration still has to pass preflight.
        return { method, name };
    }
}

const refusal = (reader: History) => reader.versions.some((step) => step.earlier === "refuse");

/** Print bounded ASCII names and host vocabulary, never field values, defaults or arbitrary source text. */
function describe(reader: History, previous?: History) {
    const name = reader.name.length <= 40 ? reader.name : reader.name.slice(0, 37) + "...";
    const changes = new Set<string>();

    for (const step of reader.versions.slice(previous?.versions.length ?? 0)) {
        if (step.rewrite) {
            changes.add("rewrites");
        } else if (step.migrate && Object.keys(step.migrate).length) {
            changes.add("adds");
        }

        for (const op of step.ops ?? []) {
            for (const key of ["add", "rename", "drop", "convert", "split", "join"]) {
                if (Object.hasOwn(op, key)) {
                    changes.add(key + "s");
                }
            }
        }
    }

    const detail = changes.size ? ` (${[...changes].join(", ")} fields)` : "";

    return `${name} v${reader.versions.length}${detail}`;
}

export function recordReview(calls: RecordCall[], live: WebPart | undefined, first: boolean) {
    const previous = (reader: History) =>
        live?.records?.find((set) => set.reader.name === reader.name)?.reader;

    function blocks(reader: History) {
        // Undo of an off extension withdraws the files without loading them. Any managed refusal
        // in the ledger blocks that path, even one that the previous version already understood.
        if (first) {
            return !!reader.mode || refusal(reader);
        }

        try {
            // Would the previous code load after a save commits this declaration?
            compatible(previous(reader), reader);

            return false;
        } catch {
            return true;
        }
    }

    const risks = calls.filter(({ reader }) => !reader || blocks(reader));
    const dynamic = risks.some(({ reader }) => !reader);
    const changes = risks.flatMap(({ reader }) =>
        reader ? [describe(reader, previous(reader))] : [],
    );
    const lists = changes.slice(0, 3).join(", ") + (changes.length > 3 ? " and others" : "");
    const recovery = risks.every(({ reader }) => reader && !reader.mode && refusal(reader))
        ? "Recover records keeps only the latest point per session or app and discards later edits to affected lists."
        : risks.some(({ reader }) => !reader || (!reader.mode && refusal(reader)))
          ? "Recover records covers only some managed migrations and discards later edits to affected lists."
          : "This change alone creates no recovery point.";
    const summary = [
        lists && `Possible record change: ${lists}.`,
        dynamic && "Record changes cannot be verified before setup.",
        first && risks.every(({ method }) => method === "adoptRecords")
            ? "After the first save, Undo can restore files but code without the record bridge cannot run."
            : "The first save in a changed format can block Undo.",
        first &&
            risks.some(({ method }) => method === "records") &&
            "An earlier save may already block it.",
        recovery,
    ]
        .filter(Boolean)
        .join(" ");

    // Sealed registrations, before the browser trial or publication. An alias or a misleading
    // literal cannot authorize another migration. Dynamic histories cover only the named list.
    function covers(part: WebPart) {
        return (part.records ?? []).every(
            ({ reader }) =>
                !blocks(reader) ||
                risks.some(
                    (risk) =>
                        risk.name === reader.name &&
                        risk.method === (reader.mode ? "adoptRecords" : "records") &&
                        (!risk.reader || JSON.stringify(risk.reader) === JSON.stringify(reader)),
                ),
        );
    }

    return { lines: risks.length ? [summary] : [], covers };
}
