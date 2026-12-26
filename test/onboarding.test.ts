// The first-run walkthrough's plan (web/onboarding-model.js): who it opens for, its steps, and what a feature waits for.
import assert from "node:assert/strict";
import { test } from "node:test";

type Module = {
    file: string;
    title: string;
    source: "built-in" | "drop-in";
    enabled: boolean;
    required?: boolean;
    summary?: string;
};
type Step = { id: string; group?: string };
type Model = {
    waitsForOwner: (state: { me: unknown; server: unknown }) => boolean;
    featureRows: (modules: Module[]) => { file: string; group: string }[];
    stepsFor: (modules: Module[] | null, device: boolean, here?: string) => Step[];
    placeOf: (steps: Step[], id: string) => number;
    missingNeeds: (
        needs: string[] | undefined,
        modules: Module[],
    ) => { file: string; title: string }[];
    inWords: (names: string[]) => string;
};

// Plain ES modules of the web app's: a path the type checker does not follow, as they have no types of their own.
const { waitsForOwner, featureRows, stepsFor, placeOf, missingNeeds, inWords } = (await import(
    new URL("../web/onboarding-model.js", import.meta.url).href
)) as Model;

const module = (file: string, fields: Partial<Module> = {}): Module => ({
    file,
    title: file,
    source: "built-in",
    enabled: false,
    ...fields,
});
const modules = [
    module("prompt.ts", { required: true, enabled: true }),
    module("browser.ts"),
    module("pocket-relay.ts", { title: "Relay" }),
    module("relay-triage.ts", { title: "Relay triage" }),
    module("brand-new.ts", { title: "Brand new" }),
    module("mine.ts", { source: "drop-in" }),
];
const ids = (steps: Step[]) => steps.map((step) => step.id);

test("the walkthrough opens by itself for the owner of a new profile only", () => {
    const owner = { role: "owner" };

    assert.equal(waitsForOwner({ me: owner, server: { onboarding: "pending" } }), true);
    assert.equal(waitsForOwner({ me: owner, server: { onboarding: "done" } }), false);
    assert.equal(waitsForOwner({ me: owner, server: {} }), false);
    assert.equal(waitsForOwner({ me: owner, server: null }), false);

    for (const role of ["guest", "viewer"]) {
        assert.equal(waitsForOwner({ me: { role }, server: { onboarding: "pending" } }), false);
    }
});

test("every built-in feature has a switch, but not the system prompt or people's own extensions", () => {
    const rows = featureRows(modules);

    assert.deepEqual(rows.map((row) => row.file).sort(), [
        "brand-new.ts",
        "browser.ts",
        "pocket-relay.ts",
        "relay-triage.ts",
    ]);
    assert.equal(rows.find((row) => row.file === "brand-new.ts")?.group, "Other features");
});

test("a screen for each group that has features, and the device step only where it helps", () => {
    assert.deepEqual(ids(stepsFor(modules, true)), [
        "welcome",
        "provider",
        "features:Communication",
        "features:Work & safety",
        "features:Other features",
        "look",
        "device",
        "finish",
    ]);
    assert.equal(ids(stepsFor(modules, false)).includes("device"), false);
    // The browser's offer to install was used up while the person was there.
    assert.equal(ids(stepsFor(modules, false, "device")).includes("device"), true);
});

test("a kept place holds before the server lists the features, and an unknown one starts again", () => {
    const here = "features:Other features";
    const early = stepsFor(null, true, here);

    assert.equal(early[placeOf(early, here)]?.id, here);
    assert.equal(ids(stepsFor(null, true)).includes(here), false);
    assert.equal(placeOf(early, "gone"), 0);
});

test("a feature waits for the ones it needs that are off", () => {
    const needs = ["pocket-relay.ts"];

    assert.deepEqual(
        missingNeeds(needs, modules).map((need) => need.title),
        ["Relay"],
    );
    assert.deepEqual(missingNeeds(needs, [module("pocket-relay.ts", { enabled: true })]), []);
    assert.deepEqual(missingNeeds(undefined, modules), []);
    // One this server does not have can never be on.
    assert.deepEqual(
        missingNeeds(["away.ts"], modules).map((need) => need.title),
        ["away"],
    );
});

test("names in words", () => {
    assert.equal(inWords(["Relay"]), "Relay");
    assert.equal(inWords(["Relay", "PiP"]), "Relay and PiP");
    assert.equal(inWords(["Relay", "PiP", "Browser"]), "Relay, PiP, and Browser");
});
