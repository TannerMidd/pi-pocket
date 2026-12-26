// Lancet Guard when the installed guard cannot load: it blocks only while its settings turn it on.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "pp-lancet-"));
const guard = join(root, "guard");

mkdirSync(join(guard, "src"), { recursive: true });
writeFileSync(join(guard, "src", "gate.ts"), 'throw new Error("broken guard");\n');
// This file runs in its own process: point the guard and its settings file at the temp folder.
process.env.PI_POCKET_LANCET_DIR = guard;
process.env.HOME = join(root, "home");
// Windows finds the home folder through USERPROFILE.
process.env.USERPROFILE = join(root, "home");
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
delete process.env.PI_POCKET_GUARD;
mkdirSync(join(root, "home", ".pi"), { recursive: true });

const { LancetGuard } = await import("../src/server/lancet.ts");

after(() => rmSync(root, { recursive: true, force: true }));

test("a guard that cannot load stays out of the way while off, and blocks while on", async () => {
    const lancet = new LancetGuard();
    const settings = join(root, "home", ".pi", "lancet-guard.json");

    // No settings file: off, as the guard's own default.
    assert.equal(await lancet.judge("bash", { command: "ls" }, root), undefined);
    assert.equal(lancet.switchedOff, false, "nobody chose off");

    // On, with a byte order mark as some editors write: every guarded call is blocked.
    writeFileSync(settings, '\uFEFF{"enabled": true}');
    const judged = await lancet.judge("bash", { command: "ls" }, root);

    assert.equal(judged?.decision.action, "block");
    // Unable to load is not off, and neither is a damaged file.
    assert.equal(lancet.switchedOff, false);

    for (const damaged of ["{", "[]", "{}", "null", "0", '{"enabled": "true"}']) {
        writeFileSync(settings, damaged);
        assert.equal(lancet.switchedOff, false, damaged);
    }

    writeFileSync(settings, '{"enabled": false}');
    assert.equal(lancet.switchedOff, true);
    writeFileSync(settings, '{"enabled": true}');

    // A command started in the background is judged as bash's is; reading or stopping one runs nothing.
    const started = await lancet.judge("background", { action: "start", command: "ls" }, root);

    assert.equal(started?.decision.action, "block");

    for (const action of ["output", "list", "stop"]) {
        assert.equal(
            await lancet.judge("background", { action, id: "x" }, root),
            undefined,
            action,
        );
    }
});

test("live pocket.sqlite shell commands always require approval regardless of guard settings", async () => {
    const lancet = new LancetGuard();

    for (const command of [
        "cp ~/.pi-pocket/pocket.sqlite /tmp/bak.sqlite",
        "sqlite3 /data/pocket.sqlite '.backup /tmp/b.db'",
        "ls pocket.sqlite-wal",
    ]) {
        const judged = await lancet.judge("bash", { command }, root);

        assert.equal(judged?.decision.action, "ask", command);
        assert.equal(judged?.decision.source, "live-database", command);
    }

    const bg = await lancet.judge(
        "background",
        { action: "start", command: "cp pocket.sqlite /tmp/x" },
        root,
    );

    assert.equal(bg?.decision.action, "ask");
    assert.equal(bg?.decision.source, "live-database");
});
