/** The same decision for a row, a transcript audience, a workspace and a session. No caller-supplied actor. */
import { createHash } from "node:crypto";
import type { RecordRole } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import { exact, plain, rowId } from "./record-fields.ts";

export type Grants = {
    revision: string;
    users: Record<string, "read" | "edit">;
    groups?: Record<string, "read" | "edit">;
    place?: string;
};

type Edge = { role: RecordRole; stamp: string };
export type Place = {
    kind: "workspace" | "project";
    name: string;
    parent?: string;
    inherit: "all" | "read" | "none";
    stamp: string;
    users: Record<string, Edge>;
    groups: Record<string, Edge>;
    candidates: string[];
};
export type Group = { name: string; parent?: string; members: Record<string, string> };
export type Tree = { places: Record<string, Place>; groups: Record<string, Group> };
export const emptyTree = (): Tree => ({ places: {}, groups: {} });
export const sharingStamp = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function role(value: unknown): value is RecordRole {
    return value === "read" || value === "edit" || value === "manage";
}

export function nameOf(value: unknown): string {
    if (
        typeof value !== "string" ||
        !value.trim() ||
        value.length > 80 ||
        /[\p{Cc}\p{Bidi_Control}]/u.test(value)
    ) {
        throw new HttpError(400, "Use a name of 1 to 80 characters.");
    }

    return value.trim();
}

function invalid(): never {
    throw new HttpError(409, "Cannot verify sharing. Check the hierarchy and its limits.");
}

function edges(items: Record<string, Edge>) {
    return (
        plain(items) &&
        Object.entries(items).every(
            ([id, edge]) =>
                rowId(id) && exact(edge, ["role", "stamp"]) && role(edge.role) && rowId(edge.stamp),
        )
    );
}

/** A managed group can confer rights only where its managers already have management. */
export function groupFits(tree: Tree, group: string, place?: string) {
    const item = tree.groups[group];

    return !!item && (!item.parent || item.parent === place);
}

export function validateTree(tree: Tree) {
    if (
        !exact(tree, ["places", "groups"]) ||
        !plain(tree.places) ||
        !plain(tree.groups) ||
        Object.keys(tree.places).length + Object.keys(tree.groups).length > 256 ||
        Buffer.byteLength(JSON.stringify(tree)) > 512 * 1024
    ) {
        invalid();
    }

    for (const [id, group] of Object.entries(tree.groups)) {
        if (
            !rowId(id) ||
            tree.places[id] ||
            !exact(group, ["name", "members", ...(group?.parent ? ["parent"] : [])]) ||
            (group.parent && (!rowId(group.parent) || !tree.places[group.parent])) ||
            nameOf(group.name) !== group.name ||
            !plain(group.members) ||
            Object.entries(group.members).some(([user, stamp]) => !rowId(user) || !rowId(stamp))
        ) {
            invalid();
        }
    }

    for (const [id, item] of Object.entries(tree.places)) {
        if (
            !rowId(id) ||
            !exact(item, [
                "kind",
                "name",
                "inherit",
                "stamp",
                "users",
                "groups",
                "candidates",
                ...(item?.parent ? ["parent"] : []),
            ]) ||
            nameOf(item.name) !== item.name ||
            (item.kind !== "workspace" && item.kind !== "project") ||
            !["all", "read", "none"].includes(item.inherit) ||
            !rowId(item.stamp) ||
            !Array.isArray(item.candidates) ||
            !item.candidates.every(rowId) ||
            !edges(item.users) ||
            !edges(item.groups) ||
            Object.entries(item.groups).some(
                ([key, edge]) =>
                    !groupFits(tree, key, id) ||
                    (edge.role === "manage" && tree.groups[key]!.parent),
            )
        ) {
            invalid();
        }

        let at = item;

        for (let depth = 1; at.parent; depth++) {
            if (depth >= 16 || !rowId(at.parent) || !tree.places[at.parent]) {
                invalid();
            }

            at = tree.places[at.parent]!;
        }
    }
}

type Decision = { role: RecordRole; via: string; stamp: string };
const rank = { read: 1, edit: 2, manage: 3 };
const higher = (old: Decision | undefined, next: Decision) =>
    old && rank[old.role] >= rank[next.role] ? old : next;

/** One validated, detached snapshot, cached only within a read or transaction. */
export class RecordSharing {
    readonly tree: Tree;
    readonly #roles = new Map<string, Map<string, Decision | undefined>>();

    constructor(tree: Tree = emptyTree()) {
        validateTree(tree);
        this.tree = tree;
    }

    place(id: string, user: string): Decision | undefined {
        const item = this.tree.places[id];

        if (!item) {
            return undefined;
        }

        let roles = this.#roles.get(id);

        if (!roles) {
            roles = new Map();
            this.#roles.set(id, roles);
        } else if (roles.has(user)) {
            return roles.get(user);
        }

        const direct = item.users[user];
        let best: Decision | undefined = direct && { ...direct, via: item.name };

        for (const [group, edge] of Object.entries(item.groups)) {
            const roster = this.tree.groups[group]!;
            const membership = roster.members[user];

            if (membership) {
                best = higher(best, {
                    role: edge.role,
                    via: `${roster.name} · ${item.name}`,
                    stamp: edge.stamp + membership,
                });
            }
        }

        const inherited = item.parent && item.inherit !== "none" && this.place(item.parent, user);

        if (inherited) {
            best = higher(best, {
                role: item.inherit === "read" ? "read" : inherited.role,
                via: inherited.via,
                stamp: item.stamp + inherited.stamp,
            });
        }

        roles.set(user, best);

        return best;
    }

    record(item: Grants, user: string): Decision | undefined {
        const direct = item.users[user];
        let best: Decision | undefined = direct && {
            role: direct,
            via: "Direct",
            stamp: item.revision,
        };

        for (const [group, role] of Object.entries(item.groups ?? {})) {
            const roster = this.tree.groups[group];
            const stamp = roster?.members[user];

            if (stamp && groupFits(this.tree, group, item.place)) {
                best = higher(best, { role, via: roster!.name, stamp });
            }
        }

        const inherited = item.place && this.place(item.place, user);

        return inherited ? higher(best, inherited) : best;
    }

    /** Read the actual principals, not only the actor. Includes recipients of a grant that was just removed. */
    readers(item?: Grants): Record<string, "read" | "edit"> {
        if (!item) {
            return {};
        }

        const readers = { ...item.users };

        const addGroup = (group: string) => {
            for (const id of Object.keys(this.tree.groups[group]?.members ?? {})) {
                include(id);
            }
        };

        const include = (user: string) => {
            const access = this.record(item, user);

            if (access) {
                readers[user] = access.role === "read" ? "read" : "edit";
            }
        };

        for (const group of Object.keys(item.groups ?? {})) {
            addGroup(group);
        }

        let at = item.place;

        while (at) {
            const place = this.tree.places[at];

            if (!place) {
                break;
            }

            Object.keys(place.users).forEach(include);
            Object.keys(place.groups).forEach(addGroup);
            at = place.inherit === "none" ? undefined : place.parent;
        }

        return readers;
    }
}
