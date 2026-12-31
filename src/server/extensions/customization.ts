/**
 * App changes: when you ask Pi to change Pi Pocket itself, the change shows right in the tab you asked from.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { CustomizationChange, Host } from "pi-pocket";

export default function createCustomization(host: Host) {
    // A server started before this version has no `applyCustomization`: it installs nothing until it restarts.
    if (typeof host.applyCustomization !== "function") {
        return defineExtension({ name: "pocket-customization" });
    }

    // Nor can such a server check a drop-in. It would take the unknown kind for a change, so it is never offered there.
    const checks = typeof host.checkExtension === "function";
    const stages = typeof host.stageExtension === "function";
    // Only a server that keeps such a change whole has it. One without it must not take its helper for an extension.
    const groups = stages && typeof host.stageGroup === "function";
    const npm = typeof host.npmExtension === "function";
    const changes = ["extension", "theme", "layout"] as const;
    const kinds = [
        ...(stages ? (["extension_staged"] as const) : []),
        ...changes,
        ...(npm ? (["npm"] as const) : []),
        ...(checks ? (["extension_check"] as const) : []),
        ...(groups ? (["extension_group"] as const) : []),
    ];
    const about = [
        npm &&
            "npm: install, update or remove a Pi Pocket extension by package name. The owner reviews each change",
        stages &&
            "extension_staged: begin BEFORE writing, edit only the draft, then apply once. New/off needs Turn on. Web waits for the asking tab to return; no follow-up message. extension uses live files; direct saves when on go live separately",
        checks && "extension_check: saved files in asking tab; file alone",
        groups &&
            "extension_group: schema group-2, sorted enabled members and helpers (or []); or file _format.ts for all consumers",
    ]
        .filter(Boolean)
        .join(". ");
    const actions = ["show", "hide", "earlier", "later", "undo", "original"] as const;

    const tool = defineTool({
        name: "apply_customization",
        description: stages
            ? "Change the owner's app. For multi-file drop-ins start with extension_staged, action begin."
            : "Change the owner's tab: drop-in or built-in edit (first needs a tap), theme or layout item.",
        parameters: obj(
            {
                kind: about === "" ? StringEnum(kinds) : StringEnum(kinds, { description: about }),
                ...(groups
                    ? {
                          schema: opt(StringEnum(["group-2"] as const)),
                          members: opt(arr(str())),
                          helpers: opt(arr(str())),
                      }
                    : {}),
                ...(npm
                    ? { package: opt(str({ description: "npm name, optionally with @version" })) }
                    : {}),
                file: opt(
                    str({
                        description:
                            "Drop-in: desk.ts. Built-in edit: installed file with a draft in extensions/.edits/<module>/draft/",
                    }),
                ),
                id: opt(
                    str({
                        description: stages
                            ? "Theme/layout item; extension or staged apply: view:<local-id> to check a new view/layer mount"
                            : "Theme or layout item; extension: view:<local-id> for a mount check",
                    }),
                ),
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
                action: opt(
                    StringEnum(
                        [
                            ...actions,
                            ...(stages ? (["begin", "apply"] as const) : []),
                            ...(npm ? (["install", "update", "remove"] as const) : []),
                        ] as const,
                        {
                            description: `layout: show, hide, earlier, later. extension: undo or original for built-in edits${stages ? ". Stages/groups: begin, apply, undo" : ""}`,
                        },
                    ),
                ),
                summary:
                    checks || stages
                        ? opt(
                              str({
                                  description:
                                      "Required for live choices, built-in edits, first activation and group apply",
                              }),
                          )
                        : str({ description: "What changes, in a few words" }),
            },
            { open: true },
        ),
        // After a restart, a card that waited shows again, for the files as they are then.
        replay: "safe",
        execute: async (args, api, context) => {
            const { kind, file, id, slot, action, summary, schema, members, helpers } = args;
            const explicit = schema !== undefined || members !== undefined || helpers !== undefined;

            if (explicit && kind !== "extension_group") {
                throw new Error("Use kind extension_group for a group, not a single change.");
            }

            if (kind === "npm") {
                if (
                    !host.npmExtension ||
                    typeof args.package !== "string" ||
                    (action !== "install" && action !== "update" && action !== "remove") ||
                    Object.keys(args).some((key) => !["kind", "package", "action"].includes(key))
                ) {
                    throw new Error("npm takes package and action install, update or remove.");
                }

                const text = await host.npmExtension(args.package, action, api, context);

                return { output: [{ type: "text" as const, text }] };
            }

            if (
                args.package !== undefined ||
                action === "install" ||
                action === "update" ||
                action === "remove"
            ) {
                throw new Error("Use kind npm for a package change.");
            }

            if (kind === "extension_check") {
                if (!checks) {
                    throw new Error("This Pi Pocket cannot check a drop-in. Restart it first.");
                }

                if (!file || Object.keys(args).some((key) => key !== "kind" && key !== "file")) {
                    throw new Error("extension_check takes a drop-in's file, and nothing else.");
                }

                const text = await host.checkExtension(file, api, context);

                return { output: [{ type: "text" as const, text }] };
            }

            if (kind === "extension_staged") {
                if (!stages) {
                    throw new Error("This Pi Pocket cannot stage a drop-in. Restart it first.");
                }

                if (!file || (action !== "begin" && action !== "apply" && action !== "undo")) {
                    throw new Error(
                        "extension_staged takes a drop-in's file, and begin, apply or undo.",
                    );
                }

                if (
                    id !== undefined &&
                    (action !== "apply" || !/^view:[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(id))
                ) {
                    throw new Error(
                        "Give id only on apply, as view:<local-id> for one view or layer.",
                    );
                }

                const text = await host.stageExtension(
                    file,
                    action,
                    api,
                    context,
                    typeof summary === "string" ? summary : undefined,
                    id,
                );

                return { output: [{ type: "text" as const, text }] };
            }

            if (kind === "extension_group") {
                if (!groups || typeof host.stageGroup !== "function") {
                    throw new Error("This Pi Pocket cannot change a shared helper as one.");
                }

                const paths = (value: unknown): value is string[] =>
                    Array.isArray(value) && value.every((path) => typeof path === "string");
                const target = !explicit
                    ? file
                    : file === undefined && schema === "group-2" && paths(members) && paths(helpers)
                      ? { schema: "group-2" as const, members, helpers }
                      : undefined;

                if (
                    !target ||
                    Object.keys(args).some(
                        (key) =>
                            ![
                                "kind",
                                "file",
                                "action",
                                "schema",
                                "members",
                                "helpers",
                                "summary",
                            ].includes(key),
                    ) ||
                    (action !== "begin" && action !== "apply" && action !== "undo")
                ) {
                    throw new Error(
                        "extension_group takes schema group-2 with members and helpers, or file alone. Use begin, apply or undo.",
                    );
                }

                const text = await host.stageGroup(
                    target,
                    action,
                    api,
                    context,
                    typeof summary === "string" ? summary : undefined,
                );

                return { output: [{ type: "text" as const, text }] };
            }

            // Unknown kinds, including replay from a newer server, must not reapply the live files instead.
            if (!changes.includes(kind)) {
                throw new Error("This Pi Pocket does not know that kind of change.");
            }

            if (action === "begin" || action === "apply") {
                throw new Error(
                    "Use kind extension_staged with begin or apply, not a live change.",
                );
            }

            if (typeof summary !== "string") {
                throw new Error("Say in summary what it changes, in a line.");
            }

            let change: CustomizationChange;

            if (kind === "layout") {
                if (
                    !slot ||
                    !id ||
                    (action !== "show" &&
                        action !== "hide" &&
                        action !== "earlier" &&
                        action !== "later")
                ) {
                    throw new Error("Give the layout slot, item id and action.");
                }

                change = { kind, slot, id, action, summary };
            } else {
                change =
                    kind === "theme"
                        ? { kind, id: id ?? "", summary }
                        : {
                              kind,
                              file: file ?? "",
                              ...(id?.startsWith("view:") ? { id } : {}),
                              ...(action === "undo" || action === "original" ? { action } : {}),
                              summary,
                          };
            }

            const text = await host.applyCustomization(change, api, context);

            return { output: [{ type: "text" as const, text }] };
        },
    });

    return defineExtension({ name: "pocket-customization", tools: [tool] });
}
