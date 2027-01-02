/** Provenance for private tools. Requester attribution alone includes webhooks and untrusted chat messages. */
import { createHash, randomUUID } from "node:crypto";
import {
    LiveDoc,
    type ConversationId,
    type SubmissionId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { RelayApi } from "../api/relay.ts";
import type { PocketApp } from "../app.ts";
import { PrivateInputsDoc } from "../docs.ts";
import type { RelayInputProof } from "../relay/runtime.ts";
import { ownRequest, requestPerson } from "../requests.ts";
import { activeTool } from "./tool-transaction.ts";

export function ownerOnlySession(app: PocketApp, id: ConversationId): boolean {
    if (!Number.isSafeInteger(id) || app.sessionMeta(app.rootOf(id)) === undefined) {
        return false;
    }

    const audience = app.config.users.filter((user) => app.canSee(user, id));

    return audience.length > 0 && audience.every((user) => user.role === "owner");
}

function privateFor(app: PocketApp, id: ConversationId, by: string) {
    return (
        ownerOnlySession(app, id) &&
        app.steeringUser(id, by)?.role === "owner" &&
        !app.isIsolatedConversation(id)
    );
}

// Inbox keys can contain external message IDs. Do not copy those into private provenance records.
const keyOf = (request: string) => createHash("sha256").update(request).digest("hex");

/** In the admission commit only. Never grant an earlier submission the provenance of a retry. */
async function record(
    tx: Tx,
    target: ConversationId,
    request: string,
    proof: { sources: number[] } | { relay: string },
) {
    if (await tx.submissionByRequest(target, request)) {
        return;
    }

    const { items } = await tx.doc(PrivateInputsDoc, target);
    const keys = Object.keys(items);

    if (keys.length >= 256) {
        delete items[keys[0]!];
    }

    items[keyOf(request)] = proof;
}

/** Only local inputs can pass their origin to another private session. Never use labels or message text. */
async function localSources(
    tx: Tx,
    id: ConversationId,
    by: string,
    inputs: readonly SubmissionId[],
    settled = false,
) {
    if (!inputs.length) {
        return;
    }

    const sources = new Set<number>([Number(id)]);

    for (const input of inputs) {
        const item = await tx.submission(input);
        const request = item?.requestId;
        const person = requestPerson(request);

        if (
            !request ||
            item?.conversationId !== id ||
            item.type !== "input" ||
            item.status !== (settled ? "done" : "placed") ||
            person?.userId !== by ||
            request.startsWith(ownRequest(by, "widget-"))
        ) {
            return;
        }

        if (!person.wrote) {
            const receipt = (await tx.doc(PrivateInputsDoc, id)).items[keyOf(request)];

            if (!receipt || !("sources" in receipt)) {
                return;
            }

            for (const source of receipt.sources) {
                sources.add(source);
            }
        }
    }

    return [...sources];
}

/** A linked delivery is still allowed without a receipt. It simply proves no private origin to tools. */
export async function noteLinkedInput(
    app: PocketApp,
    tx: Tx,
    source: ConversationId,
    target: ConversationId,
    by: string,
    request: string,
    origin: "human" | "current" | readonly SubmissionId[],
) {
    if (!privateFor(app, source, by) || !privateFor(app, target, by)) {
        return;
    }

    const sources =
        origin === "human"
            ? [Number(source)]
            : await localSources(
                  tx,
                  source,
                  by,
                  origin === "current"
                      ? ((await tx.doc(LiveDoc, source)).run?.inputs ?? [])
                      : origin,
                  origin !== "current",
              );

    if (
        sources &&
        sources.length <= 64 &&
        sources.every((id) => privateFor(app, id as ConversationId, by))
    ) {
        await record(tx, target, request, { sources });
    }
}

export function ownerInputs(app: PocketApp) {
    // A restart, route change, provider disposal or eviction invalidates a relay proof. Never persist chat text here.
    const grants = new Map<string, RelayInputProof>();

    const admit =
        (id: ConversationId, by: string, proof: RelayInputProof) =>
        async (tx: Tx, request: string) => {
            if (!proof.current() || !privateFor(app, id, by)) {
                return;
            }

            const ticket = randomUUID();

            if (grants.size >= 512) {
                grants.delete(grants.keys().next().value!);
            }

            grants.set(ticket, proof);
            await record(tx, id, request, { relay: ticket });
        };

    const ownerInput: RelayApi["ownerInput"] = async (tx, api, { kind, pattern }) => {
        const id = api.conversationId;
        const by = app.attribution.requesterOf(id);

        await activeTool(tx, api);
        const live = await tx.doc(LiveDoc, id);
        const inputs = live.run?.inputs;

        if (
            !by ||
            !inputs?.length ||
            !privateFor(app, id, by) ||
            ![...(live.tools ?? []), ...(live.nestedTools ?? [])].some(
                (slot) =>
                    slot.taskId === api.taskId &&
                    slot.callId === api.callId &&
                    slot.status === "running",
            )
        ) {
            return;
        }

        const sources = await localSources(tx, id, by, inputs);

        const check = () => {
            if (
                app.attribution.requesterOf(id) !== by ||
                !(sources ?? [Number(id)]).every((source) =>
                    privateFor(app, source as ConversationId, by),
                )
            ) {
                throw new Error("This private request is no longer available.");
            }
        };

        check();

        if (sources) {
            return { source: "local", check };
        }

        if (inputs.length !== 1) {
            return;
        }

        const input = await tx.submission(inputs[0]!);
        const request = input?.requestId;

        if (
            !request ||
            input?.type !== "input" ||
            input.status !== "placed" ||
            input.conversationId !== id ||
            requestPerson(request)?.userId !== by
        ) {
            return;
        }

        const receipt = (await tx.doc(PrivateInputsDoc, id)).items[keyOf(request)];
        const ticket = receipt && "relay" in receipt ? receipt.relay : undefined;
        const proof = ticket && grants.get(ticket);

        if (
            !ticket ||
            !proof ||
            proof.kind !== kind ||
            !proof.current() ||
            !pattern.test(app.hidden.replace(proof.text, id))
        ) {
            return;
        }

        return {
            source: "relay",
            key: ticket,
            check() {
                check();

                if (grants.get(ticket) !== proof || !proof.current()) {
                    throw new Error("This private request is no longer available.");
                }
            },
        };
    };

    const forgetStopped = () => {
        for (const [key, proof] of grants) {
            if (proof.signal.aborted) {
                grants.delete(key);
            }
        }
    };

    return { admit, ownerInput, forgetStopped };
}
