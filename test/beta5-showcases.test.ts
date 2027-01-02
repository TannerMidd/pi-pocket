// Both showcases run unchanged on beta 5 (design §7, the first required measure). Each showcase's own tests pass against
// this checkout, and its modules load on a fresh server, turn on as 1 app, and answer their routes. The files are the
// showcases' own (`fixtures/showcases.ts`): nothing here changes them.
import { cleanUp } from "./helpers.ts";
import { openWorld } from "./fixtures/depth-kit.ts";
import { installShowcases, runOwnTests, showcaseSkip } from "./fixtures/showcases.ts";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { activation } from "../src/server/extension-switches.ts";
import type { DepthFlag } from "../src/server/depth-flags.ts";
import { owner } from "./helpers.ts";

after(cleanUp);

const FLAGS: DepthFlag[] = [
    "recordsV2",
    "ownedStores",
    "agentFacets",
    "depBuilder",
    "universalKnots",
];

for (const name of ["wickshade-studio", "data-lab"] as const) {
    // A loaded machine makes these runs long: they get 20 minutes. Run the release check on a quiet machine.
    test(
        `${name}'s own tests pass on this checkout, unchanged`,
        { skip: showcaseSkip, timeout: 20 * 60_000 },
        async (t) => {
            const run = await runOwnTests(name);

            for (const retried of run.retried) {
                t.diagnostic(
                    `"${retried}" needs a quiet machine: it failed under load and passed alone`,
                );
            }

            assert.equal(run.code, 0, run.output.slice(-4000));
            assert.equal(run.fail, 0);
            assert.ok(run.pass > 0, "some tests ran");
        },
    );
}

test(
    "both showcases, unchanged, load on a fresh server and answer",
    { skip: showcaseSkip },
    async () => {
        const world = await openWorld(FLAGS);

        try {
            installShowcases(world.folder);

            const apps: Record<string, string> = {
                "wickshade-studio.ts": "wickshade-studio#000000000001",
                "wickshade-studio-shell.ts": "wickshade-studio#000000000001",
                "data-lab.ts": "data-lab#000000000002",
            };

            for (const [file, key] of Object.entries(apps)) {
                await world.app.setExtensionEnabled(
                    owner(world.app),
                    file,
                    true,
                    "customization",
                    activation(world.app, file, key),
                );
                assert.equal(world.error(file), undefined, `${file} loads`);
            }

            const call = async <T>(path: string, body?: unknown) => {
                const reply = await world.call<T>(path, body === undefined ? {} : { body });

                assert.equal(reply.status, 200, `${path}: ${reply.text}`);

                return reply.body;
            };

            // Data Lab: the owner's first visit makes the place, the board knot and the store rows.
            const lab = await call<{ ready: boolean; board: string }>("x/data-lab/sync", {});

            assert.equal(lab.ready, true);

            const state = await call<{ boards: { id: string }[] }>("x/data-lab/state");

            assert.deepEqual(
                state.boards.map((board) => board.id),
                [lab.board],
            );

            // Wickshade Studio: its records, its starter scenes (knots), and a new scene.
            await call("x/wickshade-studio/sync", {});

            const scene = await call<{ id: string }>("x/wickshade-studio/scenes", {
                name: "Teal drop",
                kind: "still",
            });
            const scenes = JSON.stringify(await call("x/wickshade-studio/scenes"));

            assert.ok(scenes.includes(scene.id), "the new scene is listed");

            // The knot types of both apps are there, with their knots.
            const types = await call<{ items: { id: string }[] }>("knots/types");

            for (const type of [
                "data-lab.notebook",
                "data-lab.dataset",
                "wickshade-studio.scene",
            ]) {
                assert.ok(
                    types.items.some((each) => each.id === type),
                    `the knot type ${type}`,
                );
            }
        } finally {
            await world.close();
        }
    },
);
