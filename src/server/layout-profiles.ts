/** Private, bounded browser appearance choices. Only the revision travels on the event stream. */
import { randomUUID } from "node:crypto";
import { type LayoutValues, validLayout, validLayoutName } from "../../web/layout-format.js";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { HttpError } from "./errors.ts";

interface Layout {
    id: string;
    name: string;
    revision: number;
    values: LayoutValues;
}

export interface SavedLayouts {
    revision: number;
    items: Layout[];
}

/** Resolve the caller again after the body. `person` guards a tab whose cookie changed, never selects an account. */
export function layoutProfiles(app: PocketApp, user: User, change?: unknown) {
    const person = app.config.userById(user.id);

    if (!person) {
        throw new HttpError(401, "Sign in first");
    }

    const before = person.savedLayouts;
    const current = before ?? { revision: 0, items: [] };

    if (change === undefined) {
        return { person: person.id, ...current };
    }

    if (!change || typeof change !== "object" || Array.isArray(change)) {
        throw new HttpError(400, "Give a saved layout.");
    }

    const { person: expected, id, revision, name, values } = change as Record<string, unknown>;

    if (expected !== person.id) {
        throw new HttpError(403, "The account changed. Reload Pi Pocket.");
    }

    const old = current.items.find((item) => item.id === id);
    const creating = id === null && revision === null && values !== null;

    if (!creating && (!old || old.revision !== revision)) {
        throw new HttpError(409, "This layout changed elsewhere. Use the latest or save a copy.");
    }

    // A new revision even after removal. An old page can never recreate a deleted layout by saving it.
    const next: SavedLayouts = {
        revision: current.revision + 1,
        items: current.items.filter((item) => item !== old),
    };
    const key = old?.id ?? randomUUID();

    if (values !== null) {
        if (!validLayoutName(name) || !validLayout(values)) {
            throw new HttpError(400, "Use a valid name and portable layout choices.");
        }

        if (next.items.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
            throw new HttpError(400, "Choose another layout name.");
        }

        next.items.push({ id: key, revision: next.revision, name, values });

        if (next.items.length > 12 || Buffer.byteLength(JSON.stringify(next)) > 128 * 1024) {
            throw new HttpError(413, "Keep up to 12 layouts and 128 KiB in all.");
        }
    }

    person.savedLayouts = next;

    try {
        app.config.save();
    } catch (error) {
        person.savedLayouts = before;

        throw error;
    }

    for (const client of app.clients) {
        if (client.user.id === person.id) {
            client.send("layouts", next.revision);
        }
    }

    return { person: person.id, ...next, changed: key };
}
