// Peers P0 (`extensions/remote-machines.ts`, `remote-machines/pockets.ts`, `remote-machines/index.js`):
// off by default, owner-only routes, address/name validation, modes, damaged file handling,
// no outbound requests, secret-guard blocking, and browser module contract + safe text rendering.
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import htm from "htm";
import { h, type VNode } from "preact";
import {
    isUnencrypted,
    parsePocketAddress,
    PocketList,
    pocketName,
} from "../src/server/extensions/remote-machines/pockets.ts";
import { createHandler } from "../src/server/http.ts";

const dataDir = join(root, "data");
let app: App;
let server: Server;
let base = "";
const people: Record<string, { token: string; id: string }> = {};

async function call(who: string, path: string, options: { method?: string; body?: unknown } = {}) {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const response = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${people[who]!.token}`,
            "x-pocket": "1",
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    let data: unknown = text;

    try {
        data = JSON.parse(text);
    } catch {
        // Non-JSON response body.
    }

    return { status: response.status, data };
}

before(async () => {
    app = await openApp(scriptedModel(), dataDir);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const first = await newSession(app);

    for (const [name, role, sessions] of [
        ["Gale", "guest", undefined],
        ["Vic", "viewer", undefined],
        ["Sid", "guest", [String(first)]],
    ] as const) {
        const added = app.config.addUser(name, role, sessions ? [...sessions] : undefined);

        people[name] = { token: added.token, id: added.user.id };
    }

    people.owner = { token: app.config.ownerToken, id: owner(app).id };
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("module is off by default in a new profile: routes answer 404 and x.pocket-remote does not exist", async () => {
    assert.equal(existsSync(join(dataDir, "x.pocket-remote")), false);
    assert.equal((await call("owner", "/api/x/remote-machines/pockets")).status, 404);
    assert.equal(
        (
            await call("owner", "/api/x/remote-machines/pockets", {
                method: "POST",
                body: { url: "https://box.example" },
            })
        ).status,
        404,
    );
    assert.equal(
        (
            await call("owner", "/api/x/remote-machines/pockets/0123456789ab", {
                method: "DELETE",
            })
        ).status,
        404,
    );
    assert.equal(existsSync(join(dataDir, "x.pocket-remote")), false);
});

test("when enabled, owner adds, lists, and removes; guests, viewers, and one-session invites get no route", async () => {
    await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);

    const initial = await call("owner", "/api/x/remote-machines/pockets");

    assert.equal(initial.status, 200);
    assert.deepEqual(initial.data, { pockets: [] });

    const created = await call("owner", "/api/x/remote-machines/pockets", {
        method: "POST",
        body: { name: "Home Box", url: "https://box.example" },
    });

    assert.equal(created.status, 200);
    const entry = created.data as {
        id: string;
        name: string;
        url: string;
        unencrypted: boolean;
    };

    assert.match(entry.id, /^[a-f0-9]{12}$/);
    assert.equal(entry.name, "Home Box");
    assert.equal(entry.url, "https://box.example/");
    assert.equal(entry.unencrypted, false);

    // Guest (steer), viewer, and one-session guest cannot GET, POST, or DELETE.
    for (const who of ["Gale", "Vic", "Sid"]) {
        const getRes = await call(who, "/api/x/remote-machines/pockets");
        const postRes = await call(who, "/api/x/remote-machines/pockets", {
            method: "POST",
            body: { name: "Sneaky", url: "https://sneaky.example" },
        });
        const delRes = await call(who, `/api/x/remote-machines/pockets/${entry.id}`, {
            method: "DELETE",
        });

        assert.ok(getRes.status === 403 || getRes.status === 404, `${who} GET: ${getRes.status}`);
        assert.ok(
            postRes.status === 403 || postRes.status === 404,
            `${who} POST: ${postRes.status}`,
        );
        assert.ok(
            delRes.status === 403 || delRes.status === 404,
            `${who} DELETE: ${delRes.status}`,
        );
    }

    const stillThere = await call("owner", "/api/x/remote-machines/pockets");

    assert.equal(stillThere.status, 200);
    assert.deepEqual(stillThere.data, { pockets: [entry] });

    const removed = await call("owner", `/api/x/remote-machines/pockets/${entry.id}`, {
        method: "DELETE",
    });

    assert.equal(removed.status, 200);
    assert.deepEqual((await call("owner", "/api/x/remote-machines/pockets")).data, { pockets: [] });
});

test("address validation rejects unsafe/invalid inputs and normalizes accepted addresses as href", async () => {
    const refused: unknown[] = [
        "javascript:alert(1)",
        "ftp://box",
        "file:///etc/passwd",
        "https://user:pw@box.example/",
        "https://box.example/?token=1",
        "https://box.example/#x",
        "",
        123,
        `https://box.example/${"a".repeat(3000)}`,
        "http://",
        "//box.example",
    ];

    for (const bad of refused) {
        assert.throws(
            () => parsePocketAddress(bad),
            `parsePocketAddress should reject ${String(bad)}`,
        );

        const res = await call("owner", "/api/x/remote-machines/pockets", {
            method: "POST",
            body: { url: bad },
        });

        assert.equal(res.status, 400, `POST should reject ${String(bad)} with 400`);
    }

    // Distinct error messages for credentials, query, and fragment.
    assert.throws(
        () => parsePocketAddress("https://user:pw@box.example/"),
        /user name or password/i,
    );
    assert.throws(() => parsePocketAddress("https://box.example/?token=1"), /query/i);
    assert.throws(() => parsePocketAddress("https://box.example/#x"), /fragment/i);

    const accepted: [string, string][] = [
        ["https://box.example", "https://box.example/"],
        ["http://127.0.0.1:8899", "http://127.0.0.1:8899/"],
        ["http://[::1]:3000", "http://[::1]:3000/"],
        ["https://box.tail1234.ts.net/pocket/", "https://box.tail1234.ts.net/pocket/"],
    ];
    const addedIds: string[] = [];

    for (const [input, expectedHref] of accepted) {
        assert.equal(parsePocketAddress(input), expectedHref);

        const res = await call("owner", "/api/x/remote-machines/pockets", {
            method: "POST",
            body: { url: input },
        });

        assert.equal(res.status, 200, `POST should accept ${input}`);
        const entry = res.data as { id: string; url: string };

        assert.equal(entry.url, expectedHref);
        addedIds.push(entry.id);
    }

    for (const id of addedIds) {
        assert.equal(
            (await call("owner", `/api/x/remote-machines/pockets/${id}`, { method: "DELETE" }))
                .status,
            200,
        );
    }
});

