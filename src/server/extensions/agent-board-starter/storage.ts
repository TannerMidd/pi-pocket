/** The beta board stays in place. Further posts and changes go into bounded pages. */
import { defineDoc, defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import type { WebRequest } from "pi-pocket";

export type Post = {
    by: string;
    text: string;
    at: number;
    seq: number;
    source?: "discord" | "import";
    originalId?: string;
    author?: string;
    model?: string;
};
export type Thread = Post & {
    id: string;
    title: string;
    kind: string;
    area: string;
    status: string;
    decision: number;
    decisionAt?: number;
    affected: string[];
    replies: Post[];
};
export type Board = { seq: number; threads: Thread[]; pages?: number; importHash?: string };

export const BoardDoc = defineDoc<Board>({
    kind: "x.agent-board-starter.board",
    scope: "session",
    version: 1,
    initial: () => ({ seq: 0, threads: [] }),
    checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
});

// A long thread can cross a page boundary, just like two unrelated posts.
export type Item = { topic: string } & (
    | { thread: Thread }
    | { reply: Post }
    | { status: string; seq: number; at: number }
    | { affected: string }
);
type Page = { items: Item[]; bytes: number };
export const Pages = defineDocFamily<Page, null>({
    kind: "x.agent-board-starter.page",
    family: true,
    scope: "session",
    version: 1,
    initial: () => ({ items: [], bytes: 0 }),
    checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
});

const size = (items: Item[]) => Buffer.byteLength(JSON.stringify(items)) - 1;

export async function append(tx: Tx, board: Board, item: Item) {
    const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    let index = board.pages ?? 1;
    let page = await tx.doc(Pages, String(index), null);

    if (page.bytes + bytes > 600_000) {
        page = await tx.doc(Pages, String(++index), null);
    }

    board.pages = index;
    page.items.push(item);
    page.bytes += bytes;
}

export async function remove(tx: Tx, board: Board, topic: string) {
    board.threads = board.threads.filter((thread) => thread.id !== topic);
    board.seq++;

    for (let i = 1; i <= (board.pages ?? 0); i++) {
        const page = await tx.doc(Pages, String(i), null);

        if (page.items.some((item) => item.topic === topic)) {
            page.items = page.items.filter((item) => item.topic !== topic);
            page.bytes = size(page.items);
        }
    }
}

/**
 * A version without pages deletes only the root on the board, so the thread's paged activity stays behind.
 * Leave it stored and out of sight. Pages that lost no items show that the root was not on a page: only a
 * deletion takes it from the board. An imported thread, an ID the board never gave, or a root that comes
 * after its activity is something else, and still fails.
 */
function onlyDeletedRoots(
    board: Board,
    pages: Page[],
    rootless: Set<string>,
    found: Map<string, Thread>,
) {
    const deleted = [...rootless].every((topic) => {
        const seq = parseInt(topic, 36);

        return seq > 0 && seq <= board.seq && seq.toString(36) === topic && !found.has(topic);
    });

    // An emptied page counts one byte, which stays in its count until the next removal.
    return deleted && pages.every((page) => [0, 1].includes(page.bytes - size(page.items)));
}

/** Never mutate a snapshot or a stored root when joining replies, votes and decisions to it. */
export async function threads(reader: Tx | WebRequest, board: Board, imported: Thread[]) {
    const result = new Map<string, Thread>();
    const pages: Page[] = [];
    const rootless = new Set<string>();

    const add = (thread: Thread) => {
        result.set(thread.id, {
            ...thread,
            replies: [...thread.replies],
            affected: [...thread.affected],
        });
    };

    board.threads.forEach(add);
    imported.forEach(add);

    for (let i = 1; i <= (board.pages ?? 0); i++) {
        const page =
            "snapshot" in reader
                ? await reader.snapshot(Pages, String(i), reader.context)
                : await reader.doc(Pages, String(i), null);

        // A transaction gets a missing page as a new, empty one. A page in use never counts zero bytes.
        if (!page?.bytes) {
            throw new Error("A board page is missing. Reload the board.");
        }

        pages.push(page);

        for (const item of page.items) {
            if ("thread" in item) {
                add(item.thread);
                continue;
            }

            const thread = result.get(item.topic);

            if (!thread) {
                rootless.add(item.topic);
                continue;
            }

            if ("reply" in item) {
                thread.replies.push(item.reply);
            } else if ("affected" in item) {
                thread.affected.push(item.affected);
            } else {
                thread.status = item.status;
                thread.decision = item.seq;
                thread.decisionAt = item.at;
            }
        }
    }

    if (rootless.size && !onlyDeletedRoots(board, pages, rootless, result)) {
        throw new Error("The board changed. Reload it.");
    }

    // A fresh export can add older replies to a thread that already has local activity.
    for (const thread of imported) {
        result.get(thread.id)!.replies.sort((a, b) => a.at - b.at || a.seq - b.seq);
    }

    return [...result.values()];
}
