/** Read and change sharing under RecordStores' existing module fence. Reopen authority inside the Durable commit. */
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { RecordSharingView } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import { RecordSharing, type Grants, type Tree } from "./record-roles.ts";
import type { Audience } from "./record-rows.ts";
import type { ManagedAccess, RecordBinding } from "./record-stores.ts";
import { changedUsers, changeSharing, sharingView } from "./sharing-actions.ts";
import {
    appGraph,
    conversationTree,
    nativeTree,
    SharingDoc,
    treeKey,
    treeModule,
    type AppSharing,
} from "./sharing-docs.ts";

function detach(tree?: Tree) {
    return new RecordSharing(tree && JSON.parse(JSON.stringify(tree)));
}

export async function readSharing(
    module: string,
    app: boolean,
    request: Pick<ManagedAccess, "snapshot" | "context" | "source">,
) {
    const { snapshot, context, source } = request;

    return app
        ? appGraph(module, (await snapshot(SharingDoc, context))?.trees)
        : detach(await snapshot(conversationTree(module), source!, context));
}

export async function writeSharing(module: string, app: boolean, tx: Tx, source?: ConversationId) {
    return app
        ? appGraph(module, (await tx.doc(SharingDoc)).trees)
        : detach(await tx.doc(conversationTree(module), source!));
}

export async function readAudience(
    module: string,
    binding: RecordBinding,
    access: () => ManagedAccess,
): Promise<Audience> {
    const { reader } = binding;
    const sharing = reader.grants
        ? await readSharing(module, reader.scope === "app", access())
        : undefined;

    return { ...access().audience, sharing };
}

export type SharingContext = {
    module: string;
    app: boolean;
    load: string;
    access: (write: boolean) => ManagedAccess;
};

function requireDirectory(request: ManagedAccess) {
    if (!request.directory) {
        throw new HttpError(403, "This call cannot use sharing.");
    }

    return request.directory;
}

export async function inspectSharing(
    { module, app, load, access }: SharingContext,
    record?: { id: string; grants: Grants },
) {
    const request = access(false);

    requireDirectory(request);
    const doc = app ? await request.snapshot(SharingDoc, request.context) : undefined;
    const graph = app ? appGraph(module, doc?.trees) : await readSharing(module, false, request);

    return sharingView(
        module,
        load,
        Number(request.source) || undefined,
        graph,
        access(false),
        app ? (doc?.sessions ?? {}) : undefined,
        record,
    );
}

export async function saveSharing(
    { module, app, load, access }: SharingContext,
    expected: string,
    change: unknown,
) {
    const request = access(true);
    const scope = Number(request.source) || undefined;

    requireDirectory(request);
    const result = await request.commit(async (tx) => {
        const shared = app ? await tx.doc(SharingDoc) : undefined;
        const local = app ? undefined : await tx.doc(conversationTree(module), request.source!);
        const key = treeKey(module);
        const graph = shared ? appGraph(module, shared.trees) : detach(local);
        const current = access(true);
        const sessions = shared
            ? (JSON.parse(JSON.stringify(shared.sessions)) as AppSharing["sessions"])
            : undefined;
        const candidates = JSON.stringify(requireDirectory(current)());
        const previous = sharingView(module, load, scope, graph, current, sessions);

        if (expected !== previous.revision) {
            throw new HttpError(409, "Sharing changed. Review access again.");
        }

        const next = await changeSharing(tx, module, graph, current, change, sessions);
        const fresh = access(true);
        const directory = requireDirectory(fresh);

        if (
            fresh.audience.manage !== current.audience.manage ||
            fresh.delegate !== current.delegate ||
            JSON.stringify(directory()) !== candidates
        ) {
            throw new HttpError(403, "This call cannot use sharing.");
        }

        // Notify each bound tree's own readers, including people who just lost the last path. Never
        // copy a roster into a module, or allow native deletion to strand even a disabled binding.
        const bound = new Map<string, Set<string>>();

        if (shared && module === nativeTree) {
            for (const [name, tree] of Object.entries(shared.trees)) {
                if (name === key || !Object.values(tree.places).some((item) => item.source)) {
                    continue;
                }

                const local = JSON.parse(JSON.stringify(tree)) as Tree;
                const before = new RecordSharing(local, graph);
                const after = new RecordSharing(local, next);

                bound.set(treeModule(name), changedUsers(before, after, directory()));
            }
        }

        if (shared) {
            shared.trees[key] = next.tree;
            shared.sessions = sessions!;
        } else {
            Object.assign(local!, next.tree);
        }

        const view: RecordSharingView = sharingView(module, load, scope, next, fresh, sessions);

        return { view, users: changedUsers(graph, next, directory()), bound };
    });

    return result;
}