test("isUnencrypted flags non-loopback http only", async () => {
    assert.equal(isUnencrypted("http://192.168.1.5:3000/"), true);
    assert.equal(isUnencrypted("http://localhost:3000/"), false);
    assert.equal(isUnencrypted("http://127.0.0.1:1/"), false);
    assert.equal(isUnencrypted("http://127.42.0.1:8080/"), false);
    assert.equal(isUnencrypted("http://[::1]:1/"), false);
    assert.equal(isUnencrypted("https://192.168.1.5:3000/"), false);
    assert.equal(isUnencrypted("https://box.example/"), false);

    const plain = await call("owner", "/api/x/remote-machines/pockets", {
        method: "POST",
        body: { url: "http://192.168.1.5:3000" },
    });

    assert.equal(plain.status, 200);
    const plainEntry = plain.data as { id: string; unencrypted: boolean };

    assert.equal(plainEntry.unencrypted, true);

    const local = await call("owner", "/api/x/remote-machines/pockets", {
        method: "POST",
        body: { url: "http://localhost:3000" },
    });

    assert.equal(local.status, 200);
    const localEntry = local.data as { id: string; unencrypted: boolean };

    assert.equal(localEntry.unencrypted, false);

    await call("owner", `/api/x/remote-machines/pockets/${plainEntry.id}`, { method: "DELETE" });
    await call("owner", `/api/x/remote-machines/pockets/${localEntry.id}`, { method: "DELETE" });
});

