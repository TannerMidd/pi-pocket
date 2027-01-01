/**
 * The effective role of a person or an agent on a knot: one pure decision over the live native tree of `SharingDoc` and
 * the `participate` overlays of `KnotRolesDoc`. An overlay never grants access alone: it only upgrades a live `read`
 * edge at the same place, for the same subject, with the same edge stamp. So a revoke, a re-grant, a group change, or a
 * deleted place makes an old overlay inert at once, even before it is pruned.
 */
import type { KnotGrantRole, KnotRoleOverlay, KnotRow } from "./docs.ts";
import { groupFits, type Tree } from "./record-roles.ts";

export type KnotRole = "none" | "viewer" | "participant" | "editor" | "admin";
export type KnotDecision = { readonly role: KnotRole; readonly via: string };
/** The fields of a person that the decision reads. */
export type KnotPerson = {
    readonly id: string;
    readonly role: "owner" | "guest" | "viewer";
    readonly sessions?: readonly string[];
};

export const KNOT_ROLES: readonly KnotRole[] = ["none", "viewer", "participant", "editor", "admin"];
export const KNOT_RANK: Readonly<Record<KnotRole, number>> = {
    none: 0,
    viewer: 1,
    participant: 2,
    editor: 3,
    admin: 4,
};

const NONE: KnotDecision = { role: "none", via: "" };
const SHARING_ROLE = { read: "viewer", edit: "editor", manage: "admin" } as const;

export const isKnotRole = (value: unknown): value is KnotRole =>
    typeof value === "string" && (KNOT_ROLES as readonly string[]).includes(value);
export const atLeast = (role: KnotRole, min: KnotRole) => KNOT_RANK[role] >= KNOT_RANK[min];
export const lower = (one: KnotRole, other: KnotRole): KnotRole =>
    KNOT_RANK[one] <= KNOT_RANK[other] ? one : other;

const higher = (one: KnotDecision, other: KnotDecision) =>
    KNOT_RANK[other.role] > KNOT_RANK[one.role] ? other : one;

export const overlayKey = (placeId: string, kind: "user" | "group", subject: string) =>
    `${placeId}:${kind}:${subject}`;

/**
 * Whether an overlay still matches a live `read` edge: its place exists, the edge for its subject is `read` with the
 * same stamp, and a group edge still fits its place. Membership is checked for each person, at read time.
 */
export function overlayLive(tree: Tree, overlay: KnotRoleOverlay): boolean {
    const place = Object.hasOwn(tree.places, overlay.placeId)
        ? tree.places[overlay.placeId]
        : undefined;

    if (place === undefined || overlay.role !== "participate") {
        return false;
    }

    const edges = overlay.subjectKind === "user" ? place.users : place.groups;
    const edge = Object.hasOwn(edges, overlay.subjectId) ? edges[overlay.subjectId] : undefined;

    return (
        edge?.role === "read" &&
        edge.stamp === overlay.edgeStamp &&
        (overlay.subjectKind === "user" ||
            (Object.hasOwn(tree.groups, overlay.subjectId) &&
                groupFits(tree, overlay.subjectId, overlay.placeId)))
    );
}

/** The keys of the overlays that no longer match the live tree: the ones a write prunes. */
export function staleOverlays(tree: Tree, overlays: Record<string, KnotRoleOverlay>): string[] {
    return Object.entries(overlays).flatMap(([key, overlay]) =>
        key === overlayKey(overlay.placeId, overlay.subjectKind, overlay.subjectId) &&
        overlayLive(tree, overlay)
            ? []
            : [key],
    );
}

/**
 * The role of one person at one place of the native tree, with the overlays. It follows `RecordSharing.place` step by
 * step: group edges, then what the parent passes down (`inherit`), then the person's limit, then the direct edge, which
 * no limit at the same place caps. A `participate` overlay counts only where its `read` edge counts, so `inherit: read`
 * and a `read` limit bring it back to `viewer`, and a `none` limit removes it.
 */
export function placeRole(
    tree: Tree,
    overlays: Record<string, KnotRoleOverlay>,
    placeId: string,
    userId: string,
): KnotDecision {
    const memo = new Map<string, KnotDecision>();

    const at = (id: string, depth: number): KnotDecision => {
        const place = Object.hasOwn(tree.places, id) ? tree.places[id] : undefined;

        if (place === undefined || depth > 16) {
            return NONE;
        }

        const known = memo.get(id);

        if (known !== undefined) {
            return known;
        }

        const upgrade = (kind: "user" | "group", subject: string) => {
            const overlay = overlays[overlayKey(id, kind, subject)];

            return overlay !== undefined && overlayLive(tree, overlay);
        };

        let best = NONE;

        for (const [group, edge] of Object.entries(place.groups)) {
            const roster = Object.hasOwn(tree.groups, group) ? tree.groups[group] : undefined;

            if (roster === undefined || !Object.hasOwn(roster.members, userId)) {
                continue;
            }

            if (!groupFits(tree, group, id)) {
                continue;
            }

            const role: KnotRole =
                edge.role === "read" && upgrade("group", group)
                    ? "participant"
                    : SHARING_ROLE[edge.role];

            best = higher(best, { role, via: `${roster.name} · ${place.name}` });
        }

        if (place.parent !== undefined && place.inherit !== "none") {
            const inherited = at(place.parent, depth + 1);

            if (inherited.role !== "none") {
                best = higher(best, {
                    role: place.inherit === "read" ? "viewer" : inherited.role,
                    via: inherited.via,
                });
            }
        }

        const limit = place.limits?.[userId];

        if (best.role !== "none" && limit !== undefined && limit.access !== null) {
            best =
                limit.access === "none"
                    ? NONE
                    : {
                          role: lower(best.role, SHARING_ROLE[limit.access]),
                          via: `${best.via} · ${place.name} limit: ${limit.access}`,
                      };
        }

        const direct = Object.hasOwn(place.users, userId) ? place.users[userId] : undefined;

        if (direct !== undefined) {
            const role: KnotRole =
                direct.role === "read" && upgrade("user", userId)
                    ? "participant"
                    : SHARING_ROLE[direct.role];

            best = higher(best, { role, via: place.name });
        }

        memo.set(id, best);

        return best;
    };

    return at(placeId, 0);
}

