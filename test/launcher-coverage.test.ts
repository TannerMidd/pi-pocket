import assert from "node:assert/strict";
import { test } from "node:test";

test("Automation menu entries are also listed in the launcher", async (t) => {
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
    assert.ok(rows.includes("Webhooks and watches"));
    assert.deepEqual(
        rows.filter((name) => !listed.has(name)),
        [],
    );
});
