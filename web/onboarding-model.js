// The first-run walkthrough's plan: who sees it, its steps, and what a feature waits for. No DOM and no store here, so
// `test/onboarding.test.ts` reads it as it is.
import { groupOf, groupOrder, libraryRows } from "./sheets/extension-library-model.js";

/** It opens by itself for the owner of a new profile only. Nobody else is ever told there is one (`server.onboarding`). */
export const waitsForOwner = ({ me, server }) =>
    me?.role === "owner" && server?.onboarding === "pending";

/**
 * The features with a switch, as the library lists them: what comes with Pi Pocket. The system prompt is always on, and
 * extensions people add themselves ask for trust, in Extensions.
 */
export const featureRows = (modules) =>
    libraryRows(modules.filter((module) => module.source === "built-in" && !module.required));

/** The groups of the library that are screens here, before the server has said what it has. */
const EXPECTED = groupOrder.filter(
    (group) => groupOf(null) !== group && group !== "Other features",
);

/**
 * The steps, in order: `{ id, group? }`. `modules` is null until the server lists them; `device` says whether this
 * browser can do anything on the device step. The step the person is at (`here`) stays while they are there.
 */
export function stepsFor(modules, device, here = "welcome") {
    const rows = modules === null ? null : featureRows(modules);
    const groups =
        rows === null
            ? groupOrder.filter((group) => EXPECTED.includes(group) || here === `features:${group}`)
            : groupOrder.filter((group) => rows.some((row) => row.group === group));

    return [
        { id: "welcome" },
        { id: "provider" },
        ...groups.map((group) => ({ id: `features:${group}`, group })),
        { id: "look" },
        ...(device || here === "device" ? [{ id: "device" }] : []),
        { id: "finish" },
    ];
}

/** Where a kept place is among the steps now: its own, or the start when that step is not here. */
export const placeOf = (steps, id) =>
    Math.max(
        0,
        steps.findIndex((step) => step.id === id),
    );

/** The features `file` needs that are off, as `{ file, title, module? }`, from its `needs` in feature-details.js. */
export function missingNeeds(needs, modules) {
    return (needs ?? [])
        .map((file) => ({ file, module: modules.find((module) => module.file === file) }))
        .filter(({ module }) => !module?.enabled)
        .map(({ file, module }) => ({
            file,
            module,
            title: module?.title ?? file.replace(/\.ts$/, ""),
        }));
}

/** "Relay", "Relay and PiP", "Relay, PiP, and Browser". */
export function inWords(names) {
    return names.length < 3
        ? names.join(" and ")
        : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}
