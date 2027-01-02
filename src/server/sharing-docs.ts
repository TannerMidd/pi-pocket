/** App trees are host documents, not owned by a loaded extension. Session restrictions survive disabling it. */
import { defineDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { User } from "./config.ts";
import { HttpError } from "./errors.ts";
import { exact, plain, rowId } from "./record-fields.ts";
import { emptyTree, RecordSharing, type Tree } from "./record-roles.ts";

export type SessionRule = { module: string; place: string; direct: string[] };
export type AppSharing = { trees: Record<string, Tree>; sessions: Record<string, SessionRule> };
export const nativeTree = "@pocket";
const prefix = "module:";

export const treeKey = (module: string) => `${prefix}${module}`;
export const treeModule = (key: string) => key.slice(prefix.length);

/** Keep graph inputs detached from Durable drafts. Only an app tree can depend on People, never in reverse. */
export function appGraph(module: string, trees: AppSharing["trees"] = {}) {
    const copy = (name: string) => {
        const tree = trees[treeKey(name)];

        return tree && JSON.parse(JSON.stringify(tree));
    };

    const native = module === nativeTree ? undefined : new RecordSharing(copy(nativeTree));

    return new RecordSharing(copy(module), native);
}

export const appSharing = (): AppSharing => ({ trees: {}, sessions: {} });
export const SharingDoc = defineDoc<AppSharing>({
    kind: "pocket.sharing",
    version: 1,
    scope: "session",
    initial: appSharing,
    checkpointWhen: () => true,
});

export const conversationTree = (module: string) =>
    defineDoc<Tree>({
        kind: `pocket.record-sharing.${module}`,
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
        initial: emptyTree,
        checkpointWhen: () => true,
    });

/** A fork or linked worker must not publish private history or a private task to the whole server. */
export async function inheritSharing(tx: Tx, from: ConversationId, to: ConversationId) {
    const { sessions } = await tx.doc(SharingDoc);
    const parent = sessions[String(from)];

    if (parent) {
        sessions[String(to)] = { ...parent, direct: [...parent.direct] };
    }
}

/** A full-account guest can steer every open session. A read-only grant must never authorize steering. */
export function sessionAccess(
    tree: RecordSharing,
    rule: SessionRule,
    actor: string,
    viewer: boolean,
) {
    if (rule.direct.includes(actor)) {
        return "Direct";
    }

    const at = tree.place(rule.place, actor);

    return at && (viewer || at.role !== "read") ? at.via : undefined;
}

export class SessionSharing {
    readonly #trees = new Map<string, RecordSharing>();
    readonly #sessions: AppSharing["sessions"];

    constructor(doc: AppSharing = appSharing()) {
        if (!exact(doc, ["trees", "sessions"]) || !plain(doc.trees) || !plain(doc.sessions)) {
            throw new HttpError(409, "Cannot verify session sharing.");
        }

        this.#sessions = doc.sessions;

        for (const [key, rule] of Object.entries(doc.sessions)) {
            if (
                !/^[1-9]\d*$/.test(key) ||
                !exact(rule, ["module", "place", "direct"]) ||
                typeof rule.module !== "string" ||
                (rule.place !== "private" && !rowId(rule.place)) ||
                !Array.isArray(rule.direct) ||
                !rule.direct.every(rowId)
            ) {
                throw new HttpError(409, "Cannot verify a session restriction.");
            }

            if (!this.#trees.has(rule.module)) {
                this.#trees.set(rule.module, appGraph(rule.module, doc.trees));
            }
        }
    }

    get restricted() {
        return this.#trees.size > 0;
    }

    bound(id: string) {
        return Object.hasOwn(this.#sessions, id);
    }

    /** A policy edit can only remove access to a session that is restricted afterwards. */
    lostAccess(before: SessionSharing, user: User) {
        return Object.keys(this.#sessions).some((id) => {
            const root = Number(id) as unknown as ConversationId;

            return before.allows(user, root) && !this.allows(user, root);
        });
    }

    /** The server role remains the ceiling. A read grant must never admit a guest with steering rights. */
    allows(user: User, root: ConversationId) {
        const rule = this.#sessions[String(root)];

        return (
            !rule ||
            user.role === "owner" ||
            !!sessionAccess(this.#trees.get(rule.module)!, rule, user.id, user.role === "viewer")
        );
    }
}