test("name validation refuses newlines, control chars, bidi overrides, and >60 chars; empty becomes host", async () => {
    const addr = "https://workstation.example:8443/";

    assert.equal(pocketName("", addr), "workstation.example:8443");
    assert.equal(pocketName("   ", addr), "workstation.example:8443");
    assert.equal(pocketName(undefined, addr), "workstation.example:8443");
    assert.equal(pocketName("a".repeat(60), addr), "a".repeat(60));

    for (const badName of [
        "line1\nline2",
        "trailing\n",
        "null\x00byte",
        "tab\there",
        "rtl\u202Eoverride",
        "a".repeat(61),
    ]) {
        assert.throws(
            () => pocketName(badName, addr),
            `pocketName should reject ${JSON.stringify(badName)}`,
        );

        const res = await call("owner", "/api/x/remote-machines/pockets", {
            method: "POST",
            body: { name: badName, url: "https://named.example" },
        });

        assert.equal(res.status, 400, `POST should reject name ${JSON.stringify(badName)}`);
    }

    const emptyNameRes = await call("owner", "/api/x/remote-machines/pockets", {
        method: "POST",
        body: { name: "", url: "https://workstation.example:8443" },
    });

    assert.equal(emptyNameRes.status, 200);
    const entry = emptyNameRes.data as { id: string; name: string };

    assert.equal(entry.name, "workstation.example:8443");
    await call("owner", `/api/x/remote-machines/pockets/${entry.id}`, { method: "DELETE" });
});

test("duplicates and 51st entry return 409; malformed DELETE id is 400 and unknown id is 404", async () => {
    const ids: string[] = [];

    const first = await call("owner", "/api/x/remote-machines/pockets", {
        method: "POST",
        body: { name: "Box 0", url: "https://box0.example" },
    });

    assert.equal(first.status, 200);
    ids.push((first.data as { id: string }).id);

    // Same stored href (`https://box0.example/`) is rejected with 409.
    const dup = await call("owner", "/api/x/remote-machines/pockets", {
        method: "POST",
        body: { name: "Box 0 again", url: "https://box0.example/" },
    });

    assert.equal(dup.status, 409);

    for (let i = 1; i < 50; i++) {
        const res = await call("owner", "/api/x/remote-machines/pockets", {
            method: "POST",
            body: { name: `Box ${i}`, url: `https://box${i}.example` },
        });

        assert.equal(res.status, 200, `adding entry ${i}`);
        ids.push((res.data as { id: string }).id);
    }

    const overLimit = await call("owner", "/api/x/remote-machines/pockets", {
        method: "POST",
        body: { name: "Box 50", url: "https://box50.example" },
    });

    assert.equal(overLimit.status, 409);

    for (const badId of ["short", "ABCDEF012345", "zzzzzzzzzzzz", "0123456789abc"]) {
        const res = await call("owner", `/api/x/remote-machines/pockets/${badId}`, {
            method: "DELETE",
        });

        assert.equal(res.status, 400, `malformed id ${badId}`);
    }

    const missing = await call("owner", "/api/x/remote-machines/pockets/ffffffffffff", {
        method: "DELETE",
    });

    assert.equal(missing.status, 404);

    for (const id of ids) {
        assert.equal(
            (await call("owner", `/api/x/remote-machines/pockets/${id}`, { method: "DELETE" }))
                .status,
            200,
        );
    }
});

test(
    "folder is 0700 and pockets.json is 0600 after save, including when folder pre-existed with 0755",
    { skip: process.platform === "win32" },
    async () => {
        const freshDir = join(root, "modes-fresh");
        const list1 = new PocketList(freshDir);

        await list1.add({ name: "Fresh", url: "https://fresh.example" });
        assert.equal(statSync(freshDir).mode & 0o777, 0o700);
        assert.equal(statSync(join(freshDir, "pockets.json")).mode & 0o777, 0o600);

        const existingDir = join(root, "modes-existing");

        mkdirSync(existingDir, { recursive: true, mode: 0o755 });
        chmodSync(existingDir, 0o755);
        assert.equal(statSync(existingDir).mode & 0o777, 0o755);

        const list2 = new PocketList(existingDir);

        await list2.add({ name: "Tightened", url: "https://tightened.example" });
        assert.equal(statSync(existingDir).mode & 0o777, 0o700);
        assert.equal(statSync(join(existingDir, "pockets.json")).mode & 0o777, 0o600);
    },
);

