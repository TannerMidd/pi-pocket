/**
 * Canonical owner-admission and live-owner request lifecycle guard for `/api/peers/*` routes.
 *
 * Ensures every owner-only peer management and relay request:
 * - synchronously admits only a live, unscoped owner with a non-empty `tokenHash` snapshot,
 * - aborts in-flight async work immediately on owner revocation or client disconnect,
 * - never leaks responses or executes post-await mutations after revocation, and
 * - cleans up `onOwnerChange` and disconnect listeners deterministically.
 */
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import { HttpError } from "../errors.ts";
import { type ApiRequest, disconnectSignal } from "./io.ts";

export interface OwnerRequestScope {
    readonly disconnectSignal: AbortSignal;
    readonly signal: AbortSignal;
    readonly isClientGone: () => boolean;
    readonly isOwnerRevoked: () => boolean;
    readonly assertLiveOwner: () => void;
    readonly dispose: () => void;
}

export function ownerRevokedHttpError(): HttpError {
    return new HttpError(401, "Sign in again.");
}

export function isLiveAdmittedOwner(app: PocketApp, admitted: User): boolean {
    if (
        admitted.role !== "owner" ||
        admitted.sessions !== undefined ||
        typeof admitted.tokenHash !== "string" ||
        admitted.tokenHash === ""
    ) {
        return false;
    }

    const live = app.config.userById(admitted.id);

    return (
        live !== undefined &&
        live.role === "owner" &&
        live.sessions === undefined &&
        live.tokenHash === admitted.tokenHash
    );
}

export function admitLiveOwner(route: ApiRequest): User {
    if (!isLiveAdmittedOwner(route.app, route.user)) {
        throw new HttpError(403, "Only the owner can do that");
    }

    // Snapshot admitted owner credentials synchronously before any await so in-place tokenHash
    // rotation on the live config User record cannot mask an authority change.
    return Object.freeze({
        ...route.user,
        tokenHash: route.user.tokenHash,
    });
}

export function createOwnerRequestScope(route: ApiRequest, admittedOwner: User): OwnerRequestScope {
    const disconnect = disconnectSignal(route.request, route.response);
    const controller = new AbortController();
    let ownerRevoked = false;
    let disposed = false;

    const abortForDisconnect = (): void => {
        if (!controller.signal.aborted) {
            controller.abort(disconnect.signal.reason);
        }
    };

    const abortForOwnerChange = (): void => {
        ownerRevoked = true;

        if (!controller.signal.aborted) {
            controller.abort(ownerRevokedHttpError());
        }
    };

    if (disconnect.signal.aborted) {
        abortForDisconnect();
    } else {
        disconnect.signal.addEventListener("abort", abortForDisconnect, { once: true });
    }

    const unsubOwner = route.app.config.onOwnerChange(abortForOwnerChange);

    if (!isLiveAdmittedOwner(route.app, admittedOwner)) {
        abortForOwnerChange();
    }

    return {
        disconnectSignal: disconnect.signal,
        signal: controller.signal,
        isClientGone: () =>
            disconnect.signal.aborted && (route.response.destroyed || route.response.writableEnded),
        isOwnerRevoked: () => ownerRevoked || !isLiveAdmittedOwner(route.app, admittedOwner),
        assertLiveOwner: () => {
            if (ownerRevoked || !isLiveAdmittedOwner(route.app, admittedOwner)) {
                throw ownerRevokedHttpError();
            }
        },
        dispose: () => {
            if (disposed) {
                return;
            }

            disposed = true;
            unsubOwner();
            disconnect.signal.removeEventListener("abort", abortForDisconnect);
            disconnect.dispose();
        },
    };
}

export async function withOwnerRequestScope<T>(
    route: ApiRequest,
    admittedOwner: User,
    fn: (scope: OwnerRequestScope) => Promise<T>,
): Promise<T | undefined> {
    const scope = createOwnerRequestScope(route, admittedOwner);

    try {
        scope.assertLiveOwner();

        return await fn(scope);
    } catch (error) {
        if (scope.isClientGone()) {
            return undefined;
        }

        if (scope.isOwnerRevoked()) {
            throw ownerRevokedHttpError();
        }

        throw error;
    } finally {
        scope.dispose();
    }
}
