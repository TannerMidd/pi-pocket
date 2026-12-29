/** Session cleanup: the owner removes the worktrees of archived sessions, or takes archived sessions out of the app with Pocket's own files. */
import type { Host, Web, WebRequest } from "pi-pocket";

const DAY = 24 * 60 * 60 * 1000;
/** As many sessions as one request to `host.sessionCleanup` may name. */
const MAX_SESSIONS = 500;

export default function createSessionCleanup(host: Host, web: Web) {
    const cleanup = (host as Partial<Host>).sessionCleanup;

    // A server that runs older code, which loaded this file as its checkout changed: nothing until a restart.
    if (typeof cleanup?.job !== "function") {
        return;
    }

    // The automatic cleanup runs only while a module provides this.
    web.provide({}, { capability: "session-cleanup" });

    // The owner's alone: the browser module and every route (`access` is the owner by default).
    web.client("session-cleanup");

    /** The sessions a request names by id. A change acts only on those its confirm showed. */
    const named = (request: WebRequest): unknown[] => {
        const { ids } = request.body;

        if (!Array.isArray(ids) || ids.length === 0) {
            throw web.error(400, "Choose the sessions.");
        }

        return ids;
    };

    /** The sessions a plan is for: `ids`, or every archived one not used for `olderThanDays` days. */
    const chosen = (request: WebRequest): unknown[] => {
        const { ids, olderThanDays } = request.body;

        if (ids !== undefined) {
            return named(request);
        }

        if (
            typeof olderThanDays !== "number" ||
            !Number.isInteger(olderThanDays) ||
            olderThanDays < 0 ||
            olderThanDays > 3650
        ) {
            throw web.error(400, "Say how many days old, 0 to 3650.");
        }

        const before = Date.now() - olderThanDays * DAY;

        // The oldest first, as many as one request may name.
        return request
            .sessions()
            .filter((session) => session.archived && session.updatedAt <= before)
            .sort((a, b) => a.updatedAt - b.updatedAt)
            .slice(0, MAX_SESSIONS)
            .map((session) => session.id);
    };

    web.route("GET", "job", async (request) => ({ job: cleanup.job(request) }));

    web.route("POST", "plan", async (request) => ({
        sessions: await cleanup.plan(request, chosen(request)),
        storage: await cleanup.storage(request),
        job: cleanup.job(request),
        autoCleanup: cleanup.autoStatus(request),
    }));

    web.route("POST", "worktree-inventory", async (request) => ({
        inventory: await cleanup.worktreeInventory(request),
    }));

    web.route("POST", "delete-kept-branch", async (request) => {
        const { sessionId, commit } = request.body;

        await cleanup.deleteKeptBranch(request, sessionId, commit);

        return {};
    });

    web.route("GET", "auto-cleanup", async (request) => ({
        autoCleanup: cleanup.autoStatus(request),
    }));

    web.route("POST", "auto-cleanup-preview", async (request) => ({
        preview: await cleanup.previewAuto(request, request.body.idleDays),
    }));

    web.route("POST", "auto-cleanup-config", async (request) => {
        const { enabled, idleDays } = request.body;

        return { autoCleanup: cleanup.setAuto(request, { enabled, idleDays }) };
    });

    web.route("POST", "clean-up", async (request) => ({
        outcomes: await cleanup.cleanUp(request, named(request)),
    }));

    web.route("POST", "remove", async (request) =>
        request.body.async === true
            ? { job: cleanup.startRemove(request, named(request)) }
            : cleanup.remove(request, named(request)),
    );

    web.route("POST", "schedule-purge", async (request) => ({
        scheduled: await cleanup.schedulePurge(request, { compact: request.body.compact === true }),
    }));

    web.route("POST", "cancel-purge", async (request) => cleanup.cancelPurge(request));
}