test("changes from two lists of one file take turns: none is lost when the module loads again", async () => {
    const folder = join(root, "overlap", "x.pocket-remote");
    // A module that loads again makes a second list while a request of the first can still write.
    const before = new PocketList(folder);
    const after = new PocketList(folder);
    const added = await Promise.all(
        Array.from({ length: 24 }, (_, index) =>
            (index % 2 === 0 ? before : after).add({ url: `https://box-${index}.example` }),
        ),
    );

    assert.equal((await after.list()).length, 24);

    // Removes and adds that overlap, through both lists.
    await Promise.all([
        ...added
            .slice(0, 12)
            .map((entry, index) => (index % 2 === 0 ? after : before).remove(entry.id)),
        ...Array.from({ length: 6 }, (_, index) =>
            (index % 2 === 0 ? before : after).add({ url: `https://late-${index}.example` }),
        ),
    ]);

    const urls = (await before.list()).map((entry) => entry.url).sort();

    assert.deepEqual(
        urls,
        [
            ...added.slice(12).map((entry) => entry.url),
            ...Array.from({ length: 6 }, (_, index) => `https://late-${index}.example/`),
        ].sort(),
    );
    assert.deepEqual((await after.list()).map((entry) => entry.url).sort(), urls);
});

test("damaged pockets.json yields an empty list and is kept once as pockets.json.damaged on next save", async () => {
    const folder = join(root, "damaged-list");

    mkdirSync(folder, { recursive: true });
    const rawDamaged = "{not valid json\n";

    writeFileSync(join(folder, "pockets.json"), rawDamaged);

    const list = new PocketList(folder);

    assert.deepEqual(await list.list(), []);

    const added = await list.add({ name: "Recovered", url: "https://recovered.example" });

    assert.equal(added.url, "https://recovered.example/");
    assert.equal(existsSync(join(folder, "pockets.json.damaged")), true);
    assert.equal(readFileSync(join(folder, "pockets.json.damaged"), "utf8"), rawDamaged);
    assert.equal((await list.list()).length, 1);

    // Entries failing validation inside a structurally valid file are filtered out on read.
    writeFileSync(
        join(folder, "pockets.json"),
        JSON.stringify({
            version: 1,
            pockets: [
                {
                    id: "aaaaaaaaaaaa",
                    name: "Good",
                    url: "https://good.example/",
                    addedAt: 1,
                },
                {
                    id: "bbbbbbbbbbbb",
                    name: "Bad scheme",
                    url: "javascript:alert(1)",
                    addedAt: 2,
                },
                {
                    id: "cccccccccccc",
                    name: "Bad\u202Ebidi",
                    url: "https://bidi.example/",
                    addedAt: 3,
                },
            ],
        }),
    );

    const filtered = await list.list();

    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]!.id, "aaaaaaaaaaaa");
});

test("server never contacts a listed address on add, list, or remove", async () => {
    let hits = 0;
    const target = createServer((_req, res) => {
        hits += 1;
        res.writeHead(200);
        res.end("ok");
    });

    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));

    try {
        const port = (target.address() as { port: number }).port;
        const url = `http://127.0.0.1:${port}`;
        const created = await call("owner", "/api/x/remote-machines/pockets", {
            method: "POST",
            body: { name: "Local Peer", url },
        });

        assert.equal(created.status, 200);
        const id = (created.data as { id: string }).id;

        assert.equal((await call("owner", "/api/x/remote-machines/pockets")).status, 200);
        assert.equal(
            (await call("owner", `/api/x/remote-machines/pockets/${id}`, { method: "DELETE" }))
                .status,
            200,
        );
        assert.equal(hits, 0);
    } finally {
        target.closeAllConnections();
        target.close();
    }
});

