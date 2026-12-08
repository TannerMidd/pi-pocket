/**
 * Who Pi works for. Each message to Pi carries its person in its request id (`requests.ts`); as messages enter, this
 * notes who wrote each one, or whose work it is, in the conversation's authors document, and who queued each
 * submission. Pi works for whoever wrote the newest message. At startup it is read back, and what a crash kept out of
 * the authors documents is recovered from Pi Durable's records.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
    ConversationId,
    Cursor,
    EntryId,
    LiveState,
    Storage,
    SubmissionId,
    SubmissionRecord,
    TaskId,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { AuthorsDoc } from "./docs.ts";
import { describe } from "./errors.ts";
import { isPeerPrincipalId } from "./peers/fence.ts";
import { type PeerRequestOp, type PeerRequestRole, requestPerson } from "./requests.ts";
import type { Room } from "./room.ts";

const context = BACKGROUND_CONTEXT;

/** A message whose person its conversation's authors document misses. */
export type Missing = { entry: EntryId; userId: string; wrote: boolean };

/** Note in an authors document who wrote an entry, or (`wrote` false) whose work it is; a note stays once made. */
function noteAuthor(
    doc: { entries: Record<string, string>; requesters?: Record<string, string> },
    entry: EntryId,
    userId: string,
    wrote: boolean,
): void {
    // A draft copies what is assigned to it: the map is read back from the draft before it changes.
    if (!wrote) {
        doc.requesters ??= {};
    }

    (wrote ? doc.entries : doc.requesters!)[String(entry)] ??= userId;
}

export class Attribution {
    readonly #app: PocketApp;
    /** The messages (`conversation:entry`) whose person is noted already: each is noted once. */
    readonly #authored = new Set<string>();
    /** Who wrote to Pi last in each conversation: whoever asked for what Pi is doing there now. */
    readonly #lastAuthor = new Map<ConversationId, string>();
    /**
     * The entry `#lastAuthor` comes from. Pi works for whoever wrote the newest message: an older one that settles
     * later (after a restart, say) does not take that back.
     */
    readonly #lastAuthorEntry = new Map<ConversationId, number>();
    /** When `#lastAuthor` is a peer principal (`peer:<linkId>`), which peer mutation op originated that turn. */
    readonly #lastPeerScope = new Map<ConversationId, PeerRequestOp>();
    /** When `#lastAuthor` is a peer principal (`peer:<linkId>`), which caller role (`person` vs `agent`) originated that turn. */
    readonly #lastPeerRole = new Map<ConversationId, PeerRequestRole>();
    /** Active peer run authority derived directly from `LiveDoc.run.inputs` so a later write cannot hijack it. */
    readonly #activePeerRun = new Map<
        ConversationId,
        {
            principalId: string;
            linkId: string;
            peerOp: PeerRequestOp;
            peerOps: readonly PeerRequestOp[];
            peerRole: PeerRequestRole;
            peerRoles: readonly PeerRequestRole[];
            /** True ONLY when EVERY active input in `LiveDoc.run.inputs` belongs to this exact `(linkId, peerRole)`. */
            exclusive: boolean;
            submissionIds: readonly string[];
            entry?: number;
        }
    >();
    /** Who sent each submission, for queued messages. Filled from commits, or looked up once when missing. */
    readonly #submitters = new Map<number, string>();
    /** Request id of each observed submission, for active-run and dispatch payer checks without extra reads. */
    readonly #requestIds = new Map<number, string>();
    /** Transcript entry id of each observed placed/settled submission. */
    readonly #submissionEntries = new Map<number, number>();
    /** The submissions whose sender was looked up already, found or not. */
    readonly #lookups = new Set<number>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /**
     * Read back at startup who Pi works for in a conversation, from its authors document and, for the messages that
     * misses, from Pi Durable's records. Returns the ones it missed, for `repair`.
     */
    async recover(
        storage: Storage,
        id: ConversationId,
        authorsDoc:
            { entries: Record<string, string>; requesters?: Record<string, string> } | undefined,
        live?: LiveState,
    ): Promise<Missing[]> {
        const known: Record<string, string> = {
            ...authorsDoc?.requesters,
            ...authorsDoc?.entries,
        };
        const { missing, peerScopes, peerRoles, writeEntries, unattributedInputs } =
            await this.#unrecordedAuthors(storage, id, known);

        for (const { entry, userId } of missing) {
            known[String(entry)] = userId;
        }

        const timeline = new Map<number, string | undefined>();

        for (const [entryKey, userId] of Object.entries(known)) {
            timeline.set(Number(entryKey), userId);
        }

        for (const entryNum of unattributedInputs) {
            timeline.set(entryNum, undefined);
        }

        const ordered = [...timeline.entries()].sort((a, b) => a[0] - b[0]);

        for (const [entryNum, userId] of ordered) {
            this.#track(
                id,
                entryNum,
                userId,
                peerScopes.get(entryNum),
                peerRoles.get(entryNum),
                writeEntries.has(entryNum),
            );
        }