/** Whether `child` is `ancestor` or below it in the tree. */
export function within(tree: Tree, child: string, ancestor: string): boolean {
    let at: string | undefined = child;

    for (let depth = 0; at !== undefined && depth <= 16; depth++) {
        if (at === ancestor) {
            return true;
        }

        at = Object.hasOwn(tree.places, at) ? tree.places[at]!.parent : undefined;
    }

    return false;
}

export type KnotRoleInput = {
    readonly person: KnotPerson;
    readonly knot: Pick<
        KnotRow,
        "ownerId" | "placeId" | "conversationId" | "grants" | "groupGrants"
    >;
    readonly tree: Tree;
    readonly overlays: Record<string, KnotRoleOverlay>;
    /** Whether the person sees the session the knot is anchored to. */
    readonly seesConversation: (id: number) => boolean;
    /** A place below the knot's place that the person opens it through. */
    readonly through?: string;
    /**
     * The person's role at each place, kept for 1 request (a query reads many knots in the same places). Never keep it
     * across requests: roles change.
     */
    readonly places?: Map<string, KnotDecision>;
};

/**
 * One person's effective role on a knot. In order: the server owner and the knot's owner are admins; then the knot's
 * own grants and the place's roles count, the higher one wins; a place below the knot's place (`through`) passes down at
 * most `participant`; a knot anchored to a session and in no place lets whoever sees the session view it. A viewer
 * account is never more than a viewer, and a person limited to some sessions gets only the session path.
 */
export function knotRole(input: KnotRoleInput): KnotDecision {
    const { person, knot, tree, overlays } = input;

    const at = (placeId: string): KnotDecision => {
        const known = input.places?.get(placeId);

        if (known !== undefined) {
            return known;
        }

        const decision = placeRole(tree, overlays, placeId, person.id);

        input.places?.set(placeId, decision);

        return decision;
    };

    if (person.role === "owner") {
        return { role: "admin", via: "Server owner" };
    }

    if (person.sessions !== undefined) {
        return knot.placeId === undefined &&
            knot.conversationId !== undefined &&
            input.seesConversation(knot.conversationId)
            ? { role: "viewer", via: "Session" }
            : NONE;
    }

    let best = knot.ownerId === person.id ? { role: "admin" as const, via: "Owner" } : NONE;
    const direct = Object.hasOwn(knot.grants, person.id) ? knot.grants[person.id] : undefined;

    if (direct !== undefined && isKnotRole(direct)) {
        best = higher(best, { role: direct, via: "Direct" });
    }

    for (const [group, role] of Object.entries(knot.groupGrants)) {
        const roster = Object.hasOwn(tree.groups, group) ? tree.groups[group] : undefined;

        if (
            roster !== undefined &&
            Object.hasOwn(roster.members, person.id) &&
            groupFits(tree, group, knot.placeId) &&
            isKnotRole(role)
        ) {
            best = higher(best, { role, via: roster.name });
        }
    }

    if (knot.placeId !== undefined) {
        best = higher(best, at(knot.placeId));

        if (
            input.through !== undefined &&
            input.through !== knot.placeId &&
            within(tree, input.through, knot.placeId)
        ) {
            const below = at(input.through);

            best = higher(best, { role: lower(below.role, "participant"), via: below.via });
        }
    } else if (knot.conversationId !== undefined && input.seesConversation(knot.conversationId)) {
        best = higher(best, { role: "viewer", via: "Session" });
    }

    return person.role === "viewer" && atLeast(best.role, "participant")
        ? { role: "viewer", via: best.via }
        : best;
}

/**
 * The role of an agent that acts in a session: the lowest role of the person who asked and of every other person who
 * sees the session, so that no output reaches someone who could not read it. No viewer, no role.
 */
export function agentRole(requester: KnotDecision, viewers: readonly KnotDecision[]): KnotDecision {
    let role = requester.role;

    for (const viewer of viewers) {
        role = lower(role, viewer.role);
    }

    return { role, via: role === requester.role ? requester.via : "Lowest role of the session" };
}

/** Grant roles are the knot roles apart from `none`. */
export const isGrantRole = (value: unknown): value is KnotGrantRole =>
    isKnotRole(value) && value !== "none";
