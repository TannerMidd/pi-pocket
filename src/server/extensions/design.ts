/**
 * Design: a canvas beside the chat for interactive designs. It shows an HTML artifact in a frame at phone, tablet, and
 * desktop sizes, keeps its versions to compare and go back to, holds shared comments pinned to elements, edit and tweak
 * modes, a grid for variations, and a present mode for decks, and hands each change to Pi as a message for the person to
 * send. The agent's side (tools, prompt guide, export) is in `./design/`; this module is the workspace.
 */
import { defineExtension } from "@earendil-works/pi-durable";
import type { ConversationWebRequest, Web, Host } from "pi-pocket";
import {
    body,
    cleanTarget,
    cleanTweaks,
    FINDING_ID,
    MAX_COMMENT,
    MAX_COMMENTS,
    text,
} from "pi-pocket/api/design-notes";
import { renderDesignGuide, designGuide } from "./design/guide.ts";
import { designRoutes, designTools } from "./design/tools.ts";
import { renderRoutes } from "./design/render-routes.ts";
import { renderSessionRoutes } from "./design/render-sessions.ts";
import { systemRoutes } from "./design/system-routes.ts";

export { cleanTarget, cleanTweaks };

export default async function createDesign(host: Host, web?: Web) {
    const extension = defineExtension({
        name: "pocket-design",
        tools: designTools(host),
        sections: [designGuide(host)],
    });

    if (web === undefined) {
        return extension;
    }

    // Everyone who sees every session sees the canvas, the versions, and the comments; steering is checked per route.
    web.client("design", { access: "view" });

    /** The artifacts a design can show: HTML pages, newest version last, with their group and kind. */
    const artifacts = async (request: ConversationWebRequest) => {
        const index = await host.artifacts.route(request).list();

        return Object.entries(index)
            .filter(([, meta]) => meta.type === "html")
            .map(([id, meta]) => ({
                id,
                title: meta.title,
                ...(typeof meta.group === "string" ? { group: meta.group } : {}),
                kind: meta.kind === "deck" ? "deck" : "page",
                versions: meta.versions,
            }));
    };

    const requireArtifact = async (request: ConversationWebRequest, id: string) => {
        const index = await host.artifacts.route(request).list();

        if (!Object.hasOwn(index, id) || index[id]!.type !== "html") {
            throw web.error(404, "No such design.");
        }

        return index[id]!;
    };

    const changed = (conversation: number, artifact: string) =>
        web.send("comments", { conversation, artifact });

    const options = { conversation: "conversation", access: "view" } as const;
    const steer = { conversation: "conversation", access: "steer" } as const;

    // The session's designs, for the picker.
    web.conversationRoute(
        "GET",
        "c/:conversation/artifacts",
        async (request) => ({ artifacts: await artifacts(request) }),
        options,
    );

    // One design's comments (all of them) and this person's tweaks.
    web.conversationRoute(
        "GET",
        "c/:conversation/designs/:artifact",
        async (request) => {
            const id = request.params.artifact!;

            await requireArtifact(request, id);

            return host.artifacts.route(request).notes(id);
        },
        options,
    );

    web.conversationRoute(
        "POST",
        "c/:conversation/designs/:artifact/comments",
        async (request) => {
            const id = request.params.artifact!;
            const meta = await requireArtifact(request, id);
            const version = request.body.version;
            const words = body(request.body.text, MAX_COMMENT);

            if (
                typeof version !== "number" ||
                !meta.versions.some((each) => each.version === version)
            ) {
                throw web.error(400, "That version is not there.");
            }

            if (words === "") {
                throw web.error(400, "Write what to change.");
            }

            const target = cleanTarget(web, request.body.target);
            const comment = await host.artifacts.route(request).add(id, version, words, target);

            changed(request.conversation.id, id);

            return { comment };
        },
        steer,
    );

    // Edit a comment's words or mark it done (or open again). Anyone who steers may resolve; the words are the author's.
    web.conversationRoute(
        "POST",
        "c/:conversation/designs/:artifact/comments/:comment",
        async (request) => {
            const id = request.params.artifact!;
            const { resolved } = request.body;
            const words =
                request.body.text === undefined ? undefined : body(request.body.text, MAX_COMMENT);

            if (resolved !== undefined && typeof resolved !== "boolean") {
                throw web.error(400, "Resolved is true or false.");
            }

            if (words === "") {
                throw web.error(400, "Write what to change.");
            }

            const comment = await host.artifacts
                .route(request)
                .edit(id, request.params.comment!, { text: words, resolved });

            changed(request.conversation.id, id);

            return { comment };
        },
        steer,
    );

    web.conversationRoute(
        "DELETE",
        "c/:conversation/designs/:artifact/comments/:comment",
        async (request) => {
            const id = request.params.artifact!;

            await host.artifacts.route(request).remove(id, request.params.comment!);
            changed(request.conversation.id, id);

            return {};
        },
        steer,
    );

    web.conversationRoute(
        "POST",
        "c/:conversation/designs/:artifact/accepted",
        async (request) => {
            const id = request.params.artifact!;

            await requireArtifact(request, id);

            const finding = request.body.id;

            if (typeof finding !== "string" || !FINDING_ID.test(finding)) {
                throw web.error(400, "Name the finding by its id.");
            }

            await host.artifacts.route(request).accept(id, finding, {
                rule: text(request.body.rule, 40),
                message: text(request.body.message, 300),
            });
            changed(request.conversation.id, id);

            return { id: finding };
        },
        steer,
    );

    web.conversationRoute(
        "DELETE",
        "c/:conversation/designs/:artifact/accepted/:finding",
        async (request) => {
            const id = request.params.artifact!;
            const finding = request.params.finding!;

            await host.artifacts.route(request).accept(id, finding, null);
            changed(request.conversation.id, id);

            return { id: finding };
        },
        steer,
    );

    // Resolve every open comment of a design at once, for after "Send to Pi".
    web.conversationRoute(
        "POST",
        "c/:conversation/designs/:artifact/resolve",
        async (request) => {
            const id = request.params.artifact!;
            const ids = request.body.ids;

            if (
                !Array.isArray(ids) ||
                ids.length > MAX_COMMENTS ||
                !ids.every((each) => typeof each === "string")
            ) {
                throw web.error(400, "Choose the comments to resolve.");
            }

            const count = await host.artifacts.route(request).resolve(id, ids);

            changed(request.conversation.id, id);

            return { resolved: count };
        },
        steer,
    );

    // This person's tweak values for the design: replaced as a whole, or cleared with null.
    web.conversationRoute(
        "POST",
        "c/:conversation/designs/:artifact/tweaks",
        async (request) => {
            const id = request.params.artifact!;

            await requireArtifact(request, id);

            const values =
                request.body.values === null ? null : cleanTweaks(web, request.body.values);

            await host.artifacts.route(request).tweak(id, values);

            return {};
        },
        steer,
    );

    // "Go back to this one": a new version that is a copy of an older one (its assets too), written in one commit. The
    // key makes a repeat of the same tap find the version it made.
    web.conversationRoute(
        "POST",
        "c/:conversation/designs/:artifact/restore",
        async (request) => {
            const id = request.params.artifact!;
            const from = request.body.version;
            const key = request.body.key;

            if (typeof from !== "number" || !Number.isSafeInteger(from)) {
                throw web.error(400, "Choose the version to go back to.");
            }

            if (typeof key !== "string" || !/^[\w-]{8,64}$/.test(key)) {
                throw web.error(400, "A restore needs a key.");
            }

            const meta = await requireArtifact(request, id);

            if (!meta.versions.some((each) => each.version === from)) {
                throw web.error(404, "That version is not there.");
            }

            const made = await host.artifacts.route(request).restore(id, from, key);

            return { version: made };
        },
        steer,
    );

    // `/design-open [artifact]`: opens the workspace in the tab of the person who ran it. A command's name needs a dash,
    // so it is not `/design`.
    web.command("design-open", {
        description: "Open the Design canvas (or the design system, with `system`)",
        args: "[artifact | system]",
        scope: "conversation",
        handler: (args, context) => {
            web.send(
                "open",
                { conversation: context.conversationId, artifact: args.trim().slice(0, 100) },
                { to: context.user.id },
            );

            return { type: "toast", level: "info", message: "Opening Design" };
        },
    });

    // Expose the live design guide (including `.pi/design/` summary) for `tool-search.ts` codemode fallback.
    web.provide(
        {
            guide: async (
                _model: unknown,
                cwd?: string,
                conversationId?: Parameters<Host["notice"]>[2],
            ) => renderDesignGuide(host, cwd, cwd, conversationId),
        },
        { capability: "design" },
    );

    // Export (`POST export`) is the agent side's; the file comes through core's download route.
    designRoutes(web, host);
    renderRoutes(web, host);
    renderSessionRoutes(web, host);
    systemRoutes(web, host);

    return extension;
}
