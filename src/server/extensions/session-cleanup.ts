/** Session cleanup: the owner removes the worktrees of archived sessions, or takes archived sessions out of the app with Pocket's own files. */
// Types only: what it does is core's (`session-cleanup.ts`), through the host's internal `sessionCleanup`.
import type { ExtensionWeb, PocketHost, WebRequest } from "../host.ts";

const DAY = 24 * 60 * 60 * 1000;
/** As many sessions as one request to core may name (`MAX_SESSIONS` in `session-cleanup.ts`). */
const MAX_SESSIONS = 500;

export default function createSessionCleanup(host: PocketHost, web?: ExtensionWeb) {
    // A server that runs older code, which loaded this file as its checkout changed, has no cleanup: nothing until a
    // restart.
    const cleanup = (host as Partial<PocketHost>).sessionCleanup;

    if (web === undefined || typeof cleanup?.plan !== "function") {
        return;
    }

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

    web.route("GET", "job", async (request) => ({
        job: typeof cleanup.jobStatus === "function" ? cleanup.jobStatus(request.user.id) : null,
    }));

    web.route("POST", "plan", async (request) => ({
        sessions: await cleanup.plan(request.user.id, chosen(request)),
        ...(typeof cleanup.storageStatus === "function"
            ? { storage: await cleanup.storageStatus(request.user.id) }
            : {}),
        ...(typeof cleanup.jobStatus === "function"
            ? { job: cleanup.jobStatus(request.user.id) }
            : {}),
        ...(typeof cleanup.autoWorktreeCleanupStatus === "function"
            ? { autoCleanup: cleanup.autoWorktreeCleanupStatus(request.user.id) }
            : {}),
    }));

    web.route("POST", "worktree-inventory", async (request) => {
        if (typeof cleanup.worktreeInventory !== "function") {
            throw web.error(501, "Restart the server to inspect the worktree inventory.");
        }

        return {
            inventory: await cleanup.worktreeInventory(request.user.id, request.signal),
        };
    });

    web.route("POST", "delete-kept-branch", async (request) => {
        if (typeof cleanup.deleteKeptBranch !== "function") {
            throw web.error(501, "Restart the server to delete a branch.");
        }

        const { sessionId, commit } = request.body;

        await cleanup.deleteKeptBranch(request.user.id, sessionId, commit);

        return {};
    });

    // The app's bar about the old worktrees that an update released (`web/old-worktrees.js`).
    web.route("GET", "old-worktrees", async (request) => ({
        notice:
            typeof cleanup.oldReleasesNotice === "function"
                ? await cleanup.oldReleasesNotice(request.user.id)
                : undefined,
    }));
    web.route("POST", "old-worktrees-closed", async (request) => {
        cleanup.closeOldReleasesNotice?.(request.user.id);

        return {};
    });

    web.route("GET", "auto-cleanup", async (request) => {
        if (typeof cleanup.autoWorktreeCleanupStatus !== "function") {
            throw web.error(501, "Restart the server to configure automatic worktree cleanup.");
        }

        return {
            autoCleanup: cleanup.autoWorktreeCleanupStatus(request.user.id),
        };
    });

    web.route("POST", "auto-cleanup-preview", async (request) => {
        if (typeof cleanup.previewAutoWorktreeCleanup !== "function") {
            throw web.error(501, "Restart the server to preview automatic worktree cleanup.");
        }

        return {
            preview: await cleanup.previewAutoWorktreeCleanup(
                request.user.id,
                request.body.idleDays,
                request.signal,
            ),
        };
    });

    web.route("POST", "auto-cleanup-config", async (request) => {
        if (typeof cleanup.setAutoWorktreeCleanup !== "function") {
            throw web.error(501, "Restart the server to configure automatic worktree cleanup.");
        }

        return {
            autoCleanup: cleanup.setAutoWorktreeCleanup(request.user.id, {
                ...(request.body.enabled === undefined ? {} : { enabled: request.body.enabled }),
                ...(request.body.idleDays === undefined ? {} : { idleDays: request.body.idleDays }),
            }),
        };
    });

    web.route("POST", "clean-up", async (request) => ({
        outcomes: await cleanup.cleanUp(request.user.id, named(request)),
    }));

    web.route("POST", "remove", async (request) => {
        if (request.body.async === true && typeof cleanup.startRemove === "function") {
            return { job: cleanup.startRemove(request.user.id, named(request)) };
        }

        if (typeof cleanup.removeWithStats === "function") {
            return cleanup.removeWithStats(request.user.id, named(request));
        }

        return { outcomes: await cleanup.remove(request.user.id, named(request)) };
    });

    web.route("POST", "schedule-purge", async (request) => {
        if (typeof cleanup.schedulePurge !== "function") {
            throw web.error(501, "Restart the server to schedule a database purge.");
        }

        const compact = request.body.compact === true;

        return { scheduled: await cleanup.schedulePurge(request.user.id, { compact }) };
    });

    web.route("POST", "cancel-purge", async (request) => {
        if (typeof cleanup.cancelPurge !== "function") {
            throw web.error(501, "Restart the server to manage a scheduled database purge.");
        }

        return cleanup.cancelPurge(request.user.id);
    });
}
