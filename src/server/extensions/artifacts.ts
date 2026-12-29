/**
 * Artifacts: HTML pages, Markdown documents, and SVG images the agent publishes for the user to open in the app, and
 * HTML pages it shows as a card in its reply (`artifact` with `inline: true`, the same store). Every call with the same
 * id adds a version. Replies from before 0.28 hold calls of a second tool, `artifact_inline`: it is gone, and the model
 * is shown those calls as `artifact` with `inline: true` (`legacyInline`), so it does not repeat a name it cannot call. The index and the bodies are durable documents committed together with
 * the call, so a replayed call finds the version it already wrote instead of writing another.
 */
import { extname } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { Message } from "@earendil-works/pi-ai";
import {
    defineExtension,
    defineTool,
    GenerationTask,
    hook,
    section,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Host, Web } from "pi-pocket";
import type { ArtifactsService, ArtifactType } from "pi-pocket/api/artifacts";
import { BRIDGE_GUIDE } from "pi-pocket/api/creation-guides";
export { BRIDGE_GUIDE };
export { MAX_ASSETS, MAX_BYTES, MAX_ASSET_BYTES, MAX_ASSETS_BYTES } from "pi-pocket/api/artifacts";

export function slugify(value: string): string {
    return value
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64);
}

const DESIGN_FILES = {
    "ds/tokens.css": "css",
    "ds/tailwind.css": "tailwind",
    "ds/components.css": "components",
} as const;

/** The project contributes only the stylesheets this page actually links. */
async function attachDesignSystem(
    wanted: string[],
    load: () => Promise<import("pi-pocket/api/design").DesignSystem | undefined>,
    notes: string[],
): Promise<Record<string, string>> {
    let system;

    try {
        system = await load();
    } catch (error) {
        notes.push(
            `The page links ${wanted.join(", ")}, but the design system could not be read: ${(error as Error).message}`,
        );

        return {};
    }

    if (system === undefined) {
        notes.push(
            `The page links ${wanted.join(", ")}, but this project has no design system (.pi/design/), so the link will not load. Create one with design_system init, or remove the link.`,
        );

        return {};
    }

    const errors = system.problems.filter((problem) => problem.level === "error").length;

    notes.push(
        `Attached ${wanted.join(", ")} from the design system "${system.name}" (a snapshot of now; publish again to refresh).${errors > 0 ? ` The system has ${errors} error${errors === 1 ? "" : "s"}: run design_system validate.` : ""}`,
    );

    return Object.fromEntries(
        wanted.map((name) => [
            name,
            system.compiled[DESIGN_FILES[name as keyof typeof DESIGN_FILES]],
        ]),
    );
}

function pathType(path: string): ArtifactType | undefined {
    switch (extname(path).toLowerCase()) {
        case ".html":
            return "html";
        case ".md":
        case ".markdown":
            return "markdown";
        case ".svg":
            return "svg";
        default:
            return undefined;
    }
}

function applyEdits(
    content: string,
    edits: readonly { oldText: string; newText: string }[],
): string {
    let next = content;

    for (const [index, edit] of edits.entries()) {
        if (edit.oldText === "") {
            throw new Error(`Edit ${index + 1}: oldText is empty.`);
        }

        const first = next.indexOf(edit.oldText);

        if (first === -1) {
            throw new Error(`Edit ${index + 1}: oldText was not found in the latest version.`);
        }

        if (next.indexOf(edit.oldText, first + 1) !== -1) {
            throw new Error(
                `Edit ${index + 1}: oldText matches more than once; include more context.`,
            );
        }

        next = next.slice(0, first) + edit.newText + next.slice(first + edit.oldText.length);
    }

    return next;
}

/** The bullet about `inline`, for sessions whose tool has it. */
const INLINE_GUIDE = `- inline: true shows the page as a card in your reply, for a small piece the person uses right there (a calculator, a chart, a form). Write it for a narrow column with no fixed height: the card grows up to 900 px, then scrolls. Without inline, the person opens it: for a whole page, a game, Markdown, or SVG. Only a call you make directly shows a card, not one inside codemode. An inline id stays HTML: use a new id for Markdown or SVG. Its result says which version it made: after an update, say what changed and do not repeat the page.
`;

const guide = (inline: boolean) =>
    `Use the artifact tool for results to see rendered, not read: demos, games, charts, diagrams, reports; not for plain answers or project files.
- HTML runs in a sandboxed frame on the user's device (often a phone), with no access to this app, its cookies, or the parent page. Make it self-contained, responsive (a viewport meta tag), and touch-friendly, with loading and error states (window.onerror).
- Load libraries from a CDN by full URL (https://esm.sh, https://cdn.jsdelivr.net); bare specifiers need an import map.
- For a page that puts a message in the person's message box or keeps its state across reloads and devices, read ${BRIDGE_GUIDE} first.
- Send edits for small fixes. Give path to publish a local file without repeating it; everyone in the conversation can open the copy.
${inline ? INLINE_GUIDE : ""}`.trimEnd();

