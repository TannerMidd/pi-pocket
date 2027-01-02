/** `host.sessionCleanup`: the cleanup of archived sessions, each step for the owner whose live request asks for it. */
import type { SessionCleanup, WebRequest } from "../../../types/pocket.d.ts";
import type { PocketApp } from "../app.ts";

export function sessionCleanupApi(app: PocketApp): SessionCleanup {
    const cleanup = app.sessionCleanup;
    const owner = (request: WebRequest) => app.webs.request(request, "owner").id;

    return Object.freeze({
        plan: async (request, ids) => cleanup.plan(owner(request), ids),
        cleanUp: async (request, ids) => cleanup.cleanUp(owner(request), ids),
        remove: async (request, ids) => cleanup.removeWithStats(owner(request), ids),
        startRemove: (request, ids) => cleanup.startRemove(owner(request), ids),
        job: (request) => cleanup.jobStatus(owner(request)),
        storage: async (request) => cleanup.storageStatus(owner(request)),
        schedulePurge: async (request, options) =>
            cleanup.schedulePurge(owner(request), { compact: options?.compact === true }),
        cancelPurge: (request) => cleanup.cancelPurge(owner(request)),
        worktreeInventory: async (request) =>
            cleanup.worktreeInventory(owner(request), request.signal),
        deleteKeptBranch: async (request, sessionId, commit) =>
            cleanup.deleteKeptBranch(owner(request), sessionId, commit),
        autoStatus: (request) => cleanup.autoWorktreeCleanupStatus(owner(request)),
        setAuto: (request, { enabled, idleDays }) =>
            cleanup.setAutoWorktreeCleanup(owner(request), {
                ...(enabled === undefined ? {} : { enabled }),
                ...(idleDays === undefined ? {} : { idleDays }),
            }),
        previewAuto: async (request, idleDays) =>
            cleanup.previewAutoWorktreeCleanup(owner(request), idleDays, request.signal),
    } satisfies SessionCleanup);
}
