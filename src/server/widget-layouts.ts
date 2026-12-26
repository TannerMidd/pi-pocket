/**
 * Where a person's open widgets are, on each of their devices (docs/plans/widgets-anywhere.md, section 7). The device
 * draws from its own copy; this one brings it back after a sign-out, and gives a new device something to start from.
 * Private to each person, and it holds ids and places only: never a widget's name, text, or memory.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { type DeviceWidgets, WidgetLayoutsDoc } from "./docs.ts";
import { HttpError } from "./errors.ts";
import { isThingId } from "./things.ts";
import { MAX_WATCHED } from "./widget-watch.ts";

const MAX_DEVICES = 20;
const MAX_BYTES = 32 * 1024;
const MAX_NAME = 60;
const DEVICE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Layout = { v: 1; widgets: { id: string }[] };

function layoutOf(value: unknown): Layout {
    const layout = value as Partial<Layout> | null;

    if (
        typeof layout !== "object" ||
        layout === null ||
        layout.v !== 1 ||
        !Array.isArray(layout.widgets) ||
        layout.widgets.length > MAX_WATCHED ||
        !layout.widgets.every((each) => isThingId((each as { id?: unknown } | null)?.id))
    ) {
        throw new HttpError(400, `A layout is version 1, with up to ${MAX_WATCHED} widgets.`);
    }

    if (Buffer.byteLength(JSON.stringify(layout)) > MAX_BYTES) {
        throw new HttpError(413, "This layout is too large.");
    }

    return layout as Layout;
}

function deviceOf(value: unknown): string {
    if (typeof value !== "string" || !DEVICE.test(value)) {
        throw new HttpError(400, "A device needs a UUID.");
    }

    return value;
}

const oneOf = <T extends string>(value: unknown, options: readonly T[], what: string): T => {
    if (!options.includes(value as T)) {
        throw new HttpError(400, `${what} is ${options.join(" or ")}.`);
    }

    return value as T;
};

export class WidgetLayouts {
    readonly #app: PocketApp;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** The person's devices, the one used last first. A widget they may not see now is left out. */
    async list(user: User): Promise<({ device: string } & DeviceWidgets)[]> {
        const doc = await this.#app.harness.snapshot(WidgetLayoutsDoc, BACKGROUND_CONTEXT);

        return Object.entries(doc?.users[user.id] ?? {})
            .map(([device, kept]) => {
                const layout = structuredClone(kept.layout) as unknown as Layout;

                return {
                    device,
                    ...kept,
                    layout: {
                        ...layout,
                        widgets: layout.widgets.filter(
                            ({ id }) => this.#app.things.liveAccess(id, user.id) !== undefined,
                        ),
                    } as unknown as JsonValue,
                };
            })
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    /** Whether the person has a layout anywhere: a tab with none of its own asks only then. */
    async any(user: User): Promise<boolean> {
        const doc = await this.#app.harness.snapshot(WidgetLayoutsDoc, BACKGROUND_CONTEXT);

        return Object.keys(doc?.users[user.id] ?? {}).length > 0;
    }

    async save(
        user: User,
        value: unknown,
        body: { name?: unknown; app?: unknown; form?: unknown; layout?: unknown },
    ): Promise<void> {
        const device = deviceOf(value);
        const kept = {
            name: typeof body.name === "string" ? body.name.trim().slice(0, MAX_NAME) : "",
            app: oneOf(body.app, ["web", "desktop"] as const, "app"),
            form: oneOf(body.form, ["wide", "phone"] as const, "form"),
            layout: layoutOf(body.layout) as unknown as JsonValue,
        };

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(WidgetLayoutsDoc);
            const mine = { ...doc.users[user.id] };
            const old = mine[device];

            if (old !== undefined) {
                const { updatedAt, ...was } = old;

                if (JSON.stringify(was) === JSON.stringify(kept)) {
                    return;
                }
            }

            mine[device] = { ...kept, updatedAt: this.#app.now() };
            doc.users[user.id] = Object.fromEntries(
                Object.entries(mine)
                    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
                    .slice(0, MAX_DEVICES),
            );
        }, BACKGROUND_CONTEXT);
    }

    async forgetDevice(user: User, value: unknown): Promise<void> {
        const device = deviceOf(value);

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(WidgetLayoutsDoc);

            if (doc.users[user.id]?.[device] !== undefined) {
                delete doc.users[user.id]![device];
            }
        }, BACKGROUND_CONTEXT);
    }

    /** Someone was removed: nothing of theirs stays. */
    async forget(userId: string): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(WidgetLayoutsDoc);

            if (doc.users[userId] !== undefined) {
                delete doc.users[userId];
            }
        }, BACKGROUND_CONTEXT);
    }
}
