/** The checked transactions behind a card tool. The room and action route must still work with the tool off. */
import type { ConversationId, TaskId, Tx } from "@earendil-works/pi-durable";
import { FUNCTIONS } from "../../../web/surfaces-expr.js";
import {
    type CardCall,
    type CardResult,
    type CardSource,
    type CardsApi,
    type CardSleep,
    type CardWake,
    LIMITS,
    SurfaceError,
} from "../api/cards.ts";
import { toolTransaction } from "./tool-transaction.ts";
import { SurfacesDoc } from "../docs.ts";
import { keepFallbacks } from "../surfaces/components.ts";
import { applyOps } from "../surfaces/patch.ts";
import { SurfaceActed } from "../surfaces/signal.ts";
import {
    ACCESS_ENDED,
    actedResult,
    addSurface,
    callDone,
    cardAuthorized,
    detailsOf,
    endSurface,
    findByCall,
    rememberCall,
    replaceParts,
    startWait,
    waiterOf,
} from "../surfaces/store.ts";
import type { Acted, JsonObject, Surface, SurfacesState } from "../surfaces/types.ts";
import {
    checkComputed,
    checkData,
    checkSurface,
    checkTitle,
    checkWhoInput,
    clean,
    flatten,
    isObject,
    TYPES,
} from "../surfaces/validate.ts";

interface CardAccess {
    harness: Parameters<typeof toolTransaction>[0];
    now(): number;
    requesterOf(id: ConversationId): string | undefined;
    canSteer(id: ConversationId, by: string | undefined): boolean;
    assertCanShowCard(id: ConversationId): void;
}

const REPLACED = "Another call already waits on this surface: patch it instead, or close it.";

/** Existing Durable checkpoints keep their exact shape and signal name across reloads. */
type Park = { id: string; key: string; gen: number; until?: number; by?: string };

function park(wait: Park): CardSleep {
    return {
        kind: "sleep",
        signals: [SurfaceActed.key(wait.key)],
        ...(wait.until === undefined ? {} : { until: wait.until }),
        checkpoint: wait,
    };
}

function result(surface: Surface, revision = surface.rev): CardResult {
    return {
        kind: "card",
        details: detailsOf(surface),
        revision,
        ...(surface.final === undefined ? {} : { final: surface.final.text }),
    };
}

function deadline(now: number, minutes: number): number {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > LIMITS.minutes) {
        throw new SurfaceError(`Wait for 1 to ${LIMITS.minutes} minutes.`);
    }

    return now + minutes * 60_000;
}

/** One limiter for every tool that patches a card, including after a module reload. */
function patchLimit() {
    const patched = new Map<string, number[]>();

    return (key: string) => {
        const now = Date.now();
        const recent = (patched.get(key) ?? []).filter((at) => at > now - 1000);

        if (recent.length >= 20) {
            throw new SurfaceError("Too many patches a second: put the changes in one call");
        }

        patched.set(key, [...recent, now]);

        if (patched.size > 200) {
            for (const [name, times] of patched) {
                if (times.at(-1)! <= now - 1000) {
                    patched.delete(name);
                }
            }
        }
    };
}

