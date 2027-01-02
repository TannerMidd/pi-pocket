/**
 * Changes to the app that the owner asked Pi for (`apply_customization`, `extensions/customization.ts`). Pi writes a
 * drop-in or a theme, or uses the existing layout controls, in the tab that asked.
 *
 * - A new drop-in runs with the owner's rights, so it stays off until the owner taps its card. The request of that tap
 *   turns it on, as the switch in Extensions does, and its answer tells the tab what to show. The tool turns nothing on.
 * - A drop-in that is on, a theme (CSS, no code), or a layout choice needs no card. Only the submitting tab hears.
 * - The same call changes a built-in module in place, from its draft (`module-edits.ts`). The first change of a module has
 *   a card too, and so has one that reaches further than the owner allowed.
 *
 * A tab gets a hint, never a right: it chooses in its own browser, as its person can by hand.
 *
 * `stage` is for a change of several files of a drop-in that is on: they are made aside, tried, and go live in one step.
 * One that is new or off has the card of a new drop-in for it: the tap runs that very version, and it goes on only once
 * the tab that asked, not the one with the tap, found it good.
 *
 * `stageGroup` changes enabled drop-ins with optional helpers. It always has a card of its own, which names them
 * all: the tap is for exactly that change, and no other card or tap counts for it. All of them go live, or none does.
 *
 * `check` changes nothing: it only looks whether a drop-in's sources are those that run, and asks the tab that sent the
 * message whether it started that version.
 */
import { createHash, randomUUID } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { type ConversationId, LiveDoc, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { SlotName } from "../../types/pocket.d.ts";
import type { BuildPreview, BuildReceipt } from "./api/dep-builder.ts";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import type { ConfigStore, ModuleReach } from "./config.ts";
import { liveReceipt } from "./dep-receipt.ts";
import { dropInDigest, fromGallery } from "./dropin-digest.ts";
import {
    checkedSources,
    pathKey,
    sourcesDigest,
    traceDigests,
    traceNow,
    type Traced,
} from "./checked-sources.ts";
import { dropInStoreDisclosure } from "./dropin-store-review.ts";
import { ERRORS, isMember } from "./dropin-status.ts";
import { describe, HttpError } from "./errors.ts";
import { sharedHelper } from "./extension-document-imports.ts";
import {
    activation,
    appMembers,
    cardManifestLines,
    DROP_IN_FILE as FILE,
    joinLine,
    listDropIns,
    memberActivation,
    reviewSwitch,
    switchCode,
    type SwitchTarget,
    transformationKey,
    turnOnReview,
} from "./extension-switches.ts";
import { INVISIBLE_CLASS } from "./fence.ts";
import { GroupRefusal, type GroupTarget, helperOperations } from "./group-activation.ts";
import type { ApprovalRequest } from "./host.ts";
import type { StagedGroup } from "./staged-groups.ts";
import { type ModuleEdit, wider } from "./module-edits.ts";
import {
    findManifest,
    type ManifestFound,
    manifestPowers,
    readManifest,
    widerPowers,
} from "./module-manifest.ts";
import {
    applyNpm,
    type NpmAction,
    npmDetails,
    npmSource,
    prepareNpm,
    turnOn,
} from "./npm-extensions.ts";
import { STORE_HOOK, undoRestoresStore, undoStoreLines } from "./owned-store-disclosure.ts";
import { type Capture, HeldSave, type StagedClient, WiderReach } from "./reload.ts";
import {
    beginStage,
    checkStage,
    digestsOf,
    read as readOwn,
    readFirst,
    readStage,
    readUndo,
    stageHelpers,
    type Staged,
    versionOf,
} from "./staged-dropins.ts";
import { clientKey, ownRequest, requestPerson } from "./requests.ts";
import type { Client } from "./room.ts";

export const CUSTOMIZATION_TOOL = "apply_customization";

const MAX_SUMMARY = 120;
const UNSEEN = new RegExp(`[${INVISIBLE_CLASS}\\p{Zl}\\p{Zp}\\s]+`, "gu");
/** The messages whose tab is remembered: the newest, as a run that long ago has ended. */
const MAX_TURNS = 200;
const VIEW = /^view:([A-Za-z0-9][A-Za-z0-9_.:-]{0,63})$/;
const OUTCOMES = {
    rendered:
        "The requested view mounted, passed the host checks and stayed mounted for one frame. Appearance and interaction were not inspected.",
    fallback: "The requested view failed. The host fell back to the original view.",
    not_shown:
        "The requested view was selected but no new mount was confirmed, or the tab was hidden. This is not a failure.",
    not_applied: "The requested view was not applied or is no longer current.",
};

type Outcome = keyof typeof OUTCOMES;
type ViewProof = { proveView: string; nonce: string };

/** For a staged version only after publication. Older tabs ignore the nested request instead of checking a cold load. */
type StagedProof = ViewProof & { boot: string; waitMs: number };

/** What a tab may answer to a check of a running drop-in. No answer names an address, a reason, or another tab. */
const ANSWERS = ["ready", "not_ready", "wrong_url", "not_applied", "unknown"] as const;
const CHECKS = {
    ready: "At both looks, the files on disk were the ones that run, and the tab that asked had started that version. This does not show whose edit it is, how it looks, or that it works.",
    stale: "The files on disk are not the ones that run, or they changed during the check. A save takes about a second to go live.",
    not_ready: "The tab that asked is hidden, or its copy still loads or failed.",
    wrong_url: "The tab that asked still has another version.",
    not_applied:
        "The tab that asked left the session, runs without extensions, or got a newer check.",
    unknown:
        "There is no current answer, or it cannot be sure, such as for a page that is open since before the server's last start. Say: source checked, requesting tab unverified. Do not use another tab's report instead.",
};

type Checked = keyof typeof CHECKS;

/** What a tab may answer when it tries a staged version that is not live, and then once that one is. */
const TRIED = {
    prepared: "",
    import: "its browser module did not import. Check its files with node --check",
    api: "the pocketApi of its browser module is not a version that this Pi Pocket loads",
    "default-export": "its browser module has no default export function",
    registration: "its browser module declares something that this app or its users cannot take",
    setup: "its default export threw as it was tried in the tab that asked",
    blocked:
        "its setup calls something that cannot be tried before the version is live. Do that later, from a component or an action, or edit the drop-in in place",
    waits: "its setup did not finish in time in the tab that asked",
    not_applied:
        "the tab that asked left the session, runs without extensions, or has another version",
    unknown: "the tab that asked did not say in time whether its browser part starts",
};
const STARTED = ["started", "failed", "not_applied", "unknown"] as const;

type Tried = keyof typeof TRIED;
type Started = (typeof STARTED)[number];

/**
 * What exactly the tab refused in a `pocketService`, by its code (`web/service-versions.js`), in words of this file. `of`
 * names a method, `in` a version of the contract.
 */
const SERVICE: Record<string, (of: string, version: string) => string> = {
    declaration: () =>
        "its pocketService is not an object of plain fields: version, contracts, methods and accepts",
    contract: () => "a contract of its pocketService does not list each method as name: true",
    current: () => "its pocketService has no contract for its own version",
    version: () => "its pocketService has a contract with a number that is not 1 up to its version",
    method: (of) => `its pocketService has no plain synchronous function for ${of} in methods`,
    "undeclared-method": () =>
        "its pocketService has a method that its current contract does not list",
    adapter: (_, version) =>
        `its pocketService has no accepts for ${version}: map each of its methods, or give null to withdraw it`,
    mapping: (of, version) =>
        `its pocketService does not map ${of} in the accepts of ${version}. Give it { to, args }, or give null for the whole of that version to withdraw it`,
    "mapping-to": (of, version) =>
        `in its pocketService, the accepts of ${version} map ${of} to a method that is not in methods`,
    "mapping-args": (of, version) =>
        `in its pocketService, the accepts of ${version} have no plain synchronous args function for ${of}`,
    "mapping-result": (of, version) =>
        `in its pocketService, the accepts of ${version} have a result for ${of} that is not a plain synchronous function`,
    "undeclared-mapping": (_, version) =>
        `in its pocketService, the accepts of ${version} map a method that its contract does not list`,
    "undeclared-adapter": () => "its pocketService accepts a version that it has no contract for",
    changed: (_, version) =>
        `its pocketService lists other methods for ${version} than the version that runs. Keep that contract, and add a new one`,
};
/** What a setup can wait for that comes only once the version is live, and what it cannot call before. */
const WAITS = ["api", "settings", "preferences", "messages", "reveal", "style", "pip"];
const BLOCKED: Record<string, string> = {
    use: "It called a method of what pocket.use gave",
    resolveService: "It called a method of what pocket.resolveService gave",
};
const METHOD = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;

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
          /** Only the exact submitting connection gets this pair. Neither field grants any action. */
          proveView?: string;
          nonce?: string;
          stagedProof?: StagedProof;
          /** The owner's tap turned it on, and `undo` turns it off again. */
          turnedOn: boolean;
          undo?: string;
          /** It is on, but did not load. */
          error?: string;
          /** It changed a built-in module in place: Undo names this version. `first`: the installed one ran before. */
          edit?: { revision: string; first: boolean };
      }
    | { kind: "extension_disabled"; file: string; undo: string }
    | {
          /** 1 change of a whole app (design §2.4): its members, and whether this tab takes its look. */
          kind: "app";
          /** The member whose route takes the Undo (`npmUndo`). */
          file: string;
          look: boolean;
          turnedOn: boolean;
          members: { file: string; module: string; url: string | null }[];
          /** None: this change has no Undo. */
          undo?: string;
          /** Its Undo puts an owned store back to its snapshot: the notice says so, and the Undo asks with a card. */
          restoresStore: boolean;
      }
    | {
          /** The Undo `undo` of an app change, or of an npm or build update, ended after the notice's answer: done, or not, and why (`error`). */
          kind: "app_undone";
          file: string;
          undo: string;
          error?: string;
      }
    | { kind: "theme"; id: string; rev: string | null }
    | LayoutChange
);

/**
 * A question to a tab, not a change: a kind of its own, so that a tab from before it (`live-apply.js`) ignores it
 * rather than choose views or end an Undo.
 */
export type ExtensionCheckHint = {
    kind: "extension_check";
    personId: string;
    conversationId: number;
    file: string;
    module: string;
    url: string;
    /** This run of the server: a tab that imported the module in an earlier one can have other files (`app.boot`). */
    boot: string;
    nonce: string;
};

/**
 * A staged version that is not live, for the tab that asked: could its browser module start there? Then, with `live`,
 * whether it did. A kind of its own, which an older tab ignores.
 */
export type ExtensionCandidateHint = {
    kind: "extension_candidate";
    personId: string;
    conversationId: number;
    file: string;
    module: string;
    /** The row that the tab's list has for it once it is live. */
    entry: { module: string; title: string; url: string; tools: string[]; reports: true } & {
        preferences?: true;
    };
    /** The address of the version that runs. */
    replaces: string | null;
    /** How long the server waits for the answer, in ms. The tab tries nothing after it. */
    waitMs?: number;
    live?: true;
    /** Only with `live`, for an enabled update. Separate nonce; never answers the trial or startup question. */
    stagedProof?: StagedProof;
    boot: string;
    nonce: string;
};

/** A version that the tab set up does not go live: the tab puts it away. */
export type ExtensionCandidateEnd = {
    kind: "extension_candidate_end";
    module: string;
    url: string;
};

export type CustomizationInput =
    | {
          kind: "extension";
          file: string;
          id?: string;
          action?: "undo" | "original";
          transformation?: string;
          summary: string;
      }
    | { kind: "theme"; id: string; summary: string }
    | (LayoutChange & { summary: string });

/** A card that waits: what it asks to turn on, and what became of it, for the tool. */
type Asked = {
    file: string;
    digest: string;
    ended?: string;
    npm?: NpmAction;
    /** A machine build's card (`dep-builder.ts`). */
    build?: "lockfile" | "artifacts" | "combined";
    /** The card of a staged Undo that puts an owned store back to its snapshot. `digest` is `undoDigest` of it. */
    storeUndo?: true;
    transformation?: string;
    /** The card's line that names the app that it joins (`joinLine`): the tap holds only while it is the same. */
    join?: string;
    disable?: {
        from: Turn;
        target: SwitchTarget;
        plan: ReturnType<typeof reviewSwitch>;
        signal?: AbortSignal;
        result?: Promise<string>;
    };
    check?: ViewCheck;
    /** What the depth hooks said on the card (`LoaderHook.reviewLines`), one per line: the tap checks it again. */
    review?: string;
    /** `file` is the journal key. Bind a fresh card to its owner, call and exact visit. */
    group?: {
        binding: string;
        undo: boolean;
        /** The tab that asked: only it can allow the change, and it tries the browser parts. */
        from: Turn;
        signal?: AbortSignal;
        live: PromiseWithResolvers<{ said: string } | { error: string }>;
    };
    /** 1 change of a whole app. `digest` is the plan's. */
    app?: {
        plan: AppPlan;
        /** The tab that asked: it tries each browser part, and only it can tap. */
        from: Turn | undefined;
        signal?: AbortSignal;
        live: PromiseWithResolvers<{ said: string } | { error: string }>;
    };
    /** A staged version of one that is new or off. `digest` is `versionOf` it. */
    first?: {
        /** The tab that asked: it tries the version, whichever tab has the tap. */
        from: Turn | undefined;
        browser: boolean;
        signal?: AbortSignal;
        /** What became of it, once it is on. */
        live: PromiseWithResolvers<{ said: string } | { error: string }>;
    };
    edit?: {
        next: ModuleEdit;
        /** What ran when the card showed. */
        before: string | undefined;
        /** The held edit the owner is reviewing. It is not the version that runs. */
        held?: string;
        /** Why it does not run after a yes. */
        error?: string;
    };
};
/** A member of an app, as its 1 card shows it (design §2.4, §2.7). */
type AppMember = {
    readonly file: string;
    /** Its new version: a staged draft. None: it stays as it runs. */
    readonly change?: Staged;
    /** It runs now. */
    readonly on: boolean;
    /** It is not a member of the app's key yet: only this card adds it. */
    readonly joins: boolean;
    /** A direct save that waits for this card (`holdSave`): the files on disk go live after the tap, with no Undo. */
    readonly saved?: true;
    /** The digest of the saved files that the card shows: only those load after the tap. */
    readonly savedDigest?: string;
    /** What its new version reaches further than the approved one, as a load found it: the card names it. */
    readonly reach?: readonly string[];
    /** The card's lines of its new version: its manifest, and what the depth hooks say of its data. */
    readonly lines: readonly string[];
    /** The manifest lines of the version that runs, when it changes: a different line needs a card. */
    readonly before?: readonly string[];
};

/** 1 change of an app: exactly what its card binds (`digest`). */
type AppPlan = {
    readonly name: string;
    /** An app of 1: a module with no key and no app in its manifest. */
    readonly only?: string;
    /** The app's key, or none for a new app: the change makes it. */
    readonly key: string | undefined;
    readonly members: readonly AppMember[];
    readonly digest: string;
    /** No member came from npm or a build: a local app, which lets Pi update it by default. */
    readonly own: boolean;
    /** The members that a manifest's `companions` names and that are not installed yet: npm releases, prepared. */
    readonly companions: readonly AppCompanion[];
};

/** A companion to install on the app's card: its exact npm release, prepared (fetched and checked), no code run. */
type AppCompanion = {
    readonly name: string;
    readonly source: string;
    readonly prepared: Awaited<ReturnType<typeof prepareNpm>>;
};

/** What the card of an app change gets (`ApprovalRequest.customization.app`). */
type AppCard = NonNullable<NonNullable<ApprovalRequest["customization"]>["app"]>;

/** How 1 step of an app change is taken back. */
type AppStep = {
    readonly file: string;
    /** It takes back a staged change, with what that change left (`readUndo`): its files, and a store's snapshot. */
    readonly staged?: true;
    /** `approved`: the staged change that the Undo checked, and that a card showed: only that one is taken back. */
    readonly run: (approved?: Staged, rollback?: boolean) => Promise<void>;
    /** Only for a change that goes back as it fails: it is no Undo (a held save that loaded with none). */
    readonly rollbackOnly?: true;
};

/** Whose notice offers an Undo, of what, and the session where it asks when it loses store writes. */
type NoticeUndo = { name: string; by: string; conversation: ConversationId; files: string[] };

/** What went live: the members in order, and the token of the notice's Undo. */
/** `undo`: none when the change has no step to take back (Opus round 3). */
type AppDone = { files: string[]; undo: string | undefined; said: string };

/** A change of a shared helper that is live, and the browser modules that the tab that asked tried, by file. */
type SwitchedGroup = { group: StagedGroup; clients: ReadonlyMap<string, StagedClient> };
/** What a tap turned on, while its Undo may turn it off. `failed`: its first version did not load, so nothing showed. */
type TurnedOn = { undo: string; by: string; digest: string; failed: boolean };
/** An owner's message, and the tab it came from. */
type Turn = {
    conversationId: ConversationId;
    requestId: string;
    by: string;
    tab: string;
    appTab?: string;
    connection?: string;
    visit?: number;
    /** It answers `extension_check`: an older tab does not, so nothing is read for it. */
    checks?: boolean;
};

/** A trial can wait for this tab. A view receipt or extension_check still needs the original visit. */
type Origin = { from?: Turn; stage?: Turn };

const hasScript = (change: Staged) =>
    [...change.files.keys()].some((path) => /\.m?js$/i.test(path));

type ViewCheck = {
    localId: string;
    signal?: AbortSignal;
    from?: Turn;
    result?: Promise<Outcome | undefined>;
    current?: () => boolean;
    cancel?: () => void;
};

const CHANGED =
    "Its files changed while the card waited, so nothing was turned on. Finish the files, then call this again.";

function groupProblem(error: unknown, target?: GroupTarget): GroupRefusal {
    if (error instanceof GroupRefusal) {
        return error;
    }

    const source = (error as { module?: unknown } | null)?.module;
    const known =
        typeof target === "object" &&
        target &&
        typeof source === "string" &&
        /^[\w.-]{1,160}\.[jt]s$/.test(source) &&
        [target.members, target.helpers].some(
            (list) => Array.isArray(list) && list.includes(source),
        );

    return new GroupRefusal(
        known ? source : undefined,
        "validate",
        "check-lists-imports-and-source-drift",
    );
}

/** One staged Undo: the files it puts back, and the store snapshot it restores. */
function undoDigest(release: Staged): string {
    return `${versionOf(release)}:${String(release.recorded?.[STORE_HOOK]?.snapshotId)}`;
}

/** Whether a drop-in has a draft in the staged folder (`staged-dropins.ts`). */
function hasDraft(directory: string, module: string): boolean {
    const folder = join(directory, ".staged", module);

    return existsSync(join(folder, "files")) && existsSync(join(folder, "base.json"));
}

/** The drafts of drop-ins that are not in the folder yet: new modules, by file. */
function newDrafts(directory: string): string[] {
    const staged = join(directory, ".staged");

    if (!existsSync(staged)) {
        return [];
    }

    return readdirSync(staged)
        .filter(
            (module) =>
                /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(module) &&
                hasDraft(directory, module) &&
                !existsSync(join(directory, `${module}.ts`)),
        )
        .map((module) => `${module}.ts`);
}

function summaryLine(summary: string): string {
    const line = summary.replace(UNSEEN, " ").trim().slice(0, MAX_SUMMARY);

    if (line === "") {
        throw new Error("Say in summary what it changes, in a line.");
    }

    return line;
}

/**
 * Why a tab could not set a staged version up, for the tool that waits alone. The tab gives codes, never words of the
 * module: each is looked up here, and what is not known is left out. A method or a version of a contract is named only
 * when `source`, the staged browser code, has it as it is. Else it is the place in the contract.
 */
function refusal(said: Tried, detail: unknown, source: () => string): string {
    const why = TRIED[said];

    if (typeof detail !== "object" || detail === null) {
        return why;
    }

    const { code, member, error, after, version, method, position } = detail as Record<
        string,
        unknown
    >;

    if (said === "registration" && code === "member" && isMember(member)) {
        return `pocket.${member} refused what its setup gave it. Compare the call with the reference`;
    }

    if (said === "registration" && typeof code === "string" && Object.hasOwn(SERVICE, code)) {
        const words = new Set(source().match(/[A-Za-z0-9_$]+/g));
        const at =
            Number.isInteger(position) && (position as number) > 0 && (position as number) < 1000
                ? `method ${position as number} in the order of that contract`
                : "a method";
        const of =
            typeof method === "string" && METHOD.test(method) && words.has(method)
                ? `the method ${method}`
                : at;
        const from =
            Number.isSafeInteger(version) && words.has(String(version))
                ? `contract ${version as number}`
                : "an older contract";

        return SERVICE[code]!(of, from);
    }

    if (said === "setup") {
        if (code === "stopped") {
            return "its setup called pocket without end, so it was stopped";
        }

        const kind = ERRORS.find((each) => each === error);

        return `${why}${kind === undefined ? "" : `, with a ${kind}`}${isMember(after) ? `. The last thing it added before that was pocket.${after}` : after === undefined ? ", before it added anything" : ""}. What it threw is not shown here`;
    }

    if (said === "blocked" && typeof member === "string" && Object.hasOwn(BLOCKED, member)) {
        return `${why}. ${BLOCKED[member]!}`;
    }

    if (said === "waits" && WAITS.includes(member as string)) {
        return `${why}. The last answer that it asked for was of pocket.${member as string}, which comes only once the version is live: do not await that in setup`;
    }

    return why;
}

