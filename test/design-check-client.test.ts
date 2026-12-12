import assert from "node:assert/strict";
import { test } from "node:test";

// Browser modules with no types: a path in a variable keeps tsc from reading them.
const design = "../src/server/extensions/design/";
const { checkOptions } = await import(`${design}check.js`);
const { checkKey, createSystemData } = await import(`${design}system-data.js`);

function harness() {
    let state: Record<string, any> = { conversation: "c1", checks: {}, notes: {} };
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const store = {
        get: () => state,
        set: (change: any) => {
            state = { ...state, ...(typeof change === "function" ? change(state) : change) };
        },
    };
    const pocket = {
        api: async (path: string, body: Record<string, unknown>) => {
            calls.push({ path, body });

            return { report: { findings: [], summary: { errors: 0, warnings: 0 } } };
        },
        notify: () => {},
    };

    return { store, calls, systemData: createSystemData(pocket, store, {}), state: () => state };
}

const base = (data: unknown) => ({
    device: "phone",
    width: null,
    custom: null,
    checkWith: { mode: null, size: null },
    system: { data },
});

test("a check with no design system is stored under the mode the dock reads", async () => {
    const options = checkOptions(base(null), true);

    assert.equal(options.mode, "dark");
    assert.equal(options.named, false);

    const { calls, systemData, state } = harness();

    await systemData.check({
        artifact: "a",
        version: 2,
        mode: undefined,
        as: options.mode,
        scheme: options.scheme,
        size: options.size,
    });

    assert.equal(calls.length, 1);
    assert.equal("mode" in calls[0]!.body, false);
    assert.equal(calls[0]!.body.colorScheme, "dark");

    const key = checkKey("a", 2, options.mode, options.size);

    assert.equal(state().checks[key]?.status, "done");
    assert.deepEqual(Object.keys(state().checks), [key]);
});

test("a check with a named mode sends that mode and stores it under the same name", async () => {
    const options = checkOptions(base({ modes: ["light", "dark"] }), false);
    const { calls, systemData, state } = harness();

    await systemData.check({
        artifact: "a",
        version: 1,
        mode: options.mode,
        scheme: options.scheme,
        size: options.size,
    });

    assert.equal(calls[0]!.body.mode, "light");
    assert.equal(state().checks[checkKey("a", 1, "light", options.size)]?.status, "done");
});
