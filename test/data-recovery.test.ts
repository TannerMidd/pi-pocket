// `web.data.job` and crash recovery (beta 5 design §2.1, contract 2, Track A1): a kill at each step of a journaled job
// (after the store transaction, after the Durable commit, after the checkpoint and before the settle, and after all of
// it). The next start finishes each intent with the module off, so no module code runs, and applies it once. The same
// key then answers with the first outcome, and its writes do not run again.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { cleanUp, root } from "./helpers.ts";
import { OWNED_STORES_SEAM, type OwnedStoresSeam, seamOf } from "./fixtures/depth-kit.ts";
import {
    dataWorld,
    LEDGER_FILE,
    LEDGER_MODULE,
    ledgerFiles,
    readTestManifests,
} from "./fixtures/data-kit.ts";

const restore = readTestManifests();

after(() => {
    restore();
    cleanUp();
});

const lines = (path: string) =>
    existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];

test("a kill at each step of a job: recovery finishes each intent once with no module code, and the key answers again", async () => {
    const data = join(root, "data-recovery");
    const marker = join(root, "ledger-loads");
    let world = await dataWorld(data);
    let open = true;

    try {
        await world.dropIn(ledgerFiles(marker), LEDGER_FILE);
        assert.equal(world.error(LEDGER_FILE), undefined);

        const made = await world.call<{ id: string }>("knots", {
            body: { type: "ledger.book", name: "Book" },
        });

        assert.equal(made.status, 201, made.text);

        const book = made.body.id;
        const seam = () => seamOf<OwnedStoresSeam>(world.app.depth.ownedStores, OWNED_STORES_SEAM)!;
        // A first job makes the store and the records history.
        const first = await world.call(`x/${LEDGER_MODULE}/job/k0`, { body: { book } });

        assert.deepEqual(first.body, { outcome: "applied", key: "k0" });

        for (const point of ["after-step-1", "after-step-2", "before-step-3", "none"] as const) {
            const key = `k-${point}`;
            const before = (await seam().state(LEDGER_MODULE)).ledger.lastDurableSeq;

            await world.close();
            open = false;

            const tmp = join(root, `child-${point}`);

            mkdirSync(tmp, { recursive: true });

            const child = spawn(
                process.execPath,
                [join(import.meta.dirname, "fixtures", "data-child.ts"), data, point, key, book],
                {
                    env: { ...process.env, TMPDIR: tmp },
                    stdio: ["ignore", "pipe", "inherit"],
                },
            );
            const exited = new Promise((done) => child.once("exit", done));

            await Promise.race([
                new Promise<void>((done) => {
                    let said = "";

                    child.stdout.on("data", (chunk) => {
                        said += chunk;

                        if (said.includes("paused")) {
                            done();
                        }
                    });

                    // With no pause point, the job finishes: wait until its writes ran and its step 3 had time.
                    if (point === "none") {
                        const look = setInterval(() => {
                            if (lines(`${marker}.runs`).includes(key)) {
                                clearInterval(look);
                                setTimeout(done, 3000);
                            }
                        }, 50);
                    }
                }),
                exited.then(() => assert.fail(`the child ended before ${point}`)),
            ]);
            child.kill("SIGKILL");
            await exited;

            // The owner turns the module off: recovery must not need its code.
            const config = join(data, "config.json");
            const saved = JSON.parse(readFileSync(config, "utf8"));

            saved.enabledExtensions = (saved.enabledExtensions ?? []).filter(
                (file: string) => file !== LEDGER_FILE,
            );
            saved.disabledExtensions = [...(saved.disabledExtensions ?? []), LEDGER_FILE];
            writeFileSync(config, JSON.stringify(saved, null, 2), { mode: 0o600 });

            const loads = lines(marker).length;

            world = await dataWorld(data);
            open = true;

            const state = await seam().state(LEDGER_MODULE);

            assert.equal(lines(marker).length, loads, `${point}: no module code ran in recovery`);
            assert.deepEqual(state.pendingIntents, [], point);
            assert.deepEqual(state.quarantinedIntents, [], point);
            assert.ok(state.appliedOps.includes(`job:${key}`), point);
            assert.ok(state.appliedOps.includes(`job:${key}.1`), point);
            // 2 intents (the records row and the summary), each applied once.
            assert.equal(state.ledger.lastDurableSeq, before + 2, `${point}: applied once`);

            await world.enable(LEDGER_FILE, true);

            const log = (await world.call<{ key: string }[]>(`x/${LEDGER_MODULE}/log`)).body;

            assert.equal(log.filter((row) => row.key === key).length, 1, `${point}: 1 records row`);
            assert.equal(
                (await world.call<{ row: unknown }>(`x/${LEDGER_MODULE}/rows/${key}`)).body.row !==
                    null,
                true,
                point,
            );

            // The same key answers with its first outcome; its writes do not run again.
            const runs = lines(`${marker}.runs`).length;
            const again = await world.call(`x/${LEDGER_MODULE}/job/${key}`, { body: { book } });

            assert.deepEqual(again.body, { outcome: "applied", key }, point);
            assert.equal(lines(`${marker}.runs`).length, runs, `${point}: not run again`);
            assert.equal(
                (await seam().state(LEDGER_MODULE)).ledger.lastDurableSeq,
                before + 2,
                `${point}: not applied again`,
            );
        }

        const summary = await world.call<{ summary: { rows: number } }>(`knots/${book}`);

        assert.equal(summary.body.summary.rows, 1);
    } finally {
        if (open) {
            await world.close();
        }
    }
});