export class Customizations {
    readonly #app: PocketApp;
    /** How long the tool waits for what the owner's tabs say of the browser module. Tests make it short. */
    reportMs = 5000;
    /** No code or loader lock while the submitting Web tab is away. */
    returnMs = 10 * 60_000;
    /** By approval id. */
    readonly #asked = new Map<string, Asked>();
    readonly #turnedOn = new Map<string, TurnedOn>();
    /** Saves that loaded and reached further than the approved version (`checkReach`): their digest, and what more. */
    readonly #widerSaves = new Map<string, { digest: string; more: readonly string[] }>();
    /** Staged versions that loaded and reached further than the approved version: their files' key, and what more. */
    readonly #widerStaged = new Map<string, { key: string; more: readonly string[] }>();
    /** The apps whose last change in this run has no Undo (`#runApp`). */
    readonly #noUndo = new Set<string>();
    readonly #disabled = new Map<
        string,
        { from: Turn; undo: string; changes: ReturnType<typeof reviewSwitch>["changes"] }
    >();
    /** One tap can restore this npm update, from the exact visit that tried it. */
    readonly #updates = new Map<
        string,
        {
            from: Turn;
            token: string;
            revision: string;
            digest: string;
            first: boolean;
            dependents?: string[];
        }
    >();
    /** The notice's Undo of an app change, by its token: each step back, in order. */
    readonly #appUndos = new Map<
        string,
        {
            name: string;
            by: string;
            /** The session of the change: an Undo that loses store writes asks there. */
            conversation: ConversationId;
            files: string[];
            revisions: (string | undefined)[];
            steps: AppStep[];
        }
    >();
    readonly #turns = new Map<string, Turn>();
    /** Only while a tool waits. No view reports enter the loader or its status file. */
    readonly #receipts = new Map<
        string,
        {
            file: string;
            connection: string;
            cancel: () => void;
            accept: (user: User, file: string, outcome: Outcome) => boolean;
        }
    >();
    /** Checks of a running drop-in that wait for their tab. They end no view check, and no view check ends them. */
    readonly #checks = new Map<
        string,
        {
            file: string;
            connection: string;
            /** The answers that its tab may give. */
            answers: readonly string[];
            /** It ends with no answer: the tab left, the module went off, or the server stops. */
            stop: () => void;
            /** A newer check of the same tab ends it. */
            overtake?: () => void;
            accept: (user: User, file: string, outcome: string, detail: unknown) => boolean;
        }
    >();
    /** The newest check of each connection, from its start: an earlier one that still reads the files ends. */
    readonly #newest = new Map<string, object>();
    /** The version of an edit whose card also turned its module on: Undo of it turns the module off again. */
    readonly #turnedOnFor = new Map<string, string>();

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
    submitting(
        conversationId: ConversationId,
        user: User,
        key: string,
        tab: unknown,
        connection?: unknown,
        checks?: unknown,
    ): void {
        if (user.role !== "owner" || typeof tab !== "string" || tab === "" || tab.length > 64) {
            return;
        }

        const requestId = ownRequest(user.id, clientKey(key));
        const at = `${conversationId}\0${requestId}`;

        // A message sent again (a retry) stays the tab's that sent it first.
        if (this.#turns.has(at)) {
            return;
        }

        const turn: Turn = { conversationId, requestId, by: user.id, tab };
        const client = this.#origin(turn, connection);

        if (client) {
            turn.connection = client.connection;
            turn.visit = client.visit;
            turn.checks = checks === true;

            if (client.appTab) {
                turn.appTab = client.appTab;
            }
        }

        this.#turns.set(at, turn);

        if (this.#turns.size > MAX_TURNS) {
            this.#turns.delete(this.#turns.keys().next().value!);
        }
    }

    /** A same-owner report steered into the run has no browser. It cannot supply or replace a human origin.
     * Every human input must still have one, in the same tab. Unknown inputs and other people block delivery. */
    #submitted(id: ConversationId, by: string, requests: (string | undefined)[]): Turn | undefined {
        const turns = requests
            .filter((key) => {
                const person = requestPerson(key);

                return person?.userId !== by || person.wrote;
            })
            .map((key) => this.#turns.get(`${id}\0${key}`));
        const [first] = turns;

        return first?.by === by &&
            turns.every(
                (turn) =>
                    turn?.by === by &&
                    (first.appTab ? turn.appTab === first.appTab : turn.tab === first.tab),
            )
            ? first
            : undefined;
    }

