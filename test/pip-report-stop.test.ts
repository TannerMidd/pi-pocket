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
    scriptedModel,
    until,
} from "./helpers.ts";
import { join } from "node:path";
import { after, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc } from "@earendil-works/pi-durable";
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
