// What the depth acceptance tests share (Track 6): an app with chosen depth flags, a signed-in HTTP client per person,
// drop-ins that go live, staged changes with Undo, and a skip that names the track a test still waits for.
//
// The tests use the Day 0 contracts (`depth-contracts.md`) and the design's routes. Where the contracts give no way to
// observe or drive a step (a pause inside the intent protocol, a stand-in for npm), the test uses one of the
// seams below. Each seam is a request to the track that owns it; until the track lands it, the test skips and says so.
import { type App, openApp, owner, root, scriptedModel } from "../helpers.ts";
import type { TestContext } from "node:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import type { StoreOpLedgerDoc } from "../../src/server/api/owned-store.ts";
import type { DepthFlag } from "../../src/server/depth-flags.ts";
import { createHandler } from "../../src/server/http.ts";
import { beginStage } from "../../src/server/staged-dropins.ts";

/** The environment variable of each flag (`depth-flags.ts`). The tests turn flags on only this way. */
export const FLAG_ENV: Readonly<Record<DepthFlag, string>> = {
    recordsV2: "PI_POCKET_DEPTH_RECORDS_V2",
    ownedStores: "PI_POCKET_DEPTH_OWNED_STORES",
    agentFacets: "PI_POCKET_DEPTH_AGENT_FACETS",
    depBuilder: "PI_POCKET_DEPTH_DEP_BUILDER",
    universalKnots: "PI_POCKET_DEPTH_UNIVERSAL_KNOTS",
};

/** Set the depth flags for the next app that opens; every flag not named is off. The app reads them once. */
export function setFlags(on: readonly DepthFlag[]): void {
    for (const [flag, name] of Object.entries(FLAG_ENV)) {
        process.env[name] = on.includes(flag as DepthFlag) ? "1" : "0";
    }
}

/**
 * Skip the rest of a test when a track has not landed what it needs. Returns true when the test can go on. A skip is
 * never a pass: the reason names the track and the missing part.
 */
export function landed(t: TestContext, track: number, ready: boolean, what: string): boolean {
    if (!ready) {
        t.skip(`Track ${track} has not landed ${what}`);
    }

    return ready;
}

export interface Reply<T = unknown> {
    readonly status: number;
    readonly body: T;
    readonly text: string;
}

/** One app on its own data folder, served over HTTP on a loopback port, with people who can sign in. */
export interface DepthWorld {
    readonly app: App;
    readonly data: string;
    /** The drop-in folder. */
    readonly folder: string;
    readonly tokens: Map<string, string>;
    /** Add a person; returns the user id. `sessions` limits a guest to those sessions. */
    person(name: string, role: "guest" | "viewer", sessions?: readonly number[]): string;
    /** `path` is after `/api/`. `who` is a name from `person`, or `owner`. */
    call<T = unknown>(
        path: string,
        options?: { method?: string; body?: unknown; who?: string },
    ): Promise<Reply<T>>;
    /** Write drop-in files (paths in the drop-in folder) and, when `on`, turn the module on. */
    dropIn(files: Readonly<Record<string, string>>, file?: string): Promise<void>;
    enable(file: string, on: boolean): Promise<void>;
    /** Stage new versions of a drop-in's files, then apply them as one change. */
    applyStaged(file: string, files: Readonly<Record<string, string>>): Promise<readonly string[]>;
    /** The owner's Undo of the last applied change. */
    undo(file: string): Promise<readonly string[]>;
    /** The load error of a module, if it has one. */
    error(file: string): string | undefined;
    /** Close and open the same data folder again with `flags`: a restart. */
    restart(flags?: readonly DepthFlag[]): Promise<void>;
    close(): Promise<void>;
}

let worlds = 0;

