// The launcher (Mod+K) finds what the menu has: each sheet the menu opens, and each of its rows by name. The two lists
// are written apart, and the launcher fell behind (Webhooks and watches, Memory, Notifications, and others).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => readFileSync(new URL(`../web/${path}`, import.meta.url), "utf8");
const menu = read("sheets/menu.js");
const launcher = read("launcher.js");
const sheets = (source: string) =>
    new Set([...source.matchAll(/openSheet\(\{ type: "([a-z-]+)"/g)].map((match) => match[1]));

test("the launcher opens every sheet the menu opens", () => {
    const missing = [...sheets(menu)].filter((type) => !sheets(launcher).has(type));

    assert.deepEqual(missing, [], `the launcher has no action for: ${missing.join(", ")}`);
});

test("the launcher has every row of the menu, by name", async (t) => {
    // `item("Name"`, and `item(cond ? "One" : "Other"` on the lines after it.
    const names = [
        ...[...menu.matchAll(/item\(\s*"([^"]+)"/g)].map((match) => match[1]),
        ...[...menu.matchAll(/item\(\s*\n\s*[^"\n]*\?\s*"([^"]+)"\s*:\s*"([^"]+)"/g)].flatMap(
            (match) => [match[1], match[2]],
        ),
    ];
    const missing = names.filter((name) => !launcher.includes(`"${name}`));

    // Automations now adds its rows to both lists at setup. Slash-only actions do not count.
    const { default: setup } = await import(
        new URL("../src/server/extensions/pocket-automations/index.js", import.meta.url).href
    );
    const rows: string[] = [];
    const listed = new Set<string>();

    Object.assign(globalThis, { matchMedia: () => ({ matches: false }) });
    t.after(() => {
        Reflect.deleteProperty(globalThis, "matchMedia");
    });
    setup({
        use: () => ({ ui: {} }),
        contribute() {},
        menu: ({ label }: { label: string }) => rows.push(label),
        launcher({ label, listed: show }: { label: string; listed?: boolean }) {
            if (show !== false) {
                listed.add(label);
            }
        },
    });
    missing.push(...rows.filter((name) => !listed.has(name)));

    assert.ok(rows.includes("Webhooks and watches") && names.includes("Take turns"));
    assert.deepEqual(missing, [], `the launcher has no action named: ${missing.join(", ")}`);
});
