/** Shared design notes: stamp the real actor and enforce per-author edits and private tweaks in storage. */
import { randomUUID } from "node:crypto";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { ConversationWebRequest } from "pi-pocket";
import type { User } from "../config.ts";
import { ArtifactsDoc, DesignCommentsDoc, type DesignItem, type DesignComment } from "../docs.ts";
import type { RouteArtifacts } from "../api/artifacts.ts";
import {
    MAX_COMMENT,
    MAX_COMMENTS,
    body,
    text,
    cleanTweaks,
    cleanTarget,
    FINDING_ID,
} from "../api/design-notes.ts";
import { HttpError } from "../errors.ts";

const web = { error: (status: number, message: string) => new HttpError(status, message) };
const MAX_ACCEPTED = 500;
const MAX_ITEMS = 100;
const MAX_PEOPLE = 50;

/**
 * The item for a design, made if it is not there yet. The document tracks what is assigned and what is changed through
 * it, not what is changed through the object that was assigned: so it is read back after it is made.
 */
export const itemOf = (doc: { items: Record<string, DesignItem> }, id: string): DesignItem => {
    if (!Object.hasOwn(doc.items, id)) {
        if (Object.keys(doc.items).length >= MAX_ITEMS) {
            throw web.error(409, `This session keeps notes on up to ${MAX_ITEMS} designs.`);
        }

        doc.items[id] = { comments: [] };
    }

    return doc.items[id]!;
};

/** An item with no comments, tweaks, restores, or accepted findings keeps nothing: it goes, and its place with it. */
const dropIfEmpty = (doc: { items: Record<string, DesignItem> }, id: string) => {
    const item = doc.items[id];

    if (
        item !== undefined &&
        item.comments.length === 0 &&
        Object.keys(item.tweaks ?? {}).length === 0 &&
        Object.keys(item.restores ?? {}).length === 0 &&
        Object.keys(item.accepted ?? {}).length === 0
    ) {
        delete doc.items[id];
    }
};

