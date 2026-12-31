/** Closed, bounded commands. The host supplies both the actor and the candidate directory at commit. */
import { randomUUID } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import type { RecordRecipient, RecordRole, RecordSharingView } from "../../types/pocket.d.ts";
import { SessionsDoc } from "./docs.ts";
import { HttpError } from "./errors.ts";
import { exact, plain, rowId } from "./record-fields.ts";
import {
    groupFits,
    nameOf,
    RecordSharing,
    role,
    sharingStamp,
    validSource,
    type Grants,
} from "./record-roles.ts";
import type { ManagedAccess } from "./record-stores.ts";
import { sessionAccess, type AppSharing } from "./sharing-docs.ts";

type Rules = AppSharing["sessions"];
// On a known object a failed shape check rules out a command, not the entire object.
const shape: (change: unknown, keys: string[]) => boolean = exact;
const denied = () => new HttpError(403, "You cannot manage that sharing here.");
const invalid = () => new HttpError(400, "Check the sharing change and its ids.");
const notFound = () => new HttpError(404, "No such place, group or eligible account.");

/** Only the owner can enumerate the directory. Managers get the owner's explicit candidates at this place. */
export function sharingView(
    module: string,
    load: string,
    scope: number | undefined,
    sharing: RecordSharing,
    request: Pick<ManagedAccess, "audience" | "directory" | "delegate" | "viewer">,
    sessions?: Rules,
    record?: { id: string; grants: Grants },
): RecordSharingView {
    const { actor, manage: owner } = request.audience;
    const { places, groups } = sharing.tree;
    const directory = request.directory?.();

    if (!directory || (record && !owner)) {
        throw denied();
    }

    const available = new Set(directory.map(({ id }) => id));
    const visible = (id: string) => owner || !!sharing.place(id, actor);
    const manages = (id: string) =>
        owner || (request.delegate && sharing.place(id, actor)?.role === "manage");
    const offered = new Set<string>();
    const stamps: string[] = [];
    const effective = (decision: (user: string) => { role: RecordRole; via: string } | undefined) =>
        directory.flatMap(({ id: user }) => {
            const access = decision(user);

            const role = request.viewer?.(user) ? ("read" as const) : access?.role;

            return access && role ? [{ user, role, via: access.via }] : [];
        });
    const view: RecordSharingView = { revision: "", owner, places: [], groups: [], recipients: [] };

    if (owner && sharing.native) {
        const native = sharing.native.tree;

        view.native = {
            places: Object.entries(native.places).map(([id, { name }]) => ({ id, name })),
            groups: Object.entries(native.groups).flatMap(([id, { name, parent }]) =>
                parent ? [] : [{ id, name }],
            ),
        };
    }

    for (const [id, place] of Object.entries(places)) {
        const access = sharing.place(id, actor);

        if (!owner && !access) {
            continue;
        }

        const item: RecordSharingView["places"][number] = {
            id,
            name: place.name,
            kind: place.kind,
            role: owner ? "manage" : request.viewer?.(actor) ? "read" : access!.role,
            ...(place.parent && visible(place.parent) ? { parent: place.parent } : {}),
        };

        if (access) {
            stamps.push(access.stamp);
        }

        if (manages(id)) {
            const candidates = place.candidates.filter((user) => owner || available.has(user));

            candidates.forEach((user) => offered.add(user));
            item.controls = {
                inherit: place.inherit,
                candidates,
                users: Object.fromEntries(
                    Object.entries(place.users)
                        .filter(([user]) => owner || candidates.includes(user))
                        .map(([user, edge]) => [user, edge.role]),
                ),
                groups: Object.fromEntries(
                    Object.entries(place.groups)
                        .filter(([group]) => owner || groups[group]?.parent === id)
                        .map(([group, edge]) => [group, edge.role]),
                ),
                ...(owner
                    ? {
                          limits: Object.fromEntries(
                              Object.entries(place.limits ?? {}).flatMap(([user, { access }]) =>
                                  access ? [[user, access]] : [],
                              ),
                          ),
                          ...(place.source ? { source: { ...place.source } } : {}),
                          effective: effective((user) => sharing.place(id, user)),
                      }
                    : {}),
            };
        }

        view.places.push(item);
    }

    for (const [id, group] of Object.entries(groups)) {
        const control = owner || (group.parent && manages(group.parent));
        const stamp = group.members[actor];

        if (!control && !stamp) {
            continue;
        }

        if (stamp) {
            stamps.push(stamp);
        }

        view.groups.push({
            id,
            name: group.name,
            ...(group.parent && visible(group.parent) ? { parent: group.parent } : {}),
            ...(control
                ? {
                      members: Object.keys(group.members).filter(
                          (user) =>
                              owner ||
                              (available.has(user) &&
                                  places[group.parent!]!.candidates.includes(user)),
                      ),
                  }
                : {}),
        });
    }

    view.recipients = directory.filter((person) => owner || offered.has(person.id));

    if (owner && sessions) {
        view.sessions = [];
        view.otherSessions = [];

        for (const [id, item] of Object.entries(sessions)) {
            if (item.module !== module) {
                view.otherSessions.push(Number(id));
                continue;
            }

            const readers: NonNullable<RecordSharingView["sessions"]>[number]["effective"] = [];

            for (const { id: user } of directory) {
                const viewer = request.viewer?.(user);
                const via = sessionAccess(sharing, item, user, !!viewer);

                if (via) {
                    readers.push({ user, role: viewer ? "read" : "edit", via });
                }
            }

            view.sessions.push({
                id: Number(id),
                place: item.place,
                direct: [...item.direct],
                effective: readers,
            });
        }
    }

    // The same graph revision applies to all of this scope's rows. A row edit uses the list revision instead.
    view.revision = sharingStamp([
        module,
        scope,
        load,
        actor,
        view,
        owner ? sharing.policy : stamps,
    ]);

    if (record) {
        const { id, grants } = record;

        view.record = {
            id,
            ...(grants.place ? { place: grants.place } : {}),
            groups: { ...grants.groups },
            effective: effective((user) => {
                const access = sharing.record(grants, user);

                return access?.role === "manage" ? { ...access, role: "edit" } : access;
            }),
        };
    }

    return view;
}