/** Open an app with `flags` on, in a data folder of its own. */
export async function openWorld(
    flags: readonly DepthFlag[],
    model = scriptedModel(),
    data = join(root, `depth-${++worlds}`),
): Promise<DepthWorld> {
    const folder = join(data, "extensions");
    const tokens = new Map<string, string>();
    let app!: App;
    let server: Server;
    let base = "";

    mkdirSync(folder, { recursive: true });

    async function start(on: readonly DepthFlag[]) {
        setFlags(on);
        app = await openApp(model, data);
        server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));
        // Only the client closes an idle connection. A long run of owned-store ops can block the event loop for
        // seconds (about 3 s for 150 ops on a Windows runner). The server starts its keep-alive timer when it
        // sends an answer, but the client starts its own (the server's 5 s less 2 s) only when the loop lets it
        // read the answer. After a block, the server's timer can expire first: the client then sends its next
        // request on that connection in the same turn, and the server closes it unread, which resets it
        // (ECONNRESET). With no server timer, the client's timer alone ends an idle connection; `stop` closes
        // what is left.
        server.keepAliveTimeout = 0;
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;
        tokens.set("owner", app.config.ownerToken);
    }

    async function stop() {
        server.closeAllConnections();
        server.close();
        await app.close();
    }

    const write = (files: Readonly<Record<string, string>>, where = folder) => {
        for (const [path, text] of Object.entries(files)) {
            mkdirSync(dirname(join(where, path)), { recursive: true });
            writeFileSync(join(where, path), text);
        }
    };

    await start(flags);

    return {
        get app() {
            return app;
        },
        data,
        folder,
        tokens,
        person(name, role, sessions) {
            const { user, token } = app.config.addUser(name, role, sessions?.map(String));

            tokens.set(name, token);

            return user.id;
        },
        async call<T>(path: string, { method, body, who = "owner" } = {} as never) {
            const response = await fetch(base + path, {
                method: method ?? (body === undefined ? "GET" : "POST"),
                headers: {
                    authorization: `Bearer ${tokens.get(who)}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
            const text = await response.text();
            let parsed: unknown = text;

            try {
                parsed = JSON.parse(text);
            } catch {
                // Not JSON: keep the text.
            }

            return { status: response.status, body: parsed as T, text };
        },
        async dropIn(files, file) {
            write(files);

            if (file !== undefined) {
                await app.setExtensionEnabled(owner(app), file, true);
            }
        },
        enable: (file, on) => app.setExtensionEnabled(owner(app), file, on),
        async applyStaged(file, files) {
            // The app stages in the folder's native path, as `customizations.ts` does: on Windows the test root can be
            // a short path (C:\Users\RUNNER~1), and the staged folder's link check compares native paths.
            const directory = realpathSync.native(folder);

            // A refused change leaves its draft. As the owner would, move it away and stage again.
            const begin = () => {
                try {
                    return beginStage(directory, file).folder;
                } catch (error) {
                    const left = /^(.*) already has changes that are not live/.exec(
                        (error as Error).message,
                    )?.[1];

                    if (left === undefined) {
                        throw error;
                    }

                    rmSync(left, { recursive: true, force: true });

                    return beginStage(directory, file).folder;
                }
            };

            write(files, begin());

            return app.loader.applyStaged(file, { approved: true, still: () => {} });
        },
        // The owner's Undo, as its card approves it: an Undo that goes back to more powers than the baseline asks.
        undo: (file) =>
            app.loader.applyStaged(file, { undo: true, approved: true, still: () => {} }),
        error: (file) => app.loader.list().find((each) => each.file === file)?.error,
        async restart(next = flags) {
            await stop();
            await start(next);
        },
        close: stop,
    };
}

/**
 * Write a drop-in and turn it on. Returns false (and skips) while a Day 0 stub refuses what it uses: then turning it on
 * fails with "not implemented". Any other failure fails the test.
 */
export async function startDropIn(
    t: TestContext,
    world: DepthWorld,
    files: Readonly<Record<string, string>>,
    file: string,
    track: number,
    what: string,
): Promise<boolean> {
    let failed = "";

    try {
        await world.dropIn(files, file);
    } catch (error) {
        failed = String(error);

        if (!/not implemented/i.test(failed)) {
            throw error;
        }
    }

    return landed(t, track, !/not implemented/i.test(failed + (world.error(file) ?? "")), what);
}

// ─── Seams that Track 6 asks for ─────────────────────────────────────────────────────────────────────────────────
// Each is a member of a track's own service object (`app.depth.<service>`), test-facing, in a file that the track
// owns. None is in a frozen file. `depth-platform-matrix.md` and the Track 6 report list them for the lead.

/** A point inside the intent protocol of `withDurable` or a snapshot (design §1(b)). */
export type StorePausePoint =
    /** Step 1 committed (rows and `_pocket_intents`); Step 2 (Durable) not yet. */
    | "after-step-1"
    /** Step 2 committed; Step 2.5 (WAL checkpoint) and Step 3 not yet. */
    | "after-step-2"
    /** Step 3 is about to delete the intent. `checkpointedSeq` is `durableCheckpointedSeq` now. */
    | "before-step-3"
    /** `VACUUM INTO` finished; `registerSnapshotPins` not yet. */
    | "snapshot-captured";

export interface StorePause {
    readonly module: string;
    readonly op?: string;
    readonly opSeq?: number;
    readonly durableSeq?: number;
    readonly checkpointedSeq?: number;
    readonly snapshotId?: string;
}

/** What a module's store holds, read by the host with no extension code (also while the module is off). */
export interface OwnedStoreState {
    readonly ledger: StoreOpLedgerDoc & {
        /** Track 2: counts the ledger commits that applied an op. */
        readonly lastDurableSeq: number;
        readonly awaitingPin: Readonly<
            Record<string, readonly { readonly op: string; readonly opSeq: number }[]>
        >;
    };
    /** `pocket.store-mirror.<module>`, the target of `kv.patch`. */
    readonly mirror: {
        readonly namespaces: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>;
    };
    readonly pendingIntents: readonly { readonly op: string; readonly opSeq: number }[];
    readonly quarantinedIntents: readonly {
        readonly op: string;
        readonly opSeq: number;
        readonly reason: string;
    }[];
    readonly appliedOps: readonly string[];
    readonly tableVersions: Readonly<Record<string, number>>;
}

/** Track 2: test-facing members of `OwnedStores` (`owned-store-web.ts`). */
export interface OwnedStoresSeam {
    state(module: string): Promise<OwnedStoreState>;
    /** Runs `pause` at `point` for `module`; the protocol waits until it settles. Returns how to take it out. */
    pauseAt(
        module: string,
        point: StorePausePoint,
        pause: (at: StorePause) => Promise<void> | void,
    ): () => void;
    /** Drops `pinned[snapshotId]` and `awaitingPin[snapshotId]`: the snapshot is then an untracked external backup. */
    forgetPins(module: string, snapshotId: string): Promise<void>;
}

/** The pieces of a seam that are there now: a partial seam counts as not landed. */
export function seamOf<T extends object>(
    service: unknown,
    members: readonly (keyof T & string)[],
): T | undefined {
    const candidate = service as Partial<Record<string, unknown>> | undefined;

    return members.every((member) => typeof candidate?.[member] === "function")
        ? (service as T)
        : undefined;
}

export const OWNED_STORES_SEAM = ["state", "pauseAt", "forgetPins"] as const;

/** Track 4: test-facing member of `DepBuilder` (`dep-npm-bridge.ts`). */
export interface DepBuilderSeam {
    /** Stands in for the network of Stage A, as `app.gallery.fetch` does for npm previews. */
    fetch: (url: string) => Promise<Response>;
    /** Maps an approved HTTPS git URL to a local bare repository, for tests only. */
    gitRemote: (url: string) => string | undefined;
}

export const DEP_BUILDER_SEAM = ["fetch", "gitRemote"] as const;

/** A promise and the function that settles it: a gate the test opens. */
export function gate(): { promise: Promise<void>; open: () => void } {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));

    return { promise, open };
}