export function notesFor(
    request: ConversationWebRequest,
    conversation: ConversationId,
    person: (write?: boolean) => User,
): Pick<RouteArtifacts, "notes" | "add" | "edit" | "remove" | "accept" | "resolve" | "tweak"> {
    const change = <T>(
        id: string,
        apply: (doc: { items: Record<string, DesignItem> }, user: User, tx: Tx) => T | Promise<T>,
    ) =>
        request.commit(async (tx) => {
            const index = await tx.doc(ArtifactsDoc, conversation);

            if (!Object.hasOwn(index.items, id) || index.items[id]!.type !== "html") {
                throw new HttpError(404, "No such design.");
            }

            const doc = await tx.doc(DesignCommentsDoc, conversation);

            return apply(doc, person(true), tx);
        });

    return {
        async notes(id) {
            const doc = await request.snapshot(DesignCommentsDoc, conversation, request.context);
            const user = person();
            const item = doc && Object.hasOwn(doc.items, id) ? doc.items[id] : undefined;

            return {
                comments: item?.comments ?? [],
                tweaks: item?.tweaks?.[user.id]?.values ?? null,
                accepted: item?.accepted ?? {},
            };
        },
        async add(id, version, words, target) {
            const clean = cleanTarget(web, target);

            return change(id, async (doc, user, tx) => {
                const index = await tx.doc(ArtifactsDoc, conversation);

                if (!index.items[id]?.versions.some((each) => each.version === version)) {
                    throw new HttpError(400, "That version is not there.");
                }

                const comment: DesignComment = {
                    id: randomUUID().slice(0, 8),
                    version,
                    target: clean,
                    text: body(words, MAX_COMMENT),
                    by: user.id,
                    byName: text(user.name, 80),
                    at: Date.now(),
                };

                if (comment.text === "") {
                    throw new HttpError(400, "Write what to change.");
                }

                const item = itemOf(doc, id);

                if (item.comments.length >= MAX_COMMENTS) {
                    throw web.error(
                        409,
                        `A design has up to ${MAX_COMMENTS} comments: delete some.`,
                    );
                }

                item.comments.push(comment);

                return comment;
            });
        },
        async edit(id, comment, update) {
            const words = update.text === undefined ? undefined : body(update.text, MAX_COMMENT);
            const { resolved } = update;

            if (words === "" || (resolved !== undefined && typeof resolved !== "boolean")) {
                throw new HttpError(400, "Invalid comment change.");
            }

            return change(id, (doc, user) => {
                const found = Object.hasOwn(doc.items, id)
                    ? doc.items[id]!.comments.find((each) => each.id === comment)
                    : undefined;

                if (found === undefined) {
                    throw web.error(404, "No such comment.");
                }

                if (words !== undefined && words !== found.text) {
                    if (found.by !== user.id && user.role !== "owner") {
                        throw web.error(403, "Only its author changes a comment's words.");
                    }

                    found.text = words;
                }

                if (resolved === true && found.resolved === undefined) {
                    found.resolved = { by: user.id, at: Date.now() };
                } else if (resolved === false && found.resolved !== undefined) {
                    delete found.resolved;
                }

                // The document hands out tracked objects, which cannot be cloned: a plain copy of what the answer needs.
                return JSON.parse(JSON.stringify(found)) as DesignComment;
            });
        },
        async remove(id, comment) {
            return change(id, (doc, user) => {
                const item = Object.hasOwn(doc.items, id) ? doc.items[id]! : undefined;
                const at = item?.comments.findIndex((each) => each.id === comment) ?? -1;

                if (item === undefined || at === -1) {
                    throw web.error(404, "No such comment.");
                }

                if (item.comments[at]!.by !== user.id && user.role !== "owner") {
                    throw web.error(403, "Only its author deletes a comment.");
                }

                item.comments.splice(at, 1);
                dropIfEmpty(doc, id);
            });
        },
        async accept(id, finding, detail) {
            if (!FINDING_ID.test(finding)) {
                throw new HttpError(400, "Name the finding by its id.");
            }

            return change(id, (doc, user) => {
                if (detail === null) {
                    const item = Object.hasOwn(doc.items, id) ? doc.items[id]! : undefined;

                    if (item?.accepted !== undefined && Object.hasOwn(item.accepted, finding)) {
                        const { [finding]: _gone, ...rest } = item.accepted;

                        item.accepted = rest;
                        dropIfEmpty(doc, id);
                    }

                    return;
                }

                const entry = {
                    by: user.id,
                    byName: text(user.name, 80),
                    at: Date.now(),
                    rule: text(detail.rule, 40),
                    message: text(detail.message, 300),
                };
                const item = itemOf(doc, id);
                const accepted = item.accepted ?? {};

                if (!Object.hasOwn(accepted, finding)) {
                    if (Object.keys(accepted).length >= MAX_ACCEPTED) {
                        throw web.error(
                            409,
                            `A design keeps up to ${MAX_ACCEPTED} accepted findings: undo some.`,
                        );
                    }

                    item.accepted = { ...accepted, [finding]: entry };
                }
            });
        },
        async resolve(id, ids) {
            if (ids.length > MAX_COMMENTS) {
                throw new HttpError(400, "Choose the comments to resolve.");
            }

            return change(id, (doc, user) => {
                const item = Object.hasOwn(doc.items, id) ? doc.items[id]! : undefined;
                let done = 0;

                for (const comment of item?.comments ?? []) {
                    if ((ids as string[]).includes(comment.id) && comment.resolved === undefined) {
                        comment.resolved = { by: user.id, at: Date.now() };
                        done += 1;
                    }
                }

                return done;
            });
        },
        async tweak(id, raw) {
            const values = raw === null ? null : cleanTweaks(web, raw);

            return change(id, (doc, user) => {
                const clearing = values === null || Object.keys(values).length === 0;

                // Nothing to clear, and no item to make for it: an empty item would keep a place for nothing.
                if (clearing && !Object.hasOwn(doc.items, id)) {
                    return;
                }

                const item = itemOf(doc, id);

                if (values === null || clearing) {
                    if (item.tweaks !== undefined) {
                        delete item.tweaks[user.id];
                    }

                    dropIfEmpty(doc, id);

                    return;
                }

                item.tweaks ??= {};

                if (
                    item.tweaks[user.id] === undefined &&
                    Object.keys(item.tweaks).length >= MAX_PEOPLE
                ) {
                    throw web.error(409, "Too many people keep tweaks for this design.");
                }

                item.tweaks[user.id] = { values, at: Date.now() };
            });
        },
    };
}
