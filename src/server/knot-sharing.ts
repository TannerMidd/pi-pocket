/**
 * Sharing of the native tree with the knot role `participate`. `SharingDoc` stays as beta 3 reads it: a `participate`
 * grant writes `read` there, through the app's own sharing command (`sharing-actions.ts`, with its checks, events, and
 * index updates), and in the same Durable commit a `KnotRolesDoc` overlay bound to that edge's new stamp. Each change on
 * this path also prunes, in that commit, each overlay that no longer matches a live edge: a revoke, a new grant, a
 * removed group, or a deleted place. A change on the app's own sheet leaves overlays alone; they are inert at once
 * (`knot-roles.ts`), and the next change here prunes them.
 */
import type { Tx } from "@earendil-works/pi-durable";
import type { RecordSharingChange, RecordSharingView } from "../../types/pocket.d.ts";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { KnotRolesDoc, type KnotRoleOverlay } from "./docs.ts";
import { HttpError } from "./errors.ts";
import { ExtensionRequest } from "./extension-request.ts";
import { mayUse } from "./extension-web.ts";
import { overlayKey, overlayLive, staleOverlays } from "./knot-roles.ts";
import { emptyTree, type Tree } from "./record-roles.ts";
import { nativeTree, SharingDoc, treeKey } from "./sharing-docs.ts";

/** A sharing change of the app, where a grant's access can also be `participate`. */
export type KnotSharingChange =
    | RecordSharingChange
    | { grant: string; user: string; access: "participate" }
    | { grant: string; group: string; access: "participate" };

export type KnotSharingView = RecordSharingView & {
    /** The live `participate` overlays that the caller manages. */
    participants: { placeId: string; user?: string; group?: string }[];
};

type Intent = { placeId: string; kind: "user" | "group"; subject: string } | undefined;

/** Prunes the stale overlays and adds the new one, inside the commit that changed `SharingDoc`. */
export async function settleOverlays(tx: Tx, intent: Intent): Promise<void> {
    const sharing = await tx.doc(SharingDoc);
    const tree: Tree = sharing.trees[treeKey(nativeTree)] ?? emptyTree();
    const roles = await tx.doc(KnotRolesDoc);

    if (intent !== undefined) {
        const place = Object.hasOwn(tree.places, intent.placeId)
            ? tree.places[intent.placeId]
            : undefined;
        const edges = intent.kind === "user" ? place?.users : place?.groups;
        const edge =
            edges !== undefined && Object.hasOwn(edges, intent.subject)
                ? edges[intent.subject]
                : undefined;

        if (edge?.role !== "read") {
            throw new HttpError(409, "Sharing changed. Review access again.");
        }

        const overlay: KnotRoleOverlay = {
            placeId: intent.placeId,
            subjectKind: intent.kind,
            subjectId: intent.subject,
            role: "participate",
            edgeStamp: edge.stamp,
        };

        roles.overlays[overlayKey(intent.placeId, intent.kind, intent.subject)] = overlay;
    }

    for (const key of staleOverlays(tree, roles.overlays)) {
        delete roles.overlays[key];
    }
}

function intentOf(change: unknown): { command: unknown; intent: Intent } {
    const given = change as Record<string, unknown> | null;

    if (
        typeof given !== "object" ||
        given === null ||
        given.access !== "participate" ||
        typeof given.grant !== "string"
    ) {
        return { command: structuredClone(change), intent: undefined };
    }

    const kind = "group" in given ? "group" : "user";
    const subject = given[kind];

    if (typeof subject !== "string") {
        throw new HttpError(400, "Check the sharing change and its ids.");
    }

    return {
        command: { ...given, access: "read" },
        intent: { placeId: given.grant, kind, subject },
    };
}

export class KnotSharing {
    readonly #app: PocketApp;
    readonly #changed: () => void;

    /** `changed` runs after each change here: streams check their roles again. */
    constructor(app: PocketApp, changed: () => void = () => {}) {
        this.#app = app;
        this.#changed = changed;
    }

