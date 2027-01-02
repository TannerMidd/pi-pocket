/** Resolve one module's batch to live bindings, then substitute only its host-issued reference ids. */
import { randomUUID } from "node:crypto";
import type { RecordBatch } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import { exact, plain, recordLimits, validName } from "./record-fields.ts";
import { type Aliases, checkedChanges, maxChanges } from "./record-rows.ts";
import { checkedRewrite, requireManager } from "./record-rewrite.ts";
import type { ManagedAccess, RecordBinding } from "./record-stores.ts";

export type Access = (binding: RecordBinding, write: boolean) => ManagedAccess;

export function prepareBatch(
    bindings: RecordBinding[],
    batch: RecordBatch,
    access: Access,
    single: boolean,
) {
    const most = recordLimits().batch;

    if (!plain(batch) || !Object.keys(batch).length || Object.keys(batch).length > most) {
        throw new HttpError(400, `Give 1 to ${most} named collections.`);
    }

    const aliases: Aliases | undefined = single ? undefined : new Map();
    const entries = Object.entries(batch).map(([name, request]) => {
        const binding = bindings.find((item) => item.reader.name === name);

        if (!binding || binding.token) {
            throw new HttpError(400, "Use this module's managed collections.");
        }

        access(binding, true);

        if (
            !exact(request, ["revision", "changes"]) ||
            !Array.isArray(request.changes) ||
            request.changes.length > maxChanges(binding.reader)
        ) {
            throw new HttpError(400, "Give a revision and changes for each collection.");
        }

        const changes = Array.from(request.changes);

        if (aliases) {
            for (const change of changes) {
                if (exact(change, ["add", "as"]) || exact(change, ["add", "as", "place"])) {
                    const label = change.as;

                    if (!validName(label) || label.length > 64 || aliases.has(label)) {
                        throw new HttpError(
                            400,
                            "Give each new record a distinct alias of up to 64 characters.",
                        );
                    }

                    aliases.set(label, { collection: name, id: randomUUID() });
                }
            }
        }

        return { binding, name, expected: request.revision, changes };
    });

    if (entries.some(({ binding }) => binding.reader.scope !== entries[0]!.binding.reader.scope)) {
        throw new HttpError(400, "Use collections in a single scope.");
    }

    return entries.map(({ binding, name, expected, changes }) => {
        const change = changes[0];

        if (
            !single &&
            changes.length === 1 &&
            (exact(change, ["rewrite"]) || exact(change, ["rewriteStaged"]))
        ) {
            requireManager(access(binding, true).audience);
            const staged = Object.hasOwn(change, "rewriteStaged");

            if (
                staged &&
                (typeof change.rewriteStaged !== "string" ||
                    !/^[a-f0-9]{64}$/.test(change.rewriteStaged))
            ) {
                throw new HttpError(400, "Give the completed rewrite token.");
            }

            return {
                binding,
                name,
                expected,
                rewrite: true,
                staged: staged ? (change.rewriteStaged as string) : undefined,
                edits: staged ? [] : checkedRewrite(change.rewrite, binding.reader),
            };
        }

        return {
            binding,
            name,
            expected,
            rewrite: false,
            edits: checkedChanges(changes, binding.reader, aliases),
        };
    });
}

/** A failed deletion must not tell a filtered caller whether a hidden row references the target. */
export function authorizeBatch(
    bindings: RecordBinding[],
    entries: ReturnType<typeof prepareBatch>,
    access: Access,
) {
    for (const { binding, edits, rewrite } of entries) {
        const request = access(binding, true);

        if (rewrite) {
            requireManager(request.audience);
        }

        if (edits.some((edit) => "remove" in edit)) {
            for (const other of bindings) {
                if (other.targets?.includes(binding)) {
                    const { audience } = access(other, false);

                    if (other.reader.grants && (!audience.owner || audience.others?.length)) {
                        throw new HttpError(
                            403,
                            "Only an unfiltered writer can remove a target of protected records.",
                        );
                    }
                }
            }
        }
    }
}
