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
    // Machine builds (depth flag `depBuilder`): absent while the flag is off, and then the tool is as before.
    const build = typeof host.buildExtension === "function";
    const switches = typeof host.manageExtensions === "function";
    const changes = ["extension", "theme", "layout"] as const;
    // Beta 5 (design §2.9): 2 kinds. The old kinds stay accepted, and the description shows only these.
    const apps = groups && switches;
    const kinds = [
        ...(apps ? (["change", "look"] as const) : []),
        ...(stages ? (["extension_staged"] as const) : []),
        ...changes,
        ...(switches ? (["extensions"] as const) : []),
        ...(npm ? (["npm"] as const) : []),
        ...(build ? (["build"] as const) : []),
        ...(checks ? (["extension_check"] as const) : []),
        ...(groups ? (["extension_group"] as const) : []),
    ];
    const about = [
        apps &&
            'change: the only way new code goes live. Give 1 of app (the host finds its members and key), file or package (npm name[@version], or git+https://host/repo.git#ref). begin BEFORE writing (drafts), apply once with a summary: 1 owner card covers the whole app. undo takes it back; off turns it off; list alone. A member of an app names it in its pocket.json ("app")',
        apps &&
            "look: a theme (theme) or a layout item (slot and id), with show, hide, earlier or later. No code, no card",
    ]
        .filter(Boolean)
        .join(". ");
    const actions = ["show", "hide", "earlier", "later", "undo", "original"] as const;

    const tool = defineTool({
        name: "apply_customization",
        description: stages
            ? "Change the owner's app: kind change for code (begin, write the drafts, apply), kind look for a theme or layout item."
            : "Change the owner's tab: drop-in or built-in edit (first needs a tap), theme or layout item.",
        parameters: obj(
            {
                kind: about === "" ? StringEnum(kinds) : StringEnum(kinds, { description: about }),
                ...(switches
                    ? {
                          transformation: opt(
                              str({
                                  description:
                                      "On first turn-on: new short name. Reuse the returned name#key for the same app.",
                              }),
                          ),
                      }
                    : {}),
                ...(apps
                    ? {
                          app: opt(
                              str({
                                  description:
                                      "change: the app's name, as its members' pocket.json says",
                              }),
                          ),
                      }
                    : {}),
                ...(apps ? { theme: opt(str({ description: "look: a theme id" })) } : {}),
                ...(groups || switches ? { members: opt(arr(str())) } : {}),
                ...(groups
                    ? {
                          schema: opt(StringEnum(["group-2"] as const)),
                          helpers: opt(arr(str())),
                      }
                    : {}),
                ...(npm || build
                    ? {
                          package: opt(
                              str({
                                  description: build
                                      ? "npm name, optionally with @version; build also takes git+https://host/repo.git#ref"
                                      : "npm name, optionally with @version",
                              }),
                          ),
                      }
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
                            ...(switches ? (["list", "disable"] as const) : []),
                            ...(stages ? (["begin", "apply"] as const) : []),
                            ...(apps ? (["off"] as const) : []),
                            ...(npm ? (["install", "update", "remove"] as const) : []),
                            ...(build && !npm ? (["install", "update"] as const) : []),
                        ] as const,
                        {
                            description: `change: begin, apply, undo, off or list. look: show, hide, earlier, later`,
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
            const {
                kind,
                file,
                id,
                slot,
                action,
                summary,
                schema,
                members,
                helpers,
                transformation,
            } = args;

            const paths = (value: unknown): value is string[] =>
                Array.isArray(value) && value.every((path) => typeof path === "string");
            const said = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

            if (kind === "change") {
                return said(await changeApp(args, api, context));
            }

            if (kind === "look") {
                const { theme } = args;
                const valid =
                    (action === "show" ||
                        action === "hide" ||
                        action === "earlier" ||
                        action === "later") &&
                    (typeof theme === "string"
                        ? slot === undefined && id === undefined && action === "show"
                        : typeof slot === "string" && typeof id === "string");

                if (!valid) {
                    throw new Error(
                        "look takes theme with show, or slot and id with show, hide, earlier or later.",
                    );
                }

                const line = typeof summary === "string" ? summary : `${action} ${theme ?? id}`;

                return said(
                    await host.applyCustomization(
                        typeof theme === "string"
                            ? { kind: "theme", id: theme, summary: line }
                            : { kind: "layout", slot: slot!, id: id!, action, summary: line },
                        api,
                        context,
                    ),
                );
            }

            if (kind === "extensions") {
                if (
                    !host.manageExtensions ||
                    (action !== "list" && action !== "disable") ||
                    (file !== undefined && typeof file !== "string") ||
                    (members !== undefined && !paths(members)) ||
                    (transformation !== undefined && typeof transformation !== "string") ||
                    Object.keys(args).some(
                        (key) =>
                            !["kind", "action", "file", "members", "transformation"].includes(key),
                    ) ||
                    [file, members, transformation].filter((item) => item !== undefined).length !==
                        (action === "list" ? 0 : 1)
                ) {
                    throw new Error(
                        "Use extensions list alone, or disable with file, members or transformation.",
                    );
                }

                const target = { members: file === undefined ? members : [file], transformation };
                const text = await host.manageExtensions(action, target, api, context);

                return { output: [{ type: "text" as const, text }] };
            }

            if (action === "disable" || action === "list") {
                throw new Error("Use kind extensions to list or disable installed drop-ins.");
            }

            if (
                transformation !== undefined &&
                (!switches ||
                    typeof transformation !== "string" ||
                    !(
                        (kind === "extension" && action === undefined) ||
                        (kind === "extension_staged" && action === "apply") ||
                        (kind === "npm" && (action === "install" || action === "update"))
                    ))
            ) {
                throw new Error("Give transformation only on activation.");
            }

            const explicit = schema !== undefined || members !== undefined || helpers !== undefined;

            if (explicit && kind !== "extension_group") {
                throw new Error("Use kind extension_group for a group, not a single change.");
            }

            if (kind === "build") {
                if (
                    !host.buildExtension ||
                    typeof args.package !== "string" ||
                    (action !== undefined && action !== "install" && action !== "update") ||
                    Object.keys(args).some((key) => !["kind", "package", "action"].includes(key))
                ) {
                    throw new Error("build takes package, and action install or update or none.");
                }

                const text = await host.buildExtension(args.package, action, api, context);

                return { output: [{ type: "text" as const, text }] };
            }

            if (kind === "npm") {
                if (
                    !host.npmExtension ||
                    typeof args.package !== "string" ||
                    (action !== "install" && action !== "update" && action !== "remove") ||
                    Object.keys(args).some(
                        (key) => !["kind", "package", "action", "transformation"].includes(key),
                    )
                ) {
                    throw new Error("npm takes package and action install, update or remove.");
                }

                const text = await host.npmExtension(
                    args.package,
                    action,
                    api,
                    context,
                    transformation,
                );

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
                    transformation,
                );

                return { output: [{ type: "text" as const, text }] };
            }

            if (kind === "extension_group") {
                if (!groups || typeof host.stageGroup !== "function") {
                    throw new Error("This Pi Pocket cannot change a shared helper as one.");
                }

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
                              ...(transformation === undefined ? {} : { transformation }),
                              ...(id?.startsWith("view:") ? { id } : {}),
                              ...(action === "undo" || action === "original" ? { action } : {}),
                              summary,
                          };
            }

            const text = await host.applyCustomization(change, api, context);

            return { output: [{ type: "text" as const, text }] };
        },
    });

    /** `kind: "change"` (design §2.9), on the engines of the old kinds: 1 card for a whole app. */
    async function changeApp(
        args: Record<string, unknown>,
        api: Parameters<NonNullable<Host["stageGroup"]>>[2],
        context: Parameters<NonNullable<Host["stageGroup"]>>[3],
    ): Promise<string> {
        const { action, app, file, summary, id } = args;
        const spec = args.package;
        const targets = [app, file, spec].filter((each) => each !== undefined);
        const line = typeof summary === "string" ? summary : undefined;

        if (!host.stageGroup || !host.manageExtensions) {
            throw new Error("This Pi Pocket cannot change an app as one. Restart it first.");
        }

        if (
            Object.keys(args).some(
                (key) =>
                    !["kind", "action", "app", "file", "package", "summary", "id"].includes(key),
            ) ||
            targets.some((each) => typeof each !== "string") ||
            (action === "list" ? targets.length !== 0 : targets.length !== 1) ||
            !["begin", "apply", "undo", "off", "list"].includes(action as string) ||
            (id !== undefined && (typeof file !== "string" || action !== "apply"))
        ) {
            throw new Error(
                "change takes 1 of app, file or package, and begin, apply, undo or off; or list alone.",
            );
        }

        if (action === "list") {
            return host.manageExtensions("list", {}, api, context);
        }

        if (action === "off") {
            if (typeof spec === "string") {
                throw new Error("Turn off a package by its file, or its app.");
            }

            return host.manageExtensions(
                "disable",
                typeof app === "string"
                    ? { transformation: `app:${app}` }
                    : { members: [file as string] },
                api,
                context,
            );
        }

        const step = action as "begin" | "apply" | "undo";

        if (typeof spec === "string") {
            if (step !== "apply") {
                throw new Error("A package takes apply: it installs or updates it, with its card.");
            }

            if (spec.startsWith("git+")) {
                if (!host.buildExtension) {
                    throw new Error("This Pi Pocket cannot build an extension.");
                }

                return host.buildExtension(spec, undefined, api, context);
            }

            if (!host.npmExtension) {
                throw new Error("This Pi Pocket cannot install npm extensions.");
            }

            try {
                return await host.npmExtension(spec, "install", api, context);
            } catch (error) {
                // Refused before its card: the package is installed, so this is its update.
                if (!/is installed\. Use update instead/.test(String(error))) {
                    throw error;
                }

                return host.npmExtension(spec, "update", api, context);
            }
        }

        // A file stands for its app: the host finds it, and an edit asks with the app's card.
        const target = typeof app === "string" ? `app:${app}` : `app:@${file as string}`;

        if (typeof file === "string" && step === "apply" && id !== undefined) {
            return host.stageExtension(file, "apply", api, context, line, id as string);
        }

        return host.stageGroup(target, step, api, context, line);
    }

    return defineExtension({ name: "pocket-customization", tools: [tool] });
}