    read(user: User): Promise<KnotSharingView> {
        return this.#run(user, false, (sharing) => sharing.read());
    }

    change(user: User, revision: unknown, change: unknown): Promise<KnotSharingView> {
        if (typeof revision !== "string") {
            throw new HttpError(400, "Give the revision you reviewed.");
        }

        const { command, intent } = intentOf(change);

        return this.#run(
            user,
            true,
            async (sharing) => {
                const view = await sharing.change(revision, command as RecordSharingChange);

                this.#changed();

                return view;
            },
            intent,
        );
    }

    /**
     * Grants one person or group a role at a place of the native tree: `participate`, `read`, `edit`, `manage`, or
     * `null` to remove the grant. It reads the current revision itself, so it fits a one-step call (a route, a test).
     */
    async grant(
        user: User,
        placeId: unknown,
        target: { readonly user?: unknown; readonly group?: unknown },
        access: unknown,
    ): Promise<KnotSharingView> {
        const given = typeof target === "object" && target !== null ? target : {};
        const subject =
            typeof given.user === "string"
                ? { user: given.user }
                : typeof given.group === "string"
                  ? { group: given.group }
                  : undefined;

        if (
            typeof placeId !== "string" ||
            subject === undefined ||
            (access !== null &&
                !["participate", "read", "edit", "manage"].includes(access as string))
        ) {
            throw new HttpError(
                400,
                "Give a user or a group, and access: participate, read, edit, manage, or null.",
            );
        }

        const { revision } = await this.read(user);

        return this.change(user, revision, { grant: placeId, ...subject, access });
    }

    async #run(
        user: User,
        write: boolean,
        act: (
            sharing: ReturnType<PocketApp["webs"]["stores"]["sharing"]>,
        ) => Promise<RecordSharingView>,
        intent?: Intent,
    ): Promise<KnotSharingView> {
        const app = this.#app;

        if (!mayUse(user, "view")) {
            throw new HttpError(403, "A full account is required.");
        }

        const owner = user.role === "owner";
        const scope = new ExtensionRequest(
            app,
            user.id,
            owner ? "owner" : write ? "steer" : "view",
        );

        try {
            const bindings = app.webs.recordBindings(nativeTree);

            // The app's own sharing command, with one more step in its commit: the overlays.
            const commit: typeof scope.commit = (change) =>
                scope.commit(async (tx) => {
                    const result = await change(tx);

                    await settleOverlays(tx, intent);

                    return result;
                });

            const sharing = app.webs.stores.sharing(
                {
                    module: nativeTree,
                    app: true,
                    load: `${app.boot}:${bindings[0]?.load ?? ""}`,
                    access: () => {
                        if (bindings[0] !== app.webs.recordBindings(nativeTree)[0]) {
                            throw new HttpError(409, "The module changed. Review sharing again.");
                        }

                        return app.webs.sharingAccess(scope.current(), owner, {
                            context: scope.context,
                            snapshot: scope.snapshot,
                            commit,
                        });
                    },
                },
                bindings,
            );
            const view = await act(sharing);
            const [doc, roles] = await Promise.all([
                scope.snapshot(SharingDoc, scope.context),
                scope.snapshot(KnotRolesDoc, scope.context),
            ]);
            const tree = doc?.trees[treeKey(nativeTree)] ?? emptyTree();
            const managed = new Set(
                view.places.filter((place) => owner || place.controls).map((place) => place.id),
            );

            return {
                ...view,
                participants: Object.values(roles?.overlays ?? {}).flatMap((overlay) =>
                    managed.has(overlay.placeId) && overlayLive(tree, overlay)
                        ? [
                              {
                                  placeId: overlay.placeId,
                                  [overlay.subjectKind]: overlay.subjectId,
                              },
                          ]
                        : [],
                ),
            };
        } finally {
            scope.close();
        }
    }
}
