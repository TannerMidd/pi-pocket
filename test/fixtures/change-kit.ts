// What the beta 5 measures and the port tests share: a server whose scripted Pi calls the change tool
// (`apply {…}` in a message), a tab of the owner, and the owner's cards and taps, counted (design §2.4, §2.9, §7).
import {
    type App,
    fakeTab,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    scriptedModel,
    until,
} from "../helpers.ts";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../../src/server/http.ts";
import { setFlags } from "./depth-kit.ts";

/** `apply {…}` makes the change tool's call; anything else is echoed. */
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const args = role === "user" ? /apply (\{.*\})$/.exec(text)?.[1] : undefined;

    return args === undefined
        ? fauxAssistantMessage([fauxText(`echo: ${text}`)])
        : fauxAssistantMessage(
              [fauxToolCall("apply_customization", { kind: "change", ...JSON.parse(args) })],
              { stopReason: "toolUse" },
          );
});

type Card = ReturnType<App["approvals"]["all"]>[number];

export interface ChangeWorld {
    readonly app: App;
    readonly dropIns: string;
    /** The cards that the owner saw, and the taps, since the world opened. */
    readonly counts: { cards: number; taps: number };
    /** Pi begins a draft of each file, the files go into the drafts, and Pi applies `target`. Taps each card. */
    change(
        files: Readonly<Record<string, string | Buffer>> | string,
        target: { app?: string; file?: string },
        summary: string,
    ): Promise<string>;
    /** Pi calls the change tool once with `args`; taps each card. Returns Pi's answer. */
    call(args: object): Promise<string>;
    close(): Promise<void>;
}

/** A Pocket on `data`, with a scripted Pi that uses the change tool, and the owner's tab on 1 session. */
export async function changeWorld(data: string): Promise<ChangeWorld> {
    setFlags(["recordsV2", "ownedStores", "agentFacets", "depBuilder", "universalKnots"]);

    const dropIns = join(data, "extensions");

    mkdirSync(dropIns, { recursive: true });

    const app = await openApp(model, data);

    app.customizations.reportMs = 50;

    const server: Server = createServer(
        createHandler({ app, listen: {}, restart: () => {} } as never),
    );

    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;

    const post = async (path: string, body: unknown) => {
        const response = await fetch(base + path, {
            method: "POST",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: JSON.stringify(body),
        });

        return { status: response.status, body: await response.text() };
    };

    const id = await newSession(app);
    const tab = fakeTab(id, owner(app));
    const counts = { cards: 0, taps: 0 };

    await app.attach(tab.client);

    // The tab's side of each trial: a browser part's setup is "prepared", then "started" once live (as a tab whose
    // setup passes answers). No browser code runs in this fake tab.
    let answered = 0;
    const answerTrials = setInterval(() => {
        const hints = tab.events
            .filter(
                ({ event, data }) =>
                    event === "customization" && data.kind === "extension_candidate",
            )
            .map(({ data }) => data as { file: string; nonce: string; live?: true });

        for (const hint of hints.slice(answered)) {
            void post(`extensions/${hint.file}/browser`, {
                nonce: hint.nonce,
                outcome: hint.live ? "started" : "prepared",
            });
        }

        answered = hints.length;
    }, 50);

    async function call(args: object): Promise<string> {
        const sent = await post(`c/${id}/submit`, {
            text: `apply ${JSON.stringify(args)}`,
            requestId: crypto.randomUUID(),
            tab: tab.client.id,
            connection: tab.client.connection,
        });

        assert.equal(sent.status, 200, sent.body);

        // Each card that comes gets 1 tap, until Pi answers.
        while (true) {
            await until(
                () => app.approvals.forConversation(id).length > 0 || !app.isBusy(id),
                "a card or the reply",
                60_000,
            );

            const card = app.approvals.forConversation(id)[0] as Card | undefined;

            if (card === undefined) {
                break;
            }

            counts.cards++;
            counts.taps++;

            // The app's card (turn on, an update), a turn-off card, or a plain one.
            const custom = card.customization as
                { app?: { digest: string }; disable?: { digest: string } } | undefined;
            const group = custom?.app
                ? { schema: "app", digest: custom.app.digest, look: true }
                : custom?.disable
                  ? { schema: "disable", digest: custom.disable.digest }
                  : undefined;
            const tapped = await post(`approvals/${encodeURIComponent(card.id)}`, {
                source: "app",
                allow: true,
                customization: true,
                connection: tab.client.connection,
                ...(group && { group }),
            });

            assert.equal(tapped.status, 200, tapped.body);
            await until(
                () => app.approvals.forConversation(id).every((each) => each.id !== card.id),
                "the card to go",
            );
        }

        return (await modelTexts(app, id)).at(-1)!;
    }

    return {
        app,
        dropIns,
        counts,
        async change(files, target, summary) {
            const draftFiles =
                typeof files === "string" ? undefined : (files as Record<string, string | Buffer>);
            const modules =
                typeof files === "string"
                    ? []
                    : Object.keys(files).filter((path) => /^[^/]+\.ts$/.test(path));

            for (const file of modules) {
                await call({ action: "begin", file });
            }

            for (const [path, text] of Object.entries(draftFiles ?? {})) {
                const module = path.split("/")[0]!.replace(/\.ts$/, "");
                const at = join(dropIns, ".staged", module, "files", path);

                mkdirSync(dirname(at), { recursive: true });
                writeFileSync(at, text);
            }

            if (typeof files === "string") {
                cpSync(files, dropIns, { recursive: true });
            }

            return call({ action: "apply", ...target, summary });
        },
        call,
        async close() {
            clearInterval(answerTrials);
            server.closeAllConnections();
            server.close();
            await app.close();
        },
    };
}
