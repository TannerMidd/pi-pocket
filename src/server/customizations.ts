/**
 * Changes to the app that the owner asked Pi for (`apply_customization`, `extensions/customization.ts`). Pi writes a
 * drop-in or a theme, or uses the existing layout controls, in the tab that asked.
 *
 * - A new drop-in runs with the owner's rights, so it stays off until the owner taps its card. The request of that tap
 *   turns it on, as the switch in Extensions does, and its answer tells the tab what to show. The tool turns nothing on.
 * - A drop-in that is on, a theme (CSS, no code), or a layout choice needs no card. Only the submitting tab hears.
 *
 * A tab gets a hint, never a right: it chooses in its own browser, as its person can by hand.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, LiveDoc, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { SlotName } from "../../types/pocket.d.ts";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { dropInDigest, fromGallery } from "./dropin-digest.ts";
import { describe, HttpError } from "./errors.ts";
import { INVISIBLE_CLASS } from "./fence.ts";
import { clientKey, ownRequest, requestPerson } from "./requests.ts";
import type { Client } from "./room.ts";

export const CUSTOMIZATION_TOOL = "apply_customization";

/** A drop-in's file, with a name that a web part may have too. */
const FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.ts$/;
const MAX_SUMMARY = 120;
const UNSEEN = new RegExp(`[${INVISIBLE_CLASS}\\p{Zl}\\p{Zp}\\s]+`, "gu");
/** The messages whose tab is remembered: the newest, as a run that long ago has ended. */
const MAX_TURNS = 200;

type LayoutChange = {
    kind: "layout";
    slot: SlotName;
    id: string;
    action: "show" | "hide" | "earlier" | "later";
};

/** What a tab shows after a change, and what its Undo may turn off. */
export type CustomizationHint = {
    /** Whom and which session it is for: a tab that has moved on drops it. */
    personId: string;
    conversationId: number;
    title: string;
} & (
    | {
          kind: "extension";
          file: string;
          module: string;
          /** Its browser module's address, as `hello` lists it: the views are there once that one is ready. */
          url: string | null;
          /** The owner's tap turned it on, and `undo` turns it off again. */
          turnedOn: boolean;
          undo?: string;
          /** It is on, but did not load. */
          error?: string;
      }
    | { kind: "theme"; id: string; rev: string | null }
    | LayoutChange
);

export type CustomizationInput =
    | { kind: "extension"; file: string; summary: string }
    | { kind: "theme"; id: string; summary: string }
    | (LayoutChange & { summary: string });

/** A card that waits: what it asks to turn on, and what became of it, for the tool. */
type Asked = { file: string; digest: string; url?: string | null; ended?: string };
/** What a tap turned on, while its Undo may turn it off. `failed`: its first version did not load, so nothing showed. */
type TurnedOn = { undo: string; by: string; digest: string; failed: boolean };
/** An owner's message, and the tab it came from. */
type Turn = { conversationId: ConversationId; requestId: string; by: string; tab: string };

const CHANGED =
    "Its files changed while the card waited, so nothing was turned on. Finish the files, then call this again.";

function summaryLine(summary: string): string {
    const line = summary.replace(UNSEEN, " ").trim().slice(0, MAX_SUMMARY);

    if (line === "") {
        throw new Error("Say in summary what it changes, in a line.");
    }

    return line;
}

export class Customizations {
    readonly #app: PocketApp;
    /** How long the tool waits for what the owner's tabs say of the browser module. Tests make it short. */
    reportMs = 5000;
    /** By approval id. */
    readonly #asked = new Map<string, Asked>();
    readonly #turnedOn = new Map<string, TurnedOn>();
    readonly #turns = new Map<string, Turn>();

    constructor(app: PocketApp) {
        this.#app = app;
    }

    get #folder(): string {
        return join(this.#app.dataDir, "extensions");
    }