    /** A live choice follows the submitting browser, never a different owner's tab. */
    async #tab(
        conversationId: ConversationId,
        by: string,
        context: Context,
    ): Promise<Client | undefined> {
        const requests = await this.#requests(conversationId, context);
        const from = this.#submitted(conversationId, by, requests);

        if (!from || !this.#asks(conversationId, by)) {
            return undefined;
        }

        if (from.appTab) {
            return this.#returned(from);
        }

        // The newest connection: a reconnect overlaps the one before for a moment.
        return [...this.#app.clients]
            .filter(
                (client) =>
                    client.id === from.tab &&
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
    async #wrote(
        id: ConversationId,
        by: string,
        context: Context,
        check?: Origin,
    ): Promise<boolean> {
        const requests = await this.#requests(id, context);

        if (check) {
            const submitted = this.#submitted(id, by, requests);

            if (submitted?.appTab) {
                check.stage = submitted;
            }

            const turns = requests.map((key) => this.#turns.get(`${id}\0${key}`));
            const [first] = turns;

            if (
                first?.connection &&
                first.by === by &&
                turns.every(
                    (turn) =>
                        turn !== undefined &&
                        turn.connection === first.connection &&
                        turn.visit === first.visit &&
                        turn.by === by,
                )
            ) {
                check.from = first;
            }
        }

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

    /** More restrictive than hint delivery: do not follow a reconnect, duplicate tab, or later visit. */
    #origin(from: Turn, connection: unknown): Client | undefined {
        if (typeof connection !== "string" || !connection) {
            return;
        }

        const matches = [...this.#app.clients].filter(
            (client) =>
                client.user.id === from.by &&
                (client.id === from.tab ||
                    client.connection === connection ||
                    (from.appTab !== undefined && client.appTab === from.appTab)),
        );
        const [client] = matches;

        return matches.length === 1 &&
            client?.connection === connection &&
            client.id === from.tab &&
            (from.appTab === undefined || client.appTab === from.appTab) &&
            client.user.role === "owner" &&
            client.user.sessions === undefined &&
            client.conversationId === from.conversationId
            ? client
            : undefined;
    }

    #offer(hint: CustomizationHint, check: ViewCheck | undefined, connection: unknown): void {
        if (hint.kind === "extension") {
            Object.assign(hint, this.#proof(hint, check, connection));
        }
    }

    /** Bind a single reply to the version sent, never to a subsequent hello or another approval tab. */
    #proof(
        { file, url, edit }: { file: string; url: string | null; edit?: { revision: string } },
        check: ViewCheck | undefined,
        connection: unknown,
    ): ViewProof | undefined {
        const from = check?.from;

        // At most one pending check per connection. A newer choice takes its place even for the same URL.
        for (const pending of this.#receipts.values()) {
            if (pending.connection === connection) {
                pending.cancel();
            }
        }

        if (
            !check ||
            !from ||
            !from.connection ||
            connection !== from.connection ||
            !url ||
            check.signal?.aborted
        ) {
            return;
        }

        const current = () =>
            !this.#app.closing &&
            !check.signal?.aborted &&
            this.#asks(from.conversationId, from.by) &&
            this.#origin(from, connection)?.visit === from.visit &&
            from.visit !== undefined &&
            this.#url(file) === url &&
            (!edit || this.#app.moduleEdits.running(file)?.revision === edit.revision);

        if (!current()) {
            return;
        }

        const nonce = randomUUID();
        const until = Date.now() + this.reportMs;
        const { promise, resolve } = Promise.withResolvers<Outcome | undefined>();

        const finish = (outcome?: Outcome) => {
            if (!this.#receipts.delete(nonce)) {
                return;
            }

            clearTimeout(timer);
            check.signal?.removeEventListener("abort", cancel);
            resolve(outcome);
        };

        const cancel = () => finish();
        const timer = setTimeout(cancel, this.reportMs);

        check.signal?.addEventListener("abort", cancel, { once: true });
        this.#receipts.set(nonce, {
            file,
            connection: from.connection,
            cancel,
            accept(user, target, outcome) {
                if (user.id !== from.by || target !== file || Date.now() >= until || !current()) {
                    return false;
                }

                finish(outcome);

                return true;
            },
        });
        check.result = promise;
        check.current = current;
        check.cancel = cancel;

        return { proveView: check.localId, nonce };
    }

    #stagedProof(
        file: string,
        url: string,
        check: ViewCheck,
        connection: unknown,
    ): StagedProof | undefined {
        const proof = this.#proof({ file, url }, check, connection);

        return proof && { ...proof, boot: this.#app.boot, waitMs: this.reportMs };
    }

    /** Wait only in the tool. An approval response must not wait for the mount it can cause. */
    async #withView(check: ViewCheck | undefined, change: () => Promise<string>): Promise<string> {
        try {
            const result = await change();

            if (!check) {
                return result;
            }

            const answer = await check.result;
            const outcome = check.current?.() ? answer : undefined;
            const detail = outcome
                ? `${outcome}: ${OUTCOMES[outcome]}`
                : "unknown: no current receipt. Do not infer a mount.";
            const next =
                outcome === "not_shown"
                    ? " Ask the owner to open the screen and try it. Do not poll."
                    : "";

            return `${result}\nRequesting tab, view check: ${detail}${next}`;
        } finally {
            check?.cancel?.();
        }
    }

    /** The browser route accepts either this closed message or a loader report, never both. */
    receipt(user: User, file: string, body: Record<string, unknown>): boolean {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can do that");
        }

        const { nonce, outcome, detail } = body;

        if (
            Object.keys(body).length !== (detail === undefined ? 2 : 3) ||
            typeof nonce !== "string" ||
            !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(nonce) ||
            typeof outcome !== "string"
        ) {
            throw new HttpError(400, "Invalid customization receipt");
        }

        const view = Object.hasOwn(OUTCOMES, outcome);
        const answer =
            (ANSWERS as readonly string[]).includes(outcome) ||
            (STARTED as readonly string[]).includes(outcome) ||
            Object.hasOwn(TRIED, outcome);
        const asked = this.#checks.get(nonce);

        // Only a version that is tried has more to say than 1 word.
        if ((!answer && !view) || (detail !== undefined && !Object.hasOwn(TRIED, outcome))) {
            throw new HttpError(400, "Invalid customization receipt");
        }

        // A nonce takes only the answers of its own kind.
        return (
            (view && this.#receipts.get(nonce)?.accept(user, file, outcome as Outcome)) ||
            (asked?.answers.includes(outcome) && asked.accept(user, file, outcome, detail)) ||
            false
        );
    }

    close(): void {
        for (const receipt of this.#receipts.values()) {
            receipt.cancel();
        }

        for (const check of this.#checks.values()) {
            check.stop();
        }
    }

    /** The owner whose own message the run answers now, in a session that can change the app. Throws for any other. */
    async #requester(id: ConversationId, context: Context, check?: Origin): Promise<string> {
        const app = this.#app;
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
        if (
            !this.#asks(id, by) ||
            !(await this.#wrote(id, by, context, check)) ||
            !this.#asks(id, by)
        ) {
            throw new Error(
                "Only the owner can change the app, with a message of their own that you answer now.",
            );
        }

        return by;
    }

    /**
     * Whether a drop-in that is on runs its files as they are on disk, and whether the tab that asked started that
     * version. It turns on, loads, chooses, and records nothing, and it follows no reconnect. Only one look before the
     * tab answers and one after: a change between them that was taken back does not show.
     */
    async check(
        file: string,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        context: Context,
    ): Promise<string> {
        const asked: Pick<ViewCheck, "from"> = {};

        await this.#requester(api.conversationId, context, asked);

        const module = FILE.test(file) ? this.#dropIn(file) : undefined;

        if (module?.enabled !== true) {
            throw new Error(`A check needs a drop-in extension that is on: ${file} is not one.`);
        }

        // One that failed to load has no web part to describe: `unknown`, not a refusal.
        if (module.error === undefined && module.web?.client === undefined) {
            throw new Error(`${file} has no browser part to check.`);
        }

        const outcome = await this.#look(file, asked.from, context.abortSignal);

        return `Requesting tab, extension check: ${outcome}: ${CHECKS[outcome]}`;
    }

    async #look(file: string, from: Turn | undefined, signal?: AbortSignal): Promise<Checked> {
        const { loader } = this.#app;
        const connection = from?.connection;
        // One time for all of it, the same that a tab has to answer.
        const until = Date.now() + this.reportMs;

        const tab = () =>
            from?.checks === true && Date.now() < until ? this.#asker(from, signal) : undefined;

        // First who is asked: with nobody to answer, no file is read.
        if (from === undefined || connection === undefined || tab() === undefined) {
            return "unknown";
        }

        const mine = {};
        const newest = () => this.#newest.get(connection) === mine;
        const going = () => newest() && tab() !== undefined;

        this.#newest.set(connection, mine);

        for (const pending of this.#checks.values()) {
            if (pending.connection === connection) {
                pending.overtake?.();
            }
        }

        try {
            const before = await loader.probe(file, going);

            if (!newest()) {
                return "not_applied";
            }

            if (before.state !== "current") {
                return before.state;
            }

            const client = tab();

            if (client === undefined) {
                return "unknown";
            }

            const { url } = before;
            const outcome = await this.#answer(
                client,
                {
                    kind: "extension_check",
                    personId: from.by,
                    conversationId: Number(from.conversationId),
                    file,
                    module: file.replace(/\.ts$/, ""),
                    url,
                    boot: this.#app.boot,
                },
                { answers: ANSWERS, until, tab, signal, overtaken: "not_applied" },
            );

            if (outcome === "unknown" || !newest()) {
                return outcome;
            }

            const after = await loader.probe(file, going);

            if (!newest()) {
                return "not_applied";
            }

            if (after.state !== "current") {
                return after.state;
            }

            if (after.url !== url) {
                return "stale";
            }

            return outcome === "ready" && tab() === undefined ? "unknown" : outcome;
        } finally {
            if (newest()) {
                this.#newest.delete(connection);
            }
        }
    }

    /** The connection and the visit that sent the message, while they still may ask, and nothing that took their place. */
    #asker(from: Turn, signal?: AbortSignal): Client | undefined {
        if (
            from.visit === undefined ||
            this.#app.closing ||
            signal?.aborted ||
            !this.#asks(from.conversationId, from.by)
        ) {
            return undefined;
        }

        const client = this.#origin(from, from.connection);

        return client?.visit === from.visit ? client : undefined;
    }

    /** Resolve an address afresh, not a receipt. A reconnect can briefly overlap the old connection.
     * Do not guess in that interval, even if only one connection is in the right session. */
    #returned(from: Turn): Client | undefined {
        if (!from.appTab) {
            return this.#asker(from);
        }

        const client = [...this.#app.clients].find(
            (each) => each.user.id === from.by && each.appTab === from.appTab,
        );

        return client?.visit !== undefined
            ? this.#origin({ ...from, tab: client.id }, client.connection)
            : undefined;
    }

    /** A liveness answer can never approve a card, a trial, or a receipt. */
    ready(user: User, nonce: unknown, connection: unknown, safeMode: unknown): boolean {
        const probe = typeof nonce === "string" ? this.#checks.get(nonce) : undefined;

        return (
            user.role === "owner" &&
            !user.sessions &&
            probe?.file === "" &&
            probe.connection === connection &&
            typeof safeMode === "boolean" &&
            probe.accept(user, "", safeMode ? "not_applied" : "ready", undefined)
        );
    }

    /** Wait before loading anything. A dead stream or a sleeping phone can miss any number of probes.
     * Once the visible tab answers, pin the trial to just that visit. Never retry a setup with side effects. */
    async #resume(from: Turn, still: () => void, signal?: AbortSignal): Promise<Turn> {
        if (!from.appTab) {
            return from;
        }

        const until = Date.now() + this.returnMs;

        while (Date.now() < until) {
            still();
            const client = this.#returned(from);

            if (!client || client.visit === undefined) {
                await sleep(Math.min(500, until - Date.now()), undefined, { signal });
                continue;
            }

            const visit = {
                ...from,
                tab: client.id,
                connection: client.connection,
                visit: client.visit,
            };
            const tab = () =>
                this.#returned(from) === client && client.visit === visit.visit
                    ? client
                    : undefined;
            const said = await this.#answer(
                client,
                {
                    kind: "extension_ready",
                    file: "",
                    personId: from.by,
                    conversationId: Number(from.conversationId),
                },
                {
                    answers: ["ready", "not_applied"],
                    until: Math.min(until, Date.now() + this.reportMs),
                    tab,
                    signal,
                },
            );

            still();

            if (said === "not_applied") {
                throw new Error("the asking tab is in safe mode");
            }

            if (said === "ready" && tab()) {
                return visit;
            }
        }

        throw new Error(
            "the original tab did not return in time. The draft stays. Do not retry without a new request from the owner",
        );
    }

    /** Ask one tab once. No answer in time, a closed tab, and Stop are `unknown`. */
    #answer<const T extends string>(
        client: Client,
        hint:
            | Omit<ExtensionCheckHint, "nonce">
            | Omit<ExtensionCandidateHint, "nonce">
            | { kind: "extension_ready"; file: ""; personId: string; conversationId: number },
        ask: {
            answers: readonly T[];
            until: number;
            tab: () => Client | undefined;
            signal?: AbortSignal;
            overtaken?: T;
            /** Hears what else the tab said, unchecked. */
            detail?: (detail: unknown) => void;
        },
    ): Promise<T | "unknown"> {
        const { answers, until, tab, signal, overtaken, detail } = ask;
        const nonce = randomUUID();
        const { promise, resolve } = Promise.withResolvers<T | "unknown">();

        const finish = (outcome: T | "unknown") => {
            if (this.#checks.delete(nonce)) {
                clearTimeout(timer);
                signal?.removeEventListener("abort", stop);
                resolve(outcome);
            }
        };

        const stop = () => finish("unknown");
        const timer = setTimeout(stop, until - Date.now());

        signal?.addEventListener("abort", stop, { once: true });
        this.#checks.set(nonce, {
            file: hint.file,
            connection: client.connection,
            answers,
            stop,
            ...(overtaken === undefined ? {} : { overtake: () => finish(overtaken) }),
            accept(user, target, outcome, more) {
                if (
                    user.id !== hint.personId ||
                    target !== hint.file ||
                    Date.now() >= until ||
                    tab() === undefined
                ) {
                    return false;
                }

                detail?.(more);
                finish(outcome as T);

                return true;
            },
        });
        client.send("customization", { ...hint, nonce });

        return promise;
    }

    /**
     * Several files of a drop-in that is on, as one change (`staged-dropins.ts`). `begin` copies its live files to a
     * folder where nothing runs. `apply` loads that version, has the tab that asked try its browser part, and then puts
     * both parts and the files live in one step. `undo` does the same with the files from before the last `apply`.
     *
     * It asks nothing: a save in place of the same files would run them too. For one that is new or off, `apply` asks the
     * owner to turn that version on (`#stageFirst`), with `summary` on the card. One from the gallery is not for it.
     */
    async stage(
        file: string,
        action: "begin" | "apply" | "undo",
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        context: Context,
        summary?: string,
        target?: string,
        transformation?: string,
    ): Promise<string> {
        const asked: Origin = {};
        const id = api.conversationId;
        const signal = context.abortSignal;
        const by = await this.#requester(id, context, asked);
        const from = asked.stage ?? asked.from;

        if (!FILE.test(file) || this.#builtIn(file) !== undefined) {
            throw new Error(`Only a drop-in extension can be staged: ${file} is not one.`);
        }

        if (fromGallery(this.#folder, file)) {
            throw new Error(
                "This one came from the gallery: make your own copy under a new name instead.",
            );
        }

        if (action !== "begin" && action !== "apply" && action !== "undo") {
            throw new Error("Use begin, apply or undo for a staged drop-in.");
        }

        const localId = typeof target === "string" ? VIEW.exec(target)?.[1] : undefined;

        if (target !== undefined && (!localId || action !== "apply")) {
            throw new Error("Give id only on apply, as view:<local-id> for one view or layer.");
        }

        const module = this.#dropIn(file);

        if (action === "begin") {
            const fresh = module === undefined;
            const on = module?.enabled === true;
            const { folder, files } = beginStage(realpathSync.native(this.#folder), file, fresh);
            const copy = fresh
                ? `Made ${folder}/ for the new drop-in: put ${file} and its browser files there.`
                : `Copied ${files.length} files of ${file}, which is ${on ? "on" : "off"}, to ${folder}/.`;

            return [
                `Draft only. ${copy}`,
                "Edit only this draft, in any order: nothing of it runs on save. Live files are separate. Keep the complete drop-in here.",
                `Then call apply_customization with kind extension_staged, file ${file}, action apply and a summary. For a mount check, add id view:<local-id>.`,
                on
                    ? "Apply runs it without another tap and keeps existing view choices."
                    : "The owner must tap Turn on before any code runs.",
                ...(on && module.error !== undefined
                    ? [
                          "This drop-in has a load error. Apply needs a running version that matches the live files.",
                      ]
                    : []),
                "Apply loads the server part and tries browser setup privately in the asking tab before publication. Direct effects are not taken back.",
            ].join("\n");
        }

        // The Undo that was checked (and, when it puts a store back, shown to the owner): the loader takes back this one
        // only, not one that a change queued before it left in its place.
        let approved: Staged | undefined;

        if (action === "undo") {
            const checked = await this.#confirmStoreUndo(file, summary, api, by, context);

            if (typeof checked === "string") {
                return checked;
            }

            approved = checked;
        }

        if (approved?.first) {
            return this.#undoFirst(file, id, by, approved, signal);
        }

        // A staged edit of a drop-in that is on goes through the app's card unless the owner lets Pi update the app and
        // its powers stay the same (design §2.4 rule 7). One that reaches further when it loads asks too.
        if (action === "apply" && module?.enabled === true && this.#stageNeedsCard(file)) {
            return this.#appChange(`@${file}`, "apply", api, context, summary);
        }

        const check: ViewCheck | undefined = localId ? { ...asked, localId, signal } : undefined;

        const enabled = async () => {
            try {
                return await this.#stageEnabled(
                    file,
                    action,
                    id,
                    by,
                    from,
                    signal,
                    check,
                    approved,
                );
            } catch (error) {
                if (action !== "apply" || widerOf(error) === undefined) {
                    throw error;
                }

                return this.#appChange(`@${file}`, "apply", api, context, summary);
            }
        };

        return this.#withView(check, () =>
            module?.enabled === true
                ? enabled()
                : this.#stageFirst(
                      file,
                      action,
                      summary,
                      api,
                      by,
                      from,
                      context,
                      check,
                      transformation,
                  ),
        );
    }

    async #stageEnabled(
        file: string,
        action: "apply" | "undo",
        id: ConversationId,
        by: string,
        from: Turn | undefined,
        signal?: AbortSignal,
        check?: ViewCheck,
        approved?: Staged,
    ): Promise<string> {
        const still = () => this.#still(id, by, signal);
        let trial;
        let approval: ReturnType<ConfigStore["approvalOf"]> | undefined;
        let changes: readonly string[];
        // No card: a drop-in that is on takes its staged versions with no yes. What it declares goes in the answer.
        let lines: string[] = [];

        try {
            const directory = realpathSync.native(this.#folder);
            // Every Undo gives the loader the one that was checked, with its store snapshot.
            let release: Staged | undefined =
                action === "undo" ? (approved ?? readUndo(directory, file)) : undefined;

            // An Undo that puts an owned store back to its snapshot says so too.
            if (!this.#app.loaderHooks.empty) {
                lines = this.#reviewLines(release ?? readStage(directory, file));
            }

            if (from?.appTab) {
                release ??= readStage(directory, file);

                if (hasScript(release)) {
                    from = await this.#resume(from, still, signal);
                    checkStage(directory, release);
                }
            }

            trial = this.#trial(file, id, by, from, still, signal);
            approval = this.#app.config.approvalOf(file);
            changes = await this.#app.loader.applyStaged(file, {
                undo: action === "undo",
                ...(release && { release }),
                attempt: trial.attempt,
                still: trial.still,
            });
        } catch (error) {
            trial?.putAway();

            throw new Error(
                `Not applied: ${describe(error)}\nThe version before still runs unless changed separately. Keep newer work.${action === "apply" ? " Check the draft before trying again. Do not write live files to bypass a refusal." : ""}`,
                { cause: error },
            );
        }

        const { client } = trial;
        // The exact URL is public now. With a requested proof, send the live question before the hello that
        // promotes the record, not after its views have already mounted. Never wait for the answer before hello.
        const starting =
            check && client && this.#started(file, id, by, client, from, signal, check);

        await this.#app.moduleChanged();

        const live = [
            `${action === "undo" ? "The version from before the last staged change" : "The staged version"} of ${file} is live, in one step: ${changes.join(", ")}.`,
            ...lines,
        ].join("\n");

        if (client === undefined) {
            return `${live}\nIts server part loaded. It has no browser part.${action === "undo" ? "" : ` ${this.#undoSays(file)}`}`;
        }

        const said = await (starting ?? this.#started(file, id, by, client, from, signal));

        if (check && said !== "started") {
            check.cancel?.();
            delete check.result;
        }

        if (said !== "failed") {
            return `${live}\n${
                said === "started"
                    ? "Its browser part started in the tab that asked. Whether it looks or works right is not known here."
                    : "The tab that asked did not say whether its browser part started. That is not a failure: ask the owner what they see."
            }\nIts server part loaded and the asking tab prepared setup privately before publication. Other open tabs update separately. View choices did not change.${action === "undo" ? "" : ` ${this.#undoSays(file)}`}`;
        }

        if (action === "undo") {
            return `${live}\nBut its browser part did not start in the tab that asked. Read .status.json and begin a new draft for repairs.`;
        }

        // Only that tab's own word, for the very version it tried, brings the files back, and only when nobody saved since.
        const data = this.#undoData(file, "the new one");

        try {
            // The host's own rollback of its failed apply: the approved files and record come back (Opus round 4).
            await this.#app.loader.applyStaged(file, {
                undo: true,
                approved: true,
                still: () => {
                    still();

                    if (this.#url(file) !== client!.url) {
                        throw new Error("another version is live");
                    }
                },
            });

            if (approval !== undefined) {
                this.#app.config.restoreApproval(file, approval);
            }

            await this.#app.moduleChanged();
        } catch (error) {
            throw new Error(
                `${live}\nBut its browser part did not start in the tab that asked, and the version before could not come back: ${describe(error)}. Tell the owner. Check .status.json and keep newer files.`,
            );
        }

        throw new Error(
            `Applied, and taken back: its browser part threw as it started in the tab that asked. The version before is live again, both parts of it. ${data} Begin again to mend it: the refused files are in ${join(this.#folder, ".staged", file.replace(/\.ts$/, ""), "applied", "files")}/.`,
        );
    }

    /**
     * A staged Undo that puts an owned store back to its snapshot loses the store writes since: it waits for the owner's
     * tap on a card that says so, for this very Undo. What Pi hears when the owner declined, else none (also for an Undo
     * that leaves data alone: it needs no card).
     */
    async #confirmStoreUndo(
        file: string,
        summary: string | undefined,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        by: string,
        context: Context,
    ): Promise<string | Staged> {
        const directory = realpathSync.native(this.#folder);
        const module = file.replace(/\.ts$/, "");

        const current = () => {
            try {
                return readUndo(directory, file);
            } catch {
                return undefined;
            }
        };

        // It says why there is none.
        const release = readUndo(directory, file);

        if (!undoRestoresStore(release)) {
            return release;
        }

        const digest = undoDigest(release);
        const refused = await this.#askStoreUndo(
            module,
            [release],
            summary,
            `It puts the files from before the last staged change of ${file} back, and its owned store back to its snapshot.`,
            api,
            by,
            context,
        );

        if (refused !== undefined) {
            return refused;
        }

        const now = current();

        // The tap is for the very Undo that the card showed.
        if (now === undefined || undoDigest(now) !== digest) {
            throw new Error(
                `Not taken back: the last staged change of ${file} changed after the card. Nothing changed. Keep newer work.`,
            );
        }

        return now;
    }

    /**
     * The card of an Undo that loses store writes, for a staged change or a whole app change (`name`): each of `releases`
     * puts an owned store back to its snapshot. What Pi hears when the owner declined, else none.
     */
    #askStoreUndo(
        name: string,
        releases: readonly Staged[],
        summary: string | undefined,
        reason: string,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        by: string,
        context: Context,
    ): Promise<string | undefined> {
        const lines = releases.flatMap((each) =>
            undoStoreLines(each.file.replace(/\.ts$/, ""), each),
        );

        return this.#askToChange(
            {
                file: releases[0]!.file,
                digest: releases.map(undoDigest).join(" "),
                storeUndo: true,
                review: lines.join("\n"),
            },
            {
                title: `Undo the last change of ${name}`,
                line: summaryLine(summary ?? "put the version before back"),
                lines,
                reason,
            },
            api,
            by,
            context,
        );
    }

    /** What a staged Undo of the last change of `file` does: its files, and an owned store that the change migrated. */
    #undoSays(file: string, does = "restores files"): string {
        return this.#restoredStores([file]).length > 0
            ? `Staged undo ${does}, and puts the owned store back to its snapshot from before this change: store writes saved since then are lost.`
            : `Staged undo ${does}, not data.`;
    }

    /**
     * The sentence on data once the last staged change of `files` was taken back (read it before the Undo): an owned
     * store that the change migrated is back at its snapshot, and what `who` saved there since is gone. `stages`: the
     * changes of a group's Undo.
     */
    #undoData(files: string | readonly string[], who: string, stages?: readonly Staged[]): string {
        const restored = this.#restoredStores(typeof files === "string" ? [files] : files, stages);

        if (restored.length === 0) {
            return `Data that ${who} wrote stays.`;
        }

        return `The owned store of ${restored.join(", ")} is back at its snapshot from before the change: what ${who} saved there since is gone. Other data that ${who} wrote stays.`;
    }

    /** The modules of `files` whose Undo (in `stages`, else the last staged change) puts an owned store back. */
    #restoredStores(files: readonly string[], stages?: readonly Staged[]): string[] {
        const directory = realpathSync.native(this.#folder);

        return files
            .filter((file) => {
                try {
                    return undoRestoresStore(
                        stages === undefined
                            ? readUndo(directory, file)
                            : (stages.find((each) => each.file === file) ?? {}),
                    );
                } catch {
                    return false;
                }
            })
            .map((file) => file.replace(/\.ts$/, ""));
    }

    /** Throw once whoever asked may not have a staged version any more: Stop, another person's message, another role. */
    #still(id: ConversationId, by: string, signal?: AbortSignal): void {
        if (signal?.aborted || this.#app.closing || !this.#asks(id, by)) {
            throw new Error("the request ended first");
        }
    }

    /** Both paths try only in the original tab. Keep checking it to the switch, and dismiss that exact trial on failure. */
    #trial(
        file: string,
        id: ConversationId,
        by: string,
        from: Turn | undefined,
        current: () => void,
        signal?: AbortSignal,
        group = false,
    ) {
        const tab = () => (from === undefined ? undefined : this.#asker(from, signal));
        let target: Client | undefined;
        let client: StagedClient | undefined;

        const still = () => {
            current();

            if (target !== undefined && tab() !== target) {
                throw new Error(TRIED.not_applied);
            }
        };

        const attempt = async (next: StagedClient) => {
            current();
            target = tab();

            if (target === undefined) {
                throw new Error(TRIED.unknown);
            }

            client = next;

            let detail: unknown;
            const said = await this.#answer(
                target,
                { ...this.#candidate(file, id, by, next), waitMs: this.reportMs },
                {
                    answers: Object.keys(TRIED) as Tried[],
                    until: Date.now() + this.reportMs,
                    tab,
                    signal,
                    detail: (more) => (detail = more),
                },
            );

            still();

            if (said !== "prepared") {
                if (group) {
                    const kind = ERRORS.find(
                        (name) => name === (detail as { error?: unknown } | null)?.error,
                    );

                    throw new GroupRefusal(file, "browser-prepare", said, kind);
                }

                throw new Error(refusal(said, detail, next.browserCode));
            }
        };

        const putAway = () => {
            if (client && target && this.#app.clients.has(target)) {
                target.send("customization", {
                    kind: "extension_candidate_end",
                    module: file.replace(/\.ts$/, ""),
                    url: client.url,
                } satisfies ExtensionCandidateEnd);
            }
        };

        return {
            attempt,
            still,
            putAway,
            get client() {
                return client;
            },
        };
    }

    // ─── A staged version of a drop-in that is new or off ────────────────────

    /**
     * `apply` for a drop-in that is not on. Until the owner's tap nothing of it runs, so the card says only
     * what the files say: who loads it, and what it adds, is known once it runs.
     */
    async #stageFirst(
        file: string,
        action: "apply" | "undo",
        summary: string | undefined,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        by: string,
        from: Turn | undefined,
        context: Context,
        check?: ViewCheck,
        transformation?: string,
    ): Promise<string> {
        const directory = realpathSync.native(this.#folder);
        const name = file.replace(/\.ts$/, "");

        if (action === "undo") {
            throw new Error(`${file} is off, and its last staged change did not turn it on.`);
        }

        const line = summaryLine(summary ?? "");
        const change = readFirst(directory, file);
        const signal = context.abortSignal;

        // Not after their yes: a card that cannot lead anywhere is not shown.
        this.#needsTab(change, from, signal);

        const first: NonNullable<Asked["first"]> = {
            from,
            browser: hasScript(change),
            ...(signal === undefined ? {} : { signal }),
            live: Promise.withResolvers(),
        };
        const key = transformationKey(this.#app, file, transformation);
        const join = joinLine(this.#app, file, key);
        const lines = this.#cardLines(change);
        const refusal = await this.#askToChange(
            {
                file,
                digest: versionOf(change),
                first,
                check,
                transformation: key,
                join,
                ...(lines.length > 0 && { review: lines.join("\n") }),
            },
            {
                title: name,
                line: [line, join].filter(Boolean).join("\n"),
                lines,
                reason: `It runs in Pi Pocket with your rights. Later direct saves go live. The tab that asked tries it first: it stays off when that fails.${Object.keys(change.base).length > 0 && change.changes.length > 0 ? " Its new files take the place of the old ones." : ""}`,
            },
            api,
            by,
            context,
        );

        if (refusal !== undefined) {
            return refusal;
        }

        const live = await first.live.promise;

        if ("error" in live) {
            throw new Error(live.error);
        }

        return live.said + this.#receipt(file, key);
    }

    /** The depth hooks' lines of each member of a group, for its card (`LoaderHook.reviewLines`). */
    #groupLines(group: StagedGroup): string[] {
        return group.stages.flatMap((change) => [
            ...this.#reviewLines(change),
            ...cardManifestLines(this.#app, change.file.replace(/\.ts$/, ""), change.files).map(
                (line) => `${change.file} · ${line}`,
            ),
        ]);
    }

    /**
     * Whether a staged edit of a drop-in that is on needs the app's card (design §2.4 rule 7): "Let Pi update this app"
     * is off (or it came from npm, the gallery or a build, with no app), or its manifest asks for more than the live one.
     */
    #stageNeedsCard(file: string): boolean {
        const key = this.#app.config.extensionActivations[file]?.transformation;

        if (key === undefined ? !this.#localCode(file) : !this.letsPiUpdate(key)) {
            return true;
        }

        const directory = realpathSync.native(this.#folder);
        let change: Staged;

        try {
            change = readStage(directory, file);
        } catch {
            // No draft, or the same as the live files: the staged apply says why.
            return false;
        }

        return this.#changeNeedsCard(file, change);
    }

    /**
     * The 1 card decision for a new version of a drop-in that runs, with "Let Pi update this app" on: a card when its
     * manifest asks for more than the approved baseline (`#wider`, never the files on disk or the card's lines), or
     * when it changes stored data (a new store table, a migration, or tables that cannot be read before it runs).
     */
    #changeNeedsCard(file: string, change: Staged): boolean {
        const module = file.slice(0, -3);

        try {
            const store = dropInStoreDisclosure(this.#app.dataDir, module, change.files);

            return (
                store?.dynamicDeclaration === true ||
                store?.tables.some((table) => table.change !== "unchanged") === true ||
                this.#wider(file, manifestPowers(findManifest(module, change.files))).length > 0
            );
        } catch {
            // A manifest that is refused: the card says why.
            return true;
        }
    }

    /** The card's lines of a version: what the depth hooks say, then its manifest (design §2.3). The tap checks them. */
    #cardLines(change: Staged): string[] {
        const module = change.file.replace(/\.ts$/, "");

        return [
            ...this.#reviewLines(change),
            ...cardManifestLines(this.#app, module, change.files),
        ];
    }

    /** The depth hooks' lines for the card of a staged version (`LoaderHook.reviewLines`); none with every flag off. */
    #reviewLines(change: Staged): string[] {
        const hooks = this.#app.loaderHooks;

        if (hooks.empty) {
            return [];
        }

        return hooks.reviewLines({
            directory: realpathSync.native(this.#folder),
            file: change.file,
            module: change.file.replace(/\.ts$/, ""),
            change,
        });
    }

    /** One with a browser script needs the tab that asked. Said before its server's part runs for nothing. */
    #needsTab(change: Staged, from: Turn | undefined, signal?: AbortSignal): void {
        if (
            hasScript(change) &&
            !from?.appTab &&
            (from === undefined || this.#asker(from, signal) === undefined)
        ) {
            throw new Error(
                `${change.file} stays off: the tab that the owner asked from has to try its browser part. A verified submitting tab is not open in this session now. Keep the draft. Do not retry automatically.`,
            );
        }
    }

    /**
     * The owner tapped the card of a staged version: run the very files that the card was for, have the tab that asked
     * try them, and turn it on. Any refusal before that leaves it off, with its files as they were, and needs a new card.
     */
    async #allowFirst(
        request: ApprovalRequest,
        asked: Asked,
        { from, signal, live, browser }: NonNullable<Asked["first"]>,
        user: User,
        connection: unknown,
    ): Promise<CustomizationHint | undefined> {
        const app = this.#app;
        const { id, conversationId } = request;
        const { file, digest } = asked;
        const tappedHere =
            from?.appTab &&
            typeof connection === "string" &&
            (connection === from.connection || connection === this.#returned(from)?.connection);

        // The card counts to the end: a Decline from another tab, or Stop, takes it away.
        const still = () => {
            this.#still(conversationId, user.id, signal);

            if (!app.approvals.all().includes(request)) {
                throw new Error("the card was answered or taken away first");
            }
        };

        let trial;
        let changes: readonly string[];

        try {
            const directory = realpathSync.native(this.#folder);
            let change: Staged | undefined;

            if (from?.appTab && browser) {
                from = await this.#resume(from, still, signal);
            }

            try {
                change = readFirst(directory, file);
            } catch {
                // Changed too.
            }

            if (
                change === undefined ||
                versionOf(change) !== digest ||
                (asked.review ?? "") !== this.#cardLines(change).join("\n")
            ) {
                throw new Error(CHANGED);
            }

            this.#needsTab(change, from, signal);
            trial = this.#trial(file, conversationId, user.id, from, still, signal);

            changes = await app.loader.applyStaged(file, {
                still: trial.still,
                attempt: trial.attempt,
                first: {
                    change,
                    turnOn: () =>
                        turnOn(
                            app,
                            { file },
                            memberActivation(app, file, asked.transformation!, asked.join),
                        ),
                },
            });
        } catch (error) {
            trial?.putAway();

            const on = this.#dropIn(file)?.enabled === true;
            const why = on
                ? `${file} was turned on meanwhile. This tap did not apply the staged files.`
                : `${file} stays off, and its files are as they were: ${describe(error)}`;

            asked.ended = on
                ? `${why} Check what runs before making another change.`
                : `${why}\nKeep newer work. Mend the staged files before another Apply. That needs a new yes from the owner.`;

            if (app.approvals.all().includes(request)) {
                app.approvals.answer(id, { allow: false, by: "Pi Pocket", userId: user.id });
            }

            throw new HttpError(409, why);
        }

        // The owner reads the first part, and Pi both.
        const end = (error: string, more = ""): HttpError => {
            live.resolve({ error: error + more });

            return new HttpError(409, error);
        };

        try {
            this.switched(file);

            // The Undo in the notice: off again, while these are its files.
            const undo = this.#keptFirst(file, user.id);

            // It is on. From here neither Stop nor a late answer to the card changes that.
            await app.answerApproval(id, true, user, undefined, true);
            await app.extensionTurnedOn(user, file);

            const { client } = trial;
            const said =
                client === undefined
                    ? undefined
                    : await this.#started(file, conversationId, user.id, client, from, signal);

            if (said === "failed") {
                const { url } = client!;
                const data = this.#undoData(file, "it");

                await this.#withdraw(file, user, digest, () => {
                    this.#still(conversationId, user.id);

                    if (this.#url(file) !== url) {
                        throw new Error("another version is live");
                    }
                }).catch((error: unknown) => {
                    if (!app.loader.enabled(file)) {
                        throw end(
                            `${file} failed to start and is off. Its previous files could not be restored: ${describe(error)}`,
                            " Keep newer work. Check the files before turning it on again.",
                        );
                    }

                    throw end(
                        `${file} was turned on, but its browser part threw as it started in the tab that asked, and it was not turned off again: ${describe(error)}.`,
                        " Tell the owner. Read .status.json.",
                    );
                });

                throw end(
                    `${file} was turned on, and is off again: its browser part threw as it started in the tab that asked.`,
                    ` Its files from before are back. ${data} The refused files are in ${this.#appliedFiles(file)}/. Another version needs a new yes of the owner.`,
                );
            }

            const module = this.#dropIn(file);

            if (module?.enabled !== true) {
                throw end(`${file} was turned on, and off again meanwhile.`);
            }

            const access = module.web?.access;
            const hint = this.#hint(file, conversationId, user.id, { undo });

            // Only the tab with the tap gets the choice. A different tab can approve, but never gets the proof.
            if (
                asked.check &&
                client &&
                said === "started" &&
                hint.kind === "extension" &&
                hint.url === client.url
            ) {
                const proof = this.#stagedProof(file, client.url, asked.check, connection);

                if (proof) {
                    hint.stagedProof = proof;
                }
            } else {
                this.#offer(hint, undefined, connection);
            }

            live.resolve({
                said: [
                    `The owner turned ${file} on: the staged version went live, in one step${changes.length > 0 ? `: ${changes.join(", ")}` : ""}.`,
                    said === undefined
                        ? "It has no browser part."
                        : said === "started"
                          ? "Its browser part started in the tab that asked. Whether it looks or works right is not known here."
                          : "The tab that asked did not say whether its browser part started. That is not a failure: ask the owner what they see.",
                    client
                        ? "Its server part loaded and the asking tab prepared setup privately before publication."
                        : "Its server part loaded.",
                    ...(access === undefined || access === "owner"
                        ? []
                        : [`Other people load it too (access: ${access}).`]),
                    "The tab where the owner tapped was told to choose its views, with an Undo that turns it off.",
                    `Direct saves go live separately. ${this.#undoSays(file, "turns it off and restores the previous files")}`,
                ].join("\n"),
            });

            // A reload lost the approving page's HTTP request. Use one delivery path, never both.
            if (tappedHere && from && connection !== from.connection) {
                const tab = this.#asker(from, signal);

                if (tab) {
                    this.#send(tab, hint);
                }

                return undefined;
            }

            return hint;
        } catch (error) {
            throw error instanceof HttpError
                ? error
                : end(`${file} is on, but the app could not say so everywhere: ${describe(error)}`);
        }
    }

    // ─── Apps: 1 card for a whole app (design §2.4, §2.7) ───────────────────

    /**
     * `change` with `app` (`stageGroup("app:<name>")`). `begin` copies each member that runs to a draft. `apply` puts
     * every member with a new version on, or live, with 1 card: the new members, the changed ones, their files, helpers,
     * powers and data. A member that fails takes the whole app back. `undo` takes back the last change of the app.
     */
    async #appChange(
        target: string,
        action: "begin" | "apply" | "undo",
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        context: Context,
        summary?: string,
    ): Promise<string> {
        const asked: Origin = {};
        const id = api.conversationId;
        const by = await this.#requester(id, context, asked);
        const from = asked.stage ?? asked.from;
        const signal = context.abortSignal;
        let name = target;
        let only: string | undefined;

        // `@<file>`: the app of a file, found by the host. One with no key and no app in its manifest is an app of 1.
        if (target.startsWith("@")) {
            ({ name, only } = this.#appOf(target.slice(1)));
        }

        if (action === "begin") {
            return this.#appBegin(name, only);
        }

        if (action === "undo") {
            // The last change of the app had no Undo: say so, and take back nothing older (Opus round 3).
            if (this.#noUndo.has(name)) {
                return `The last change of the app ${name} has no Undo: no version that can come back ran before it. Nothing changed.`;
            }

            // The newest: an older change can only go back after it.
            const kept = [...this.#appUndos.entries()].findLast(([, each]) => each.name === name);

            // 1 file with no app change to take back: its last staged change (an npm update, or one before a restart).
            if (kept === undefined && target.startsWith("@")) {
                return this.stage(target.slice(1), "undo", api, context, summary);
            }

            if (kept === undefined) {
                throw new Error(
                    `No change of the app ${name} to take back in this server's run. Take back 1 member with change undo and its file.`,
                );
            }

            const user = this.#app.steeringUser(id, by)!;

            return this.#undoApp(user, kept[0], { api, context, ...(summary && { summary }) });
        }

        const line = summaryLine(summary ?? "");
        let plan = await this.#appCompanions(this.#appPlan(name, true, only), signal);
        const changed = plan.members.filter(
            (member) => member.change || member.joins || member.saved,
        );

        if (changed.length === 0 && plan.companions.length === 0) {
            return `Nothing in the app ${name} changes: no member has a draft with new files, and none is new. Begin first, then edit the drafts.`;
        }

        for (const member of changed) {
            if (member.change !== undefined) {
                this.#needsTab(member.change, from, signal);
            }
        }

        for (const { prepared } of plan.companions) {
            this.#needsTab(prepared.change, from, signal);
        }

        // With the owner's "Let Pi update this app", an edit of its own files within the approved powers has no card.
        // A version that reaches further is not published (`checkReach`): the card asks for it, and names it.
        if (!this.#appNeedsCard(plan)) {
            const user = this.#app.steeringUser(id, by)!;
            const still = () => this.#still(id, by, signal);
            let done: AppDone | undefined;

            try {
                done = await this.#runApp(plan, user, id, by, from, still, signal, false);
            } catch (error) {
                if (widerOf(error) === undefined) {
                    throw error;
                }

                // The plan again: its member now names what it reaches further (`#reachOf`), and the card shows it.
                plan = await this.#appCompanions(this.#appPlan(name, false, only), signal);
            }

            if (done !== undefined) {
                const tab = from && this.#asker(from, signal);

                if (tab !== undefined) {
                    this.#send(tab, this.#appHint(plan, done, id, by, false));
                }

                return `${done.said}\nNo card: the owner lets Pi update this app. The tab that asked shows it, with an Undo.`;
            }
        }

        const waits: NonNullable<Asked["app"]> = {
            plan,
            from,
            ...(signal === undefined ? {} : { signal }),
            live: Promise.withResolvers(),
        };
        const refusal = await this.#askToChange(
            { file: (changed[0] ?? plan.members[0]!).file, digest: plan.digest, app: waits },
            {
                title: `${plan.members.some((member) => !member.on) ? "Turn on" : "Change"} ${name}`,
                line,
                lines: this.#appLines(plan),
                reason: "Its server parts run in Pi Pocket with your rights. The tab that asked tries each browser part first. When 1 member fails, the whole app goes back.",
            },
            api,
            by,
            context,
        );

        if (refusal !== undefined) {
            return refusal;
        }

        const live = await waits.live.promise;

        if ("error" in live) {
            throw new Error(live.error);
        }

        return live.said;
    }

    /** The app of a drop-in: the label of its key, else the app that its manifest names, else an app of 1. */
    #appOf(file: string): { name: string; only?: string } {
        if (!FILE.test(file)) {
            throw new Error(`${file} is not a drop-in file name.`);
        }

        const key = this.#app.config.extensionActivations[file]?.transformation;

        if (key !== undefined) {
            return { name: key.split("#")[0]! };
        }

        const directory = realpathSync.native(this.#folder);
        const module = file.slice(0, -3);
        const source = hasDraft(directory, module)
            ? join(directory, ".staged", module, "files")
            : directory;
        const claimed = readManifest({ module, directory: source, file })?.app;

        return claimed === undefined ? { name: module, only: file } : { name: claimed };
    }

    /** A draft of each member that runs and claims the app, to edit before `apply`. Runs nothing. */
    #appBegin(name: string, only?: string): string {
        const directory = realpathSync.native(this.#folder);

        if (only !== undefined) {
            const fresh = !existsSync(join(directory, only));

            return `Copied ${only} to ${beginStage(directory, only, fresh).folder}. Edit only that draft: saves run nothing. Then call change apply with file ${only} and a summary.`;
        }

        const plan = this.#appPlan(name, false);
        const folders: string[] = [];

        for (const member of plan.members) {
            if (member.on && member.change === undefined) {
                folders.push(beginStage(directory, member.file).folder);
            }
        }

        return folders.length === 0
            ? `The members of ${name} have drafts already, or none runs. A new member: begin it with change begin and its file, and put "app": "${name}" in its pocket.json.`
            : `Copied the members of ${name} to ${folders.join(", ")}. Edit only those drafts: saves run nothing. Then call change apply with app ${name} and a summary.`;
    }

    /**
     * The app's members as 1 card shows them: those of its key, and those whose manifest (the draft's, else the live
     * one) says `"app": name`. Reads files and manifests only: no module code runs. `begin`: a member that is off and
     * has no draft gets 1 with its live files, so the loader can try that exact version.
     */
    #appPlan(name: string, begin: boolean, only?: string): AppPlan {
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
            throw new Error("Give the app's name, as the manifests of its members say.");
        }

        const app = this.#app;
        const directory = realpathSync.native(this.#folder);
        const keys = [
            ...new Set(
                Object.values(app.config.extensionActivations).map((each) => each.transformation),
            ),
        ].filter((key) => key.split("#")[0] === name);

        if (keys.length > 1 && only === undefined) {
            throw new Error(
                `${keys.length} apps are called ${name}: ${keys.join(", ")}. Change their members by file.`,
            );
        }

        const key = only === undefined ? keys[0] : undefined;
        const keyed = new Set(key === undefined ? [] : appMembers(app, key));
        const dropIns = new Map(
            app.loader
                .list()
                .filter((each) => each.source === "drop-in")
                .map((each) => [each.file, each]),
        );
        const members: AppMember[] = [];

        const candidates =
            only === undefined
                ? [...new Set([...dropIns.keys(), ...newDrafts(directory)])]
                : [only];

        for (const file of candidates.sort()) {
            const module = file.slice(0, -3);
            const draft = hasDraft(directory, module);
            const on = dropIns.get(file)?.enabled === true;
            let claims = false;

            try {
                const source = draft ? join(directory, ".staged", module, "files") : directory;

                claims = readManifest({ module, directory: source, file })?.app === name;
            } catch (error) {
                // A manifest that is refused does not load: it is this app's problem only when it is a member.
                if (keyed.has(file)) {
                    throw error;
                }
            }

            if (!claims && !keyed.has(file) && only === undefined) {
                continue;
            }

            const other = app.config.extensionActivations[file]?.transformation;

            if (other !== undefined && other !== key) {
                throw new Error(
                    `${file} says it belongs to ${name}, but it is a member of ${other}. It does not move: turn it off first.`,
                );
            }

            if (fromGallery(this.#folder, file)) {
                throw new Error(
                    `${file} came from the gallery: the owner turns it on in Tools → Extensions.`,
                );
            }

            let change: Staged | undefined;

            if (!on && !draft && begin) {
                beginStage(directory, file);
            }

            if (on && draft) {
                try {
                    change = readStage(directory, file);
                } catch (error) {
                    // A draft that is the same as the live files: nothing changes.
                    if (!/same as the live ones/.test(describe(error))) {
                        throw error;
                    }
                }
            } else if (!on) {
                change = readFirst(directory, file);
            }

            const saved = on && change === undefined && app.loader.held(file);
            // What a load of this version found that it reaches further: the card names it, and the tap approves it.
            const reach = saved || change !== undefined ? this.#reachOf(file, change) : [];
            const further =
                reach.length > 0
                    ? [`Reaches further than the approved version: ${reach.join("; ")}.`]
                    : [];
            const lines =
                change === undefined && keyed.has(file) && !saved
                    ? []
                    : change === undefined
                      ? [...cardManifestLines(app, module, directory), ...further]
                      : [...this.#cardLines(change), ...further];

            members.push({
                file,
                on,
                joins: !keyed.has(file),
                lines,
                ...(saved
                    ? { saved: true as const, savedDigest: dropInDigest(this.#folder, file) }
                    : {}),
                ...(change === undefined ? {} : { change }),
                ...(reach.length > 0 ? { reach } : {}),
                ...(on && change !== undefined
                    ? { before: cardManifestLines(app, module, directory) }
                    : {}),
            });
        }

        if (members.length === 0) {
            throw new Error(
                `No drop-in says "app": "${name}" in its pocket.json, and no app has that name. Check the manifests.`,
            );
        }

        const own = members.every(
            ({ file }) => !existsSync(join(directory, `${file.slice(0, -3)}.npm.json`)),
        );
        const digest = createHash("sha256")
            .update(
                JSON.stringify([
                    name,
                    only ?? null,
                    key ?? null,
                    members.map((each) => [
                        each.file,
                        each.on,
                        each.joins,
                        each.change === undefined
                            ? (each.savedDigest ?? null)
                            : versionOf(each.change),
                        each.lines,
                    ]),
                ]),
            )
            .digest("hex");

        return {
            name,
            key,
            members,
            digest,
            own,
            companions: [],
            ...(only === undefined ? {} : { only }),
        };
    }

    /**
     * The companions that the members' manifests name (`companions`: member → exact source) and that are not in the
     * folder yet: each npm release is fetched and checked for the card, as an npm install is, and no code of it runs.
     * Their previews go into the card's digest. A git source is built first, with its own cards.
     */
    async #appCompanions(plan: AppPlan, signal?: AbortSignal): Promise<AppPlan> {
        const directory = realpathSync.native(this.#folder);
        const named = new Map<string, string>();

        for (const { file, change } of plan.members) {
            const module = file.slice(0, -3);
            const source =
                change === undefined ? directory : join(directory, ".staged", module, "files");

            for (const [name, spec] of Object.entries(
                readManifest({ module, directory: source, file })?.companions ?? {},
            )) {
                if (named.has(name) && named.get(name) !== spec) {
                    throw new Error(`2 members name other sources for the companion ${name}.`);
                }

                named.set(name, spec);
            }
        }

        const companions: AppCompanion[] = [];

        for (const [name, source] of [...named].sort(([a], [b]) => (a < b ? -1 : 1))) {
            if (existsSync(join(directory, `${name}.ts`))) {
                continue;
            }

            if (source.startsWith("git+")) {
                throw new Error(
                    `The companion ${name} is built from ${source}: build it first with change apply and that package, then apply the app again.`,
                );
            }

            const prepared = await prepareNpm(this.#app, "install", source, signal);

            if (prepared.change.file !== `${name}.ts`) {
                throw new Error(
                    `The companion ${name} names ${source}, which installs ${prepared.change.file}.`,
                );
            }

            companions.push({ name, source, prepared });
        }

        if (companions.length === 0) {
            return plan;
        }

        const digest = createHash("sha256")
            .update(
                JSON.stringify([
                    plan.digest,
                    companions.map(({ name, source, prepared }) => [
                        name,
                        source,
                        prepared.preview.digest,
                    ]),
                ]),
            )
            .digest("hex");

        return { ...plan, companions, digest };
    }

    /**
     * Whether Pi may update the app with this key with no card ("Let Pi update this app", owner's decision 1): the
     * owner's own choice, else on for a local app (drop-ins written in this Pocket) and off for one with a member from
     * npm, the gallery or a machine build. It never covers a new member, new third-party bytes or a wider power.
     */
    letsPiUpdate(key: string): boolean {
        return (
            this.#app.config.piUpdates(key) ??
            appMembers(this.#app, key).every(
                (file) =>
                    !fromGallery(this.#folder, file) &&
                    !existsSync(join(this.#folder, `${file.slice(0, -3)}.npm.json`)),
            )
        );
    }

    /**
     * The apps (keys with members) and their "Let Pi update this app" switch, for the owner's Extensions sheet. `local`:
     * every member was written in this Pocket (no npm, gallery or built member): the switch is on by default.
     */
    apps(): {
        key: string;
        name: string;
        members: string[];
        local: boolean;
        on: boolean;
        chosen: boolean;
    }[] {
        const keys = [
            ...new Set(
                Object.values(this.#app.config.extensionActivations).map(
                    (each) => each.transformation,
                ),
            ),
        ].sort();

        return keys.map((key) => {
            const members = appMembers(this.#app, key);
            const local = members.every(
                (file) =>
                    !fromGallery(this.#folder, file) &&
                    !existsSync(join(this.#folder, `${file.slice(0, -3)}.npm.json`)),
            );

            return {
                key,
                name: key.split("#")[0]!,
                members,
                local,
                on: this.letsPiUpdate(key),
                chosen: this.#app.config.piUpdates(key) !== undefined,
            };
        });
    }

    /** The owner's choice of "Let Pi update this app". Only an app that exists; only the owner (`http/api.ts`). */
    choosePiUpdates(user: User, key: string, on: boolean): void {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can change this.");
        }

        if (appMembers(this.#app, key).length === 0) {
            throw new HttpError(404, `There is no app ${key}.`);
        }

        this.#app.config.setPiUpdates(key, on);
    }

    /**
     * A card, unless Pi may update this app and the change only edits its own files: no new member, nothing turns on,
     * no new npm or built bytes, and no power, access, read or data line differs (§2.4 rule 7).
     */
    #appNeedsCard(plan: AppPlan): boolean {
        return (
            plan.key === undefined ||
            plan.companions.length > 0 ||
            !this.letsPiUpdate(plan.key) ||
            plan.members.some(
                (member) =>
                    member.saved === true ||
                    member.joins ||
                    !member.on ||
                    (member.change !== undefined &&
                        this.#changeNeedsCard(member.file, member.change)),
            )
        );
    }

    #appCard(plan: AppPlan): AppCard {
        return {
            digest: plan.digest,
            name: plan.name,
            key: plan.key ?? null,
            members: plan.members.map(({ file, joins, on, change }) => ({
                file,
                joins,
                on,
                changes: change?.changes ?? [],
            })),
            look:
                plan.members.some(({ change }) => change !== undefined && hasScript(change)) ||
                plan.companions.some(({ prepared }) => hasScript(prepared.change)),
            // The card offers the switch only where it is off: a new local app has it on by default.
            updates:
                plan.key === undefined
                    ? !plan.own || plan.companions.length > 0
                    : !this.letsPiUpdate(plan.key),
        };
    }

    /** The card's lines: each member and what happens to it, then what its manifest says. */
    #appLines(plan: AppPlan): string[] {
        const lines = [`App ${plan.name}${plan.key === undefined ? ", new" : ` (${plan.key})`}.`];

        for (const member of plan.members) {
            const { file, change } = member;
            const what = member.saved
                ? "saved on disk, and waits for this card: after the tap, the tab tries it, and Undo puts back the version that runs now"
                : member.joins
                  ? "new member"
                  : !member.on
                    ? "turns on"
                    : change === undefined
                      ? "stays as it runs"
                      : `changes ${change.changes.join(", ")}`;

            lines.push(`${file}: ${what}.`);

            if (change !== undefined && Object.keys(change.sharedDigests).length > 0) {
                lines.push(`${file} uses ${Object.keys(change.sharedDigests).sort().join(", ")}.`);
            }

            for (const each of member.lines) {
                lines.push(`${file} · ${each}`);
            }
        }

        for (const { name, source, prepared } of plan.companions) {
            lines.push(`${name}.ts: new member, installed from npm: ${source}.`);

            for (const each of prepared.preview.summary.split("\n")) {
                lines.push(`${name}.ts · ${each}`);
            }
        }

        return lines;
    }

    /** The owner tapped the app's card in the tab that asked: the very plan, or nothing. */
    async #allowApp(
        request: ApprovalRequest,
        asked: Asked,
        waits: NonNullable<Asked["app"]>,
        user: User,
        look: boolean,
        updates: boolean,
    ): Promise<CustomizationHint | undefined> {
        const app = this.#app;
        const { id, conversationId } = request;
        const { from, signal, live } = waits;

        const still = () => {
            this.#still(conversationId, user.id, signal);

            if (!app.approvals.all().includes(request)) {
                throw new Error("the card was answered or taken away first");
            }
        };

        const end = (why: string): HttpError => {
            asked.ended = why;

            if (app.approvals.all().includes(request)) {
                app.approvals.answer(id, { allow: false, by: "Pi Pocket", userId: user.id });
            }

            return new HttpError(409, why);
        };

        let plan: AppPlan | undefined;

        try {
            plan = await this.#appCompanions(
                this.#appPlan(waits.plan.name, false, waits.plan.only),
                signal,
            );
        } catch {
            // Changed too.
        }

        // A changed file, helper, power or member voids the tap.
        if (plan === undefined || plan.digest !== waits.plan.digest) {
            throw end(`The app ${waits.plan.name} changed since the card. ${CHANGED}`);
        }

        let done: AppDone;

        try {
            done = await this.#runApp(
                plan,
                user,
                conversationId,
                user.id,
                from,
                still,
                signal,
                true,
            );
        } catch (error) {
            throw end(describe(error));
        }

        await app.answerApproval(id, true, user, undefined, true);

        const key = app.config.extensionActivations[done.files[0]!]?.transformation;

        if (updates && key !== undefined) {
            app.config.setPiUpdates(key, true);
        }

        live.resolve({
            said: `${done.said}\nThe tab where the owner tapped ${look ? "chose the app's look" : "kept its views: the owner chose to turn it on without this look"}, with an Undo.`,
        });

        return this.#appHint(plan, done, conversationId, user.id, look);
    }

    /**
     * Each member with a new version goes live in turn, with a trial in the tab that asked; a new member joins the key.
     * When 1 of them fails, each step that went before is taken back, in reverse: the whole app goes back. A member
     * with no new file is not touched: it is not reloaded, and its work goes on.
     */
    async #runApp(
        plan: AppPlan,
        user: User,
        id: ConversationId,
        by: string,
        from: Turn | undefined,
        still: () => void,
        signal: AbortSignal | undefined,
        /** The owner tapped the card: its versions may reach further than the approved ones. */
        approved: boolean,
    ): Promise<AppDone> {
        const app = this.#app;
        // A direct save last: with no version that runs, it has no Undo, so the steps that can go back come first.
        const steps = plan.members
            .filter((member) => member.change !== undefined || member.joins || member.saved)
            .sort(
                (a, b) =>
                    Number(a.saved === true) - Number(b.saved === true) ||
                    Number(!a.on) - Number(!b.on),
            );
        const key =
            plan.key ??
            transformationKey(app, steps[0]?.file ?? `${plan.companions[0]!.name}.ts`, plan.name);
        const back: AppStep[] = [];
        const files: string[] = [];
        /** Held saves that this change loaded with no version before them, taken out again as it went back. */
        const withdrawn: string[] = [];

        const join = (file: string) => {
            const previous = app.config.extensionActivations[file];

            app.config.setExtensionEnabled(file, true, activation(app, file, key));
            back.push({
                file,
                run: async () => app.config.setExtensionEnabled(file, true, previous),
            });
        };

        try {
            // Companions first: the members can need their services as they load.
            for (const { prepared } of plan.companions) {
                const { file } = prepared.change;

                still();

                const trial = this.#trial(file, id, by, from, still, signal);

                try {
                    await applyNpm(app, user, prepared, prepared.preview.digest, {
                        ...trial,
                        activation: () => activation(app, file, key),
                        published: () => {},
                    });
                } catch (error) {
                    trial.putAway();

                    throw new Error(`${file} did not go live: ${describe(error)}`);
                }

                back.push({
                    file,
                    staged: true,
                    run: () => this.#withdraw(file, user, versionOf(prepared.change), () => {}),
                });
                this.switched(file);
                files.push(file);
            }

            for (const step of steps) {
                const { file, joins, saved, savedDigest } = step;
                // After the tap: only what the card named may reach further (Opus R6).
                const shown = approved ? (step.reach ?? []) : undefined;
                let { change } = step;

                still();

                // The held save, only when its files are the ones the card showed (Astra 5): they become a staged change
                // over the version that runs, with its trial, its place in the app's rollback and an Undo. When no
                // version of it runs, nothing can go back: the files on disk load as they are.
                if (saved) {
                    if (dropInDigest(this.#folder, file) !== savedDigest) {
                        throw new Error(`${file} changed since the card`);
                    }

                    change = app.loader.stageSaved(file);

                    // No version of it runs (a restart held it), or a shared helper changed too: it loads as it is, with
                    // no Undo. When the app goes back, it is taken out again, so that no new version stays live alone,
                    // and it waits for a card again.
                    if (change === undefined) {
                        const approval = app.config.approvalOf(file);
                        // Only a member with no version before it is taken out again: one that ran goes back to it.
                        const none = app.loader.runningVersion(file) === undefined;
                        // The approved files of the version that runs (a helper-only hold): the rollback puts them back.
                        const ran = app.loader.ranOf(file);

                        await app
                            .reloadExtension(file, savedDigest, shown)
                            .catch((error: unknown) => {
                                throw new Error(`${file} did not go live: ${describe(error)}`, {
                                    cause: error,
                                });
                            });

                        // It went live: when a later member fails, it is taken out again (Opus round 3: not before), or
                        // the approved version that ran comes back (Astra round 5). One that cannot says so.
                        back.push({
                            file,
                            rollbackOnly: true,
                            run: async () => {
                                if (none) {
                                    app.loader.unload(file);
                                    app.config.restoreApproval(file, approval);
                                    withdrawn.push(file);
                                    await app.moduleChanged();

                                    return;
                                }

                                if (ran === undefined) {
                                    throw new Error(
                                        `${file} runs its saved version: the version before it could not come back`,
                                    );
                                }

                                this.#putBack(file, ran);
                                await app.reloadExtension(file, dropInDigest(this.#folder, file));
                                app.config.restoreApproval(file, approval);
                                await app.moduleChanged();
                            },
                        });

                        if (joins) {
                            join(file);
                        }

                        files.push(file);
                        continue;
                    }
                }

                if (change === undefined) {
                    join(file);
                    files.push(file);
                    continue;
                }

                const trial = this.#trial(file, id, by, from, still, signal);

                try {
                    if (change.first) {
                        await app.loader.applyStaged(file, {
                            still: trial.still,
                            attempt: trial.attempt,
                            quiet: true,
                            first: {
                                change,
                                turnOn: () => turnOn(app, { file }, activation(app, file, key)),
                            },
                        });
                        back.push({
                            file,
                            staged: true,
                            run: () => this.#withdraw(file, user, versionOf(change), () => {}),
                        });
                        this.switched(file);
                        await app.extensionTurnedOn(user, file);
                    } else {
                        // The approval record before this change: an automatic rollback puts it back (Opus round 4).
                        const approval = app.config.approvalOf(file);

                        await app.loader.applyStaged(file, {
                            release: change,
                            still: trial.still,
                            attempt: trial.attempt,
                            quiet: true,
                            approved,
                            ...(shown === undefined ? {} : { shown }),
                        });
                        back.push({
                            file,
                            staged: true,
                            run: async (checked, rollback) => {
                                // The host's own rollback of its failed apply goes back to the approved files and
                                // record; a requested Undo is checked like any other load.
                                await app.loader.applyStaged(file, {
                                    undo: true,
                                    ...(checked && { release: checked }),
                                    ...(rollback === true && { approved: true }),
                                    still: () => {},
                                });

                                if (rollback === true) {
                                    app.config.restoreApproval(file, approval);
                                }

                                await app.moduleChanged();
                            },
                        });
                        this.switched(file);

                        if (joins) {
                            join(file);
                        }

                        await app.moduleChanged();
                    }
                } catch (error) {
                    trial.putAway();

                    throw new Error(`${file} did not go live: ${describe(error)}`, {
                        cause: error,
                    });
                }

                files.push(file);

                const { client } = trial;

                if (
                    client !== undefined &&
                    (await this.#started(file, id, by, client, from, signal)) === "failed"
                ) {
                    throw new Error(
                        `${file}: its browser part threw as it started in the tab that asked`,
                    );
                }
            }
        } catch (error) {
            const failed: string[] = [];

            for (const step of back.reverse()) {
                try {
                    await step.run(undefined, true);
                } catch (undo) {
                    failed.push(describe(undo));
                }
            }

            throw new Error(
                `${describe(error)}. ${failed.length > 0 ? `The app ${plan.name} did not all go back: ${failed.join("; ")}. The other members went back. Check Installed.` : `The whole app ${plan.name} went back: no member stays on or changed alone.`}${withdrawn.length > 0 ? ` No version of ${withdrawn.join(", ")} runs now: the version before could not come back, and the saved files stay on disk and wait for a card.` : ""} Keep the drafts, mend them, and apply again: that needs a new card.`,
                { cause: error },
            );
        }

        // A held save that loaded with no version to go back to has no Undo: with no step, no token.
        const undoSteps = back.filter((step) => step.rollbackOnly !== true).reverse();
        const undo = undoSteps.length > 0 ? randomUUID() : undefined;

        if (undo === undefined) {
            this.#noUndo.add(plan.name);
        } else {
            this.#noUndo.delete(plan.name);
            this.#appUndos.set(undo, {
                name: plan.name,
                by,
                conversation: id,
                files,
                revisions: files.map((file) => app.loader.runningVersion(file)),
                steps: undoSteps,
            });
        }

        const changed = [
            ...plan.companions.map(({ prepared }) => prepared.change.file),
            ...steps
                .filter((step) => step.change !== undefined || step.saved)
                .map((step) => step.file),
        ];
        const unchanged = plan.members
            .filter((member) => member.change === undefined && !member.joins)
            .map((member) => member.file);

        return {
            files,
            undo,
            said: [
                `The app ${plan.name} (${key}) is live: ${changed.length > 0 ? changed.join(", ") : "no new files"}${files.length > changed.length ? `; joined: ${files.filter((file) => !changed.includes(file)).join(", ")}` : ""}.`,
                ...(unchanged.length > 0
                    ? [`Not reloaded, as their files did not change: ${unchanged.join(", ")}.`]
                    : []),
                undo === undefined
                    ? "This change has no Undo: no version that can come back ran before it."
                    : this.#restoredByUndo(undo).length > 0
                      ? `The notice's Undo takes the whole change back, and puts the owned store of ${this.#restoredByUndo(undo).join(", ")} back to its snapshot from before this change: store writes saved since then are lost. It asks with a card first.`
                      : "The notice's Undo takes the whole change back.",
            ].join("\n"),
        };
    }

    /** What the tab with the tap shows: the app's notice, with its look unless the owner chose to keep their views. */
    #appHint(
        plan: AppPlan,
        done: AppDone,
        id: ConversationId,
        by: string,
        look: boolean,
    ): CustomizationHint {
        return {
            personId: by,
            conversationId: Number(id),
            title: plan.name,
            kind: "app",
            file: done.files[0]!,
            look,
            turnedOn: plan.key === undefined,
            members: done.files.map((file) => ({
                file,
                module: file.replace(/\.ts$/, ""),
                url: this.#url(file),
            })),
            ...(done.undo === undefined ? {} : { undo: done.undo }),
            restoresStore: done.undo !== undefined && this.#restoredByUndo(done.undo).length > 0,
        };
    }

    /** The modules whose owned store the Undo `token` of an app change puts back to its snapshot. */
    #restoredByUndo(token: string): string[] {
        const steps = this.#appUndos.get(token)?.steps ?? [];

        return this.#restoredStores(steps.filter((step) => step.staged).map((step) => step.file));
    }

    /**
     * The Undo `token` of an app change, checked with nothing changed: every member still runs what the change left, and
     * each staged change can be taken back, with the snapshot of each store that it puts back. Gives the staged changes
     * by file, and those that put a store back.
     */
    async #checkAppUndo(user: User, token: string) {
        const app = this.#app;
        const kept = this.#appUndos.get(token);

        if (
            kept === undefined ||
            kept.by !== user.id ||
            user.role !== "owner" ||
            user.sessions !== undefined ||
            kept.steps.some(
                ({ file }) =>
                    app.loader.runningVersion(file) !== kept.revisions[kept.files.indexOf(file)] ||
                    !app.loader.enabled(file),
            )
        ) {
            throw new HttpError(409, "The app changed since. Keep newer work.");
        }

        const releases = new Map<string, Staged>();

        try {
            const directory = realpathSync.native(this.#folder);

            for (const { file, staged } of kept.steps) {
                if (staged) {
                    releases.set(file, readUndo(directory, file, true));
                }
            }

            const restoring = [...releases.values()].filter(undoRestoresStore);

            await this.#checkSnapshots(restoring);

            return { kept, releases, restoring };
        } catch (error) {
            throw new HttpError(409, `Not undone: ${describe(error)} Nothing changed.`);
        }
    }

    /** Throws unless each snapshot that these Undos put back is there, as it was taken. */
    async #checkSnapshots(restoring: readonly Staged[]): Promise<void> {
        const stores = this.#app.depth.ownedStores;

        for (const { file, recorded } of restoring) {
            if (stores === undefined) {
                throw new Error("owned stores are off here.");
            }

            await stores.snapshots.verified(
                file.replace(/\.ts$/, ""),
                String(recorded![STORE_HOOK]!.snapshotId),
            );
        }
    }

    /**
     * Takes an app change back: each step, in reverse. One that puts an owned store back to its snapshot loses the store
     * writes since, so it waits for the owner's tap first (`asking`: Pi's call, or the notice's card). The token is used
     * only once every step is back: a refused or declined Undo can be asked again, and one that stopped half way tries
     * the steps that are left. Gives what Pi hears.
     */
    async #undoApp(
        user: User,
        token: string,
        asking?: {
            api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">;
            context: Context;
            summary?: string;
        },
    ): Promise<string> {
        const app = this.#app;
        const first = await this.#checkAppUndo(user, token);
        const digest = first.restoring.map(undoDigest).join(" ");

        if (first.restoring.length > 0) {
            if (asking === undefined) {
                throw new HttpError(409, "This Undo loses store writes: it needs its card.");
            }

            const { name } = first.kept;
            const refused = await this.#askStoreUndo(
                name,
                first.restoring,
                asking.summary,
                `It takes the whole last change of the app ${name} back, and puts ${first.restoring.length === 1 ? "an owned store" : "owned stores"} back to the snapshot from before it.`,
                asking.api,
                user.id,
                asking.context,
            );

            if (refused !== undefined) {
                return refused;
            }
        }

        return app.gallery.exclusive(async () => {
            // Again, in its turn: the tap is for the very Undo that the card showed.
            const { kept, releases, restoring } = await this.#checkAppUndo(user, token);

            if (restoring.map(undoDigest).join(" ") !== digest) {
                throw new HttpError(409, "The app changed since. Keep newer work.");
            }

            const { name } = kept;
            const files = kept.files.join(", ");
            const data = this.#undoData(kept.files, "the new version", [...releases.values()]);
            const left: AppStep[] = [];
            const failed: string[] = [];

            for (const step of kept.steps) {
                try {
                    await step.run(releases.get(step.file));
                } catch (error) {
                    left.push(step);
                    failed.push(describe(error));
                }
            }

            if (failed.length > 0) {
                kept.steps = left;
                kept.revisions = kept.files.map((file) => app.loader.runningVersion(file));

                throw new HttpError(409, `Undo incomplete: ${failed.join("; ")}. Check Installed.`);
            }

            this.#appUndos.delete(token);

            if (asking !== undefined) {
                this.#sayUndone(kept, token);
            }

            return `The last change of the app ${name} is taken back: ${files}. ${data}`;
        });
    }

    /** The notice's Undo of an app change. One that loses store writes asks with its card first. */
    async #undoFromNotice(user: User, token: string): Promise<{ asks: true } | undefined> {
        const { kept, restoring } = await this.#checkAppUndo(user, token);

        if (restoring.length === 0) {
            await this.#undoApp(user, token);

            return undefined;
        }

        return this.#askFromNotice(kept, token, (asking) => this.#undoApp(user, token, asking));
    }

    /**
     * A notice's Undo that loses store writes (of an app change, or of an npm or build update) asks with its card in the
     * session of the change. The answer is `asks`, at once (a phone does not hold a request for minutes), and the
     * owner's tabs hear how it ended (`app_undone`).
     */
    #askFromNotice(
        kept: NoticeUndo,
        token: string,
        undo: (asking: {
            api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">;
            context: Context;
        }) => Promise<unknown>,
    ): { asks: true } {
        const { conversation, name, by } = kept;

        if (!this.#asks(conversation, by)) {
            throw new HttpError(
                409,
                `This Undo loses store writes, so it asks in the session of the change, but someone else wrote there since or it is gone. Ask Pi to undo the last change of ${name}.`,
            );
        }

        // No call of Pi's waits for this card: the token names it, so a second press takes the place of the first card.
        const api = {
            conversationId: conversation,
            taskId: 0 as unknown as ToolExecutionApi["taskId"],
            callId: `app-undo:${token}`,
        };

        void undo({ api, context: BACKGROUND_CONTEXT }).catch((error: unknown) =>
            this.#sayUndone(kept, token, describe(error)),
        );

        return { asks: true };
    }

    /** The owner's tabs hear that such an Undo ended: the one that shows its notice puts the earlier look back. */
    #sayUndone(kept: NoticeUndo, undo: string, error?: string): void {
        for (const client of this.#app.clients) {
            if (client.user.id === kept.by && client.user.sessions === undefined) {
                this.#send(client, {
                    personId: kept.by,
                    conversationId: Number(kept.conversation),
                    title: kept.name,
                    kind: "app_undone",
                    file: kept.files[0]!,
                    undo,
                    ...(error === undefined ? {} : { error }),
                });
            }
        }
    }

    // ─── Enabled drop-ins, with or without shared helpers ───────────────────

    /**
     * The loader asks (`reload.ts` `holdSave`): whether a drop-in's files in its folder must wait for the owner's card.
     * The app's name when they must. Its check is `#check`; it records nothing.
     */
    holdSave(file: string, event: "save" | "start", card?: string): string | undefined {
        return this.#check(file, {
            start: event === "start",
            ...(card === undefined ? {} : { card }),
        }).app;
    }

    /**
     * The 1 check of a drop-in's files in its folder against the approved baseline (design §2.4 rule 7, §3). It answers
     * the app's name when they wait for a card, and else what it read (`capture`: the digest, the powers and the own
     * files), which the load that follows is bound to. They wait for a card when:
     * - their powers (`manifestPowers`) are more than the approved ones (`widerPowers`): always, also with "Let Pi update
     *   this app" on, and also for a drop-in in no app (an app of 1);
     * - they loaded once and reached further (`checkReach`);
     * - "Let Pi update this app" is off (or they came from npm, the gallery or a build), and they differ from the
     *   approved files.
     * `card`: the digest of the files that the owner's card showed: only those pass. `approved` with no card: the owner
     * turned it on with these files, which are recorded now. `start`: a start of a drop-in that no version of this
     * server loaded yet records what is there, as what ran before.
     */
    #check(
        file: string,
        options: { start?: boolean; card?: string; approved?: boolean },
    ): { app?: string; capture?: Capture } {
        const { config } = this.#app;
        const key = config.extensionActivations[file]?.transformation;
        const app = key?.split("#")[0] ?? file.replace(/\.ts$/, "");
        let capture: Capture;

        try {
            capture = this.#capture(file);
        } catch (error) {
            // Gone: the loader removes it. Else its files cannot be told (it names code outside them, or changed while
            // they were read): held.
            return existsSync(join(this.#folder, file)) ? { app } : {};
        }

        const { digest, powers } = capture;
        // Its saves go live with no card: "Let Pi update this app", or local code in no app.
        const open = key === undefined ? this.#localCode(file) : this.letsPiUpdate(key);
        const approvedTrace = config.approvedTrace(file) ?? {};
        const pass = (record: boolean) => ({
            capture: {
                ...capture,
                // The owner approves this load: the record keeps only what it checks, never the old trace (Neon
                // round 12).
                sources: record ? capture.mine : capture.sources,
                record,
                open: open || record,
                // A version that adds no files imports its JSON only with the bytes that the owner approved (Opus round 7).
                late:
                    open || record
                        ? capture.late
                        : new Map(
                              [...capture.late].filter(
                                  ([key, digest]) => approvedTrace[key]?.digest === digest,
                              ),
                          ),
            },
        });

        if (options.card !== undefined) {
            try {
                // The card's digest covers all the shared helpers (`dropInDigest`), as the card's plan does.
                return options.card === dropInDigest(this.#folder, file) ? pass(true) : { app };
            } catch {
                return { app };
            }
        }

        // The owner turned it on with these files: they are the baseline once they go live. A version that fails
        // records nothing, and gives no baseline to a save that mends it: that one asks (Astra and Neon round 4).
        if (options.approved === true) {
            return pass(true);
        }

        // These very files loaded, and reached further than the approved version (`checkReach`): they wait for a card.
        if (this.#widerSaves.get(file)?.digest === digest) {
            return { app };
        }

        const approved = config.approvedDigest(file);

        if (approved === digest) {
            return pass(false);
        }

        if (this.#wider(file, powers).length > 0) {
            return { app };
        }

        // With no key: a drop-in written here goes live as in beta 4; one from npm, the gallery or a build waits.
        return open ? pass(false) : { app };
    }

    /**
     * What a version's manifest powers have that the approved baseline of `file` does not (`widerPowers`): the 1 rule of
     * every card decision. Powers that cannot be read, or no baseline: all of them count.
     */
    #wider(file: string, powers: readonly string[] | undefined): string[] {
        const before = this.#app.config.approvedPowers(file);

        if (powers === undefined) {
            return ["its manifest cannot be read"];
        }

        // No baseline: approval is required, also for a module that asks for no power (Neon round 3).
        return before === undefined ? ["no approved baseline"] : widerPowers(before, powers);
    }

    /**
     * The digest, the powers and the own files of a drop-in in its folder, read as 1: the digest is read again after the
     * others, and a change in between throws. Runs no module code.
     */
    /**
     * The host's rollback of a held save that went live: the approved own code files, its manifest and the shared helpers
     * of the version that ran go back in place. The saved ones are kept in `.staged/<module>/saved/<time>/` first. The
     * module's data (JSON other than `pocket.json`) is never deleted or replaced.
     */
    #putBack(
        file: string,
        ran: { files: ReadonlyMap<string, Buffer>; helpers: ReadonlyMap<string, Buffer> },
    ): void {
        const directory = realpathSync.native(this.#folder);
        const module = file.replace(/\.ts$/, "");
        const aside = join(directory, ".staged", module, "saved", String(Date.now()));

        const write = (to: string, bytes: Buffer) => {
            const temp = `${to}.${randomUUID()}.tmp`;

            mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
            writeFileSync(temp, bytes, { mode: 0o600 });
            renameSync(temp, to);
        };

        // The saved files first: their own files and the helpers that the approved version imports, as they are now.
        const saved = readOwn(directory, file);

        for (const name of ran.helpers.keys()) {
            if (existsSync(join(directory, name))) {
                saved.set(name, readFileSync(join(directory, name)));
            }
        }

        for (const [path, bytes] of saved) {
            write(join(aside, ...path.split("/")), bytes);
        }

        // Only code and the manifest go back: data that the module wrote (its JSON) stays as it is (Opus round 6).
        const code = (path: string) =>
            !/\.json$/i.test(path) || pathKey(path) === pathKey(`${module}/pocket.json`);

        for (const path of readOwn(directory, file).keys()) {
            if (code(path) && !ran.files.has(path)) {
                rmSync(join(directory, ...path.split("/")), { force: true });
            }
        }

        for (const [path, bytes] of [...ran.files, ...ran.helpers]) {
            if (code(path)) {
                write(join(directory, ...path.split("/")), bytes);
            }
        }
    }

    /**
     * What the check before an import reads of a drop-in (Opus round 5 of beta 5): its own code files now, and the files
     * that the load of its approved version imported (the trace), as they are now. 1 digest of them all holds a save.
     */
    #sourcesOf(file: string) {
        const directory = realpathSync.native(this.#folder);

        if (!existsSync(join(directory, file))) {
            throw new Error(`There is no file ${file}`);
        }

        const own = checkedSources(directory, file.replace(/\.ts$/, ""));
        const mine = own.digests;
        const code = new Map([...mine, ...traceNow(this.#app.config.approvedTrace(file) ?? {})]);

        // Its JSON and the shared helpers are checked when a load imports them; only its code and trace are digested.
        return {
            directory,
            mine,
            sources: code,
            late: own.late,
            paths: own.paths,
            digest: sourcesDigest(code),
        };
    }

    #capture(file: string): Capture {
        const { directory, mine, sources, late, paths, digest } = this.#sourcesOf(file);
        let files: Map<string, Buffer> | undefined;
        let helpers: Map<string, Buffer> | undefined;

        try {
            files = readOwn(directory, file);
            // The shared helpers that its own files import: a rollback puts them back with them.
            helpers = new Map(stageHelpers(directory, files).shared);
        } catch {
            // A gallery drop-in cannot be staged: it keeps no copy to go back to.
            files = undefined;
        }

        // The manifest as the check reads it, and the powers of it: after the import, the load reads these, never
        // the disk again (Neon round 4).
        const module = file.replace(/\.ts$/, "");
        const manifestPath = join(directory, module, "pocket.json");
        let manifest: Map<string, Buffer> = new Map();
        let found: ManifestFound | undefined;

        try {
            manifest = existsSync(manifestPath)
                ? new Map([[`${module}/pocket.json`, readFileSync(manifestPath)]])
                : new Map();
            found = findManifest(module, directory);
        } catch {
            found = undefined;
        }

        const powers = found === undefined ? undefined : manifestPowers(found);

        if (this.#sourcesOf(file).digest !== digest) {
            throw new Error(`${file} changed while it was read`);
        }

        return {
            digest,
            powers,
            files,
            ...(helpers !== undefined && { helpers }),
            mine,
            sources,
            late,
            sourcePaths: paths,
            trace: new Map(),
            record: false,
            open: false,
            state: { live: false },
            manifest,
            ...(found !== undefined && { found }),
        };
    }

    /** What the loader calls for the 1 rule (`reload.ts` `Powers`). */
    readonly powers = {
        gate: (file: string, options: { start?: boolean; card?: string; approved?: boolean }) =>
            this.#check(file, options),
        same: (file: string, capture: Capture) => {
            try {
                return this.#sourcesOf(file).digest === capture.digest;
            } catch {
                return false;
            }
        },
        recorded: (file: string) => traceNow(this.#app.config.approvedTrace(file) ?? {}),
        captureStaged: (file: string, files: ReadonlyMap<string, Buffer>) => {
            try {
                const capture = this.#capture(file);
                const own =
                    capture.files === undefined
                        ? undefined
                        : JSON.stringify(Object.entries(digestsOf(capture.files)).sort());

                // Only when the files in place are the staged ones: else a save came between, and it is a new save.
                return own === JSON.stringify(Object.entries(digestsOf(files)).sort())
                    ? capture
                    : undefined;
            } catch {
                return undefined;
            }
        },
        check: (
            file: string,
            reach: ModuleReach,
            capture: Capture | undefined,
            staged: ReadonlyMap<string, Buffer> | undefined,
            card: boolean,
        ) => this.checkReach(file, reach, capture, staged, card),
        loaded: (
            file: string,
            capture: Capture | undefined,
            reach: ModuleReach | undefined,
            approved: boolean,
        ) => {
            const { config } = this.#app;
            // Its reach is the approved one when the owner approved it.
            const known = approved ? reach : undefined;

            // After it went live, in 1 write: the files that it imported (its trace), their powers and its reach. The
            // digest is of its own code files as the check read them, and of the trace.
            if (capture !== undefined && capture.trace.size > 0) {
                const record = (reach: ModuleReach | undefined) => {
                    // Its own JSON as the check read it (not imported yet): a late import of these bytes loads.
                    const trace: Record<string, Traced> = Object.fromEntries(
                        [...capture.late].map(([key, digest]) => [
                            key,
                            { real: key, digest, data: true as const },
                        ]),
                    );

                    Object.assign(trace, Object.fromEntries(capture.trace));

                    const digest = sourcesDigest(
                        new Map([...capture.mine, ...traceDigests(trace)]),
                    );

                    config.setApproval(file, digest, capture.powers, reach, trace);

                    return digest;
                };

                let digest = record(known);

                // A file that this version imports late joins its record, while it is the approved one.
                capture.state.late = () => {
                    if (config.approvedDigest(file) === digest) {
                        digest = record(undefined);
                    }
                };

                this.#widerSaves.delete(file);
            } else if (capture !== undefined) {
                config.setApproval(file, capture.digest, capture.powers, known);
                this.#widerSaves.delete(file);
            } else if (known !== undefined) {
                config.setApprovedReach(file, known);
            }
        },
    };

    /** Whether a drop-in was written in this Pocket: not from npm, the gallery or a machine build. */
    #localCode(file: string): boolean {
        return (
            !fromGallery(this.#folder, file) &&
            !existsSync(join(this.#folder, `${file.slice(0, -3)}.npm.json`))
        );
    }

    /**
     * The 1 rule for a drop-in's powers (`reload.ts`, design §2.4 rule 7, §3), before publication: what a version that
     * the owner did not approve reaches further than the version they approved last, in words. None when no version was
     * approved yet (a start after an update: what ran before is the approved one). `disk`: the files in the folder,
     * which then wait for a card, also after a restart.
     */
    checkReach(
        file: string,
        reach: ModuleReach,
        capture: Capture | undefined,
        staged?: ReadonlyMap<string, Buffer>,
        card = false,
    ): string[] {
        const allowed = this.#app.config.approvedReach(file);

        // No approved reach: a card must approve it.
        if (allowed === undefined && !card) {
            const more = ["no reach of it was approved yet"];

            if (capture !== undefined) {
                this.#widerSaves.set(file, { digest: capture.digest, more });
            }

            if (staged !== undefined) {
                this.#widerStaged.set(file, { key: filesKey(staged), more });
            }

            return more;
        }

        const module = file.replace(/\.ts$/, "");
        let found: ManifestFound | undefined;

        // The staged files, or what the check before the import read: never the disk after the import.
        try {
            found = staged === undefined ? capture?.found : findManifest(module, staged);
        } catch {
            found = undefined;
        }

        // After a card: the card showed the manifest, and a declared manifest binds what the code may ask for
        // (`checkManifestPart`). So only what no manifest line shows counts: routes and their access, a public page,
        // commands and server tools.
        const declared =
            card && found !== undefined && found.origin !== "derived" && found.manifest;
        const next: ModuleReach =
            declared && allowed !== undefined
                ? {
                      ...reach,
                      client: allowed.client,
                      transcript: allowed.transcript,
                      editor: allowed.editor,
                      screens: allowed.screens,
                      pip: allowed.pip,
                      facet: allowed.facet,
                      quotaMiB: allowed.quotaMiB,
                      provides: allowed.provides,
                      // The agent entry's tools that the manifest lists are on the card: 1 card (Opus round 3).
                      tools: reach.tools.filter(
                          (tool) =>
                              !(declared.agent?.tools ?? []).some(
                                  (name) => tool === `${module}__${name}`,
                              ),
                      ),
                  }
                : reach;
        const more = allowed === undefined ? [] : wider(allowed, next);

        // The manifest powers of what loaded, again beside its reach: reads, needs, row sharing, knot actions. A card
        // showed them already.
        if (!card && this.#app.config.approvedPowers(file) !== undefined) {
            const powers =
                staged === undefined
                    ? capture?.powers
                    : found === undefined
                      ? undefined
                      : manifestPowers(found);

            more.push(
                ...this.#wider(file, powers).map((power) => `its manifest asks for ${power}`),
            );
        }

        if (more.length > 0 && capture !== undefined) {
            this.#widerSaves.set(file, { digest: capture.digest, more });
        }

        if (more.length > 0 && staged !== undefined) {
            this.#widerStaged.set(file, { key: filesKey(staged), more });
        }

        return more;
    }

    /**
     * What a load found that this version reaches further than the approved one (`checkReach`): of a staged version by
     * its files, of a held save by its digest. None when no load of these very files found more.
     */
    #reachOf(file: string, change: Staged | undefined): readonly string[] {
        if (change !== undefined) {
            const staged = this.#widerStaged.get(file);

            return staged?.key === filesKey(change.files) ? staged.more : [];
        }

        const saved = this.#widerSaves.get(file);

        try {
            return saved !== undefined && saved.digest === this.#sourcesOf(file).digest
                ? saved.more
                : [];
        } catch {
            return [];
        }
    }

    /**
     * `change` with `app` or `file` (design §2.9, `host.changeApp`): the host finds the app, its members and its key.
     * `off` turns the whole app off with 1 card.
     */
    async changeApp(
        input: {
            action: "begin" | "apply" | "undo" | "off";
            app?: string;
            file?: string;
            summary?: string;
        },
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        context: Context,
    ): Promise<string> {
        const { action, app, file, summary } = input;

        if ((app === undefined) === (file === undefined)) {
            throw new Error("Give the app, or 1 file of it.");
        }

        if (action === "off") {
            return this.manage(
                "disable",
                app === undefined ? { members: [file!] } : { transformation: `app:${app}` },
                api,
                context,
            );
        }

        if (action !== "begin" && action !== "apply" && action !== "undo") {
            throw new Error("An app takes begin, apply, undo or off.");
        }

        return this.#appChange(app ?? `@${file}`, action, api, context, summary);
    }

    /**
     * `begin` copies an exact set of files to a folder where nothing runs. `apply` and `undo` ask the owner,
     * always: that a version ran before is no yes to it now. After
     * the tap, all of them load and are tried in the tab that asked, and go live together or not at all.
     */
    async stageGroup(
        target: GroupTarget,
        action: "begin" | "apply" | "undo",
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        context: Context,
        summary?: string,
    ): Promise<string> {
        const asked: Origin = {};
        const id = api.conversationId;
        const by = await this.#requester(id, context, asked);
        const { loader } = this.#app;

        if (action !== "begin" && action !== "apply" && action !== "undo") {
            throw new Error("A group needs begin, apply or undo.");
        }

        const undo = action === "undo";
        let group: StagedGroup;

        try {
            if (action === "begin") {
                const { folder, helper, members, helpers, files } = loader.beginGroup(target);
                const missing = helpers?.filter((path) => !files.includes(path)) ?? [];
                const copied = helpers
                    ? [...members, ...helpers.filter((path) => files.includes(path))].join(", ")
                    : `${helper} and all of ${members.join(", ")}, which use it,`;
                const create = missing.length ? ` Create ${missing.join(", ")} there.` : "";

                return `Copied ${copied} to ${folder}/.${create} Edit only that draft. Saves run nothing. Repeat the same target with action apply and a summary. The owner must tap in this tab before server load or private browser setup. Direct effects can survive refusal.`;
            }

            group = loader.readGroup(loader.groupKey(target), undo);
        } catch (error) {
            throw typeof target === "string" ? error : groupProblem(error, target);
        }

        const line = summaryLine(summary ?? (undo ? "put the version before back" : ""));
        const signal = context.abortSignal;
        const from = this.#groupTab(
            group.helpers ? "The group" : group.helper,
            asked.stage ?? asked.from,
            signal,
        );
        const waits: NonNullable<Asked["group"]> = {
            undo,
            from,
            binding: JSON.stringify([by, api.taskId, api.callId, from, randomUUID()]),
            ...(signal === undefined ? {} : { signal }),
            live: Promise.withResolvers(),
        };
        const refusal = await this.#askForGroup(group, waits, line, api, by, context);

        if (refusal !== undefined) {
            return refusal;
        }

        const live = await waits.live.promise;

        if ("error" in live) {
            throw new Error(live.error);
        }

        return live.said;
    }

    #groupTab(helper: string, from: Turn | undefined, signal?: AbortSignal): Turn {
        if (from === undefined || (!from.appTab && this.#asker(from, signal) === undefined)) {
            throw new Error(
                `${helper} was not changed: only the tab that the owner asked from can allow it and try it, and it is not open in this session now. Keep the draft. Do not retry automatically.`,
            );
        }

        return from;
    }

    /** The card “Change … together?”, for this very change. What Pi hears when the owner declined, else none. */
    async #askForGroup(
        group: StagedGroup,
        waits: NonNullable<Asked["group"]>,
        line: string,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        by: string,
        context: Context,
    ): Promise<string | undefined> {
        const approval = `${api.taskId}:${api.callId}`;
        const { helper, members, stages, undo } = group;
        const digest = this.#app.loader.groupConsent(group, waits.binding);
        const helpers = helperOperations(group);
        const title = group.helpers ? [...members, ...group.helpers].join(", ") : helper;
        // What each member declares (an owned store), or what its Undo does to it: the tap checks it again.
        const lines = this.#groupLines(group);
        const asked: Asked = {
            file: helper,
            digest,
            group: waits,
            ...(lines.length > 0 && { review: lines.join("\n") }),
        };

        this.#asked.set(approval, asked);

        try {
            const answer = await this.#app.approvals.request(
                {
                    id: approval,
                    conversationId: api.conversationId,
                    taskId: api.taskId,
                    callId: api.callId,
                    tool: CUSTOMIZATION_TOOL,
                    ownerOnly: true,
                    subject: `${undo ? "Undo the change of" : "Change"} ${[...members, ...helpers.map((each) => each.file)].join(", ")}: ${line}`,
                    reason: "These extensions run with your rights. The tab that asked tries them first. If one fails the trial, none changes.",
                    createdAt: this.#app.now(),
                    customization: {
                        file: group.helpers ? members[0]! : helper,
                        title,
                        summary: [line, ...lines].join("\n"),
                        group: {
                            schema: "group-2",
                            helpers,
                            digest,
                            ...(undo ? { undo: true as const } : {}),
                            members: stages.map(({ file, changes }) => ({
                                file,
                                files: [...changes],
                            })),
                        },
                    },
                },
                context,
            );

            if (asked.ended !== undefined) {
                throw new Error(asked.ended);
            }

            if (!answer.allow || answer.userId !== by) {
                return `${title}: the owner declined. Do not ask again unless they bring it up.`;
            }
        } finally {
            if (this.#asked.get(approval) === asked) {
                this.#asked.delete(approval);
            }
        }

        return undefined;
    }

    /** The owner allowed a whole change of a shared helper: load, try and switch exactly that one, or none of it. */
    async #allowGroup(
        request: ApprovalRequest,
        asked: Asked,
        { undo, from, signal, live, binding }: NonNullable<Asked["group"]>,
        user: User,
    ): Promise<void> {
        const app = this.#app;
        const { id, conversationId } = request;
        const { file: key, digest } = asked;
        const helper = sharedHelper(key) ? key : "the group";

        // The card counts to the end: a Decline from another tab, or Stop, takes it away.
        const current = () => {
            this.#still(conversationId, user.id, signal);

            if (
                !app.approvals.all().includes(request) ||
                request.customization?.group?.digest !== digest
            ) {
                throw new Error("the card was answered or taken away first");
            }
        };

        const still = () => {
            current();

            if (from.by !== user.id || this.#asker(from, signal) === undefined) {
                throw new Error(TRIED.not_applied);
            }
        };

        const end = (error: string, more = ""): HttpError => {
            live.resolve({ error: error + more });

            return new HttpError(409, error);
        };

        let done: SwitchedGroup;

        try {
            from = await this.#resume(from, current, signal);
            still();

            const group = app.loader.readGroup(key, undo);

            if (
                app.loader.groupConsent(group, binding) !== digest ||
                (asked.review ?? "") !== this.#groupLines(group).join("\n")
            ) {
                if (group.helpers) {
                    throw new GroupRefusal(undefined, "validate", "changed-since-card");
                }

                throw new Error("its files changed while the card waited");
            }

            done = await this.#switchGroup(
                group,
                binding,
                conversationId,
                user.id,
                from,
                still,
                signal,
            );
        } catch (error) {
            const why = sharedHelper(key)
                ? `${helper} and what uses it were not changed: ${describe(error)}`
                : `Group not changed: ${groupProblem(error).message}`;

            asked.ended = `${why}\nWhat ran before still runs, all of it. The staged files stay, to mend them. Another apply needs a new yes from the owner.`;

            if (app.approvals.all().includes(request)) {
                app.approvals.answer(id, { allow: false, by: "Pi Pocket", userId: user.id });
            }

            throw new HttpError(409, why);
        }

        try {
            // It is live. From here neither Stop nor a late answer to the card changes that.
            await app.answerApproval(id, true, user, undefined, true);
            await app.moduleChanged();

            const { failed, silent } = await this.#failedToStart(
                done,
                conversationId,
                user.id,
                from,
                signal,
            );

            if (failed.length === 0) {
                const started =
                    done.clients.size === 0
                        ? "None of them has a browser part."
                        : silent.length === 0
                          ? "Each browser part started in the tab that asked. Whether they look or work right is not known here."
                          : `The tab that asked did not say whether the browser part of ${silent.join(", ")} started. That is not a failure: ask the owner what they see.`;

                live.resolve({
                    said: `The owner allowed it: ${undo ? `the version before of ${helper}` : helper} is live with ${done.group.members.join(", ")}, in one step.\n${started}\nOther open tabs change a moment later, each by itself. ${undo && this.#restoredStores(done.group.members, done.group.stages).length > 0 ? this.#undoData(done.group.members, "they", done.group.stages) : "Data that they wrote is not part of it."}`,
                });

                return;
            }

            // Only a change has this way back, and it goes it once: 2 versions that both fail must not take turns.
            if (undo) {
                throw end(
                    `${helper} is as before its last change, but the browser part of ${failed.join(", ")} threw as it started in the tab that asked.`,
                    " The earlier version stays live. Tell the owner, and begin a new change to mend it.",
                );
            }

            const data = this.#undoData(
                done.group.members,
                "the new code",
                (() => {
                    try {
                        return app.loader.readGroup(done.group.helper, true).stages;
                    } catch {
                        return [];
                    }
                })(),
            );

            await this.#revertGroup(done, conversationId, user.id, from, signal).catch(
                (error: unknown) => {
                    throw end(
                        `${helper} changed, but the browser part of ${failed.join(", ")} threw as it started in the tab that asked, and the versions before could not come back: ${sharedHelper(key) ? describe(error) : groupProblem(error).message}.`,
                        " Tell the owner. Read .status.json, and mend it in place.",
                    );
                },
            );

            throw end(
                `${helper} changed, and is back as before with all that uses it: the browser part of ${failed.join(", ")} threw as it started in the tab that asked.`,
                ` ${data} Another apply needs a new yes from the owner.`,
            );
        } catch (error) {
            throw error instanceof HttpError
                ? error
                : end(
                      `${helper} changed, but the app could not say so everywhere: ${sharedHelper(key) ? describe(error) : "delivery failed"}`,
                  );
        }
    }

    /** Load all of a change, have the tab that asked set up each browser part, and put it live as one. Or throw. */
    async #switchGroup(
        group: StagedGroup,
        binding: string,
        id: ConversationId,
        by: string,
        from: Turn,
        current: () => void,
        signal?: AbortSignal,
    ): Promise<SwitchedGroup> {
        const trials = new Map(
            group.members.map((file) => [
                file,
                this.#trial(file, id, by, from, current, signal, group.helpers !== undefined),
            ]),
        );
        let clients: ReadonlyMap<string, StagedClient> = new Map();

        try {
            const live = await this.#app.loader.applyGroup(group.helper, {
                consent: this.#app.loader.groupConsent(group, binding),
                binding,
                undo: group.undo,
                still: () => {
                    current();

                    for (const trial of trials.values()) {
                        trial.still();
                    }
                },
                attempt: async (next) => {
                    clients = next;

                    // Side by side: the tab keeps what it set up for a short time only. And each says what it lacks.
                    const said = await Promise.allSettled(
                        [...next].map(([file, client]) => trials.get(file)!.attempt(client)),
                    );
                    const refused = said.flatMap((each, at) => {
                        if (each.status !== "rejected") {
                            return [];
                        }

                        const file = [...next.keys()][at]!;

                        if (group.helpers) {
                            throw each.reason instanceof GroupRefusal
                                ? each.reason
                                : new GroupRefusal(file, "browser-prepare", "not-prepared");
                        }

                        return [`${file}: ${describe(each.reason)}`];
                    });

                    if (refused.length > 0) {
                        throw new Error(refused.join("\n"));
                    }
                },
            });

            return { group: live, clients };
        } catch (error) {
            for (const trial of trials.values()) {
                trial.putAway();
            }

            throw error;
        }
    }

    /** The members whose browser part the tab that asked could not start, once they are live. Silence says nothing. */
    async #failedToStart(
        { clients }: SwitchedGroup,
        id: ConversationId,
        by: string,
        from: Turn | undefined,
        signal?: AbortSignal,
    ): Promise<{ failed: string[]; silent: string[] }> {
        const said = await Promise.all(
            [...clients].map(
                async ([file, client]) =>
                    [file, await this.#started(file, id, by, client, from, signal)] as const,
            ),
        );
        const those = (wanted: (each: Started) => boolean) =>
            said.filter(([, each]) => wanted(each)).map(([file]) => file);

        return {
            failed: those((each) => each === "failed"),
            silent: those((each) => each !== "failed" && each !== "started"),
        };
    }

    /**
     * A change that just went live threw as it started in the tab that asked, and that tab said so: all of it goes back,
     * as 1 change, once, while its own loads still run and that tab is there. It brings back only what ran a moment ago,
     * so it asks nothing.
     */
    async #revertGroup(
        { group }: SwitchedGroup,
        id: ConversationId,
        by: string,
        from: Turn,
        signal?: AbortSignal,
    ): Promise<void> {
        const { loader } = this.#app;

        await loader.applyGroup(group.helper, {
            binding: group.id,
            consent: loader.groupConsent(loader.readGroup(group.helper, true), group.id),
            undo: true,
            reverse: group,
            still: () => {
                this.#still(id, by, signal);

                if (this.#asker(from, signal) === undefined) {
                    throw new Error("the tab that said so left the session");
                }
            },
        });
        await this.#app.moduleChanged();
    }

    /** Where the files are that the last staged change, or its undo, took away. */
    #appliedFiles(file: string): string {
        return join(this.#folder, ".staged", file.replace(/\.ts$/, ""), "applied", "files");
    }

    /** The Undo of a tap that a staged version came with. None when shared code beside it cannot be covered. */
    #keptFirst(file: string, by: string): string | undefined {
        try {
            return this.#keep(file, by, dropInDigest(this.#folder, file), false);
        } catch {
            return undefined;
        }
    }

    /** Off, and the files from before back, for the version `expected` only, while nobody changed anything since. */
    async #withdraw(
        file: string,
        user: User,
        expected: string | undefined,
        still: () => void,
    ): Promise<void> {
        await this.#app.loader.withdrawStaged(file, {
            ...(expected === undefined ? {} : { expected }),
            still,
            turnOff: () => this.#app.setExtensionEnabled(user, file, false),
        });
    }

    /** `undo` of the staged change that turned a drop-in on. It is no way to turn anything on, so it asks nothing. */
    async #undoFirst(
        file: string,
        id: ConversationId,
        by: string,
        approved: Staged,
        signal?: AbortSignal,
    ): Promise<string> {
        const user = this.#app.steeringUser(id, by);
        const data = this.#undoData(file, "it");

        try {
            if (user === undefined) {
                throw new Error("the request ended first");
            }

            await this.#app.loader.withdrawStaged(file, {
                approved,
                still: () => this.#still(id, by, signal),
                turnOff: () => this.#app.setExtensionEnabled(user, file, false),
            });
        } catch (error) {
            throw new Error(
                `Not taken back: ${describe(error)}\n${file} is ${this.#dropIn(file)?.enabled === true ? "on" : "off"}, and newer files stay.`,
            );
        }

        return `${file} is off, as before the staged version, and ${this.#dropIn(file) === undefined ? "its files are gone from the drop-in folder" : "its files from before are back"}. ${data} That version is in ${this.#appliedFiles(file)}/. To turn it on again needs a new yes of the owner.`;
    }

    #candidate(
        file: string,
        id: ConversationId,
        by: string,
        { url, replaces, title, tools, preferences }: StagedClient,
    ): Omit<ExtensionCandidateHint, "nonce"> {
        const module = file.replace(/\.ts$/, "");

        return {
            kind: "extension_candidate",
            personId: by,
            conversationId: Number(id),
            file,
            module,
            entry: {
                module,
                title,
                url,
                tools,
                reports: true,
                ...(preferences ? { preferences: true as const } : {}),
            },
            replaces: replaces ?? null,
            boot: this.#app.boot,
        };
    }

    /** Whether the version that the tab tried did start there, now that it is live. Silence says nothing. */
    async #started(
        file: string,
        id: ConversationId,
        by: string,
        client: StagedClient,
        from: Turn | undefined,
        signal?: AbortSignal,
        check?: ViewCheck,
    ): Promise<Started> {
        const tab = () => (from === undefined ? undefined : this.#asker(from, signal));
        const target = tab();

        if (target === undefined) {
            return "unknown";
        }

        const stagedProof = check && this.#stagedProof(file, client.url, check, target.connection);

        return this.#answer(
            target,
            {
                ...this.#candidate(file, id, by, client),
                live: true,
                ...(stagedProof && { stagedProof }),
            },
            { answers: STARTED, until: Date.now() + this.reportMs, tab, signal },
        );
    }

    /** Show a change of `kind` in the tab that asked for it, or say why not. */
    async apply(
        input: CustomizationInput,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        context: Context,
    ): Promise<string> {
        const id = api.conversationId;

        // What is no change that this server knows must not end as one of an extension.
        if (!["extension", "theme", "layout"].includes(input.kind)) {
            throw new Error("This Pi Pocket does not know that kind of change.");
        }

        const localId =
            input.kind === "extension" && !input.action && typeof input.id === "string"
                ? VIEW.exec(input.id)?.[1]
                : undefined;
        const check: ViewCheck | undefined = localId
            ? { localId, signal: context.abortSignal }
            : undefined;
        const by = await this.#requester(id, context, check);

        if (input.kind === "extension" && input.id?.startsWith("view:") && !localId) {
            throw new Error("A view check needs view:<local-id> on an extension apply.");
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

        if (input.kind === "theme") {
            return this.#theme(input.id, id, by, context);
        }

        return this.#withView(check, () => this.#extension(input, api, by, context, check));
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
        {
            file,
            summary,
            action,
            transformation,
        }: Extract<CustomizationInput, { kind: "extension" }>,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        by: string,
        context: Context,
        check?: ViewCheck,
    ): Promise<string> {
        const id = api.conversationId;

        if (FILE.test(file) && this.#builtIn(file) !== undefined) {
            return action === undefined
                ? this.#edit(file, summary, api, by, context, check)
                : this.#backFor(file, action, id, by, context);
        }

        const module = FILE.test(file) ? this.#dropIn(file) : undefined;

        if (action !== undefined) {
            throw new Error(
                "undo and original are for an edit of a built-in module. For a drop-in, put its files back.",
            );
        }

        if (module === undefined) {
            throw new Error(`There is no drop-in extension ${file} in ${this.#folder}`);
        }

        if (module.enabled) {
            // A direct save that waits for a card (`holdSave`, or one that reached further) goes live only with the
            // app's card.
            if (this.#app.loader.held(file)) {
                return this.#appChange(`@${file}`, "apply", api, context, summary);
            }

            try {
                return await this.#again(file, id, by, context, check);
            } catch (error) {
                if (widerOf(error) === undefined && causeOf(error, HeldSave) === undefined) {
                    throw error;
                }

                return this.#appChange(`@${file}`, "apply", api, context, summary);
            }
        }

        if (fromGallery(this.#folder, file)) {
            throw new Error(
                "This one came from the gallery: the owner turns it on in Tools → Extensions.",
            );
        }

        const key = transformationKey(this.#app, file, transformation);
        const join = joinLine(this.#app, file, key);
        const lines = turnOnReview(this.#app, file);
        const refusal = await this.#askToChange(
            {
                file,
                digest: dropInDigest(this.#folder, file),
                check,
                transformation: key,
                join,
                ...(lines.length > 0 && { review: lines.join("\n") }),
            },
            {
                title: module.title,
                line: [npmSource(this.#folder, file), summaryLine(summary), join]
                    .filter(Boolean)
                    .join("\n"),
                lines,
                reason: "It runs in Pi Pocket with your rights, and later edits of it go live.",
            },
            api,
            by,
            context,
        );

        return (
            refusal ??
            (await this.#state(file, "The owner turned it on.", context, check)) +
                this.#receipt(file, key)
        );
    }

    #receipt(file: string, key: string): string {
        return this.#app.config.extensionActivations[file]?.transformation === key
            ? `\nTransformation: ${key}. Reuse this key for other members.`
            : "";
    }

    /** List or turn off an exact set of installed drop-ins. Only the original owner tab can allow the change. */
    async manage(
        action: "list" | "disable",
        target: SwitchTarget,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        context: Context,
    ): Promise<string> {
        const origin: Origin = {};
        const by = await this.#requester(api.conversationId, context, origin);

        if (action === "list") {
            return listDropIns(this.#app);
        }

        const from = origin.stage ?? origin.from;
        const signal = context.abortSignal;

        if (action !== "disable" || !from || !this.#asker(from, signal)) {
            throw new Error(
                "Only the original owner tab in this session can turn off extensions. Nothing changed.",
            );
        }

        const plan = reviewSwitch(this.#app, target);
        const first = plan.changes[0];

        if (!first) {
            return "Nothing to turn off. " + plan.kept;
        }

        const disable: NonNullable<Asked["disable"]> = { from, target, plan, signal };
        const refusal = await this.#askToChange(
            { file: first.file, digest: randomUUID(), disable },
            {
                title: plan.title,
                line: plan.summary,
                reason: "For everyone. Files, settings and stored data stay.",
            },
            api,
            by,
            context,
        );

        return refusal ?? disable.result!;
    }

    /**
     * A machine build, with the owner's cards (`dep-builder.ts` `prepare`): 1 card of the lockfile and the built bytes
     * where an OS network sandbox exists, else the lockfile card, then the card of the built files. Only this owner's own
     * request shows them.
     */
    async build(
        spec: string,
        action: "install" | "update" | undefined,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        context: Context,
    ): Promise<string> {
        const builder = this.#app.depth.depBuilder;

        if (builder === undefined) {
            throw new Error("Machine builds are off.");
        }

        const id = api.conversationId;
        const signal = context.abortSignal;
        const asked: Origin = {};
        const by = await this.#requester(id, context, asked);
        const from = asked.stage ?? asked.from;
        const still = () => this.#still(id, by, signal);

        const card = (preview: BuildPreview, suffix: string) => {
            still();

            return this.#askToChange(
                {
                    file: `${preview.module}.ts`,
                    digest: `${randomUUID()}:${preview.digest}`,
                    build: preview.phase,
                },
                {
                    title: preview.title,
                    line: preview.summary,
                    reason:
                        preview.phase === "lockfile"
                            ? "Nothing runs before the build. You approve the built files next."
                            : "Not reviewed by the gallery. Runs with your rights, outside Lancet Guard. Browser code runs with each user's rights.",
                },
                api,
                by,
                context,
                suffix,
            );
        };

        // The bounded, verified fetch, and with an OS network sandbox the offline build too: then 1 card (design §2.4).
        let preview: BuildPreview = (await builder.prepare({ spec, action }, signal)).preview;
        let refused = await card(preview, "");

        if (refused) {
            return refused;
        }

        if (preview.phase === "lockfile") {
            preview = await builder.run(preview.digest, signal, preview.module);
            refused = await card(preview, ":artifacts");

            if (refused) {
                return refused;
            }
        }

        still();

        const built = preview.phase === "combined" ? preview.artifacts.receipt : preview.receipt;
        const result = await builder.activate(
            this.#app.steeringUser(id, by)!,
            preview.digest,
            preview.module,
        );
        const shown = this.#builtUndo(`${preview.module}.ts`, built, id, by, from, signal);

        return shown ? `${result} The tab that asked shows it, with an Undo.` : result;
    }

    /**
     * The Undo of a machine build, as for an npm release (F bug 1): the same notice, and the same offline Undo of the
     * staged change (`undoNpm`). Only for the exact build that went live, while the tab that asked is still there.
     */
    #builtUndo(
        file: string,
        built: BuildReceipt,
        id: ConversationId,
        by: string,
        from: Turn | undefined,
        signal?: AbortSignal,
    ): boolean {
        const app = this.#app;
        const tab = from && this.#asker(from, signal);
        const revision = app.loader.runningVersion(file);

        if (!from || !tab || revision === undefined || this.#dropIn(file)?.enabled !== true) {
            return false;
        }

        let release: Staged;

        try {
            const directory = realpathSync.native(this.#folder);

            if (liveReceipt(directory, built.module)?.buildDigest !== built.buildDigest) {
                return false;
            }

            release = readUndo(directory, file);
        } catch {
            return false;
        }

        // A build that turned the module on: its Undo turns it off, as for a first npm install.
        if (release.first) {
            this.#send(tab, this.#hint(file, id, by, { undo: this.#keptFirst(file, by) }));

            return true;
        }

        const token = randomUUID();

        this.#updates.set(file, {
            from,
            token,
            revision,
            digest: versionOf({
                digests: release.base,
                base: release.digests,
                sharedDigests: release.sharedDigests,
            }),
            first: false,
        });
        tab.send("customization", {
            ...this.#hint(file, id, by, {}),
            kind: "extension_update",
            npmUndo: token,
            turnedOn: false,
            restoresStore: this.#restoredStores([file]).length > 0,
        });

        return true;
    }

    /** Only this owner's own request can show the package card. Even an enabled update needs a fresh tap. */
    async npm(
        spec: string,
        action: NpmAction,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        context: Context,
        transformation?: string,
    ): Promise<string> {
        const app = this.#app;
        const asked: Origin = {};
        const id = api.conversationId;
        const signal = context.abortSignal;
        const by = await this.#requester(id, context, asked);
        let from = asked.stage ?? asked.from;
        const { preview, change } = await prepareNpm(app, action, spec, signal);
        const { file, title, summary, reason, digest } = preview;
        const still = () => this.#still(id, by, signal);

        still();
        this.#needsTab(change, from, signal);
        const key =
            change.first && action !== "remove"
                ? transformationKey(app, file, transformation)
                : undefined;
        const join = key && joinLine(app, file, key);
        const refused = await this.#askToChange(
            { file, digest: randomUUID() + ":" + digest, npm: action, transformation: key },
            { title, line: [summary, join].filter(Boolean).join("\n"), reason },
            api,
            by,
            context,
        );

        if (refused) {
            return refused;
        }

        if (from?.appTab && hasScript(change)) {
            from = await this.#resume(from, still, signal);
        }

        still();
        const user = app.steeringUser(id, by)!;
        const trial = this.#trial(file, id, by, from, still, signal);
        // The approval record before the update: its automatic rollback puts it back.
        const approval = app.config.approvalOf(file);
        let result: string;
        let revision: string | undefined;

        try {
            const plan = await prepareNpm(app, action, spec, signal);

            this.#needsTab(plan.change, from, signal);
            result = await applyNpm(app, user, plan, digest, {
                ...trial,
                activation: key ? () => memberActivation(app, file, key, join) : undefined,
                published: () => {
                    revision = app.loader.runningVersion(file);
                },
            });
        } catch (error) {
            trial.putAway();

            throw error;
        }

        if (action === "remove") {
            return result;
        }

        const { client } = trial;
        const started = client && (await this.#started(file, id, by, client, from, signal));

        if (client && started === "failed") {
            const current = () => {
                still();

                if (
                    this.#url(file) !== client.url ||
                    revision !== app.loader.runningVersion(file)
                ) {
                    throw new Error("Another version is live.");
                }
            };

            const data = this.#undoData(file, "it");

            if (change.first) {
                await this.#withdraw(file, user, versionOf(change), current);
            } else {
                // The host's own rollback of its failed update: the approved files and record come back.
                await app.loader.applyStaged(file, { undo: true, approved: true, still: current });

                if (approval !== undefined) {
                    app.config.restoreApproval(file, approval);
                }

                await app.moduleChanged();
            }

            throw new Error(`Browser startup failed. The previous files are back. ${data}`);
        }

        const tab = from && this.#asker(from, signal);

        if (
            from &&
            tab &&
            revision &&
            revision === app.loader.runningVersion(file) &&
            this.#dropIn(file)?.enabled &&
            (!client || this.#url(file) === client.url)
        ) {
            if (action === "update") {
                const token = randomUUID();
                const dependents = change.first ? npmDetails(app).get(file)?.dependents : undefined;

                this.#updates.set(file, {
                    from,
                    token,
                    revision,
                    digest: versionOf(change),
                    first: change.first,
                    dependents,
                });
                // An older tab must not mistake an enabled update for a request to choose views.
                tab.send("customization", {
                    ...this.#hint(file, id, by, {}),
                    kind: "extension_update",
                    npmUndo: token,
                    turnedOn: change.first,
                    dependents,
                    // The notice says before the tap that its Undo puts the owned store back (design §1(b)).
                    restoresStore: this.#restoredStores([file]).length > 0,
                });
            } else {
                this.#send(tab, this.#hint(file, id, by, { undo: this.#keptFirst(file, by) }));
            }
        }

        return (
            result +
            (key ? this.#receipt(file, key) : "") +
            (client
                ? started === "started"
                    ? " The browser part started in the asking tab."
                    : " Browser startup is unconfirmed."
                : "")
        );
    }

    /** Bind the owner-only card to one proposal. What Pi hears when the owner declined, else none. */
    async #askToChange(
        asked: Asked,
        {
            title,
            line,
            reason,
            lines = [],
        }: {
            title: string;
            line: string;
            reason: string;
            /** More lines for the card, after `line` (`LoaderHook.reviewLines`). */
            lines?: readonly string[];
        },
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        by: string,
        context: Context,
        /** For a second card of the same call (a machine build's): its own id. */
        suffix = "",
    ): Promise<string | undefined> {
        const { file } = asked;
        const approval = `${api.taskId}:${api.callId}${suffix}`;
        const card: ApprovalRequest["customization"] = {
            file,
            title,
            summary: [line, ...lines].join("\n"),
            ...(asked.npm ? { npm: { action: asked.npm, digest: asked.digest } } : {}),
            ...(asked.disable ? { disable: { digest: asked.digest } } : {}),
            ...(asked.build ? { build: { phase: asked.build, digest: asked.digest } } : {}),
            ...(asked.storeUndo ? { storeUndo: { digest: asked.digest } } : {}),
            ...(asked.app ? { app: this.#appCard(asked.app.plan) } : {}),
        };

        this.#asked.set(approval, asked);

        try {
            const answer = await this.#app.approvals.request(
                {
                    id: approval,
                    conversationId: api.conversationId,
                    taskId: api.taskId,
                    callId: api.callId,
                    tool: CUSTOMIZATION_TOOL,
                    ownerOnly: true,
                    subject:
                        asked.npm || asked.disable || asked.build || asked.storeUndo || asked.app
                            ? title
                            : `Turn on ${file}: ${line}`,
                    reason,
                    createdAt: this.#app.now(),
                    customization: card,
                },
                context,
            );

            if (asked.ended !== undefined) {
                throw new Error(asked.ended);
            }

            if (!answer.allow || answer.userId !== by) {
                if (asked.disable) {
                    return "The owner declined. No switches changed. Do not ask again unless they bring it up.";
                }

                if (asked.npm) {
                    return "The owner declined the npm change. Nothing changed. Do not ask again unless they bring it up.";
                }

                if (asked.build) {
                    return "The owner declined the build. Nothing changed. Do not ask again unless they bring it up.";
                }

                if (asked.app) {
                    return `The owner declined the change of the app ${asked.app.plan.name}. Nothing changed. Do not ask again unless they bring it up.`;
                }

                if (asked.storeUndo) {
                    return `The owner declined the Undo. ${file} and its owned store stay as they are. Do not ask again unless they bring it up.`;
                }

                return `${file} stays off: the owner declined. Do not ask again unless they bring it up.`;
            }
        } finally {
            if (this.#asked.get(approval) === asked) {
                this.#asked.delete(approval);
            }
        }

        return undefined;
    }

    /** A drop-in that is on: what is on disk now runs, and the tab that asked chooses its views. */
    async #again(
        file: string,
        id: ConversationId,
        by: string,
        context: Context,
        check?: ViewCheck,
    ): Promise<string> {
        // Not when the folder's watcher comes to it: the hint names the version that runs. When that is the one on disk,
        // it stays, with what the owner does on its pages.
        const found = this.#app.loader.reapply(file);

        if (found === "edited") {
            await this.#app.moduleChanged();
        } else if (found === undefined) {
            await this.#app.reloadExtension(file).catch((error: unknown) => {
                throw new Error(`${describe(error)}. A version that ran before still runs.`, {
                    cause: error,
                });
            });
        }

        const tab = await this.#tab(id, by, context);

        if (tab === undefined) {
            return this.#state(file, this.#notShown(file), context, check);
        }

        const before = this.#turnedOn.get(file);
        let undo: string | undefined;

        // The tap that turned it on showed nothing, as it did not load: its Undo comes with the version that does.
        if (before?.failed === true && before.by === by) {
            undo = this.#keep(file, by, dropInDigest(this.#folder, file), false);
        }

        const hint = this.#hint(file, id, by, { undo });

        this.#offer(hint, check, tab.connection);
        this.#send(tab, hint);

        return this.#state(
            file,
            "The tab that asked was told to choose its views, with an Undo.",
            context,
            check,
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
    async #state(file: string, said: string, context: Context, check?: ViewCheck): Promise<string> {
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

        // For a targeted check only the requesting connection can speak. Never quote a sibling tab's failures.
        if (module.web?.client !== undefined && !check) {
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
    async allow(
        id: string,
        user: User,
        connection?: unknown,
        group?: unknown,
    ): Promise<CustomizationHint | undefined> {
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

        // The tap says what its card showed. One of an older page shows a single extension, and says nothing: the card
        // stays, for a page that can show it.
        // An app's card: the tap says its digest again, with the owner's 2 choices, from the tab that asked.
        if (asked.app !== undefined) {
            const tap = (group ?? {}) as {
                schema?: unknown;
                digest?: unknown;
                look?: unknown;
                updates?: unknown;
            };

            if (
                tap.schema !== "app" ||
                tap.digest !== asked.digest ||
                typeof tap.look !== "boolean" ||
                (tap.updates !== undefined && typeof tap.updates !== "boolean")
            ) {
                throw new HttpError(409, "Reload Pi Pocket to see what this changes.");
            }

            // The tab that taps runs the trial and takes the look (design §2.4 rule 6): any tab of the owner's that
            // shows this session, not only the one that asked.
            const tapping = [...app.clients].find(
                (client) =>
                    typeof connection === "string" &&
                    client.connection === connection &&
                    client.user.id === user.id &&
                    client.user.role === "owner" &&
                    client.user.sessions === undefined &&
                    client.conversationId === request.conversationId &&
                    client.visit !== undefined,
            );

            if (tapping === undefined) {
                throw new HttpError(
                    409,
                    "Tap in a tab that shows this session: it tries the change first. Or decline here.",
                );
            }

            const from: Turn = {
                conversationId: request.conversationId,
                requestId: asked.app.from?.requestId ?? randomUUID(),
                by: user.id,
                tab: tapping.id,
                connection: tapping.connection,
                visit: tapping.visit,
                ...(tapping.appTab === undefined ? {} : { appTab: tapping.appTab }),
            };

            this.#asked.delete(id);

            // The look is a choice only for an app with a browser part.
            const look = tap.look && this.#appCard(asked.app.plan).look;

            return this.#allowApp(
                request,
                asked,
                { ...asked.app, from },
                user,
                look,
                tap.updates === true,
            );
        }

        if (
            !isDeepStrictEqual(
                group,
                asked.disable
                    ? { schema: "disable", digest: asked.digest }
                    : asked.npm
                      ? { schema: "npm", digest: asked.digest }
                      : asked.build
                        ? { schema: "build", digest: asked.digest }
                        : asked.storeUndo
                          ? { schema: "store-undo", digest: asked.digest }
                          : asked.group === undefined
                            ? undefined
                            : { schema: "group-2", digest: asked.digest },
            )
        ) {
            throw new HttpError(409, "Reload Pi Pocket to see what this changes.");
        }

        if (
            asked.group !== undefined &&
            (asked.group.from.by !== user.id ||
                typeof connection !== "string" ||
                this.#returned(asked.group.from)?.connection !== connection)
        ) {
            throw new HttpError(
                409,
                "Only the tab that asked for this can allow it. Return to this session in that tab, or decline here.",
            );
        }

        if (
            asked.disable &&
            (typeof connection !== "string" ||
                this.#asker(asked.disable.from, asked.disable.signal)?.connection !== connection)
        ) {
            throw new HttpError(
                409,
                "Only the original tab can turn these off. Decline here if it closed.",
            );
        }

        // One tap takes it: a second one finds nothing.
        this.#asked.delete(id);

        if (asked.group?.from.appTab || (asked.first?.browser && asked.first.from?.appTab)) {
            app.approvals.preparing(request);
        }

        // The asker does the change, after the tap: an npm release, a machine build's next step, or a staged Undo.
        if (asked.npm || asked.build || asked.storeUndo) {
            await app.answerApproval(id, true, user, undefined, true);

            return undefined;
        }

        if (asked.group !== undefined) {
            await this.#allowGroup(request, asked, asked.group, user);

            return undefined;
        }

        if (asked.edit !== undefined) {
            return this.#allowEdit(id, asked, asked.edit, request.conversationId, user, connection);
        }

        if (asked.first !== undefined) {
            return this.#allowFirst(request, asked, asked.first, user, connection);
        }

        const { file } = asked;

        const end = (why: string): HttpError => {
            asked.ended = why;
            app.approvals.answer(id, { allow: false, by: "Pi Pocket", userId: user.id });

            return new HttpError(409, why);
        };

        if (asked.disable) {
            const { plan, target } = asked.disable;
            let current;

            try {
                current = reviewSwitch(app, target);
            } catch {
                // A missing file or a newly protected extension is also a change.
            }

            if (!isDeepStrictEqual(current, plan)) {
                throw end(
                    "The extensions or their dependents changed. No switches changed. Review the current set first.",
                );
            }

            // Claim the card in the same step as the switches. A late Decline cannot mask a committed change.
            const work = this.#turnOff(user, asked.disable);

            asked.disable.result = work.then(({ result }) => result);
            await app.answerApproval(id, true, user, undefined, true);

            return (await work).hint;
        }

        const same = () => {
            try {
                return (
                    dropInDigest(this.#folder, file) === asked.digest &&
                    (asked.review ?? "") === turnOnReview(app, file).join("\n")
                );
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
        let receipt;

        try {
            receipt = memberActivation(app, file, asked.transformation!, asked.join);
        } catch (failure) {
            throw end(describe(failure));
        }

        try {
            await app.setExtensionEnabled(user, file, true, "customization", receipt);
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

        this.#offer(hint, asked.check, connection);
        // The call can be gone (Stop): the owner's tap holds all the same.
        await app.answerApproval(id, true, user, undefined, true);

        return hint;
    }

    // ─── A built-in module, changed in place ─────────────────────────────────

    #builtIn(file: string) {
        return this.#app.loader
            .list()
            .find((each) => each.file === file && each.source === "built-in");
    }

    /** Make a version of the draft, ask when the owner has to, and run it. */
    async #edit(
        file: string,
        summary: string,
        api: Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">,
        by: string,
        context: Context,
        check?: ViewCheck,
    ): Promise<string> {
        const app = this.#app;
        const edits = app.moduleEdits;
        const id = api.conversationId;
        const line = summaryLine(summary);
        const next = edits.prepare(file, line);
        const before = edits.running(file)?.revision;
        const choice = edits.choice(file);
        const { title, enabled } = this.#builtIn(file)!;

        if (next.revision === before) {
            return `${title} already runs this version. Change the files in ${edits.draft(file)}/ first.`;
        }

        // A change over an update conflict needs a fresh yes, even if this module ran an edit before.
        const held = edits.reapplying(file, next);

        if (
            held === undefined &&
            choice !== undefined &&
            enabled &&
            (choice.reach.server || !next.server)
        ) {
            try {
                await this.#run(file, next, before, choice.reach, by);
            } catch (error) {
                throw this.#notRun(file, error);
            }

            const tab = await this.#tab(id, by, context);

            if (tab !== undefined) {
                const hint = this.#editHint(file, next.revision, before, id, by);

                this.#offer(hint, check, tab.connection);
                this.#send(tab, hint);
            }

            return this.#editState(
                file,
                next.revision,
                "It took the place of the version before.",
                context,
            );
        }

        const approval = `${api.taskId}:${api.callId}`;
        const edit: NonNullable<Asked["edit"]> = { next, before, held };
        const asked: Asked = { file, digest: next.revision, edit, check };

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
                    subject: `Change ${title}: ${line}`,
                    reason:
                        (held
                            ? `Reapply after an update? This replaces the installed version, not your data. `
                            : "") +
                        `${
                            next.server
                                ? `It changes what the server runs for ${title}, with your rights`
                                : `It changes the screens of ${title}`
                        }, for everyone who uses it. Later changes of it go live.`,
                    createdAt: app.now(),
                    customization: {
                        file,
                        title,
                        summary: line,
                        edit: { files: [...next.files] },
                    },
                },
                context,
            );

            if (asked.ended !== undefined) {
                throw new Error(asked.ended);
            }

            if (!answer.allow || answer.userId !== by) {
                return `${title} stays as it is: the owner declined. Do not ask again unless they bring it up.`;
            }
        } finally {
            if (this.#asked.get(approval) === asked) {
                this.#asked.delete(approval);
            }
        }

        if (edit.error !== undefined) {
            throw this.#notRun(file, edit.error);
        }

        return this.#editState(file, next.revision, "The owner allowed it.", context);
    }

    /** Run a version, and choose it in the same step. */
    async #run(
        file: string,
        next: ModuleEdit,
        before: string | undefined,
        allowed: ModuleReach,
        by: string,
        held?: string,
    ): Promise<void> {
        const edits = this.#app.moduleEdits;

        await this.#app.loader.edit(file, next, {
            expected: before,
            allowed,
            choose: () => {
                const choice = edits.choice(file);

                if (
                    held !== undefined &&
                    (choice?.held === undefined || choice.revision !== held)
                ) {
                    throw new HttpError(409, CHANGED);
                }

                return edits.select(file, next, allowed, by);
            },
        });
        edits.prune(file);
        await this.#app.moduleChanged();
    }

    #notRun(file: string, error: unknown): Error {
        const edits = this.#app.moduleEdits;
        const why = describe(error);

        edits.failed(file, why);

        return new Error(
            `The new version did not load: ${why}\nWhat ran before still runs. Mend the files in ${edits.draft(file)}/, then call this again.`,
        );
    }

    async #allowEdit(
        id: string,
        card: Asked,
        asked: NonNullable<Asked["edit"]>,
        conversationId: ConversationId,
        user: User,
        connection: unknown,
    ): Promise<CustomizationHint> {
        const app = this.#app;
        const edits = app.moduleEdits;
        const { file } = card;
        const { next, before, held } = asked;
        let turnedOn = false;
        let error: string | undefined;

        if (!edits.confirms(file, next, held)) {
            card.ended = CHANGED;
            app.approvals.answer(id, { allow: false, by: "Pi Pocket", userId: user.id });

            throw new HttpError(409, CHANGED);
        }

        try {
            // Off until now: the installed version first, as what the edit may reach is measured by it.
            if (this.#builtIn(file)?.enabled !== true) {
                await app.setExtensionEnabled(user, file, true, "customization");
                turnedOn = true;
            }

            const known = edits.allowed(file);

            if (known === undefined) {
                throw new Error(
                    "the installed version did not load, so there is nothing to go back to",
                );
            }

            const allowed = { ...known, server: next.server || known.server };

            // Their yes holds for the versions that mend this one, too.
            edits.allow(file, allowed, user.id);
            await this.#run(file, next, before, allowed, user.id, held);
        } catch (failure) {
            asked.error = error = describe(failure);
        }

        const hint = this.#editHint(file, next.revision, before, conversationId, user.id, error);

        if (turnedOn && error === undefined) {
            this.#turnedOnFor.set(file, next.revision);
        }

        if (error === undefined) {
            app.notice(
                "info",
                `${user.name} changed ${this.#builtIn(file)!.title}.`,
                undefined,
                user.id,
            );
        }

        this.#offer(hint, card.check, connection);
        await app.answerApproval(id, true, user, undefined, true);

        return hint;
    }

    #editHint(
        file: string,
        revision: string,
        before: string | undefined,
        id: ConversationId,
        by: string,
        error?: string,
    ): CustomizationHint {
        return {
            personId: by,
            conversationId: Number(id),
            title: this.#builtIn(file)?.title ?? file,
            kind: "extension",
            file,
            module: file.replace(/\.ts$/, ""),
            url: error === undefined ? this.#url(file) : null,
            turnedOn: false,
            ...(error === undefined
                ? { edit: { revision, first: before === undefined } }
                : { error }),
        };
    }

    /** What Pi reads of a version that runs: whether it stayed, once a tab said how its browser part did. */
    async #editState(
        file: string,
        revision: string,
        said: string,
        context: Context,
    ): Promise<string> {
        const edits = this.#app.moduleEdits;
        const until = Date.now() + this.reportMs;
        const waits = () =>
            edits.running(file)?.revision === revision && edits.choice(file)?.trial === true;

        while (waits() && Date.now() < until) {
            await sleep(100, undefined, { signal: context.abortSignal });
        }

        if (edits.running(file)?.revision !== revision) {
            const error = edits.info(file)?.error;

            return `This version of ${file} does not run any more: ${error ?? "it was taken back"}\nThe version before runs again. Its files are still in ${edits.draft(file)}/.`;
        }

        return [
            said,
            "Its server part and browser part run in the place of the installed module, with the same stored data.",
            this.#builtIn(file)?.web?.client === undefined
                ? "It has no browser part."
                : waits()
                  ? "No tab of the owner's has reported on its browser part yet. If it does not start there, both parts go back."
                  : "Its browser part started in a tab of the owner's. Whether it draws right is not known here.",
        ].join("\n");
    }

    /** `action` of the tool: the owner asks Pi to take an edit back. */
    async #backFor(
        file: string,
        action: "undo" | "original",
        id: ConversationId,
        by: string,
        context: Context,
    ): Promise<string> {
        const user = this.#app.steeringUser(id, by);
        const revision = this.#app.moduleEdits.choice(file)?.revision;

        context.abortSignal?.throwIfAborted();

        if (user === undefined || revision === undefined) {
            throw new Error(`${file} runs as installed: there is no edit to take back.`);
        }

        await this.back(user, file, action, revision);

        return this.#app.moduleEdits.running(file) === undefined
            ? `${file} runs as installed again. Its stored data stays.`
            : `The version of ${file} before the last one runs again. Its stored data stays.`;
    }

    /** The owner goes back from `revision`: one version (`undo`), or to the installed one. */
    async back(
        user: User,
        file: string,
        action: "undo" | "original",
        revision: unknown,
    ): Promise<void> {
        const app = this.#app;
        const edits = app.moduleEdits;
        const choice = edits.choice(file);

        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (choice?.revision === undefined || choice.revision !== revision) {
            throw new HttpError(409, `${file} changed since, so it stays as it is.`);
        }

        const module = this.#builtIn(file);
        const running = edits.running(file)?.revision;
        // One that is held does not run: Undo then forgets it, as the installed version runs already.
        const to = action === "undo" && running !== undefined ? edits.before(file) : undefined;

        if (running === undefined || module?.enabled !== true) {
            edits.back(file, to, false);
        } else {
            await app.loader.edit(file, to, {
                expected: running,
                choose: () => edits.back(file, to, false),
            });
        }

        edits.failed(file, undefined);
        edits.resetDraft(file);
        edits.prune(file, choice.previousHeld);
        await app.moduleChanged();

        // The owner's yes to that version turned the module on, too.
        if (to === undefined && this.#turnedOnFor.get(file) === revision) {
            await app.setExtensionEnabled(user, file, false);
        }

        this.#turnedOnFor.delete(file);
        app.notice(
            "info",
            `${user.name} put ${module?.title ?? file} back${to === undefined ? " as installed" : " one version"}.`,
        );
    }

    /** A version's browser part never started in the owner's tab: both parts go back, and Pi can mend the draft. */
    async editFailed(file: string, revision: string, why: string): Promise<void> {
        const app = this.#app;
        const edits = app.moduleEdits;
        const to = edits.before(file);

        try {
            await app.loader.edit(file, to, {
                expected: revision,
                choose: () => edits.back(file, to, true),
            });
        } catch (error) {
            // Another version came meanwhile, or the module went off: this report is about neither.
            if (!(error instanceof HttpError && error.status === 409)) {
                app.ownerNotice("error", `${file} could not go back: ${describe(error)}`);
            }

            return;
        }

        edits.failed(file, why);
        await app.moduleChanged();
        app.ownerNotice(
            "warning",
            `The change of ${this.#builtIn(file)?.title ?? file} did not start in your tab, so the version before runs again.`,
        );
    }

    /** Someone turned a module on or off: an Undo from before is over. */
    switched(file: string): void {
        for (const pending of this.#receipts.values()) {
            if (pending.file === file) {
                pending.cancel();
            }
        }

        for (const pending of this.#checks.values()) {
            if (pending.file === file) {
                pending.stop();
            }
        }

        this.#turnedOn.delete(file);
        this.#turnedOnFor.delete(file);
        this.#updates.delete(file);

        for (const [key, kept] of this.#disabled) {
            if (kept.changes.some((change) => change.file === file)) {
                this.#disabled.delete(key);
            }
        }
    }

    async #turnOff(
        user: User,
        disable: NonNullable<Asked["disable"]>,
    ): Promise<{ result: string; hint?: CustomizationHint }> {
        const app = this.#app;
        const { from, plan } = disable;
        const changes = [];
        const work = [];

        // Each normal switch saves the choice and uninstalls synchronously before awaiting client refresh.
        // A write failure stops the batch. Record only committed switches, before any other tap can arrive.
        for (const change of plan.changes) {
            work.push(app.setExtensionEnabled(user, change.file, false, "customization"));

            if (app.config.extensionChoice(change.file) !== false) {
                break;
            }

            changes.push(change);
        }

        const file = changes[0]?.file;
        const undo = randomUUID();

        if (file) {
            this.#disabled.set(file, { from, undo, changes });
        }

        const results = await Promise.allSettled(work);
        const off = plan.changes.filter((item) => app.config.extensionChoice(item.file) === false);
        const on = plan.changes.filter((item) => !off.includes(item));
        const errors = results.flatMap((result, index) =>
            result.status === "rejected" ? [plan.changes[index]!.file] : [],
        );
        const title =
            off.length === 1 ? off[0]!.file + " is off." : off.length + " extensions are off.";

        const result = [
            off.length && "Off: " + off.map((item) => item.file).join(", ") + ".",
            on.length && "Still on: " + on.map((item) => item.file).join(", ") + ".",
            errors.length &&
                "Switch or cleanup failed: " + errors.join(", ") + ". Check Installed.",
            plan.kept,
        ]
            .filter(Boolean)
            .join(" ");

        if (!file || this.#disabled.get(file)?.undo !== undo) {
            return { result };
        }

        return {
            result,
            hint: {
                kind: "extension_disabled",
                personId: from.by,
                conversationId: Number(from.conversationId),
                file,
                undo,
                title: errors.length ? result : title,
            },
        };
    }

    /** One tap can restore only these switches, with the same code, in the original tab. Never select views. */
    async undoDisable(
        user: User,
        file: string,
        token: unknown,
        connection: unknown,
    ): Promise<void> {
        const app = this.#app;
        const kept = this.#disabled.get(file);
        const stale = () =>
            new HttpError(409, "A switch, the files or the original tab changed. Keep newer work.");

        if (
            !kept ||
            kept.undo !== token ||
            kept.from.by !== user.id ||
            user.role !== "owner" ||
            user.sessions ||
            typeof connection !== "string" ||
            this.#asker(kept.from)?.connection !== connection
        ) {
            throw stale();
        }

        // As in Installed, a revoked gallery release must not come back on. Recheck the tab after the lookup.
        const gallery = kept.changes.filter((item) => fromGallery(this.#folder, item.file));

        if (gallery.length) {
            const { items, error } = await app.gallery.installed();

            if (
                error ||
                gallery.some(
                    ({ file }) => items.find((item) => item.file === file)?.revoked !== null,
                )
            ) {
                throw new HttpError(
                    409,
                    "A gallery release is revoked or could not be checked. Nothing was turned on.",
                );
            }

            if (
                this.#disabled.get(file) !== kept ||
                this.#asker(kept.from)?.connection !== connection
            ) {
                throw stale();
            }
        }

        const modules = app.loader.list();

        const same = (change: (typeof kept.changes)[number]) => {
            try {
                return isDeepStrictEqual(change.code, switchCode(app, change.file));
            } catch {
                return false;
            }
        };

        for (const change of kept.changes) {
            const module = modules.find((item) => item.file === change.file);

            if (
                !module ||
                module.source !== "drop-in" ||
                module.enabled ||
                module.required ||
                !same(change)
            ) {
                throw stale();
            }
        }

        this.#disabled.delete(file);
        const results = await Promise.allSettled(
            kept.changes.map(async (change) => {
                const { file, activation } = change;
                const loading = app.setExtensionEnabled(
                    user,
                    file,
                    true,
                    "customization",
                    activation,
                );
                const generation = app.loader.loadGeneration(file);

                try {
                    await loading;
                } finally {
                    if (app.loader.loadGeneration(file) === generation && !same(change)) {
                        await app.setExtensionEnabled(user, file, false);
                    }
                }
            }),
        );
        const failures = results.flatMap((result, index) => {
            const name = kept.changes[index]!.file;
            const on = app.loader.enabled(name);

            return result.status === "fulfilled" && on
                ? []
                : [name + (on ? " (on, load or refresh failed)" : " (off)")];
        });

        if (failures.length) {
            throw new HttpError(
                409,
                "Undo incomplete: " + failures.join(", ") + ". Check Installed.",
            );
        }
    }

    /**
     * Undo the exact npm update the owner saw, not whatever the last staged change happens to be now; or an app change,
     * which can wait for a card (`asks`).
     */
    async undoNpm(user: User, file: string, token: unknown): Promise<{ asks: true } | undefined> {
        const app = this.#app;

        // The notice of an app change takes back the whole change.
        if (typeof token === "string" && this.#appUndos.has(token)) {
            return this.#undoFromNotice(user, token);
        }

        const kept = this.#updates.get(file);
        const stale = () =>
            new HttpError(
                409,
                `The update of ${file} changed or the original tab left. Keep newer work.`,
            );

        if (
            !kept ||
            kept.token !== token ||
            user.id !== kept.from.by ||
            user.role !== "owner" ||
            user.sessions
        ) {
            throw stale();
        }

        const { from, first, revision } = kept;
        const { conversationId: id, by } = from;

        const current = () => {
            if (
                this.#updates.get(file) !== kept ||
                !this.#asker(from) ||
                app.loader.runningVersion(file) !== revision ||
                !app.loader.enabled(file) ||
                (first &&
                    !isDeepStrictEqual(kept.dependents, npmDetails(app).get(file)?.dependents))
            ) {
                throw stale();
            }
        };

        /** The Undo of this very update, while nothing changed since. */
        const check = () => {
            current();

            const release = readUndo(realpathSync.native(this.#folder), file);

            if (
                release.first !== first ||
                versionOf({
                    digests: release.base,
                    base: release.digests,
                    sharedDigests: release.sharedDigests,
                }) !== kept.digest
            ) {
                throw stale();
            }

            return release;
        };

        const before = check();
        const run = () => this.#undoUpdate(user, file, kept, before, current, check);

        if (!undoRestoresStore(before)) {
            await run();

            return undefined;
        }

        // It loses the store writes since: the snapshot first, then the owner's tap on the same card as Pi's Undo.
        try {
            await this.#checkSnapshots([before]);
        } catch (error) {
            throw new HttpError(409, `Not undone: ${describe(error)} Nothing changed.`);
        }

        const name = file.replace(/\.ts$/, "");
        const notice = { name, by, conversation: id, files: [file] };

        return this.#askFromNotice(notice, kept.token, async ({ api, context }) => {
            const refused = await this.#askStoreUndo(
                name,
                [before],
                undefined,
                `It puts the files from before the last update of ${file} back, and its owned store back to its snapshot.${first ? " It also turns it off." : ""}`,
                api,
                by,
                context,
            );

            if (refused === undefined) {
                await run();
                this.#sayUndone(notice, kept.token);
            }
        });
    }

    /** Takes the update `kept` of `file` back, when its Undo is still `before`, as it was checked and shown. */
    async #undoUpdate(
        user: User,
        file: string,
        { from, first }: { from: Turn; first: boolean },
        before: Staged,
        current: () => void,
        check: () => Staged,
    ): Promise<void> {
        const app = this.#app;
        const { conversationId: id, by } = from;

        await app.gallery.exclusive(async () => {
            const release = check();

            if (undoDigest(release) !== undoDigest(before)) {
                throw new HttpError(409, `The update of ${file} changed. Keep newer work.`);
            }

            if (first) {
                const directory = realpathSync.native(this.#folder);

                // Check all shared inputs before turning it off. A failed-start withdrawal is less strict.
                await this.#withdraw(file, user, undefined, () => {
                    current();
                    checkStage(directory, release);
                });

                return;
            }

            const trial = this.#trial(file, id, by, from, current);

            try {
                await app.loader.applyStaged(file, {
                    undo: true,
                    release,
                    attempt: trial.attempt,
                    still: trial.still,
                });
            } catch (error) {
                trial.putAway();

                throw new HttpError(409, `Not restored: ${describe(error)}. Keep newer work.`);
            }

            this.#updates.delete(file);
            await app.moduleChanged();

            if (
                trial.client &&
                (await this.#started(file, id, by, trial.client, from)) === "failed"
            ) {
                app.ownerNotice(
                    "warning",
                    `Restored ${file}, but its browser part did not start in your tab.`,
                );
            }
        });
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

/** The first error of `kind` in an error's causes. */
function causeOf<T extends Error>(
    error: unknown,
    kind: new (...args: never[]) => T,
): T | undefined {
    for (let each = error, depth = 0; each instanceof Error && depth < 8; depth++) {
        if (each instanceof kind) {
            return each;
        }

        each = each.cause;
    }

    return undefined;
}

/** The version that reached further than the owner approved (`WiderReach`), anywhere in an error's causes. */
const widerOf = (error: unknown) => causeOf(error, WiderReach);

/** A key of a version's files, by their digests: the same files, the same key. */
function filesKey(files: ReadonlyMap<string, Buffer>): string {
    return createHash("sha256")
        .update(JSON.stringify(Object.entries(digestsOf(files)).sort()))
        .digest("hex");
}
