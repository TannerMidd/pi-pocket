/**
 * A throwaway Pi Pocket with invented sessions and four saved widgets (docs/examples/widgets), for looking at widgets
 * that stay, float, dock, fold, and detach. As `test/serve.ts`: its own temporary data, deleted on exit.
 *
 *   node test/widgets-demo.ts [port] [host]     (defaults: 8899 and 127.0.0.1)
 */
import { cleanUp, newSession, openApp, owner, root, say, scriptedModel } from "./helpers.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { APP_ROOT } from "../src/server/config.ts";
import { createHandler } from "../src/server/http.ts";
import { watchTree } from "../src/server/reload.ts";
import { lastText } from "./helpers.ts";

const ANSWERS: Record<string, string> = {
    checkout:
        "The slow part is the shipping quote: the page asks for it three times, one after the other.\n\nI changed two things:\n\n1. The three quotes now start together, so the page waits only for the slowest one.\n2. A quote stays good for ten minutes, so going back to the cart does not ask again.\n\n```js\nconst quotes = await Promise.all(\n    carriers.map((carrier) => quoteFor(carrier, cart)),\n);\n```\n\nThe checkout page went from **2.8 s to 0.9 s** in my test. All 214 tests pass.",
    notes: "Here is a first version of the release notes:\n\n- **Search finds words inside PDFs.** It reads new files as you add them.\n- **Shared lists stay in order.** Two people can now move items at the same time.\n- **Dark mode on the receipt page.**\n\nI left out the change to the build, as people who use the app do not see it. Shall I also write the short text for the store page?",
    trip: "Day 2 works better in this order, as the market closes at 13:00:\n\n1. 09:00 Market hall, with breakfast there\n2. 11:30 Walk along the harbour\n3. 14:00 Museum of modern art\n\nThat leaves the evening free for the concert.",
};

const answer = (text: string) =>
    ANSWERS[Object.keys(ANSWERS).find((key) => text.includes(key)) ?? ""];
const port = Number(process.argv[2] ?? 8899);
const host = process.argv[3] ?? "127.0.0.1";
const app = await openApp(
    scriptedModel((context) => {
        const { text } = lastText(context as never);

        return fauxAssistantMessage([fauxText(answer(text) ?? "Done.")]);
    }),
);
const server = createServer(createHandler({ app, listen: { host, port }, restart: () => {} }));
const stopWatching = watchTree(join(APP_ROOT, "web"), (file) => app.reloadClients(file));

await new Promise<void>((resolve) => server.listen(port, host, resolve));

const me = owner(app);

for (const [title, text] of [
    ["Plan the weekend in Lisbon", "Can you put day 2 of the trip in a better order?"],
    [
        "Release notes for 4.2",
        "Write the release notes for version 4.2 from the merged pull requests.",
    ],
    [
        "Speed up the checkout page",
        "The checkout page feels slow. Can you find out why and fix it?",
    ],
] as const) {
    const id = await newSession(app);

    await say(app, id, text);
    await app.commands.updateSession(id, me, { title });
}

const read = (name: string) =>
    readFileSync(join(APP_ROOT, "docs/examples/widgets", `${name}.html`), "utf8");
const made = [];

for (const [name, file] of [
    ["Focus", "focus-timer"],
    ["Agents", "agent-board"],
    ["Quiet sounds", "quiet-sounds"],
    ["Mixing desk", "mixing-desk"],
] as const) {
    const created = await app.things.create(me, { name, html: read(file) });

    made.push(created);
}

const ago = (minutes: number) => Date.now() - minutes * 60_000;
const board = (made[1] as unknown as { thing: { id: string } }).thing.id;

await app.things.changeState(me, board, {
    ops: [
        [
            "s",
            ["agents"],
            [
                {
                    name: "Search in PDFs",
                    status: "working",
                    note: "Runs the index tests",
                    since: ago(12),
                },
                {
                    name: "Translate the help pages",
                    status: "working",
                    note: "French, page 14 of 31",
                    since: ago(26),
                },
                {
                    name: "Update the payment library",
                    status: "asks",
                    note: "Asks: also change the refund page?",
                    since: ago(4),
                },
                {
                    name: "Receipt in dark mode",
                    status: "done",
                    note: "Ready for you to look at",
                    since: ago(41),
                },
            ],
        ],
    ],
});

const guest = app.config.addUser("Guest", "guest");

console.log(`Data in ${root}`);
console.log(`guest: http://${host}:${port}/login?token=${encodeURIComponent(guest.token)}`);
console.log(
    `owner: http://${host}:${port}/login?token=${encodeURIComponent(app.config.ownerToken)}`,
);
console.log(
    `widgets: ${JSON.stringify(made.map((each) => (each as never as { thing: { id: string } }).thing.id))}`,
);
console.log(`kill ${process.pid} stops it and deletes its data.`);

const stop = async () => {
    stopWatching();
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
    process.exit(0);
};

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
