/**
 * Claude models on your own Claude plan, through the Claude Code that you installed and signed in to on this computer.
 * Menu → Providers says whether it is ready. The provider is in `claude-code/provider.ts`.
 */
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Host, Web } from "pi-pocket";
import { removeFolder } from "./claude-code/process.ts";
import { CLAUDE_CODE, ClaudeCode, type Place, RESTING } from "./claude-code/provider.ts";

/** This run of the server, in the name of each folder that it makes. */
const RUN = `${process.pid}-${Math.round(performance.timeOrigin)}-`;

/** A folder for this version alone, as the one before it can still answer. A server that crashed left its own there. */
function launchFolder(parent: string): string {
    let names: string[] = [];

    try {
        names = readdirSync(parent);
    } catch {
        // None yet.
    }

    for (const name of names) {
        if (!name.startsWith(RUN)) {
            removeFolder(join(parent, name));
        }
    }

    return join(parent, RUN + randomUUID().slice(0, 8));
}

export default function createClaudeCode(host: Host, web: Web): void {
    web.settings([
        {
            name: "resting",
            label: "Sessions that stay open",
            description:
                "How many idle sessions keep their Claude Code process, about 150 MB each. The next message of another one costs more of your plan.",
            type: "number",
            default: RESTING,
            min: 1,
            max: 50,
        },
    ]);

    // A server that did not restart since an update still has the provider in itself.
    if (typeof host.registerNativeProvider !== "function") {
        return;
    }

    const claude = new ClaudeCode({
        dir: launchFolder(join(host.dataDir, "claude-code")),
        env: () => host.agentEnv(process.env),
        placeOf: async (sessionId): Promise<Place | undefined> => {
            const place = await host.requestPlace(sessionId);

            return place === undefined
                ? undefined
                : {
                      conversation: Number(place.conversationId),
                      session: Number(place.session),
                      cwd: place.folder,
                      running: () => place.running(),
                  };
        },
        resting: () => Number(web.setting("resting") ?? RESTING),
        // Not there in a server that did not restart since an update.
        told: (limits) => host.reportUsage?.(CLAUDE_CODE, limits),
    });

    web.onDispose(
        host.registerNativeProvider(claude.provider, {
            signIn: {
                check: () => claude.check(),
                about: () => claude.about,
                help: "Sign in with Claude Code itself: claude auth login",
            },
            usage: claude.usage,
            close: (reason) => (reason === "stop" ? claude.close() : claude.retire()),
        }),
    );
    web.onDispose(
        host.on("run.ended", ({ conversationId, session, outcome }) => {
            // A subagent that answered seldom gets more to do.
            if (outcome === "aborted" || conversationId !== session) {
                claude.end((place) => place.conversation === conversationId);
            }
        }),
    );

    /** Nothing more comes in a session: its process and its subagents' end, rather than wait for more. */
    const finished = (session: number) => claude.end((place) => place.session === session);

    web.onDispose(
        host.on("session.archived", ({ conversationId, archived }) => {
            if (archived) {
                finished(conversationId);
            }
        }),
    );
    web.onDispose(host.on("session.removed", ({ conversationId }) => finished(conversationId)));
    web.onDispose(host.on("session.accepted", ({ conversationId }) => finished(conversationId)));
}