test("Pi's tools are blocked from reading x.pocket-remote/pockets.json by core's secret guard", () => {
    const file = join(dataDir, "x.pocket-remote", "pockets.json");
    const readBlocked = app.secrets.blocked("read", { path: file }, work);
    const bashBlocked = app.secrets.blocked("bash", { command: `cat ${file}` }, work);

    assert.ok(readBlocked !== undefined, "read tool should be blocked on x.pocket-remote");
    assert.match(readBlocked, /x\.pocket-remote/);
    assert.ok(bashBlocked !== undefined, "bash tool should be blocked on x.pocket-remote");
    assert.match(bashBlocked, /x\.pocket-remote/);
});

test("browser module conforms to extension UI contract and renders names/urls safely as text", async () => {
    const moduleUrl = new URL("../src/server/extensions/remote-machines/index.js", import.meta.url)
        .href;
    const mod = (await import(moduleUrl)) as {
        pocketApi: number;
        default: (pocket: Record<string, unknown>) => void;
    };

    assert.equal(mod.pocketApi, 2);

    const html = (
        htm as unknown as {
            bind: (
                fn: typeof h,
            ) => (strings: TemplateStringsArray, ...values: unknown[]) => VNode | VNode[];
        }
    ).bind(h);
    const sheets: Record<string, unknown>[] = [];
    const menus: Record<string, unknown>[] = [];
    const launchers: Record<string, unknown>[] = [];
    const styles: string[] = [];
    const disposes: (() => void)[] = [];
    const eventHandlers = new Map<string, () => void>();
    const unmounts: (() => void)[] = [];
    let apiCalls = 0;

    const xssName = "<img src=x onerror=alert(1)>";
    const samplePockets = [
        {
            id: "111111111111",
            name: xssName,
            url: "https://remote.example/",
            unencrypted: false,
        },
        {
            id: "222222222222",
            name: "LAN Box",
            url: "http://192.168.1.5:3000/",
            unencrypted: true,
        },
        {
            id: "333333333333",
            name: "Bad Href",
            url: "javascript:alert(1)",
            unencrypted: false,
        },
        {
            id: "444444444444",
            name: "Self",
            url: "https://this-origin.example/",
            unencrypted: false,
        },
    ];

    const mockPocket = {
        html,
        // Each draw mounts: the effect runs at once, and its cleanup is kept for the close.
        useEffect: (effect: () => unknown) => {
            const cleanup = effect();

            if (typeof cleanup === "function") {
                unmounts.push(cleanup as () => void);
            }
        },
        useState: (init: unknown) => [
            typeof init === "function" ? (init as () => unknown)() : init,
            () => {},
        ],
        Loader: ({ label }: { label?: string }) => html`<span>${label}</span>`,
        style: (path: string) => {
            assert.equal(typeof path, "string");
            styles.push(path);
        },
        api: async (path: string) => {
            apiCalls += 1;

            if (path === "pockets") {
                return { pockets: samplePockets };
            }

            return {};
        },
        notify: () => {},
        on: (event: string, listener: () => void) => {
            eventHandlers.set(event, listener);

            return () => {
                eventHandlers.delete(event);
            };
        },
        onDispose: (fn: () => void) => {
            disposes.push(fn);
        },
        menu: (spec: Record<string, unknown>) => {
            assert.equal(typeof spec.id, "string");
            assert.equal(typeof spec.label, "string");
            assert.ok(String(spec.label).trim() !== "");
            menus.push(spec);
        },
        launcher: (spec: Record<string, unknown>) => {
            assert.equal(typeof spec.id, "string");
            assert.equal(typeof spec.label, "string");
            launchers.push(spec);
        },
        sheet: (spec: Record<string, unknown>) => {
            assert.equal(typeof spec.id, "string");
            assert.equal(typeof spec.title, "string");
            assert.equal(typeof spec.component, "function");
            sheets.push(spec);
        },
    };

    const previousLocation = (globalThis as { location?: unknown }).location;

    (globalThis as { location?: unknown }).location = { origin: "https://this-origin.example" };

    try {
        mod.default(mockPocket);
        await new Promise((resolve) => setTimeout(resolve, 10));

        assert.deepEqual(styles, ["style.css"]);
        assert.equal(sheets.length, 1);
        assert.equal(sheets[0]!.id, "machines");
        assert.equal(sheets[0]!.title, "Machines");
        assert.equal(menus.length, 1);
        assert.equal(menus[0]!.id, "machines");
        assert.equal(menus[0]!.sheet, "machines");
        assert.equal(launchers.length, 1);
        assert.equal(launchers[0]!.sheet, "machines");

        // Nothing is asked of the server until the sheet opens, also when the list changes meanwhile.
        assert.equal(apiCalls, 0, "the list loads only while the sheet shows");
        eventHandlers.get("changed")?.();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(apiCalls, 0, "a change with the sheet closed loads nothing");

        // Opening the sheet loads the list; a `changed` event while it shows loads it again.
        const SheetComponent = sheets[0]!.component as () => VNode;

        SheetComponent();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(apiCalls, 1, "opening the sheet loads the list");

        eventHandlers.get("changed")?.();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(apiCalls, 2, "changed event should trigger reload while the sheet shows");

        // Render the sheet component again and inspect its VNode tree.
        const tree = SheetComponent();

        const texts: string[] = [];
        const links: { href: unknown; target: unknown; rel: unknown }[] = [];
        let foundImgTag = false;
        let foundDangerousHtml = false;

        function walk(node: unknown): void {
            if (node === null || node === undefined || typeof node === "boolean") {
                return;
            }

            if (typeof node === "string" || typeof node === "number") {
                texts.push(String(node));

                return;
            }

            if (Array.isArray(node)) {
                for (const child of node) {
                    walk(child);
                }

                return;
            }

            if (typeof node === "object" && "type" in node && "props" in node) {
                const vnode = node as { type: unknown; props: Record<string, unknown> };

                if (vnode.type === "img") {
                    foundImgTag = true;
                }

                if ("dangerouslySetInnerHTML" in vnode.props) {
                    foundDangerousHtml = true;
                }

                if (vnode.type === "a") {
                    links.push({
                        href: vnode.props.href,
                        target: vnode.props.target,
                        rel: vnode.props.rel,
                    });
                }

                walk(vnode.props.children);
            }
        }

        walk(tree);

        assert.equal(foundImgTag, false, "XSS name must not create an <img> element");
        assert.equal(foundDangerousHtml, false, "sheet must not use dangerouslySetInnerHTML");
        assert.ok(texts.includes(xssName), "XSS string must be rendered verbatim as text");
        assert.ok(
            texts.some((text) => text.includes("Not encrypted (http)")),
            "unencrypted http entry should display warning text",
        );
        assert.ok(
            texts.some((text) => text.includes("this Pi Pocket")),
            "matching origin entry should display 'this Pi Pocket'",
        );

        // Only safe non-self http(s) entries get an Open link: remote.example and 192.168.1.5:3000.
        // Neither javascript:alert(1) nor this-origin.example gets a link.
        assert.deepEqual(
            links.map((link) => link.href),
            ["https://remote.example/", "http://192.168.1.5:3000/"],
        );

        for (const link of links) {
            assert.equal(link.target, "_blank");
            assert.equal(link.rel, "noopener noreferrer");
        }

        // Closed again: a change loads nothing, and the next opening loads the list anew.
        for (const unmount of unmounts.splice(0)) {
            unmount();
        }

        const beforeClosed = apiCalls;

        eventHandlers.get("changed")?.();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(apiCalls, beforeClosed, "a change after the sheet closed loads nothing");
        SheetComponent();
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(apiCalls, beforeClosed + 1, "the next opening loads the list again");

        for (const fn of disposes) {
            fn();
        }
    } finally {
        if (previousLocation === undefined) {
            delete (globalThis as { location?: unknown }).location;
        } else {
            (globalThis as { location?: unknown }).location = previousLocation;
        }
    }
});
