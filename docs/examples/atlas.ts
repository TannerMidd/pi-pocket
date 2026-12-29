/**
 * Atlas puts your projects first: a home board, a session list by project, and a layout with the list on either side.
 * An example of views and personal preferences: copy it and the `atlas` folder into `~/.pi-pocket/extensions/`, turn it
 * on in Menu → Extensions, and choose each view in Appearance → Layout.
 */
// A type import is gone when the module runs. In the drop-in folder, import the types from "./_pocket.d.ts".
import type { Web } from "../../types/pocket.d.ts";

export const pocketApi = 2;

export default function createAtlas(_host: unknown, web: Web) {
    // It shows only what the app already gave the tab, so everyone who signs in may choose it, viewers too.
    web.client("atlas", { access: "view" });

    // Each person's own, on all their devices. The owner's settings would be `web.settings`.
    web.preferences?.([
        {
            name: "side",
            label: "Session list",
            type: "choice",
            default: "left",
            choices: [
                { value: "left", label: "On the left" },
                { value: "right", label: "On the right" },
            ],
        },
        {
            name: "focus",
            label: "Hide the list in a session",
            type: "boolean",
            default: false,
        },
        {
            name: "quiet",
            label: "Fold projects quiet for (days)",
            type: "number",
            default: 14,
            min: 1,
            max: 365,
        },
    ]);
}
