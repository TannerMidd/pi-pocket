import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
    MachineRegistry,
    MachineRegistryError,
    MAX_MACHINES,
} from "../src/server/extensions/remote-machines/registry.ts";

delete process.env.SSH_AUTH_SOCK;

const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-pocket-registry-")));

after(() => {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function hasStatus(status: number) {
    return (error: unknown): boolean =>
        error instanceof MachineRegistryError && error.status === status;
}

test("CRUD, platform normalization, setEnabled, user-config fields, and stored-field allowlist", async () => {
    const folder = join(tempRoot, "crud");
    let clock = 1_700_000_000_000;
    const registry = new MachineRegistry({ folder, now: () => ++clock });

    assert.deepEqual(await registry.list(), []);
    assert.equal(existsSync(folder), false, "reading an empty registry creates nothing");

    // Add managed machine with extra unknown fields that must never be stored.
    const added = await registry.add({
        id: "dev",
        name: "  Dev Box  ",
        host: "10.0.0.5",
        user: "tanner",
        port: 2222,
        identityFile: "/nonexistent/never-read/id_ed25519",
        extraEvil: "ProxyCommand touch /tmp/pwned",
    } as never);

    assert.equal(added.id, "dev");
    assert.equal(added.name, "Dev Box");
    assert.equal(added.mode, "managed");
    assert.equal(added.host, "10.0.0.5");
    assert.equal(added.user, "tanner");
    assert.equal(added.port, 2222);
    assert.equal(added.identityFile, "/nonexistent/never-read/id_ed25519");
    assert.equal(added.enabled, true);
    assert.equal(added.addedAt, 1_700_000_000_001);

    // Add user-config machine; managed-only fields must be refused in user-config mode.
    await assert.rejects(
        () =>
            registry.add({
                id: "bad-uc",
                name: "Bad UC",
                mode: "user-config",
                host: "myalias",
                user: "alice",
            }),
        hasStatus(400),
    );

    const uc = await registry.add({
        id: "laptop",
        name: "My Laptop",
        mode: "user-config",
        host: "work-laptop",
        extraField: "ignored",
    } as never);

    assert.deepEqual(Object.keys(uc).sort(), ["addedAt", "enabled", "host", "id", "mode", "name"]);

    // setPlatform normalizes "windows" -> "win32" and sets testedAt.
    const withPlatform = await registry.setPlatform("dev", {
        platform: "windows",
        arch: "x64",
        home: "C:\\Users\\tanner",
        shell: "powershell",
    });

    assert.deepEqual(withPlatform.platform, {
        platform: "win32",
        arch: "x64",
        home: "C:\\Users\\tanner",
        shell: "powershell",
    });
    assert.equal(typeof withPlatform.testedAt, "number");

    // setEnabled toggles enabled state.
    const disabled = await registry.setEnabled("dev", false);

    assert.equal(disabled.enabled, false);
    assert.equal((await registry.get("dev"))?.enabled, false);

    // Switching managed -> user-config drops managed-only fields and checks host as alias.
    const switched = await registry.update("dev", {
        mode: "user-config",
        host: "dev-alias",
        extraField: "ignored",
    } as never);

    assert.equal(switched.mode, "user-config");
    assert.equal(switched.host, "dev-alias");
    assert.equal("user" in switched, false);
    assert.equal("port" in switched, false);
    assert.equal("identityFile" in switched, false);
    assert.equal("proxyJump" in switched, false);

    // Verify exact allowed keys on disk.
    const disk = JSON.parse(readFileSync(join(folder, "machines.json"), "utf8")) as {
        version: number;
        machines: Record<string, unknown>[];
    };
    const allowedKeys = new Set([
        "id",
        "name",
        "mode",
        "host",
        "user",
        "port",
        "identityFile",
        "proxyJump",
        "enabled",
        "addedAt",
        "platform",
        "testedAt",
    ]);

    assert.equal(disk.version, 1);

    for (const entry of disk.machines) {
        for (const key of Object.keys(entry)) {
            assert.ok(allowedKeys.has(key), `unexpected stored key ${key}`);
        }

        if (entry.mode === "user-config") {
            assert.equal("user" in entry, false);
            assert.equal("port" in entry, false);
            assert.equal("identityFile" in entry, false);
            assert.equal("proxyJump" in entry, false);
        }
    }

    // Unknown id -> 404; duplicate id -> 409; remove works.
    await assert.rejects(
        () => registry.add({ id: "dev", name: "Dup", host: "1.2.3.4" }),
        hasStatus(409),
    );
    await assert.rejects(() => registry.update("missing", { name: "X" }), hasStatus(404));
    await assert.rejects(() => registry.remove("missing"), hasStatus(404));
    await assert.rejects(() => registry.setEnabled("missing", false), hasStatus(404));
    await assert.rejects(
        () => registry.setPlatform("missing", { platform: "linux", arch: "x64", home: "/home/a" }),
        hasStatus(404),
    );

    await registry.remove("dev");
    assert.equal(await registry.get("dev"), undefined);
});

test("proxyJump graph validation: managed target only, no self/cycle, and 409 on remove or mode change", async () => {
    const folder = join(tempRoot, "jump-graph");
    const registry = new MachineRegistry(folder);

    await registry.add({ id: "bastion", name: "Bastion", host: "10.0.0.1" });
    await registry.add({
        id: "uc-hop",
        name: "User Config",
        mode: "user-config",
        host: "my-hop",
    });

    // Self-jump, missing jump, and user-config jump are refused with 400.
    await assert.rejects(
        () => registry.add({ id: "self", name: "Self", host: "10.0.0.2", proxyJump: "self" }),
        hasStatus(400),
    );
    await assert.rejects(
        () => registry.add({ id: "orphan", name: "Orphan", host: "10.0.0.2", proxyJump: "ghost" }),
        hasStatus(400),
    );
    await assert.rejects(
        () => registry.add({ id: "via-uc", name: "Via UC", host: "10.0.0.2", proxyJump: "uc-hop" }),
        hasStatus(400),
    );

    // Valid chain: app -> mid -> bastion.
    await registry.add({ id: "mid", name: "Mid", host: "10.0.0.2", proxyJump: "bastion" });
    await registry.add({ id: "app", name: "App", host: "10.0.0.3", proxyJump: "mid" });

    // Creating a cycle (bastion -> app) is refused with 400.
    await assert.rejects(() => registry.update("bastion", { proxyJump: "app" }), hasStatus(400));

    // Removing or switching bastion/mid to user-config while another jumps through it -> 409.
    await assert.rejects(() => registry.remove("bastion"), hasStatus(409));
    await assert.rejects(() => registry.remove("mid"), hasStatus(409));
    await assert.rejects(
        () => registry.update("bastion", { mode: "user-config", host: "bastion-alias" }),
        hasStatus(409),
    );

    // Bracketed IPv6 host cannot switch directly to user-config without changing host to an alias.
    await registry.add({ id: "v6", name: "IPv6", host: "[2001:db8::1]" });
    await assert.rejects(() => registry.update("v6", { mode: "user-config" }), hasStatus(400));

    // Clearing proxyJump with null allows removing the former jump host.
    const detached = await registry.update("app", { proxyJump: null });

    assert.equal(detached.proxyJump, undefined);
    await registry.remove("mid");
    await registry.remove("bastion");
});

test("name validation and 50-machine cap", async () => {
    const folder = join(tempRoot, "cap");
    const registry = new MachineRegistry(folder);

    for (const badName of [
        "",
        "   ",
        "line1\nline2",
        "null\x00byte",
        "rtl\u202Eoverride",
        "a".repeat(61),
    ]) {
        await assert.rejects(
            () => registry.add({ id: "m0", name: badName, host: "10.0.0.1" }),
            hasStatus(400),
            `bad name ${JSON.stringify(badName)} must be rejected`,
        );
    }

    // Concurrent adds are serialized cleanly up to 50.
    await Promise.all(
        Array.from({ length: MAX_MACHINES }, (_, i) =>
            registry.add({ id: `m-${i}`, name: `Machine ${i}`, host: `10.0.0.${(i % 200) + 1}` }),
        ),
    );

    assert.equal((await registry.list()).length, MAX_MACHINES);

    await assert.rejects(
        () => registry.add({ id: "m-over", name: "Over limit", host: "10.0.0.250" }),
        hasStatus(409),
    );
});

test(
    "rule 21: folder is 0700 and machines.json is 0600, tightening pre-existing 0755 folder",
    { skip: process.platform === "win32" },
    async () => {
        const fresh = join(tempRoot, "modes-fresh");
        const reg1 = new MachineRegistry(fresh);

        await reg1.add({ id: "fresh", name: "Fresh", host: "10.0.0.1" });
        assert.equal(statSync(fresh).mode & 0o777, 0o700);
        assert.equal(statSync(join(fresh, "machines.json")).mode & 0o777, 0o600);

        const existing = join(tempRoot, "modes-existing");

        mkdirSync(existing, { recursive: true, mode: 0o755 });
        chmodSync(existing, 0o755);
        assert.equal(statSync(existing).mode & 0o777, 0o755);

        const reg2 = new MachineRegistry(existing);

        await reg2.add({ id: "tight", name: "Tight", host: "10.0.0.2" });
        assert.equal(statSync(existing).mode & 0o777, 0o700);
        assert.equal(statSync(join(existing, "machines.json")).mode & 0o777, 0o600);
    },
);

test("damaged machines.json is reported in problems and kept once as .damaged; bad stored entries are filtered on read", async () => {
    const folder = join(tempRoot, "damaged");

    mkdirSync(folder, { recursive: true });
    const rawDamaged = "{not valid json\n";

    writeFileSync(join(folder, "machines.json"), rawDamaged);

    const registry = new MachineRegistry(folder);

    assert.deepEqual(await registry.list(), []);
    assert.ok(registry.problems().length > 0);

    await registry.add({ id: "recovered", name: "Recovered", host: "10.0.0.1" });
    assert.equal(existsSync(join(folder, "machines.json.damaged")), true);
    assert.equal(readFileSync(join(folder, "machines.json.damaged"), "utf8"), rawDamaged);
    assert.deepEqual(registry.problems(), []);

    // Corrupt again: the first .damaged backup is kept once and not overwritten.
    writeFileSync(join(folder, "machines.json"), "second damage");
    assert.deepEqual(await registry.list(), []);
    await registry.add({ id: "again", name: "Again", host: "10.0.0.2" });
    assert.equal(readFileSync(join(folder, "machines.json.damaged"), "utf8"), rawDamaged);

    // Structurally valid file with invalid entries: valid ones survive, invalid ones omitted and reported.
    writeFileSync(
        join(folder, "machines.json"),
        JSON.stringify({
            version: 1,
            machines: [
                {
                    id: "good",
                    name: "Good",
                    mode: "managed",
                    host: "10.0.0.1",
                    enabled: true,
                    addedAt: 1,
                },
                {
                    id: "bad-host",
                    name: "Bad Host",
                    mode: "managed",
                    host: "$(id)",
                    enabled: true,
                    addedAt: 2,
                },
                {
                    id: "dangling-jump",
                    name: "Dangling",
                    mode: "managed",
                    host: "10.0.0.3",
                    proxyJump: "bad-host",
                    enabled: true,
                    addedAt: 3,
                },
                {
                    id: "bad-uc",
                    name: "Bad UC",
                    mode: "user-config",
                    host: "alias1",
                    user: "sneaky",
                    enabled: true,
                    addedAt: 4,
                },
                {
                    id: "cyc-a",
                    name: "Cycle A",
                    mode: "managed",
                    host: "10.0.0.5",
                    proxyJump: "cyc-b",
                    enabled: true,
                    addedAt: 5,
                },
                {
                    id: "cyc-b",
                    name: "Cycle B",
                    mode: "managed",
                    host: "10.0.0.6",
                    proxyJump: "cyc-a",
                    enabled: true,
                    addedAt: 6,
                },
            ],
        }),
    );

    const surviving = await registry.list();

    assert.deepEqual(
        surviving.map((m) => m.id),
        ["good"],
    );
    assert.ok(
        registry.problems().length >= 5,
        `expected problems for all bad entries: ${registry.problems().join("; ")}`,
    );
});

test("rule 7: data folder with a space refuses proxyJump and user-config on add and update, allows direct managed", async () => {
    const folder = join(tempRoot, "has space", "x.pocket-remote");
    const registry = new MachineRegistry(folder);

    const direct = await registry.add({ id: "direct", name: "Direct", host: "10.0.0.1" });

    assert.equal(direct.id, "direct");

    await assert.rejects(
        () =>
            registry.add({
                id: "via-jump",
                name: "Via Jump",
                host: "10.0.0.2",
                proxyJump: "direct",
            }),
        (error: unknown) =>
            error instanceof MachineRegistryError &&
            error.status === 400 &&
            /ProxyJump/i.test(error.message) &&
            /data folder/i.test(error.message),
    );

    await assert.rejects(
        () =>
            registry.add({
                id: "my-cfg",
                name: "My Config",
                mode: "user-config",
                host: "mybox",
            }),
        (error: unknown) =>
            error instanceof MachineRegistryError &&
            error.status === 400 &&
            /My SSH config/i.test(error.message) &&
            /data folder/i.test(error.message),
    );

    await assert.rejects(
        () => registry.update("direct", { mode: "user-config", host: "direct-alias" }),
        hasStatus(400),
    );
});

test("rule 10: injection payloads are rejected for every field through both add and update", async () => {
    const folder = join(tempRoot, "rule10");
    const registry = new MachineRegistry(folder);

    await registry.add({ id: "base", name: "Base", host: "10.0.0.1", user: "alice", port: 22 });
    await registry.add({
        id: "ucbase",
        name: "UC Base",
        mode: "user-config",
        host: "goodalias",
    });

    const payloads = ["$(id)", "`id`", "a;b", "a\nb", "-bad"];

    for (const payload of payloads) {
        // Managed fields through add.
        await assert.rejects(
            () => registry.add({ id: payload, name: "X", host: "10.0.0.2" }),
            hasStatus(400),
            `add id ${JSON.stringify(payload)}`,
        );
        await assert.rejects(
            () => registry.add({ id: "h1", name: "X", host: payload }),
            hasStatus(400),
            `add host ${JSON.stringify(payload)}`,
        );
        await assert.rejects(
            () => registry.add({ id: "u1", name: "X", host: "10.0.0.2", user: payload }),
            hasStatus(400),
            `add user ${JSON.stringify(payload)}`,
        );
        await assert.rejects(
            () =>
                registry.add({
                    id: "k1",
                    name: "X",
                    host: "10.0.0.2",
                    identityFile: payload.startsWith("/") ? payload : `${payload}`,
                }),
            hasStatus(400),
            `add identityFile ${JSON.stringify(payload)}`,
        );
        await assert.rejects(
            () => registry.add({ id: "j1", name: "X", host: "10.0.0.2", proxyJump: payload }),
            hasStatus(400),
            `add proxyJump ${JSON.stringify(payload)}`,
        );
        await assert.rejects(
            () =>
                registry.add({
                    id: "a1",
                    name: "X",
                    mode: "user-config",
                    host: payload,
                }),
            hasStatus(400),
            `add user-config alias ${JSON.stringify(payload)}`,
        );

        // Managed & user-config fields through update.
        await assert.rejects(
            () => registry.update("base", { host: payload }),
            hasStatus(400),
            `update host ${JSON.stringify(payload)}`,
        );
        await assert.rejects(
            () => registry.update("base", { user: payload }),
            hasStatus(400),
            `update user ${JSON.stringify(payload)}`,
        );
        await assert.rejects(
            () => registry.update("base", { identityFile: payload }),
            hasStatus(400),
            `update identityFile ${JSON.stringify(payload)}`,
        );
        await assert.rejects(
            () => registry.update("base", { proxyJump: payload }),
            hasStatus(400),
            `update proxyJump ${JSON.stringify(payload)}`,
        );
        await assert.rejects(
            () => registry.update("ucbase", { host: payload }),
            hasStatus(400),
            `update user-config alias ${JSON.stringify(payload)}`,
        );
    }

    // Identity file with quotes, `%`, `${`, trailing `\`, or control chars.
    for (const badKey of [
        '/tmp/key"bad',
        "/tmp/key%h",
        "/tmp/key${HOME}",
        "/tmp/key\\",
        "/tmp/key\nnext",
    ]) {
        await assert.rejects(
            () => registry.add({ id: "k2", name: "K", host: "10.0.0.2", identityFile: badKey }),
            hasStatus(400),
        );
        await assert.rejects(
            () => registry.update("base", { identityFile: badKey }),
            hasStatus(400),
        );
    }

    // Invalid ports through add and update.
    for (const badPort of [0, 65536, -1, 22.5, "22" as unknown as number]) {
        await assert.rejects(
            () => registry.add({ id: "p1", name: "P", host: "10.0.0.2", port: badPort }),
            hasStatus(400),
        );
        await assert.rejects(() => registry.update("base", { port: badPort }), hasStatus(400));
    }
});