type Exec = ToolRegistration["execute"];

type PublishArgs = {
    id: string;
    title: string;
    type?: ArtifactType;
    content?: string;
    path?: string;
    edits?: { oldText: string; newText: string }[];
    assets?: { name: string; path?: string; content?: string }[];
    removeAssets?: string[];
    group?: string;
    kind?: "page" | "deck";
};

/**
 * Publish a version (`inline`: HTML only, and the result says the page shows as a card in the reply). The commit is idempotent per call, so a rerun after a crash is harmless.
 */
async function publish(
    host: Host,
    args: PublishArgs,
    api: Parameters<Exec>[1],
    context: Parameters<Exec>[2],
    inline: boolean,
): ReturnType<Exec> {
    const id = slugify(args.id);

    if (id === "") {
        throw new Error("The id must contain letters or digits.");
    }

    const artifacts = host.artifacts.tool(api, context);
    const previous = await artifacts.status(id);
    const notHtml = (type: ArtifactType) =>
        new Error(`Artifact ${id} is ${type}, not HTML: publish it without inline.`);
    let version = previous?.replay;
    const notes: string[] = [];

    if (inline && version === undefined && previous !== undefined && previous.type !== "html") {
        throw notHtml(previous.type);
    }

    if (inline && version === undefined && args.path !== undefined) {
        throw new Error("Give content or edits with inline; a path is for a page the user opens.");
    }

    if (inline && version === undefined && args.type !== undefined && args.type !== "html") {
        throw new Error(`An inline page is HTML, not ${args.type}.`);
    }

    if (version === undefined) {
        const inputs = [args.content, args.edits, args.path].filter(
            (value) => value !== undefined,
        ).length;

        if (inputs !== 1 || args.edits?.length === 0) {
            throw new Error(
                inline
                    ? "Give exactly one of content or nonempty edits."
                    : "Give exactly one of content, nonempty edits, or path.",
            );
        }

        let content: string | undefined;
        // The version that edits apply to: it must still be there when they commit.
        let base: number | undefined;
        let type: ArtifactType = inline ? "html" : (args.type ?? previous?.type ?? "html");

        if (args.path !== undefined) {
            if (args.path.trim() === "") {
                throw new Error("Give a local file path.");
            }

            if (previous !== undefined && args.type !== undefined && args.type !== previous.type) {
                throw new Error("A path cannot change an existing artifact's type.");
            }

            const inferred = args.type ?? previous?.type ?? pathType(args.path);

            if (inferred === undefined) {
                throw new Error(
                    "Set type for a path without a .html, .md, .markdown, or .svg extension.",
                );
            }

            type = inferred;
        } else if (args.content !== undefined) {
            content = args.content;
        } else if (args.edits !== undefined && args.edits.length > 0) {
            base = previous?.latest;

            if (base === undefined) {
                throw new Error(`There is no artifact ${id} to edit yet; send content.`);
            }

            content = applyEdits((await artifacts.body(id, base)) ?? "", args.edits);
        }

        version = await artifacts.publish({
            id,
            title: args.title,
            inline,
            type,
            content,
            path: args.path,
            inferred: args.type === undefined,
            base,
            group: args.group,
            kind: args.kind,
            assets: args.assets,
            removeAssets: args.removeAssets,
            links: {
                names: Object.keys(DESIGN_FILES),
                resolve: (wanted) =>
                    attachDesignSystem(wanted, () => host.design.tool(api, context).read(), notes),
            },
        });
    }

    return {
        output: [
            {
                type: "text",
                text: inline
                    ? `Published "${args.title}" as artifact ${id}, version ${version}. ${
                          // A script's nested calls have ids of the form `<codemode call>/<n>`.
                          api.callId.includes("/")
                              ? "It does not show as a card here: this call ran inside codemode, so the version has no card."
                              : `It shows as a card in your reply, and keeps showing version ${version}.`
                      }${notes.map((note) => ` ${note}`).join("")}`
                    : `Published "${args.title}" as artifact ${id}, version ${version}. The user opens it from the artifact card.${notes.map((note) => ` ${note}`).join("")}`,
            },
        ],
        details: inline
            ? { id, title: args.title, version, inline: true }
            : { id, title: args.title, version },
    };
}

