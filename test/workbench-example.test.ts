// The Workbench example (docs/examples/workbench/): which session stands where, the briefs for who may see them, and
// the service and the tool that read them.
import {
    cleanUp,
    lastText,
    loopback,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { cpSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../src/server/http.ts";
// @ts-expect-error A browser file of the example, with no types.
import setupBench, { closeTab, toFront, toggleBeside } from "../docs/examples/workbench/index.js";
// @ts-expect-error A browser file of the example, with no types.
import setupNext, { nextOf } from "../docs/examples/workbench-next/index.js";

const EXAMPLES = fileURLToPath(new URL("../docs/examples/", import.meta.url));
const bench = (front: number | null, tabs: number[], beside: number[] = []) => ({
    front,
    tabs,
    beside,
});

after(cleanUp);

test("a session that comes to the front changes places with the one that was there", () => {
    assert.deepEqual(toFront(bench(1, [1, 2, 3], [2, 3]), 3), bench(3, [1, 2, 3], [2, 1]));
    // One that did not stand beside takes no place there.
    assert.deepEqual(toFront(bench(1, [1, 2], [2]), 4), bench(4, [1, 2, 4], [2]));
    // From home, and the same one again.
    assert.deepEqual(toFront(bench(null, [2], [2]), 2), bench(2, [2], []));
    const same = bench(1, [1], []);

    assert.equal(toFront(same, 1), same);
});

test("beside takes a few, a closed tab leaves its place, and old tabs go before those that show", () => {
    assert.deepEqual(toggleBeside(bench(1, [1, 2, 3], [2, 3]), 4, 2).beside, [3, 4]);
    assert.deepEqual(toggleBeside(bench(1, [1, 2], [2]), 2, 2).beside, []);
    assert.deepEqual(closeTab(bench(2, [1, 2, 3], [3]), 2), {
        bench: bench(null, [1, 3], [3]),
        next: 3,
    });
    assert.equal(closeTab(bench(3, [1, 3]), 3).next, 1);
    assert.deepEqual(
        toFront(bench(1, [1, 2, 3, 4, 5, 6, 7, 8], [2]), 9).tabs,
        [1, 2, 4, 5, 6, 7, 8, 9],
    );
});

test("next up has what wants the person, the most urgent first, without the one in front", () => {
    const row = (id: number, state: string, more: object = {}) => ({
        id,
        state,
        needsYou: null,
        archived: false,
        updatedAt: id,
        ...more,
    });

    assert.deepEqual(
        nextOf(
            [
                row(1, "done"),
                row(2, "idle"),
                row(3, "done"),
                row(4, "failed", { needsYou: "failed" }),
                row(5, "working", { needsYou: "ask" }),
                row(6, "done", { archived: true }),
                row(7, "failed"),
            ],
            7,
        ).map(({ id }: { id: number }) => id),
        [5, 4, 3, 1],
    );
});

test("both register their views in a client with no stylesheet, routes, points or services", () => {
    const views: string[] = [];
    const pocket = {
        host: { runtime: "desktop" },
        contribute: (place: string, { id }: { id: string }) => void views.push(`${place} ${id}`),
        preferences: async () => ({ values: {} }),
        onPreferences: () => () => {},
    };

    setupBench(pocket);
    setupNext(pocket);
    assert.deepEqual(views, [
        "workspace bench",
        "pocket-home.welcome resume",
        "workbench.panel next",
    ]);
});

test("a brief is the owner's to write, Pi reads it, and it outlives the module going off", async (t) => {
    const dropIns = join(root, "data", "extensions");

    mkdirSync(dropIns, { recursive: true });

    for (const each of ["workbench.ts", "workbench", "workbench-next.ts", "workbench-next"]) {
        cpSync(join(EXAMPLES, each), join(dropIns, each), { recursive: true });
    }

    const app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request as never);

            return role === "toolResult"
                ? fauxAssistantMessage(`tool said: ${text}`)
                : fauxAssistantMessage([fauxToolCall("workbench_brief", {})], {
                      stopReason: "toolUse",
                  });
        }),
    );
    const server = createServer(
        createHandler({ app, listen: { host: loopback, port: 0 }, restart: () => {} }),
    );

    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(0, loopback, resolve));

    const call = async (method: string, path: string, body?: object, token?: string) => {
        const answer = await fetch(
            `http://${loopback}:${(server.address() as { port: number }).port}/api/x/${path}`,
            {
                method,
                headers: {
                    authorization: `Bearer ${token ?? app.config.ownerToken}`,
                    "content-type": "application/json",
                    "x-pocket": "1",
                },
                ...(body && { body: JSON.stringify(body) }),
            },
        );

        return { status: answer.status, body: (await answer.json()) as any };
    };

    const id = await newSession(app);
    const other = await newSession(app);

    // The companion alone: no service to ask, and no error.
    await app.setExtensionEnabled(owner(app), "workbench-next.ts", true);
    assert.deepEqual(await call("GET", `workbench-next/progress?ids=${id}`), {
        status: 200,
        body: [],
    });
    await app.setExtensionEnabled(owner(app), "workbench.ts", true);

    const path = `workbench/briefs/${id}`;

    assert.deepEqual((await call("GET", path)).body, { goal: "", points: [] });
    await call("PATCH", path, { goal: " Reach the beds " });
    await call("PATCH", path, { add: "Under 60 cm" });
    // The same words again add nothing.
    await call("PATCH", path, { add: "Under 60 cm" });
    const { body } = await call("PATCH", path, { add: "Painted" });

    assert.equal(body.points.length, 2);
    await call("PATCH", path, { point: body.points[0].id, done: true });
    assert.deepEqual(
        (await call("GET", `workbench-next/progress?ids=${id},${other},999`)).body.sort(
            (a: { id: number }, b: { id: number }) => a.id - b.id,
        ),
        [
            { id: Number(id), done: 1, total: 2 },
            { id: Number(other), done: 0, total: 0 },
        ],
    );

    // Bad words, a point that is gone, a session that is not there, and a person whom it is not for.
    assert.equal((await call("PATCH", path, { goal: "x".repeat(501) })).status, 400);
    assert.equal((await call("PATCH", path, { point: "gone", done: true })).status, 404);
    assert.equal((await call("GET", "workbench/briefs/999")).status, 404);
    const guest = app.config.addUser("Alex", "guest");

    assert.equal((await call("GET", path, undefined, guest.token)).status, 404);
    assert.equal((await call("PATCH", path, { goal: "Mine" }, guest.token)).status, 404);

    await say(app, id, "Are we done?");
    assert.match(
        (await modelTexts(app, id)).at(-1) ?? "",
        /Goal: Reach the beds\\nDone means:\\n- \[x\] Under 60 cm\\n- \[ \] Painted/,
    );

    await app.setExtensionEnabled(owner(app), "workbench.ts", false);
    assert.equal((await call("GET", path)).status, 404);
    assert.deepEqual((await call("GET", `workbench-next/progress?ids=${id}`)).body, []);
    await app.setExtensionEnabled(owner(app), "workbench.ts", true);
    assert.equal((await call("GET", path)).body.goal, "Reach the beds");
});
