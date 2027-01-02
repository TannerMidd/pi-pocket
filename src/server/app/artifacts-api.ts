/** Request-bound artifact versions, notes and personal state. No raw documents, hashes or identity arguments. */
import type { TaskId } from "@earendil-works/pi-durable";
import { MAX_BYTES, type Artifacts, type RouteArtifacts } from "../api/artifacts.ts";
import { artifactStateSaveBudget, saveState } from "../artifact-state.ts";
import { nextVersion } from "../artifacts.ts";
import { ArtifactBodyDoc, ArtifactsDoc, ArtifactStateDoc, DesignCommentsDoc } from "../docs.ts";
import { HttpError } from "../errors.ts";
import { readBundle, summary } from "../design/bundle.ts";
import type { CreationAccess } from "./creation-access.ts";
import { checkManifest, preparedAsset, retain, toolArtifacts } from "./artifact-publish.ts";
import { itemOf, notesFor } from "./design-notes.ts";

function receipt(kind: "restore" | "fix" | "system-docs", key: string) {
    if (typeof key !== "string" || !/^[\w-]{8,64}$/.test(key)) {
        throw new HttpError(400, "A version needs a key.");
    }

    return `design-${kind}:${key}`;
}

export function artifactsFor(access: CreationAccess): Artifacts {
    return {
        tool(api, context) {
            return toolArtifacts(api, context, access.tool(api, context));
        },
        route(request) {
            const { conversation, person } = access.route(request);

            const index = async () => {
                person();
                const doc = await request.snapshot(ArtifactsDoc, conversation, request.context);

                person();

                return doc?.items ?? {};
            };

            // Responses never contain task/call IDs. The transaction, not the browser, selects version numbers.
            const append = async (
                id: string,
                callId: string,
                source:
                    | { title: string; content: string; assets: Record<string, string> }
                    | { from: number; content?: string; assets?: Record<string, string> },
            ) => {
                person(true);

                if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
                    throw new HttpError(400, "Invalid artifact id.");
                }

                if ("title" in source && typeof source.title !== "string") {
                    throw new HttpError(400, "A page needs a title.");
                }

                const restore = "from" in source && source.content === undefined;
                const content =
                    source.content ??
                    ("from" in source && Number.isSafeInteger(source.from)
                        ? (
                              await request.snapshot(
                                  ArtifactBodyDoc,
                                  conversation,
                                  `${id}@${source.from}`,
                                  request.context,
                              )
                          )?.content
                        : undefined);

                if (content === undefined) {
                    throw new HttpError(404, "That version has no content.");
                }

                if (typeof content !== "string" || Buffer.byteLength(content) > MAX_BYTES) {
                    throw new HttpError(400, "The page is too large.");
                }

                return request.commit(async (tx) => {
                    person(true);
                    const doc = await tx.doc(ArtifactsDoc, conversation);
                    const current = Object.hasOwn(doc.items, id) ? doc.items[id] : undefined;

                    if ("from" in source && current?.type !== "html") {
                        throw new HttpError(404, "No such design.");
                    }

                    if (current && current.type !== "html") {
                        throw new HttpError(409, `The artifact ${id} is not a page.`);
                    }

                    const again = current?.versions.find((v) => v.callId === callId);

                    if (again !== undefined) {
                        return again.version;
                    }

                    const original =
                        "from" in source
                            ? current?.versions.find((v) => v.version === source.from)
                            : undefined;

                    if ("from" in source && !original) {
                        throw new HttpError(404, "That version is not there.");
                    }

                    if (restore && current?.versions.at(-1)?.version === original?.version) {
                        throw new HttpError(409, "That is already the newest version.");
                    }

                    const assets = { ...original?.assets };
                    const prepared = new Map<string, ReturnType<typeof preparedAsset>>();

                    for (const [name, text] of Object.entries(source.assets ?? {})) {
                        if (original && !Object.hasOwn(assets, name)) {
                            continue;
                        }

                        if (typeof text !== "string") {
                            throw new HttpError(400, "Invalid asset content.");
                        }

                        const value = preparedAsset(name, Buffer.from(text));

                        prepared.set(name, value);
                        Object.defineProperty(assets, name, {
                            value: value.asset,
                            enumerable: true,
                            configurable: true,
                            writable: true,
                        });
                        checkManifest(assets);
                    }

                    await retain(tx, prepared);
                    const next = nextVersion(doc, id);
                    const record = {
                        version: next,
                        callId,
                        taskId: original?.taskId ?? (0 as unknown as TaskId),
                        createdAt: Date.now(),
                        size: Buffer.byteLength(content),
                        ...(Object.keys(assets).length ? { assets } : {}),
                    };

                    if (current !== undefined) {
                        if ("title" in source) {
                            current.title = source.title;
                        }

                        current.versions.push(record);
                    } else if ("title" in source) {
                        doc.items[id] = { title: source.title, type: "html", versions: [record] };
                    }

                    const body = await tx.doc(ArtifactBodyDoc, conversation, `${id}@${next}`, {
                        content,
                    });

                    if (body.content !== content) {
                        body.content = content;
                    }

                    if (restore && original) {
                        const notes = await tx.doc(DesignCommentsDoc, conversation);
                        const item = itemOf(notes, id);

                        item.restores = { ...item.restores, [String(next)]: original.version };
                    }

                    person(true);

                    return next;
                });
            };

            const store: RouteArtifacts = {
                ...notesFor(request, conversation, person),
                async list() {
                    const items = await index();
                    const notes = await request.snapshot(
                        DesignCommentsDoc,
                        conversation,
                        request.context,
                    );

                    person();

                    return Object.fromEntries(
                        Object.entries(items).map(([id, meta]) => [
                            id,
                            summary(meta, notes?.items[id]?.restores),
                        ]),
                    );
                },
                async bundle(id, version) {
                    person();
                    const bundle = await readBundle(
                        request.snapshot,
                        conversation,
                        id,
                        version,
                        request.context,
                    );

                    person();

                    return bundle;
                },
                async previousFix(id, key) {
                    const items = await index();
                    const call = receipt("fix", key);

                    return Object.hasOwn(items, id)
                        ? items[id]?.versions.find((version) => version.callId === call)?.version
                        : undefined;
                },
                restore: (id, from, key) => append(id, receipt("restore", key), { from }),
                revise: (id, from, key, content, assets) =>
                    append(id, receipt("fix", key), { from, content, assets }),
                page: (id, key, title, content, assets) =>
                    append(id, receipt("system-docs", key), { title, content, assets }),
                async state(id) {
                    if (!Object.hasOwn(await index(), id)) {
                        throw new HttpError(404, "No such artifact.");
                    }

                    const doc = await request.snapshot(
                        ArtifactStateDoc,
                        conversation,
                        request.context,
                    );
                    const user = person();

                    return doc && Object.hasOwn(doc.items, id)
                        ? doc.items[id]![user.id]
                        : undefined;
                },
                budget: (id) => artifactStateSaveBudget(conversation, person().id, id),
                async save(id, value, schema, count, check) {
                    return saveState(
                        request.commit,
                        conversation,
                        person(true).id,
                        id,
                        { state: value, schema },
                        count,
                        () => {
                            person(true);
                            check();
                        },
                    );
                },
            };

            return store;
        },
    };
}