export function cardsApi(access: CardAccess): CardsApi {
    const countPatch = patchLimit();

    const forTool: CardsApi["forTool"] = (api, context) => {
        const { conversationId: cid, callId, taskId: task } = api;
        const taskId = String(task);
        const callKey = `${taskId}/${callId}`;
        const call = { conversationId: cid, callId, taskId: task };
        const requester = access.requesterOf(cid);
        const commit = <T>(change: (tx: Tx) => Promise<T>, cancel = false) =>
            toolTransaction(access.harness, call, context, (tx) => change(tx), cancel);
        const canSteer = (by: string | undefined) => access.canSteer(cid, by);

        const authorize = (surface?: Surface) => {
            access.assertCanShowCard(cid);
            const by = access.requesterOf(cid);

            if (
                by === undefined ||
                by !== requester ||
                !canSteer(by) ||
                (surface && !cardAuthorized(surface, canSteer))
            ) {
                throw new SurfaceError(ACCESS_ENDED);
            }

            return by;
        };

        const current = (doc: SurfacesState, id: string) => {
            const surface = Object.hasOwn(doc.items, id) ? doc.items[id] : undefined;

            authorize(surface);

            if (surface === undefined) {
                throw new SurfaceError(`No surface ${JSON.stringify(id)} here. Show one first.`);
            }

            return surface;
        };

        const shown = (surface: Surface) => {
            const wait = surface.wait;

            if (wait === undefined || wait.taskId !== taskId) {
                return result(surface);
            }

            return park({
                id: surface.id,
                key: wait.key,
                gen: wait.gen,
                by: waiterOf(surface, wait),
                ...(wait.until === undefined ? {} : { until: wait.until }),
            });
        };

        return Object.freeze({
            async source(name) {
                return commit(async (tx) => {
                    const doc = await tx.doc(SurfacesDoc, cid);
                    const card = Object.values(doc?.items ?? {}).find((each) => each.a2ui === name);

                    authorize(card);

                    if (card === undefined) {
                        return;
                    }

                    const { id, rev, title, data, root, components, a2uiRaw } = card;

                    return JSON.parse(
                        JSON.stringify({
                            id,
                            revision: rev,
                            title,
                            data,
                            root,
                            components,
                            raw: a2uiRaw,
                        }),
                    ) as CardSource;
                });
            },
            show(input) {
                return commit(async (tx) => {
                    const doc = await tx.doc(SurfacesDoc, cid);
                    const prior = findByCall(doc, taskId, callId);
                    const existing = input.id === undefined ? undefined : current(doc, input.id);
                    const by = authorize(prior);

                    if (prior) {
                        return shown(prior);
                    }

                    if (existing && callDone(existing, callKey) !== undefined) {
                        return shown(existing);
                    }

                    if (existing && existing.status !== "open") {
                        throw new SurfaceError(`Surface ${existing.id} has ended: show a new one`);
                    }

                    const source = input.a2ui;

                    if (
                        source !== undefined &&
                        (typeof source.name !== "string" ||
                            !source.name ||
                            !isObject(source.raw) ||
                            (existing &&
                                (existing.a2ui !== source.name ||
                                    existing.rev !== source.revision)) ||
                            (!existing &&
                                Object.values(doc.items).some((card) => card.a2ui === source.name)))
                    ) {
                        throw new SurfaceError("A2UI: the surface changed; try the update again");
                    }

                    if (existing?.wait !== undefined && source === undefined) {
                        throw new SurfaceError(REPLACED);
                    }

                    const now = access.now();
                    const parts = {
                        ...flatten(input.components, { root: input.root }),
                        data: checkData(input.data),
                        computed: checkComputed(input.computed),
                    };
                    const raw =
                        source === undefined
                            ? undefined
                            : (clean(source.raw, "a2ui") as Record<string, JsonObject>);
                    const title = checkTitle(input.title);
                    const who = checkWhoInput(input.who) ?? "owner";

                    checkSurface(parts, new Set(), raw);

                    if (existing) {
                        replaceParts(existing, parts, now);
                        existing.title = title;
                        rememberCall(existing, callKey, existing.rev);
                    }

                    const surface =
                        existing ??
                        addSurface(doc, {
                            title,
                            who,
                            by,
                            taskId,
                            callId,
                            now,
                            parts,
                            a2ui: source?.name,
                        });

                    if (raw !== undefined) {
                        surface.a2uiRaw = raw;
                    }

                    if (input.minutes !== undefined && surface.wait === undefined) {
                        startWait(surface, taskId, deadline(now, input.minutes), by);
                    }

                    return shown(surface);
                });
            },
            patch(id, ops) {
                return commit(async (tx) => {
                    const surface = current(await tx.doc(SurfacesDoc, cid), id);
                    const done = callDone(surface, callKey);

                    if (done !== undefined) {
                        return result(surface, done);
                    }

                    if (surface.status !== "open") {
                        throw new SurfaceError(
                            `Surface ${id} has ended (${surface.status}): show a new one`,
                        );
                    }

                    countPatch(`${cid}/${id}`);
                    const next = applyOps(surface, ops);

                    surface.root = next.parts.root;
                    surface.components = next.parts.components;
                    surface.data = next.parts.data;
                    keepFallbacks(surface);
                    surface.rev += 1;

                    if (next.layout || next.inputs) {
                        surface.pv += 1;
                    }

                    surface.updatedAt = access.now();
                    rememberCall(surface, callKey, surface.rev);

                    return result(surface);
                });
            },
            wait(id, minutes) {
                return commit(async (tx) => {
                    const surface = current(await tx.doc(SurfacesDoc, cid), id);

                    if (surface.status !== "open") {
                        return result(surface);
                    }

                    if (surface.wait === undefined) {
                        startWait(
                            surface,
                            taskId,
                            deadline(access.now(), minutes),
                            authorize(surface),
                        );
                        surface.rev += 1;
                    } else if (surface.wait.taskId !== taskId) {
                        throw new SurfaceError(REPLACED);
                    }

                    return shown(surface);
                });
            },
            close(id, note) {
                return commit(async (tx) => {
                    const surface = current(await tx.doc(SurfacesDoc, cid), id);

                    if (note !== undefined && (typeof note !== "string" || note.length > 400)) {
                        throw new SurfaceError("A note is text of at most 400 characters.");
                    }

                    if (surface.status === "open") {
                        const wait = surface.wait;

                        if (wait !== undefined && wait.taskId !== taskId) {
                            await tx.signal(Number(wait.taskId) as TaskId, SurfaceActed, wait.key, {
                                name: "closed",
                                by: "Pi",
                                at: access.now(),
                                values: {},
                            });
                            authorize(surface);
                            surface.checkedSignal = wait.key;
                        }

                        endSurface(surface, "closed", note ?? "Closed", access.now());
                    }

                    return result(surface);
                });
            },
            async resume(): Promise<CardWake> {
                const wait = await toolTransaction(
                    access.harness,
                    call,
                    context,
                    async (_tx, saved) =>
                        saved.phase === "execute"
                            ? (saved.checkpoint as Park | undefined)
                            : undefined,
                );

                if (!wait || !/^s\d+$/.test(wait.id) || wait.key !== `${wait.id}.${wait.gen}`) {
                    throw new SurfaceError("This call has no parked card.");
                }

                const state = await api.readSignal(SurfaceActed, wait.key, context);

                return commit<CardWake>(async (tx) => {
                    const surface = (await tx.doc(SurfacesDoc, cid)).items[wait.id];

                    if (!surface) {
                        return { kind: "gone" };
                    }

                    // A parked wait may outlive a policy change, but not either requester's permission.
                    const waiting =
                        surface.wait?.key === wait.key && surface.wait.taskId === taskId;

                    if (
                        surface.status === "cancelled" ||
                        !canSteer(surface.by) ||
                        !canSteer(waiterOf(surface, { taskId, by: wait.by }))
                    ) {
                        if (surface.status === "open") {
                            endSurface(surface, "cancelled", ACCESS_ENDED, access.now());
                        }

                        return { kind: "cancelled", reason: ACCESS_ENDED };
                    }

                    if (
                        state?.kind === "value" &&
                        surface.relay &&
                        surface.checkedSignal !== wait.key
                    ) {
                        const reason =
                            "Cancelled: the saved relay action has no verified sender record.";

                        if (surface.status === "open" && waiting) {
                            endSurface(surface, "cancelled", reason, access.now());
                        }

                        return { kind: "cancelled", reason };
                    }

                    if (state === undefined) {
                        return park(wait);
                    }

                    if (state.kind === "expired") {
                        if (surface.status === "open" && waiting) {
                            endSurface(
                                surface,
                                "expired",
                                "Timed out before anyone answered",
                                access.now(),
                            );
                        }

                        return { kind: "expired", details: detailsOf(surface) };
                    }

                    if (waiting) {
                        delete surface.wait;
                        surface.rev += 1;
                    }

                    const action = state.value as Acted;

                    return {
                        kind: "action",
                        action,
                        text: actedResult(surface, action),
                        details: detailsOf(surface),
                        a2ui: surface.a2ui,
                    };
                });
            },
            cancel() {
                return commit(async (tx) => {
                    const doc = await tx.doc(SurfacesDoc, cid);

                    for (const surface of Object.values(doc.items)) {
                        if (surface.wait?.taskId !== taskId || surface.status !== "open") {
                            continue;
                        }

                        if (surface.callId === callId) {
                            endSurface(
                                surface,
                                "cancelled",
                                "Stopped before anyone answered",
                                access.now(),
                            );
                        } else {
                            delete surface.wait;
                            surface.rev += 1;
                        }
                    }
                }, true);
            },
        } satisfies CardCall);
    };

    return Object.freeze({
        types: Object.freeze([...TYPES]),
        functions: Object.freeze([...FUNCTIONS]),
        forTool,
    });
}