/** Which users can see a changed policy, including a last lost membership? Never broadcast an unfiltered change. */
export function changedUsers(
    before: RecordSharing,
    after: RecordSharing,
    directory: RecordRecipient[],
) {
    const users = new Set<string>();

    const stamp = (sharing: RecordSharing, actor: string) => {
        const state = sharingView("", "", undefined, sharing, {
            audience: { actor, owner: false, manage: false },
            directory: () => directory,
            delegate: true,
        });

        return state.revision;
    };

    for (const { id } of directory) {
        if (stamp(before, id) !== stamp(after, id)) {
            users.add(id);
        }
    }

    return users;
}

/** No management authority travels through a reference, a name, a service, an invite, or a tool. */
export async function changeSharing(
    tx: Tx,
    module: string,
    sharing: RecordSharing,
    request: ManagedAccess,
    change: unknown,
    sessions?: Rules,
) {
    const { actor, manage: owner, eligible } = request.audience;
    const tree = structuredClone(sharing.tree);
    const { places, groups } = tree;

    const permit = (id?: string) => {
        if (!owner && (!request.delegate || !id || sharing.place(id, actor)?.role !== "manage")) {
            throw denied();
        }
    };

    const target = (user: unknown, id?: string, remove = false): string => {
        if (
            !rowId(user) ||
            (!owner && (user === actor || !id || !places[id]?.candidates.includes(user))) ||
            (!remove && !eligible?.(user))
        ) {
            throw notFound();
        }

        return user;
    };

    if (!plain(change)) {
        throw invalid();
    }

    if ("session" in change) {
        permit();
        const session = change.session;

        if (
            !sessions ||
            typeof session !== "number" ||
            !Number.isSafeInteger(session) ||
            session < 1
        ) {
            throw invalid();
        }

        const meta = (await tx.doc(SessionsDoc)).items[String(session)];
        const rule = sessions[String(session)];

        if (!meta || meta.pip || (rule && rule.module !== module)) {
            throw notFound();
        }

        if (shape(change, ["session", "place"])) {
            const place = change.place;

            if (place === null) {
                delete sessions[String(session)];
            } else if (place === "private" || (rowId(place) && places[place])) {
                sessions[String(session)] = { module, place, direct: rule?.direct ?? [] };
            } else {
                throw notFound();
            }
        } else if (
            rule &&
            exact(change, ["session", "user", "allow"]) &&
            typeof change.allow === "boolean"
        ) {
            const user = target(change.user, undefined, !change.allow);

            rule.direct = toggle(rule.direct, user, change.allow);
        } else {
            throw invalid();
        }
    } else if ("create" in change) {
        const { parent, create } = change;

        if (
            !exact(change, ["create", "name", ...(parent === undefined ? [] : ["parent"])]) ||
            (parent !== undefined && !rowId(parent))
        ) {
            throw invalid();
        }

        permit(parent);
        const id = randomUUID();
        const name = nameOf(change.name);

        if (create === "group") {
            groups[id] = { name, ...(parent ? { parent } : {}), members: {} };
        } else if (create === "workspace" || create === "project") {
            places[id] = {
                kind: create,
                name,
                ...(parent ? { parent } : {}),
                inherit: "all",
                stamp: randomUUID(),
                users: {},
                groups: {},
                candidates: [],
            };
        } else {
            throw invalid();
        }
    } else if (exact(change, ["rename", "name"]) && rowId(change.rename)) {
        const id = change.rename;
        const item = places[id] ?? groups[id];

        permit(places[id] ? id : groups[id]?.parent);

        if (!item) {
            throw notFound();
        }

        item.name = nameOf(change.name);
    } else if (exact(change, ["remove"]) && rowId(change.remove)) {
        permit();
        const id = change.remove;

        if (!places[id] && !groups[id]) {
            throw notFound();
        }

        if (
            Object.values(sessions ?? {}).some(
                (rule) => rule.module === module && rule.place === id,
            )
        ) {
            throw new HttpError(409, "Move the sessions out of this place first.");
        }

        delete places[id];
        delete groups[id];
    } else if (
        exact(change, ["move", "parent"]) &&
        rowId(change.move) &&
        (change.parent === null || rowId(change.parent))
    ) {
        permit();
        const item = places[change.move];

        if (!item) {
            throw notFound();
        }

        if (change.parent) {
            item.parent = change.parent;
        } else {
            delete item.parent;
        }

        item.stamp = randomUUID();
    } else if (exact(change, ["inherit", "access"]) && rowId(change.inherit)) {
        permit();
        const item = places[change.inherit];
        const { access } = change;

        if (!item || (access !== "all" && access !== "none" && access !== "read")) {
            throw invalid();
        }

        item.inherit = access;
        item.stamp = randomUUID();
    } else if (exact(change, ["limit", "user", "access"]) && rowId(change.limit)) {
        permit();
        const item = places[change.limit];
        const { access } = change;

        if (
            !item ||
            (access !== null && access !== "edit" && access !== "read" && access !== "none")
        ) {
            throw invalid();
        }

        const user = target(change.user, undefined, access === null);

        if (access === null && !item.limits?.[user]) {
            throw notFound();
        }

        (item.limits ??= {})[user] = { access, stamp: randomUUID() };
    } else if (exact(change, ["bind", "source"]) && rowId(change.bind)) {
        permit();
        const item = places[change.bind];
        const { source } = change;

        if (
            !item ||
            !sharing.native ||
            (source !== null && (!validSource(source) || !sharing.canBind(source)))
        ) {
            throw notFound();
        }

        if (source === null) {
            delete item.source;
        } else {
            item.source = { ...source };
        }

        item.stamp = randomUUID();
    } else if (
        exact(change, ["candidate", "user", "allow"]) &&
        rowId(change.candidate) &&
        typeof change.allow === "boolean"
    ) {
        permit();
        const item = places[change.candidate];

        if (!item) {
            throw notFound();
        }

        item.candidates = toggle(
            item.candidates,
            target(change.user, undefined, !change.allow),
            change.allow,
        );
    } else if (
        exact(change, ["member", "user", "include"]) &&
        rowId(change.member) &&
        typeof change.include === "boolean"
    ) {
        const group = groups[change.member];

        permit(group?.parent);

        if (!group) {
            throw notFound();
        }

        const id = target(change.user, group.parent, !change.include);

        if (change.include) {
            group.members[id] = randomUUID();
        } else {
            delete group.members[id];
        }
    } else if (
        exact(change, ["roster", "users"]) &&
        rowId(change.roster) &&
        Array.isArray(change.users)
    ) {
        permit();
        const group = groups[change.roster];

        if (!group || change.users.length > 1000) {
            throw invalid();
        }

        group.members = Object.fromEntries(
            Array.from(change.users, (user) => {
                const id = target(user);

                return [id, group.members[id] ?? randomUUID()];
            }),
        );
    } else if (rowId(change.grant) && (role(change.access) || change.access === null)) {
        const { grant, access } = change;

        permit(grant);
        const place = places[grant];

        if (!place) {
            throw notFound();
        }

        let id: string;
        let edges;

        if (shape(change, ["grant", "user", "access"])) {
            id = target(change.user, grant, access === null);
            edges = place.users;
        } else if (exact(change, ["grant", "group", "access"]) && rowId(change.group)) {
            id = change.group;
            edges = place.groups;

            if (!groupFits(tree, id, grant) || (!owner && groups[id]!.parent !== grant)) {
                throw notFound();
            }
        } else {
            throw invalid();
        }

        if (!owner && (access === "manage" || edges[id]?.role === "manage")) {
            throw denied();
        }

        // An owner's import can change the full roster without changing a manager's visible revision.
        // Apply the direct-grant rule to each current member, but never block a downgrade or revocation.
        const downgrade = edges[id]?.role === "edit" && access === "read";

        if (!owner && "group" in change && access !== null && !downgrade) {
            for (const member of Object.keys(groups[id]!.members)) {
                target(member, grant);
            }
        }

        if (access === null) {
            delete edges[id];
        } else {
            edges[id] = { role: access, stamp: randomUUID() };
        }
    } else {
        throw invalid();
    }

    return new RecordSharing(tree, sharing.native);
}

function toggle(ids: string[], id: string, add: boolean) {
    return add ? [...new Set([...ids, id])] : ids.filter((user) => user !== id);
}
