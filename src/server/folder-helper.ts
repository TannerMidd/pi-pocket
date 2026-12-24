/** The process that `folders.ts` starts: one read at a time (`folder-reads.ts`), each answered with a message. */
import { HttpError } from "./errors.ts";
import { loadRead } from "./folder-reads.ts";
import { type Answer, type Ask, FileUnread } from "./folders.ts";

// With nobody to tell when the server is gone: `disconnect` ends this process.
const send = (answer: Answer) => void process.send!(answer, () => {});

process.on("message", async ({ id, name, args }: Ask) => {
    try {
        const read = await loadRead(name);

        // The time limit is for the folder, not for loading the code. Sent whole before the read, which may never return.
        await new Promise<void>((resolve) => {
            process.send!({ id, started: true } satisfies Answer, () => resolve());
        });
        send({ id, value: await read(...args) });
    } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));

        send({
            id,
            error: {
                message: cause.message,
                ...(cause instanceof HttpError ? { status: cause.status } : {}),
                ...(cause instanceof FileUnread ? { unread: cause.path } : {}),
                // What callers read of an error besides: a system error's `code`, a design system's `problems`.
                more: { ...cause },
            },
        });
    }
});
// The server is gone.
process.on("disconnect", () => process.exit());
