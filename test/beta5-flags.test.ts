// The removal of the depth flags behind their release gates (design §2.6). A flag whose gate passed on CI is plain
// Pocket: on, on every platform, with its `config.json` key read and ignored (1 log line), and its `PI_POCKET_DEPTH_*`
// variable kept as an emergency off. A flag whose gate did not pass keeps its beta 4 behavior.
import assert from "node:assert/strict";
import test from "node:test";
import {
    DEPTH_GATES,
    DEPTH_OFF,
    depthDefaults,
    depthFlags,
    type DepthFlag,
    type DepthGate,
} from "../src/server/depth-flags.ts";

const FLAGS = Object.keys(DEPTH_OFF) as DepthFlag[];
const gates = (passed: boolean) =>
    Object.fromEntries(
        FLAGS.map((flag) => [flag, { gate: DEPTH_GATES[flag].gate, passed }]),
    ) as Record<DepthFlag, DepthGate>;
const OFF_IN_CONFIG = {
    experimental: { depth: Object.fromEntries(FLAGS.map((flag) => [flag, false])) },
};

test("each flag has a written gate", () => {
    for (const flag of FLAGS) {
        assert.ok(DEPTH_GATES[flag].gate.length > 20, flag);
    }
});

test("a passed gate makes the feature plain Pocket; the variable stays an emergency off", () => {
    const lines: string[] = [];
    const on = depthFlags(OFF_IN_CONFIG, {}, "win32", gates(true), (line) => lines.push(line));

    assert.deepEqual(on, Object.fromEntries(FLAGS.map((flag) => [flag, true])));
    assert.equal(lines.length, FLAGS.length, "1 log line for each ignored config key");
    assert.match(lines[0]!, /experimental\.depth\.recordsV2 is ignored/);
    assert.equal(
        depthFlags({}, { PI_POCKET_DEPTH_OWNED_STORES: "0" }, "win32", gates(true), () => {})
            .ownedStores,
        false,
    );
});

test("a gate that did not pass keeps the beta 4 behavior", () => {
    const lines: string[] = [];

    assert.deepEqual(
        depthFlags(OFF_IN_CONFIG, {}, "linux", gates(false), (line) => lines.push(line)),
        DEPTH_OFF,
    );
    assert.deepEqual(
        depthFlags({}, {}, "win32", gates(false), () => {}),
        depthDefaults("win32"),
    );
    assert.deepEqual(lines, []);
});