    #dropIn(file: string) {
        return this.#app.loader
            .list()
            .find((each) => each.file === file && each.source === "drop-in");
    }

    /** The owner sends a message from a tab: what Pi changes in the run that answers it shows there. */
    submitting(conversationId: ConversationId, user: User, key: string, tab: unknown): void {
        if (user.role !== "owner" || typeof tab !== "string" || tab === "" || tab.length > 64) {
            return;
        }

        const requestId = ownRequest(user.id, clientKey(key));
        const at = `${conversationId}\0${requestId}`;

        // A message sent again (a retry) stays the tab's that sent it first.
        if (this.#turns.has(at)) {
            return;
        }

        this.#turns.set(at, { conversationId, requestId, by: user.id, tab });

        if (this.#turns.size > MAX_TURNS) {
            this.#turns.delete(this.#turns.keys().next().value!);
        }
    }

    /**
     * The tab to show a change in: the one that sent each message this run answers, while it still shows the session as
     * the same person. A run that anything else is part of (a schedule, a report, another person or tab) has none: a
     * change then waits to be asked for, and no other tab gets it.
     */
    async #tab(
        conversationId: ConversationId,
        by: string,
        context: Context,
    ): Promise<Client | undefined> {
        const requests = await this.#requests(conversationId, context);
        const tabs = new Set(
            requests.map((requestId) => {
                const turn = this.#turns.get(`${conversationId}\0${requestId}`);

                return turn?.by === by ? turn.tab : undefined;
            }),
        );
        const [tab] = tabs;

        if (tabs.size !== 1 || tab === undefined || !this.#asks(conversationId, by)) {
            return undefined;
        }

        // The newest connection: a reconnect overlaps the one before for a moment.
        return [...this.#app.clients]
            .filter(
                (client) =>
                    client.id === tab &&
                    client.user.id === by &&
                    client.conversationId === conversationId,
            )
            .at(-1);
    }

    /** The request ids of what the run at work answers, which say whose each is (`requests.ts`). */
    #requests(id: ConversationId, context: Context): Promise<(string | undefined)[]> {
        return this.#app.harness.commit(async (tx) => {
            const inputs = (await tx.doc(LiveDoc, id)).run?.inputs ?? [];

            return Promise.all(inputs.map(async (each) => (await tx.submission(each))?.requestId));
        }, context);
    }

    /**
     * Whether the run answers a message that `by` wrote, and nobody else's: not one that a schedule, a watch, another
     * session, or a widget set going, though Pi works for the same person there.
     */
    async #wrote(id: ConversationId, by: string, context: Context): Promise<boolean> {
        const requests = await this.#requests(id, context);

        return (
            requests.some(
                (each) =>
                    requestPerson(each)?.wrote === true &&
                    !each!.startsWith(ownRequest(by, "widget-")),
            ) && requests.every((each) => (requestPerson(each)?.userId ?? by) === by)
        );
    }

    /** Whether Pi works for `by` here, and `by` is the owner. */
    #asks(id: ConversationId, by: string | undefined): by is string {
        const app = this.#app;

        return (
            by !== undefined &&
            app.attribution.requesterOf(id) === by &&
            app.steeringUser(id, by)?.role === "owner"
        );
    }

    /** Show a change of `kind` in the tab that asked for it, or say why not. */
    async apply(
        input: CustomizationInput,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        context: Context,
    ): Promise<string> {
        const app = this.#app;
        const id = api.conversationId;
        const by = app.attribution.requesterOf(id);
        const meta = app.sessionMeta(id);

        if (
            app.parentOf(id) !== undefined ||
            meta === undefined ||
            meta.pip !== undefined ||
            meta.linkedFrom !== undefined ||
            app.isIsolatedConversation(id)
        ) {
            throw new Error(
                "Only the session that the owner writes in can change the app. Put the file and what it does in your answer.",
            );
        }

        // The second look is for who wrote while the first one read.
        if (!this.#asks(id, by) || !(await this.#wrote(id, by, context)) || !this.#asks(id, by)) {
            throw new Error(
                "Only the owner can change the app, with a message of their own that you answer now.",
            );
        }

        if (input.kind === "layout") {
            const tab = await this.#tab(id, by, context);

            if (tab === undefined) {
                return this.#notShown("The layout change");
            }

            // Only the browser knows which items are available and which can move or hide.
            this.#send(tab, {
                personId: by,
                conversationId: Number(id),
                title: summaryLine(input.summary),
                kind: "layout",
                slot: input.slot,
                id: input.id,
                action: input.action,
            });

            return "Asked the owner's tab to change its layout. Only that browser knows whether it changed. Do not claim it did.";
        }

        return input.kind === "theme"
            ? this.#theme(input.id, id, by, context)
            : this.#extension(input, api, by, context);
    }

    async #theme(theme: string, id: ConversationId, by: string, context: Context): Promise<string> {
        const found = this.#app.themes.list(true).find((each) => each.id === theme);

        if (found === undefined || !found.usable || found.problem !== undefined) {
            throw new Error(
                found === undefined
                    ? `There is no theme ${theme}`
                    : `The theme ${theme} has a problem: ${found.problem ?? "it cannot be used"}`,
            );
        }

        const tab = await this.#tab(id, by, context);

        if (tab === undefined) {
            return this.#notShown(`The theme ${found.name}`);
        }

        this.#send(tab, {
            personId: by,
            conversationId: Number(id),
            title: found.name,
            kind: "theme",
            id: theme,
            rev: found.rev ?? null,
        });

        return `The owner's tab was told to use the theme ${found.name}, with an Undo. Later edits of it show by themselves.`;
    }

    async #extension(
        { file, summary }: Extract<CustomizationInput, { kind: "extension" }>,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        by: string,
        context: Context,
    ): Promise<string> {
        const app = this.#app;
        const id = api.conversationId;
        const module = FILE.test(file) ? this.#dropIn(file) : undefined;

        if (module === undefined) {
            throw new Error(
                `There is no drop-in extension ${file} in ${this.#folder}, or it has a built-in one's name`,
            );
        }

        if (module.enabled) {
            return this.#again(file, id, by, context);
        }

        if (fromGallery(this.#folder, file)) {
            throw new Error(
                "This one came from the gallery: the owner turns it on in Tools → Extensions.",
            );
        }

        const line = summaryLine(summary);

        const approval = `${api.taskId}:${api.callId}`;
        const asked: Asked = { file, digest: dropInDigest(this.#folder, file) };

        this.#asked.set(approval, asked);

        try {
            const answer = await app.approvals.request(
                {
                    id: approval,
                    conversationId: id,
                    taskId: api.taskId,
                    callId: api.callId,
                    tool: CUSTOMIZATION_TOOL,
                    ownerOnly: true,
                    subject: `Turn on ${file}: ${line}`,
                    reason: "It runs in Pi Pocket with your rights, and later edits of it go live.",
                    createdAt: app.now(),
                    customization: { file, title: module.title, summary: line },
                },
                context,
            );

            if (asked.ended !== undefined) {
                throw new Error(asked.ended);
            }

            if (!answer.allow || answer.userId !== by) {
                return `${file} stays off: the owner declined. Do not ask again unless they bring it up.`;
            }
        } finally {
            if (this.#asked.get(approval) === asked) {
                this.#asked.delete(approval);
            }
        }

        return this.#state(file, "The owner turned it on.", context);
    }

    /** A drop-in that is on: what is on disk now runs, and the tab that asked chooses its views. */
    async #again(file: string, id: ConversationId, by: string, context: Context): Promise<string> {
        // Not when the folder's watcher comes to it: the hint names the version that runs.
        await this.#app.reloadExtension(file).catch((error: unknown) => {
            throw new Error(`${describe(error)}. A version that ran before still runs.`);
        });

        const tab = await this.#tab(id, by, context);

        if (tab === undefined) {
            return this.#state(file, this.#notShown(file), context);
        }

        const before = this.#turnedOn.get(file);
        let undo: string | undefined;

        // The tap that turned it on showed nothing, as it did not load: its Undo comes with the version that does.
        if (before?.failed === true && before.by === by) {
            undo = this.#keep(file, by, dropInDigest(this.#folder, file), false);
        }

        this.#send(tab, this.#hint(file, id, by, { undo }));

        return this.#state(
            file,
            "The tab that asked was told to choose its views, with an Undo.",
            context,
        );
    }

    #notShown(what: string): string {
        return `${what} is ready, but not shown: the message that this answers did not come from one open tab of the owner's. Say so. When they answer from the app, call this again.`;
    }

    #send(tab: Client, hint: CustomizationHint): void {
        tab.send("customization", hint);
    }

    #hint(
        file: string,
        id: ConversationId,
        by: string,
        { undo, error }: { undo?: string; error?: string },
    ): CustomizationHint {
        return {
            personId: by,
            conversationId: Number(id),
            title: this.#dropIn(file)?.title ?? file,
            kind: "extension",
            file,
            module: file.replace(/\.ts$/, ""),
            url: error === undefined ? this.#url(file) : null,
            turnedOn: undo !== undefined,
            ...(undo === undefined ? {} : { undo }),
            ...(error === undefined ? {} : { error }),
        };
    }

    #url(file: string): string | null {
        const module = file.replace(/\.ts$/, "");
        const owner = { role: "owner" } as const;

        return this.#app.webs.clients(owner).find((each) => each.module === module)?.url ?? null;
    }

    #keep(file: string, by: string, digest: string, failed: boolean): string {
        const undo = randomUUID();

        this.#turnedOn.set(file, { undo, by, digest, failed });

        return undo;
    }

    /** What Pi reads of a drop-in that is on: the server's part, who loads it, and what the owner's tabs said so far. */
    async #state(file: string, said: string, context: Context): Promise<string> {
        const module = this.#dropIn(file);

        if (module?.enabled !== true) {
            return `${file} is off again.`;
        }

        if (module.error !== undefined) {
            return `${file} is on, but did not load: ${module.error}\nMend it, then call this again: it needs no new card.`;
        }

        const lines = [said, "Its server part loaded. Later edits go live with each save."];

        if (module.web?.access !== undefined && module.web.access !== "owner") {
            lines.push(`Other people load it too (access: ${module.web.access}).`);
        }

        if (module.web?.client !== undefined) {
            const until = Date.now() + this.reportMs;
            let browser = this.#app.loader.browserStatus(file);

            while (browser === undefined && Date.now() < until) {
                await sleep(100, undefined, { signal: context.abortSignal });
                browser = this.#app.loader.browserStatus(file);
            }

            lines.push(
                browser === undefined
                    ? "No tab of the owner's has reported on its browser part yet."
                    : browser.state === "loaded"
                      ? "Its browser part started in a tab of the owner's. Whether its views drew right is not known here."
                      : `Its browser part failed in a tab of the owner's: ${JSON.stringify(browser.failures)}`,
            );
        }

        return lines.join("\n");
    }

    /**
     * The owner tapped a new drop-in's card: turn it on, and answer what this tab shows. Everything is checked again,
     * and nothing waits between the last check and the switch.
     */
    async allow(id: string, user: User): Promise<CustomizationHint> {
        const app = this.#app;
        const request = app.approvals.all().find((each) => each.id === id);
        const asked = this.#asked.get(id);

        if (request?.customization === undefined || asked === undefined) {
            throw new HttpError(404, "That approval is no longer pending");
        }

        const refused = app.cannotAllow(user, request);

        if (refused !== undefined || !this.#asks(request.conversationId, user.id)) {
            throw new HttpError(403, refused ?? "Only the owner can allow this call.");
        }

        // One tap takes it: a second one finds nothing.
        this.#asked.delete(id);

        const { file } = asked;

        const end = (why: string): HttpError => {
            asked.ended = why;
            app.approvals.answer(id, { allow: false, by: "Pi Pocket", userId: user.id });

            return new HttpError(409, why);
        };

        const same = () => {
            try {
                return dropInDigest(this.#folder, file) === asked.digest;
            } catch {
                return false;
            }
        };

        const module = this.#dropIn(file);

        if (module === undefined || module.enabled || !same()) {
            throw end(
                module?.enabled === true
                    ? "It was turned on in Extensions meanwhile. Call this again to show it."
                    : CHANGED,
            );
        }

        let error: string | undefined;

        try {
            await app.setExtensionEnabled(user, file, true, "customization");
        } catch (failure) {
            error = describe(failure);
        }

        // Saved over while it loaded: what runs may not be what the card was for.
        if (!same()) {
            await app.setExtensionEnabled(user, file, false);

            throw end(CHANGED);
        }

        if (this.#dropIn(file)?.enabled !== true) {
            throw end("It was turned off again meanwhile.");
        }

        const undo = this.#keep(file, user.id, asked.digest, error !== undefined);
        const hint = this.#hint(file, request.conversationId, user.id, { undo, error });

        // The call can be gone (Stop): the owner's tap holds all the same.
        await app.answerApproval(id, true, user, undefined, true);

        return hint;
    }

    /** Someone turned a module on or off: an Undo from before is over. */
    switched(file: string): void {
        this.#turnedOn.delete(file);
    }

    /** Undo of a tap that turned a drop-in on: off again, unless it was switched or edited since. */
    async undo(user: User, file: string, undo: unknown): Promise<void> {
        const kept = this.#turnedOn.get(file);
        let same = false;

        if (kept !== undefined && kept.undo === undo && kept.by === user.id) {
            try {
                same = dropInDigest(this.#folder, file) === kept.digest;
            } catch {
                // It names code outside its own files now: an edit too.
            }
        }

        if (!same || this.#dropIn(file)?.enabled !== true) {
            throw new HttpError(
                409,
                `${file} changed since, so it stays as it is. Tools → Extensions turns it off.`,
            );
        }

        await this.#app.setExtensionEnabled(user, file, false);
    }
}