const bundleParameters = {
    assets: opt(
        arr(
            obj(
                {
                    name: str({
                        description:
                            "Relative path in the bundle, up to 200 characters, with no . or .. segment.",
                    }),
                    path: opt(str({ description: "A local file, binary too." })),
                    content: opt(str({ description: "UTF-8 text, instead of path." })),
                },
                { open: true },
            ),
            {
                description:
                    "Files the page loads by relative URL, added or replaced by name; earlier ones stay. Up to 5 MB each, 20 MB per version.",
            },
        ),
    ),
    removeAssets: opt(arr(str(), { description: "Bundle paths to drop." })),
    group: opt(str({ description: "Group variations under one kebab-case slug." })),
    kind: opt(StringEnum(["page", "deck"] as const, { description: "deck: a slide deck." })),
    id: str({ description: "Stable kebab-case id; reuse it for a new version." }),
    title: str({ description: "Short title." }),
    edits: opt(
        arr(obj({ oldText: str(), newText: str() }, { open: true }), {
            description: "Exact, unique replacements on the latest version.",
        }),
    ),
};

/**
 * Replies from before 0.28 hold calls of `artifact_inline` and their results. The tool is gone (its schema was the
 * artifact tool's again, sent twice on every request), so a model shown its own earlier calls under that name would make
 * them again, and Pi Durable answers a call to a tool the request did not offer with "not available". So a request
 * shows them as the call that does the same now: `artifact` with `inline: true`. Nothing stored changes, and the
 * transcript still draws them as cards.
 */
export function legacyInline(messages: readonly Message[]): readonly Message[] | undefined {
    let changed = false;
    const shown = messages.map((message) => {
        if (message.role === "toolResult" && message.toolName === LEGACY_INLINE) {
            changed = true;

            return { ...message, toolName: "artifact" };
        }

        if (
            message.role !== "assistant" ||
            !message.content.some((part) => part.type === "toolCall" && part.name === LEGACY_INLINE)
        ) {
            return message;
        }

        changed = true;

        return {
            ...message,
            content: message.content.map((part) =>
                part.type === "toolCall" && part.name === LEGACY_INLINE
                    ? { ...part, name: "artifact", arguments: { ...part.arguments, inline: true } }
                    : part,
            ),
        };
    });

    return changed ? shown : undefined;
}

const LEGACY_INLINE = "artifact_inline";

/** What the artifact tool says it does where no reply draws a card. */
const VIEWER_ONLY =
    "Publish an HTML page, Markdown, or SVG to the artifact viewer. The same id makes a new version. Give exactly one of content, edits, or path (up to 2 MB).";

/** The artifact tool without `inline`, for a session whose panel draws no cards (PiP's). */
export function withoutInline(tool: ToolRegistration): ToolRegistration {
    const schema = tool.parameters as unknown as {
        properties: Record<string, unknown>;
        required?: readonly string[];
    };
    const { inline: _inline, ...properties } = schema.properties;

    // The same schema without `inline`: obj() would make every property required, as `properties` has lost opt().
    return {
        ...tool,
        description: VIEWER_ONLY,
        parameters: {
            ...schema,
            properties,
            required: (schema.required ?? []).filter((name) => name !== "inline"),
        } as never,
        execute: (args, api, context) =>
            tool.execute({ ...(args as object), inline: undefined } as never, api, context),
    } as ToolRegistration;
}

export default function createArtifacts(host: Host, web?: Web) {
    web?.provide({ withoutInline } satisfies ArtifactsService, { capability: "artifacts" });
    const artifact = defineTool({
        name: "artifact",
        description:
            "Publish an HTML page, Markdown, or SVG to the artifact viewer, or (inline: true, HTML only) as a card in your reply. The same id makes a new version. Give exactly one of content, edits, or path (up to 2 MB); inline takes content or edits.",
        parameters: obj(
            {
                inline: opt(bool()),
                ...bundleParameters,
                type: opt(
                    StringEnum(["html", "markdown", "svg"] as const, {
                        description:
                            "Default: html, or a new path's extension. A path cannot change an existing type.",
                    }),
                ),
                content: opt(str({ description: "The whole new version." })),
                path: opt(
                    str({
                        description:
                            "A local UTF-8 file to copy (a snapshot, without the files beside it): absolute, ~/…, or relative to the session folder.",
                    }),
                ),
            },
            { open: true },
        ),
        // The commit in publish() is idempotent per call, so a rerun after a crash is harmless.
        replay: "safe",
        execute: (args, api, context) => publish(host, args, api, context, args.inline === true),
    });

    return defineExtension({
        name: "pocket-artifacts",
        tools: [artifact],
        sections: [
            section("artifacts", ({ agent }) => {
                const offered =
                    agent.tools.find((each) => each.name === "artifact") ??
                    agent.callable.find(
                        (each) =>
                            each.name === "artifact" && each.callers?.includes("model") === false,
                    );

                if (offered === undefined) {
                    return undefined;
                }

                return guide(
                    (offered.parameters as { properties?: Record<string, unknown> } | undefined)
                        ?.properties?.inline !== undefined,
                );
            }),
        ],
        hooks: [
            hook(GenerationTask, {
                beforeRequest: (request) => {
                    const messages = legacyInline(request.messages);

                    return messages === undefined ? undefined : { messages };
                },
            }),
        ],
    });
}
