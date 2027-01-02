/**
 * Push notifications: who hears about what, and when. Pi finished, Pi needs approval, mentions, and chat messages go
 * to the people who take part in a session, unless they are looking at it or turned that kind off.
 * Each goes through Web Push to their subscribed devices, and over the live connection to their
 * embedders (`notifyEmbedders`).
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { AuthorsDoc, ChatDoc } from "./docs.ts";
import { describe } from "./errors.ts";
import { entryText, projectEntry, snippet } from "./projection.ts";
import { span, type WaitView } from "./limit-gate.ts";
import { controlsFor } from "./surfaces/bindings.ts";
import type { Surface } from "./surfaces/types.ts";
import { DEFAULT_PREFS, type EmbedderMessage, type PushMessage, type PushPrefs } from "./push.ts";

const context = BACKGROUND_CONTEXT;

/** How long a run must stay finished before "Pi finished" is pushed: a queued follow-up often starts right away. */
const DONE_DELAY_MS = 3000;
/**
 * A call is offered for allowing from a notification only when all of it shows there, collapsed: one short line. A
 * longer one could hide its risky part below the fold; it opens the app instead. Denying is always offered.
 */
const MAX_NOTIFIED_CALL = 120;
/** Characters that break a line, are invisible, or reorder text: a call with any of them may not read as it runs. */
const DISGUISING = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export class Alerts {
    readonly #app: PocketApp;
    readonly #doneTimers = new Map<ConversationId, NodeJS.Timeout>();
    /** How many runs began in each conversation: a notice checks it is still for the run it was made for. */
    readonly #runsStarted = new Map<ConversationId, number>();
    /** Approvals already announced, so each one is pushed once. */
    #approvalIds = new Set<string>();
    /** Cards already announced, by conversation and id. */
    readonly #surfaceIds = new Set<string>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    #wantsPush(userId: string, id: ConversationId, kind: keyof PushPrefs): boolean {
        const app = this.#app;
        const user = app.config.userById(userId);

        return (
            user !== undefined &&
            app.canSee(user, id) &&
            (app.pushStore?.prefs(userId) ?? DEFAULT_PREFS)[kind] &&
            !app.watching(userId, id)
        );
    }

    /**
     * Push to one person about a conversation, unless they cannot see it, turned that kind off, or
     * are looking at it. `call` is an approval's whole call, for embedders, which show it as
     * their settings say.
     */
    async push(
        userId: string,
        id: ConversationId,
        kind: keyof PushPrefs,
        message: PushMessage,
        urgency: "normal" | "high" = "normal",
        call?: { text: string; may: boolean },
    ): Promise<void> {
        const app = this.#app;
        const store = app.pushStore;

        if (!this.#wantsPush(userId, id, kind)) {
            return;
        }

        const { approval, ...rest } = message;
        const embedded: EmbedderMessage = { ...rest, urgency };

        if (approval !== undefined) {
            embedded.approval = {
                ...approval,
                may: call?.may ?? approval.allow,
                call: call?.text ?? message.body,
            };
        }

        app.notifyEmbedders(userId, embedded);

        if (store === undefined || store.subscriptions(userId).length === 0) {
            return;
        }

        // Push services want a real contact; Apple rejects placeholders. A tunnel's https address will do.
        const subject = app.access?.url?.startsWith("https://") ? app.access.url : undefined;

        await store.notify(userId, message, {
            urgency,
            ...(subject === undefined ? {} : { subject }),
        });
    }

    /**
     * A run started or ended. "Pi finished" goes out once it has stayed finished for a moment. `failure`: the run failed
     * with this line (`app.ts` `failureText`), also when no answer of Pi's says so, as when its compaction failed.
     */
    runChanged(id: ConversationId, busy: boolean, failure?: string, aborted = false): void {
        clearTimeout(this.#doneTimers.get(id));
        this.#doneTimers.delete(id);

        // A run that started is a new one: a "finished" notice still waiting on its outcome label is for the one before.
        if (busy) {
            this.#runsStarted.set(id, (this.#runsStarted.get(id) ?? 0) + 1);
        }

        if (busy || this.#app.sessionMeta(id) === undefined || this.#quiet()) {
            return;
        }

        const timer = setTimeout(() => {
            this.#doneTimers.delete(id);
            void this.#pushDone(id, aborted, failure).catch((error: unknown) =>
                this.#app.log(`push failed: ${describe(error)}`),
            );
        }, DONE_DELAY_MS);

        timer.unref();
        this.#doneTimers.set(id, timer);
    }

    async #pushDone(id: ConversationId, aborted: boolean, failure?: string): Promise<void> {
        const app = this.#app;
        const run = this.#runsStarted.get(id) ?? 0;

        if (app.isBusy(id)) {
            return;
        }

        const conversation = await app.harness.conversation(id, context);

        if (conversation === undefined) {
            return;
        }

        const page = await conversation.entries({}, 12, undefined, context);
        const last = page.items
            .map((entry) => projectEntry(entry))
            .find((entry) => entry?.kind === "assistant");

        // A run that failed before any answer (its compaction failed, its model is gone) leaves the last answer as it
        // was: the failure says what happened, not that answer.
        if (
            failure === undefined &&
            (last?.kind !== "assistant" || last.stopReason === "aborted")
        ) {
            return;
        }

        const title = await app.conversationTitle(id);
        const failed = failure !== undefined || last?.stopReason === "error";
        const answer = last?.kind === "assistant" ? last : undefined;
        // PiP's answers open its panel, over whatever the app shows, rather than a session.
        const pip = app.sessionMeta(id)?.pip !== undefined;
        const recipients: string[] = [];

        for (const userId of await this.participants(id)) {
            // Their PiP follows this run and tells them what came of it: one notification, not two.
            if (!pip && (await app.pip.reportsOn(id, userId).catch(() => false))) {
                continue;
            }

            recipients.push(userId);
        }

        const outcome =
            !failed &&
            !aborted &&
            answer?.error === undefined &&
            answer?.stopReason === "stop" &&
            recipients.some(
                (userId) =>
                    this.#wantsPush(userId, id, "done") &&
                    (app.hasEmbedders(userId) ||
                        (app.pushStore?.subscriptions(userId).length ?? 0) > 0),
            )
                ? await app.classifyRunOutcome(
                      id,
                      answer.id,
                      answer.blocks
                          .flatMap((block) => (block.type === "text" ? [block.text] : []))
                          .join("\n"),
                  )
                : undefined;

        // The classifier took time: a run that began meanwhile (and maybe ended) is not the one this notice is for.
        if (app.isBusy(id) || (this.#runsStarted.get(id) ?? 0) !== run) {
            return;
        }

        const message: PushMessage = {
            title: pip
                ? outcome === undefined
                    ? title
                    : `${outcome} · ${title}`
                : failed
                  ? `Pi stopped with an error · ${title}`
                  : `${outcome ?? "Pi finished"} · ${title}`,
            body: snippet(
                failure ??
                    (failed
                        ? (answer?.error ?? "The model request failed.")
                        : (answer === undefined ? "" : entryText(answer)) || "Done."),
                400,
            ),
            url: pip ? "/?pip=1" : `/s/${String(id)}`,
            tag: `done-${String(id)}`,
        };

        for (const userId of recipients) {
            // A failure waits for a person: it goes out at once, also to a phone that saves its battery.
            void this.push(userId, id, "done", message, failed ? "high" : "normal");
        }
    }

    /**
     * A run began a long wait before a retry: one push to the people in its session, who may
     * want to come back at the time, or stop it. When the run ends, "Pi finished" goes as always.
     */
    limitWait(conversationId: number, view: WaitView): void {
        const app = this.#app;
        const id = conversationId as unknown as ConversationId;
        const root = app.rootOf(id);

        if (this.#quiet() || app.sessionMeta(root) === undefined) {
            return;
        }

        void (async () => {
            const title = await app.conversationTitle(root);
            const who = app.sessionMeta(root)?.pip === undefined ? "" : "PiP: ";
            const message: PushMessage = {
                title: `Waiting to retry · ${who}${title}`,
                body: snippet(
                    `${view.reason}. Pi tries again in ${span(view.until - Date.now())} and goes on by itself. Open the session to try now or stop.`,
                    400,
                ),
                url: app.sessionMeta(root)?.pip === undefined ? `/s/${String(root)}` : "/?pip=1",
                tag: `limit-${String(root)}`,
            };

            for (const userId of await this.participants(root)) {
                const user = app.config.userById(userId);

                if (user !== undefined && user.role !== "viewer") {
                    void this.push(userId, root, "limit", message);
                }
            }
        })().catch((error: unknown) => app.log(`push failed: ${describe(error)}`));
    }

    /** Work passed a hard limit: a notice in the owner's tabs, and one push to the owner, who decides what follows. */
    ownerAlert(conversationId: ConversationId, title: string, body: string): void {
        const app = this.#app;
        const root = app.rootOf(conversationId);
        const ownerId = app.config.users.find((user) => user.role === "owner")?.id;

        app.ownerNotice("warning", `${title}: ${body}`);

        if (ownerId === undefined || this.#quiet() || app.sessionMeta(root) === undefined) {
            return;
        }

        void (async () => {
            const message: PushMessage = {
                title: `${title} · ${await app.conversationTitle(root)}`,
                body: snippet(body, 400),
                url: `/s/${String(root)}`,
                tag: `stalled-${String(root)}`,
            };

            await this.push(ownerId, root, "stalled", message);
        })().catch((error: unknown) => app.log(`push failed: ${describe(error)}`));
    }

    /** New approvals go out to everyone in the session who can answer them. */
    announceApprovals(): void {
        const app = this.#app;
        const pending = app.approvals.all();
        const fresh = pending.filter((approval) => !this.#approvalIds.has(approval.id));

        this.#approvalIds = new Set(pending.map((approval) => approval.id));

        if (this.#quiet()) {
            return;
        }

        for (const approval of fresh) {
            void (async () => {
                const root = app.rootOf(approval.conversationId);
                const title = await app.conversationTitle(root);
                const call = `${approval.tool}: ${approval.subject}`;
                const shown =
                    !DISGUISING.test(approval.subject) && call.length <= MAX_NOTIFIED_CALL;
                let people = await this.participants(root);

                if (people.size === 0) {
                    people = new Set(app.config.users.map((each) => each.id));
                }

                for (const userId of people) {
                    const user = app.config.userById(userId);

                    if (
                        user === undefined ||
                        user.role === "viewer" ||
                        (approval.ownerOnly && user.role !== "owner")
                    ) {
                        continue;
                    }

                    // An ask goes to the person who answers it, and is answered in the app: its fields need typing.
                    if (approval.form !== undefined) {
                        if (app.cannotAllow(user, approval) === undefined) {
                            void this.push(
                                userId,
                                approval.conversationId,
                                "approval",
                                {
                                    title: `Pi asks you · ${title}`,
                                    body: snippet(
                                        !approval.form.fields.some((field) => field.choices)
                                            ? approval.form.title
                                            : `${approval.form.title}: ${approval.reason}`,
                                        400,
                                    ),
                                    url: `/s/${String(approval.conversationId)}`,
                                    tag: `approval-${approval.id}`,
                                },
                                "high",
                            );
                        }

                        continue;
                    }

                    // Turning code on is for its card alone: this only says that it waits.
                    const may =
                        approval.customization === undefined &&
                        approval.choice === undefined &&
                        app.cannotAllow(user, approval) === undefined;
                    const message: PushMessage = {
                        title: `Pi needs approval · ${title}`,
                        body: snippet(call, 400),
                        url: `/s/${String(approval.conversationId)}`,
                        tag: `approval-${approval.id}`,
                        approval: { id: approval.id, allow: shown && may },
                    };

                    void this.push(userId, approval.conversationId, "approval", message, "high", {
                        text: call,
                        may,
                    });
                }
            })().catch((error: unknown) => app.log(`push failed: ${describe(error)}`));
        }
    }

    /**
     * A card Pi shows and waits for (`surfaces/`): it goes to the people in the session who can act on at least one
     * control (a viewer only when the card says `anyone`). Its title is all the notification says, never its values. Each
     * card is announced once; one older than two minutes was shown before this server started, or long ago.
     */
    announceSurfaces(id: ConversationId, items: Record<string, Surface> | undefined): void {
        const app = this.#app;

        if (this.#quiet()) {
            return;
        }

        for (const surface of Object.values(items ?? {})) {
            const mark = `${String(id)}/${surface.id}`;

            if (
                surface.status !== "open" ||
                surface.wait === undefined ||
                this.#surfaceIds.has(mark) ||
                Date.now() - surface.createdAt > 120_000
            ) {
                continue;
            }

            this.#surfaceIds.add(mark);

            // A card older than two minutes is never announced, so the oldest marks can go.
            if (this.#surfaceIds.size > 1000) {
                this.#surfaceIds.delete(this.#surfaceIds.values().next().value!);
            }

            void (async () => {
                const root = app.rootOf(id);
                const title = await app.conversationTitle(root);

                for (const userId of await this.participants(root)) {
                    const user = app.config.userById(userId);

                    if (
                        user === undefined ||
                        !Object.values(controlsFor(surface, user)).includes(true)
                    ) {
                        continue;
                    }

                    void this.push(
                        userId,
                        id,
                        "approval",
                        {
                            title: `Pi needs you · ${title}`,
                            body: snippet(surface.title, 120),
                            url: `/s/${String(id)}`,
                            tag: `surface-${String(id)}-${surface.id}`,
                        },
                        "high",
                    );
                }
            })().catch((error: unknown) => app.log(`push failed: ${describe(error)}`));
        }
    }

    /**
     * Nobody can get a notification: push is off on this server, and no embedder is connected.
     */
    #quiet(): boolean {
        return this.#app.pushStore === undefined && !this.#app.hasEmbedders();
    }

    /** People who take part in a session: whoever started it, wrote to Pi, or chatted there. */
    async participants(id: ConversationId): Promise<Set<string>> {
        const app = this.#app;
        const root = app.rootOf(id);
        const people = new Set<string>();
        const createdBy = app.sessionMeta(root)?.createdBy;

        if (createdBy !== undefined) {
            people.add(createdBy);
        }

        for (const userId of Object.values(
            (await app.harness.snapshot(AuthorsDoc, root, context))?.entries ?? {},
        )) {
            people.add(userId);
        }

        for (const message of (await app.harness.snapshot(ChatDoc, root, context))?.messages ??
            []) {
            if (message.kind !== "event") {
                people.add(message.userId);
            }
        }

        return people;
    }

    close(): void {
        for (const timer of this.#doneTimers.values()) {
            clearTimeout(timer);
        }

        this.#doneTimers.clear();
    }
}
