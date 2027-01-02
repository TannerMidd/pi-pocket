/**
 * The knot type `pocket.html-widget`: Saved Widget Things as knots. `ThingsDoc` stays the authority for this release, so
 * that a downgrade to beta 3 loses nothing: the adapter only projects each widget into a knot envelope, keeps its `thg_`
 * id, and asks `things.ts` for each role. Changes go through `things.ts` too, and what a widget has no place for (a place
 * in the native tree, archive, a group grant) is refused.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import type { KnotTypeSpec } from "./api/knots.ts";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import type { KnotRow, ThingRecord } from "./docs.ts";
import { HttpError } from "./errors.ts";
import type { KnotDecision } from "./knot-roles.ts";
import { isThingId } from "./things.ts";

export const WIDGET_TYPE = "pocket.html-widget";

const owner = (app: PocketApp, userId: string): User => {
    const user = app.config.userById(userId);

    if (user === undefined) {
        throw new HttpError(401, "Sign in first");
    }

    return user;
};

/** The type's declaration. Its capabilities follow the widget's own rules: participants change state, editors HTML. */
export function widgetType(app: PocketApp): KnotTypeSpec {
    return {
        name: "html-widget",
        schemaVersion: 1,
        title: "Widget",
        description: "A saved HTML widget: versioned, with shared state.",
        category: "content",
        capabilities: {
            read: { label: "Open and read", atLeast: "viewer" },
            use: { label: "Change its state", atLeast: "participant", implies: ["read"] },
            edit: { label: "Publish versions", atLeast: "editor", implies: ["use"] },
            manage: { label: "Share and delete", atLeast: "admin", implies: ["edit"] },
        },
        actions: {
            read: {
                capability: "read",
                replay: "safe",
                handler: async ({ actorId, knot }) => {
                    const { thing } = await app.things.get(owner(app, actorId), knot.id);

                    return {
                        name: thing.name,
                        ...(thing.description === undefined
                            ? {}
                            : { description: thing.description }),
                        newestVersion: thing.newestVersion,
                        versionCount: thing.versionCount,
                    };
                },
            },
            state: {
                capability: "read",
                replay: "safe",
                handler: async ({ actorId, knot }) => {
                    const state = await app.things.getState(owner(app, actorId), knot.id);

                    return { value: state.value, revision: state.revision } as JsonValue;
                },
            },
        },
        storage: { mode: "durable-state" },
    };
}

/** A widget as a knot row. Its grants stay in `ThingsDoc`: the role comes from `things.ts`, not from the row. */
export function widgetRow(record: ThingRecord): KnotRow {
    return {
        id: record.id,
        type: WIDGET_TYPE,
        schemaVersion: 1,
        name: record.name,
        ...(record.description === undefined ? {} : { description: record.description }),
        ownerId: record.ownerId,
        ...(record.conversationId === undefined ? {} : { conversationId: record.conversationId }),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        revision: record.revision,
        summary: { newestVersion: record.newestVersion, scope: record.scope },
        storageRef: { mode: "durable-state", docKey: `pocket.things/${record.id}` },
        grants: {},
        groupGrants: {},
    };
}

export class WidgetKnots {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    owns(id: string): boolean {
        return isThingId(id);
    }

    rows(): KnotRow[] {
        return Object.values(this.#app.things.committed()).map(widgetRow);
    }

    row(id: string): KnotRow | undefined {
        const items = this.#app.things.committed();

        return Object.hasOwn(items, id) ? widgetRow(items[id]!) : undefined;
    }

    /** The person's role, by the widget's own rules. A viewer account stays a viewer there too. */
    role(id: string, user: User): KnotDecision {
        const items = this.#app.things.committed();
        const record = Object.hasOwn(items, id) ? items[id] : undefined;

        if (record === undefined) {
            return { role: "none", via: "" };
        }

        const access = this.#app.things.accessOf(record, user);

        return { role: access.role, via: access.source === "none" ? "" : access.source };
    }

    async remove(user: User, id: string): Promise<void> {
        await this.#app.things.remove(user, id);
    }

    async setGrant(
        user: User,
        id: string,
        target: { readonly userId: string } | { readonly groupId: string },
        role: string,
    ): Promise<void> {
        if (!("userId" in target)) {
            throw new HttpError(409, "A widget is shared with people, not groups.");
        }

        await this.#app.things.setGrant(user, id, target.userId, role);
    }

    refuse(what: string): never {
        throw new HttpError(
            409,
            `A widget keeps its own sharing in this release: ${what} it with the widget sheet.`,
        );
    }
}
