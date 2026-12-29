/**
 * App changes: when you ask Pi to change Pi Pocket itself, the change shows right in the tab you asked from.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { CustomizationChange, Host } from "pi-pocket";

export default function createCustomization(host: Host) {
    // A server started before this version has no `applyCustomization`: it installs nothing until it restarts.
    if (typeof host.applyCustomization !== "function") {
        return defineExtension({ name: "pocket-customization" });
    }

    const tool = defineTool({
        name: "apply_customization",
        description:
            "Change the owner's app in their tab: a drop-in (a new one waits for their tap), a theme, or one layout item.",
        parameters: obj(
            {
                kind: StringEnum(["extension", "theme", "layout"] as const),
                file: opt(str({ description: "extension: desk.ts" })),
                id: opt(str({ description: "theme or layout item, e.g. core:find" })),
                slot: opt(
                    StringEnum([
                        "topbar",
                        "rail",
                        "places",
                        "status",
                        "composer",
                        "reply",
                    ] as const),
                ),
                action: opt(StringEnum(["show", "hide", "earlier", "later"] as const)),
                summary: str({ description: "What changes, in a few words" }),
            },
            { open: true },
        ),
        // After a restart, a card that waited shows again, for the files as they are then.
        replay: "safe",
        execute: async ({ kind, file, id, slot, action, summary }, api, context) => {
            let change: CustomizationChange;

            if (kind === "layout") {
                if (!slot || !id || !action) {
                    throw new Error("Give the layout slot, item id and action.");
                }

                change = { kind, slot, id, action, summary };
            } else {
                change =
                    kind === "theme"
                        ? { kind, id: id ?? "", summary }
                        : { kind, file: file ?? "", summary };
            }

            const text = await host.applyCustomization(change, api, context);

            return { output: [{ type: "text" as const, text }] };
        },
    });

    return defineExtension({ name: "pocket-customization", tools: [tool] });
}
