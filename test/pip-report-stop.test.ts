// A follow's report that reaches PiP while a Stop of PiP is under way goes in after the Stop, not withdrawn by it
// (src/server/pip.ts, `RunQueue.gate`).
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    recordCost,
    scriptedModel,
    until,
} from "./helpers.ts";
import { join } from "node:path";
import { after, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { FollowsDoc } from "../src/server/docs.ts";
import { NOTE_ENTRY } from "../src/server/entry-format.ts";
import { allRawEntries, entryText } from "./recall-helpers.ts";

/** Runs on a message that ends in "hold" wait until released, or until their run is stopped. */
const holds: (() => void)[] = [];

const route: FauxResponseStep = async (request, options) => {
    const { role, text } = lastText(request as never);

    if (role === "user" && text.endsWith("hold")) {
        await new Promise<void>((resolve) => {
            holds.push(resolve);
            options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
    }

    return fauxAssistantMessage([fauxText(`done: ${text.slice(0, 40)}`)]);
};

let app: App | undefined;

after(async () => {
    holds.splice(0).forEach((release) => release());
    await app?.close();
    cleanUp();
});

test("a follow's report that comes while PiP's Stop is under way goes in after the Stop", async () => {
    app = await openApp(scriptedModel(route), join(root, "data"));
    const pipId = await app.pip.ensure(owner(app));

    await app.commands.configure(pipId, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    const session = await newSession(app);

    // The session works on a held run, and PiP follows it.
    await app.commands.submit(session, owner(app), { text: "job hold", requestId: "s-1" });
    await until(() => app!.isBusy(session) && holds.length === 1, "the session at work");
    await app.pip.read(pipId, Number(session));
    await app.pip.follow(pipId, Number(session), undefined, "follow-1");
    // PiP works on a held run of its own too.
    await app.commands.submit(pipId, owner(app), { text: "think hold", requestId: "p-1" });
    await until(() => app!.isBusy(pipId) && holds.length === 2, "PiP at work");

    const reportWaits = async () =>
        JSON.stringify(
            (await app!.harness.snapshot(InboxDoc, pipId, context))?.items ?? [],
        ).includes("[report]");

    // The Stop's abort reaches the harness a moment after its start. The session's run ends in that moment, and the
    // abort waits until the report went in, or for a second, as a slow abort would.
    const conversation = app.conversation.bind(app);

    app.conversation = async (which) => {
        const handle = await conversation(which);

        if (which !== pipId) {
            return handle;
        }

        const abort = handle.abort.bind(handle);

        handle.abort = async (...args: Parameters<typeof abort>) => {
            holds.shift()?.();
            await until(reportWaits, "the report to go in", 1_000).catch(() => undefined);

            return abort(...args);
        };

        return handle;
    };

    await app.commands.abort(pipId, owner(app));
    await until(
        async () =>
            (await allRawEntries(app!, pipId)).some(
                (entry) => entry.kind === "pi.user" && entryText(entry).includes("[report]"),
            ),
        "the report in PiP's conversation",
        5_000,
    );
});

/** PiP and a session it follows, both at work on held runs. */
async function followed(
    dir: string,
): Promise<{ app: App; pipId: ConversationId; session: ConversationId }> {
    holds.splice(0).forEach((release) => release());
    await app?.close();
    app = await openApp(scriptedModel(route), join(root, dir));
    const pipId = await app.pip.ensure(owner(app));

    await app.commands.configure(pipId, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    const session = await newSession(app);

    await app.commands.submit(session, owner(app), { text: "job hold", requestId: "s-1" });
    await until(() => app!.isBusy(session) && holds.length === 1, "the session at work");
    await app.pip.read(pipId, Number(session));
    await app.pip.follow(pipId, Number(session), undefined, "follow-1");
    await app.commands.submit(pipId, owner(app), { text: "think hold", requestId: "p-1" });
    await until(() => app!.isBusy(pipId) && holds.length === 2, "PiP at work");

    return { app, pipId, session };
}

/**
 * Stop PiP. Its abort reaches the harness a moment after the Stop's start: in that moment the session's run ends, its
 * report meets the Stop and waits, and `meanwhile` runs. `hang` keeps the abort from ever reaching the harness.
 */
async function stopPip(
    pipId: ConversationId,
    session: ConversationId,
    meanwhile: () => Promise<void>,
    hang = false,
): Promise<void> {
    const pocket = app!;
    const conversation = pocket.conversation.bind(pocket);

    pocket.conversation = async (which) => {
        const handle = await conversation(which);

        if (which !== pipId) {
            return handle;
        }

        const abort = handle.abort.bind(handle);

        handle.abort = async (...args: Parameters<typeof abort>) => {
            holds.shift()?.();
            await until(() => !pocket.isBusy(session), "the session's run to end");
            await new Promise((resolve) => setTimeout(resolve, 500));
            await meanwhile();

            if (hang) {
                return new Promise<never>(() => undefined);
            }

            return abort(...args);
        };

        return handle;
    };

    await pocket.commands.abort(pipId, owner(pocket));
    pocket.conversation = conversation;
}

/** The report, where it is in PiP's conversation: a message (in the transcript or waiting), or a note. */
async function report(pipId: ConversationId): Promise<{ message: boolean; note: boolean }> {
    const entries = await allRawEntries(app!, pipId);
    const waiting = JSON.stringify(
        (await app!.harness.snapshot(InboxDoc, pipId, context))?.items ?? [],
    );

    return {
        message:
            waiting.includes("[report]") ||
            entries.some(
                (entry) => entry.kind === "pi.user" && entryText(entry).includes("[report]"),
            ),
        note: entries.some(
            (entry) => entry.kind === NOTE_ENTRY && JSON.stringify(entry).includes("[report]"),
        ),
    };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 1_500));

test("a report that waited for PiP's Stop waits on while PiP is turned off meanwhile, and comes once it is back", async () => {
    const { pipId, session } = await followed("off");

    app!.pip.holdMs = 100;

    await stopPip(pipId, session, () => app!.setExtensionEnabled(owner(app!), "pip.ts", false));
    await settle();
    assert.deepEqual(await report(pipId), { message: false, note: false }, "nothing while off");
    await app!.setExtensionEnabled(owner(app!), "pip.ts", true);
    await until(async () => (await report(pipId)).message, "the report once PiP is back", 15_000);
});

test("a report that waited for PiP's Stop goes as a note when a spend limit holds PiP back meanwhile", async () => {
    const { pipId, session } = await followed("spend");

    await stopPip(pipId, session, async () => {
        await recordCost(app!, pipId, 2);
        await app!.spend.setSessionBudget(owner(app!), pipId, 1);
        await until(() => app!.spend.heldBack(pipId) !== undefined, "the limit reached");
    });
    await until(async () => (await report(pipId)).note, "the report as a note", 5_000);
    assert.equal((await report(pipId)).message, false, "no message that would start a run");
});

test("a report that waited for PiP's Stop is not given once the session is gone meanwhile", async () => {
    const { pipId, session } = await followed("gone");

    await stopPip(pipId, session, async () => {
        await app!.commands.updateSession(session, owner(app!), { archived: true });
        const [outcome] = await app!.sessionCleanup.remove(owner(app!).id, [session]);

        assert.equal(outcome?.done, true, JSON.stringify(outcome));
    });
    await until(
        async () =>
            Object.values(
                (await app!.harness.snapshot(FollowsDoc, pipId, context))?.items ?? {},
            ).every((follow) => follow.doneAt !== undefined),
        "the follow settled",
        5_000,
    );
    await settle();
    assert.deepEqual(await report(pipId), { message: false, note: false });
});

test("a report that waits for PiP's Stop while the server closes is kept, and comes after the restart", async () => {
    const { pipId, session } = await followed("close");
    const notices: string[] = [];
    const notice = app!.notice.bind(app!);

    app!.notice = (level, text, ...rest) => {
        notices.push(text);

        return notice(level, text, ...rest);
    };

    const closed = stopPip(pipId, session, () => app!.close(), true);

    await until(() => app!.closing, "the server to close");
    await app!.close();
    void closed.catch(() => undefined);
    assert.deepEqual(
        notices.filter((text) => text.includes("report")),
        [],
        "no warning: the report is not lost",
    );
    app = await openApp(scriptedModel(route), join(root, "close"));
    await until(async () => (await report(pipId)).message, "the report after the restart", 15_000);
});