        this.liveChanged(id, live);

        // Their authors are known: a message settling after the restart is not noted again.
        for (const entry of Object.keys(known)) {
            this.#authored.add(`${String(id)}:${entry}`);
        }

        return missing;
    }

    #track(
        id: ConversationId,
        entry: number,
        by: string | undefined,
        peerOp?: PeerRequestOp,
        peerRole?: PeerRequestRole,
        isWrite = false,
    ): void {
        // A once-valid peer input cannot become local (or another principal) by a later passive write.
        if (isWrite && isPeerPrincipalId(this.#lastAuthor.get(id))) {
            return;
        }

        if (entry > (this.#lastAuthorEntry.get(id) ?? -1)) {
            this.#lastAuthorEntry.set(id, entry);

            const active = this.#activePeerRun.get(id);

            if (
                !isWrite &&
                active !== undefined &&
                by !== active.principalId &&
                (active.entry === undefined || entry > active.entry)
            ) {
                this.#activePeerRun.delete(id);
            }

            if (by === undefined) {
                this.#lastAuthor.delete(id);
                this.#lastPeerScope.delete(id);
                this.#lastPeerRole.delete(id);
            } else {
                this.#lastAuthor.set(id, by);

                if (peerOp === undefined) {
                    this.#lastPeerScope.delete(id);
                    this.#lastPeerRole.delete(id);
                } else {
                    this.#lastPeerScope.set(id, peerOp);
                    this.#lastPeerRole.set(id, peerRole ?? "person");
                }
            }
        }
    }

    /** Write what `recover` found missing into the authors documents, all in one commit. */
    async repair(unrecorded: ReadonlyMap<ConversationId, readonly Missing[]>): Promise<void> {
        if (unrecorded.size > 0) {
            await this.#app.harness.commit(async (tx) => {
                for (const [id, missing] of unrecorded) {
                    const doc = await tx.doc(AuthorsDoc, id);

                    for (const { entry, userId, wrote } of missing) {
                        noteAuthor(doc, entry, userId, wrote);
                    }
                }
            }, context);
        }
    }

    /**
     * Store who wrote an entry, or (`wrote` false) whose work it is. Commit listeners may not call Session APIs, so
     * this commits right after.
     */
    #noteAuthor(
        conversationId: ConversationId,
        entry: EntryId,
        userId: string,
        wrote: boolean,
    ): void {
        setImmediate(() => {
            this.#app.harness
                .commit(
                    async (tx) =>
                        noteAuthor(await tx.doc(AuthorsDoc, conversationId), entry, userId, wrote),
                    context,
                )
                .catch((error: unknown) =>
                    this.#app.log(`author not recorded: ${describe(error)}`),
                );
        });
    }

    /**
     * Messages in a conversation whose person the authors document misses, from Pi Durable's records of them: it is
     * written just after a message enters, and a crash in between loses that.
     */
    async #unrecordedAuthors(
        storage: Storage,
        id: ConversationId,
        known: Readonly<Record<string, string>>,
    ): Promise<{
        missing: { entry: EntryId; userId: string; wrote: boolean }[];
        peerScopes: Map<number, PeerRequestOp>;
        peerRoles: Map<number, PeerRequestRole>;
        writeEntries: Set<number>;
        unattributedInputs: Set<number>;
    }> {
        const missing: { entry: EntryId; userId: string; wrote: boolean }[] = [];
        const peerScopes = new Map<number, PeerRequestOp>();
        const peerRoles = new Map<number, PeerRequestRole>();
        const writeEntries = new Set<number>();
        const unattributedInputs = new Set<number>();
        let cursor: Cursor | undefined;

        do {
            const page = await storage.scanSubmissions(
                { conversationId: id },
                256,
                cursor,
                context,
            );

            for (const record of page.items) {
                const subNum = Number(record.id);

                if (record.requestId !== undefined) {
                    this.#requestIds.set(subNum, record.requestId);
                }

                // Writes too: a `!` command Pi sees, or a note, is its person's (`shell.ts`, `Commands.note`).
                const entry = record.entry;
                const person = requestPerson(record.requestId);

                if (entry !== undefined) {
                    const entryNum = Number(entry);

                    this.#submissionEntries.set(subNum, entryNum);

                    if (record.type === "write") {
                        writeEntries.add(entryNum);
                    }

                    if (person?.peer === true) {
                        peerScopes.set(entryNum, person.peerOp);
                        peerRoles.set(entryNum, person.peerRole);
                    }

                    if (record.type === "input" && person === undefined) {
                        unattributedInputs.add(entryNum);
                    }

                    if (person !== undefined && known[String(entry)] === undefined) {
                        missing.push({ entry, userId: person.userId, wrote: person.wrote });
                    }
                }
            }

            cursor = page.next;
        } while (cursor !== undefined);

        return { missing, peerScopes, peerRoles, writeEntries, unattributedInputs };
    }

    /** A message or write to Pi was placed or settled: who sent it, and whose work it is. */
    submissionCommitted(record: SubmissionRecord): void {
        const subNum = record.id as unknown as number;

        if (record.requestId !== undefined) {
            this.#requestIds.set(subNum, record.requestId);
        }

        if (record.entry !== undefined) {
            this.#submissionEntries.set(subNum, Number(record.entry));
        }

        const person = requestPerson(record.requestId);

        if (person?.wrote === true) {
            this.#submitters.set(subNum, person.userId);
        }

        // A message's submission changes as it is placed and answered; its author is noted once, when it enters.
        // A write that is a person's (a `!` command Pi sees, a note) counts as theirs too: it speaks to Pi,
        // except it can never overwrite an active or newest peer principal.
        const key = `${record.conversationId}:${String(record.entry)}`;

        if (
            (record.type === "input" || person !== undefined) &&
            record.entry !== undefined &&
            !this.#authored.has(key)
        ) {
            const conversationId = record.conversationId;

            this.#authored.add(key);
            this.#track(
                conversationId,
                Number(record.entry),
                person?.userId,
                person?.peer === true ? person.peerOp : undefined,
                person?.peer === true ? person.peerRole : undefined,
                record.type === "write",
            );

            if (person !== undefined) {
                this.#noteAuthor(conversationId, record.entry, person.userId, person.wrote);
            }
        }
    }

    /** Keep active peer-run authority pinned directly to `LiveDoc.run.inputs`. */
    liveChanged(id: ConversationId, live: LiveState | undefined): void {
        const inputs = live?.run?.inputs;

        if (inputs === undefined || inputs.length === 0) {
            this.#activePeerRun.delete(id);

            return;
        }

        let peerPrincipal: string | undefined;
        let peerLinkId: string | undefined;
        let latestOp: PeerRequestOp | undefined;
        let latestRole: PeerRequestRole | undefined;
        let latestEntry: number | undefined;
        let exclusive = true;
        const ops = new Set<PeerRequestOp>();
        const roles = new Set<PeerRequestRole>();
        const submissionIds: string[] = [];

        for (let at = inputs.length - 1; at >= 0; at--) {
            const subNum = Number(inputs[at]);
            const person = requestPerson(this.#requestIds.get(subNum));

            submissionIds.push(String(subNum));

            if (person?.peer === true) {
                if (peerPrincipal === undefined) {
                    peerPrincipal = person.userId;
                    peerLinkId = person.linkId;
                    latestOp = person.peerOp;
                    latestRole = person.peerRole;
                    latestEntry = this.#submissionEntries.get(subNum);
                }

                if (person.userId === peerPrincipal) {
                    ops.add(person.peerOp);
                    roles.add(person.peerRole);

                    if (person.peerRole !== latestRole) {
                        exclusive = false;
                    }
                } else {
                    exclusive = false;
                }
            } else {
                exclusive = false;
            }
        }

        if (
            peerPrincipal !== undefined &&
            peerLinkId !== undefined &&
            latestOp !== undefined &&
            latestRole !== undefined
        ) {
            submissionIds.reverse();
            this.#activePeerRun.set(id, {
                principalId: peerPrincipal,
                linkId: peerLinkId,
                peerOp: latestOp,
                peerOps: [...ops],
                peerRole: latestRole,
                peerRoles: [...roles],
                exclusive,
                submissionIds: Object.freeze(submissionIds),
                ...(latestEntry === undefined ? {} : { entry: latestEntry }),
            });

            return;
        }

        this.#activePeerRun.delete(id);
    }

    /**
     * Exact active peer run info when EVERY input in `LiveDoc.run.inputs` belongs exclusively to
     * one `(linkId, role)` peer principal; undefined for idle, local, or mixed runs.
     */
    activeExclusivePeerRun(id: ConversationId):
        | {
              readonly linkId: string;
              readonly principalId: string;
              readonly role: PeerRequestRole;
              readonly submissionIds: readonly string[];
          }
        | undefined {
        const active = this.#activePeerRun.get(id);

        if (active === undefined || !active.exclusive || active.submissionIds.length === 0) {
            return undefined;
        }

        return {
            linkId: active.linkId,
            principalId: active.principalId,
            role: active.peerRole,
            submissionIds: active.submissionIds,
        };
    }

    /** Known request id of a submission from commits or startup scan, if seen. */
    requestIdOf(submissionId: number): string | undefined {
        return this.#requestIds.get(submissionId);
    }

    /**
     * Who queued a message, looked up in Pi Durable's record when this process has not seen it (after a restart).
     * Undefined for a message that is nobody's, or that is gone.
     */
    async submitter(submissionId: number): Promise<string | undefined> {
        const known = this.#submitters.get(submissionId);

        if (known !== undefined) {
            return known;
        }

        const submission = await this.#app.harness.submission(
            submissionId as unknown as SubmissionId,
            context,
        );
        const person = requestPerson((await submission?.status(context))?.requestId);

        if (person?.wrote !== true) {
            return undefined;
        }

        this.#submitters.set(submissionId, person.userId);

        return person.userId;
    }

    /** Who queued a message: `{ by }` when known. Unknown ones (from before a restart) are looked up once. */
    submitterOf(submissionId: number, room: Room): { by?: string } {
        const by = this.#submitters.get(submissionId);

        if (by !== undefined) {
            return { by };
        }

        if (!this.#lookups.has(submissionId)) {
            this.#lookups.add(submissionId);
            void this.#app.harness
                .submission(submissionId as unknown as SubmissionId, context)
                .then((submission) => submission?.status(context))
                .then((record) => {
                    const person = requestPerson(record?.requestId);

                    if (person?.wrote === true) {
                        this.#submitters.set(submissionId, person.userId);
                        room.schedule();
                    }
                })
                .catch(() => {});
        }

        return {};
    }

    /** Select captured tasks, not whole conversations. Only recovery checks work without a recorded person. */
    revokedRuns(busy: ReadonlyMap<ConversationId, TaskId>, personId?: string): TaskId[] {
        const revoked: TaskId[] = [];

        for (const [id, task] of busy) {
            const by = this.requesterOf(id);

            const allowed = this.#app.canRunAsRequester(id, by);

            if ((personId === undefined || by === personId) && !allowed) {
                revoked.push(task);
            }
        }

        return revoked;
    }

    /**
     * Who Pi works for in a conversation: the active peer run's principal when a peer run is active,
     * else the last person who wrote to it, or, for a subagent, whoever its parent worked for when
     * it sent the subagent its last message.
     */
    requesterOf(id: ConversationId): string | undefined {
        return this.#activePeerRun.get(id)?.principalId ?? this.#lastAuthor.get(id);
    }

    /** When `requesterOf(id)` is a peer principal, the peer op (`start` or `message`) that originated the turn. */
    peerScopeOf(id: ConversationId): PeerRequestOp | undefined {
        const active = this.#activePeerRun.get(id);

        if (active !== undefined) {
            return active.peerOp;
        }

        return this.#lastPeerScope.get(id);
    }

    /** All peer ops (`start` / `message`) present in the active peer run (or newest tracked peer scope). */
    peerScopesOf(id: ConversationId): readonly PeerRequestOp[] {
        const active = this.#activePeerRun.get(id);

        if (active !== undefined) {
            return active.peerOps;
        }

        const last = this.#lastPeerScope.get(id);

        return last === undefined ? [] : [last];
    }

    /** When `requesterOf(id)` is a peer principal, the caller role (`person` or `agent`) that originated the turn. */
    peerRoleOf(id: ConversationId): PeerRequestRole | undefined {
        const active = this.#activePeerRun.get(id);

        if (active !== undefined) {
            return active.peerRole;
        }

        return this.#lastPeerRole.get(id);
    }

    /** All peer caller roles (`person` / `agent`) present in the active peer run (or newest tracked peer role). */
    peerRolesOf(id: ConversationId): readonly PeerRequestRole[] {
        const active = this.#activePeerRun.get(id);

        if (active !== undefined) {
            return active.peerRoles;
        }

        const last = this.#lastPeerRole.get(id);

        return last === undefined ? [] : [last];
    }

    /** Entry number of the message that set `requesterOf(id)`, or undefined when none is tracked. */
    requesterEntryOf(id: ConversationId): number | undefined {
        return this.#activePeerRun.get(id)?.entry ?? this.#lastAuthorEntry.get(id);
    }
}
