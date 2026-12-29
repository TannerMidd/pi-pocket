/**
 * App changes: when you ask Pi to change Pi Pocket itself, the change shows right in the tab you asked from.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { CUSTOMIZATION_TOOL } from "../customizations.ts";
import type { PocketHost } from "../host.ts";

export default function createCustomization(host: PocketHost) {
    // A server started before this module has no `host.customizations`: it installs nothing until it restarts.
    const customizations = (host as Partial<PocketHost>).customizations;

    if (customizations === undefined) {
        return defineExtension({ name: "pocket-customization" });
    }

    const tool = defineTool({
        name: CUSTOMIZATION_TOOL,
        description:
            "Show the owner an app change you made for them, live in their tab: a drop-in extension (a new one waits for their tap) or a theme. Later saves show by themselves.",
        parameters: obj(
            {
                kind: StringEnum(["extension", "theme"] as const),
                file: opt(str({ description: "extension: desk.ts" })),
                id: opt(str({ description: "theme" })),
                summary: str({ description: "What changes, in a few words" }),
            },
            { open: true },
        ),
        // After a restart, a card that waited shows again, for the files as they are then.
        replay: "safe",
        execute: async ({ kind, file, id, summary }, api, context) => {
            const text =
                kind === "theme"
                    ? await customizations.apply({ kind, id: id ?? "", summary }, api, context)
                    : await customizations.apply({ kind, file: file ?? "", summary }, api, context);

            return { output: [{ type: "text" as const, text }] };
        },
    });

    return defineExtension({ name: "pocket-customization", tools: [tool] });
}
