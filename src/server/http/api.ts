/**
 * `/api`: the routes the web app calls. Each needs a signed-in person, and each but a GET needs the `X-Pocket` header,
 * which a form on another site cannot send. A conversation's routes are in `conversation-routes.ts`.
 */
import type { Dirent } from "node:fs";
import { access, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import QRCode from "qrcode";
import { MAX_PEEKS } from "../app.ts";
import { MAX_SEEN_ITEMS } from "../seen.ts";
import { layoutProfiles } from "../layout-profiles.ts";
import {
    type Auth,
    COOKIE,
    clearAuthCookie,
    INVITE_MINUTES,
    type InviteGrant,
    type InviteMinutes,
    origin,
    parseCookies,
    quickTunnelHost,
    SIGN_IN_LINK_MS,
} from "../auth.ts";
import type { User } from "../config.ts";
import { customizeDraft } from "../customize.ts";
import { applyNpm, npmDetails, prepareNpm } from "../npm-extensions.ts";
import { MAX_AVATAR, readAvatar } from "../avatars.ts";
import { HttpError } from "../errors.ts";
import { arePrivateManagedWorktreePaths, isPrivateManagedWorktreePath } from "../file-policy.ts";
import { folders } from "../folders.ts";
import { desktopTheme, wallpaperFile } from "../omarchy.ts";
import { expandHome } from "../paths.ts";
import { runningBoard, runningNow } from "../running.ts";
import { serveImage } from "./assets.ts";
import { browserRoutes } from "./browser-routes.ts";
import { conversationRoutes } from "./conversation-routes.ts";
import { createEventStreams, keptPart } from "./events.ts";
import { extensionRoute } from "./extension-routes.ts";
import { extensionRecordRoutes } from "./record-routes.ts";
import { depRoutes } from "./dep-routes.ts";
import { dataRoutes } from "./data-routes.ts";
import { knotRoutes } from "./knot-routes.ts";
import { ownedStoreRoutes } from "./owned-store-routes.ts";
import { isIconColors, storeIconColors } from "../icon-store.ts";
import {
    type ApiRequest,
    conversationId,
    type HttpOptions,
    json,
    readBody,
    readJson,
} from "./io.ts";
import { pushRoutes } from "./push-routes.ts";
import { isThingId } from "../things.ts";
import { checkedTopics, type LiveWish } from "../widget-live.ts";
import { previewStyle } from "./thing-kit.ts";
import { thingsRoutes } from "./things.ts";

/** How long a symlink's target may take to answer before the folder picker leaves it out. */
const SYMLINK_STAT_MS = 1000;

/**
 * Cap active OS symlink stats below Node's default 4-thread libuv pool so stuck mounts cannot
 * starve server-wide async I/O. Timing out stops waiting, but cannot cancel an in-flight OS stat.
 */
const MAX_ACTIVE_SYMLINK_STATS = 2;

type SymlinkStat = (target: string) => Promise<boolean>;

interface PendingLink {
    active: boolean;
    waiters: Set<(isDir: boolean) => void>;
}

const defaultStatLink: SymlinkStat = (target) =>
    stat(target).then(
        (info) => info.isDirectory(),
        () => false,
    );

function createLinkQueue(statLink: SymlinkStat) {
    const pending = new Map<string, PendingLink>();
    let active = 0;

    const dispatch = (): void => {
        for (const [target, entry] of pending) {
            if (active >= MAX_ACTIVE_SYMLINK_STATS) {
                return;
            }

            if (entry.active) {
                continue;
            }

            entry.active = true;
            active++;

            void Promise.resolve()
                .then(() => statLink(target))
                .catch(() => false)
                .then((isDir) => {
                    active--;
                    pending.delete(target);

                    for (const notify of entry.waiters) {
                        notify(isDir);
                    }

                    entry.waiters.clear();
                    dispatch();
                });
        }
    };

    return (targets: string[], timeoutMs: number): Promise<Set<string>> =>
        new Promise((resolve) => {
            const dirs = new Set<string>();
            const subs: [string, PendingLink, (isDir: boolean) => void][] = [];
            let remaining = targets.length;
            let done = false;

            const finish = (): void => {
                if (done) {
                    return;
                }

                done = true;
                clearTimeout(timer);

                for (const [target, entry, onResult] of subs) {
                    entry.waiters.delete(onResult);

                    if (!entry.active && entry.waiters.size === 0) {
                        pending.delete(target);
                    }
                }

                resolve(dirs);
            };

            const timer = setTimeout(finish, timeoutMs);

            timer.unref?.();

            for (const target of targets) {
                let entry = pending.get(target);

                if (entry === undefined) {
                    entry = { active: false, waiters: new Set() };
                    pending.set(target, entry);
                }

                const onResult = (isDir: boolean): void => {
                    if (isDir) {
                        dirs.add(target);
                    }

                    if (--remaining === 0) {
                        finish();
                    }
                };

                entry.waiters.add(onResult);
                subs.push([target, entry, onResult]);
            }

            dispatch();
        });
}

const linkQueues = new WeakMap<SymlinkStat, ReturnType<typeof createLinkQueue>>();

type FolderEntry = Pick<Dirent, "name" | "isDirectory" | "isSymbolicLink">;

/**
 * The folders inside `path`, with symlinks to folders too. A symlink's target may hang (a stale automount), which
 * stopped the whole server when this was a synchronous stat; a target that takes too long is left out instead.
 * `readDir` and `statLink` let a test give a hanging target.
 */
export async function listSubfolders(
    path: string,
    showHidden: boolean,
    {
        statLink = defaultStatLink,
        readDir = async () =>
            (await folders.read(path, "entries", path)).map(({ name, folder, link }) => ({
                name,
                isDirectory: () => folder,
                isSymbolicLink: () => link,
            })),
        timeoutMs = SYMLINK_STAT_MS,
    }: {
        statLink?: SymlinkStat;
        readDir?: () => FolderEntry[] | Promise<FolderEntry[]>;
        timeoutMs?: number;
    } = {},
): Promise<{ name: string; path: string }[]> {
    const visible = (await readDir()).filter((entry) => showHidden || !entry.name.startsWith("."));
    const linkTargets = visible
        .filter((entry) => entry.isSymbolicLink())
        .map((entry) => join(path, entry.name));
    let linkDirs = new Set<string>();

    if (linkTargets.length > 0) {
        let queue = linkQueues.get(statLink);

        if (queue === undefined) {
            queue = createLinkQueue(statLink);
            linkQueues.set(statLink, queue);
        }

        linkDirs = await queue(linkTargets, timeoutMs);
    }

    return visible
        .filter((entry) =>
            entry.isSymbolicLink() ? linkDirs.has(join(path, entry.name)) : entry.isDirectory(),
        )
        .map((entry) => ({ name: entry.name, path: join(path, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

/** This machine's non-internal IPv4 addresses, for invite links other devices on its networks can open. */
function lanAddresses(): string[] {
    return Object.values(networkInterfaces())
        .flat()
        .filter((net) => net !== undefined && net.family === "IPv4" && !net.internal)
        .map((net) => net!.address);
}

/**
 * The machine's drive roots on Windows (`C:\`, `R:\`, …), for the folder picker. Probed off the
 * main thread with a bounded timeout so an unreachable mapped network drive can never freeze the
 * server, and refreshed in the background at most once a minute. Empty on other platforms.
 */
const DRIVE_PROBE_TIMEOUT_MS = 1_500;
const DRIVE_CACHE_TTL_MS = 60_000;
let cachedDrives: { at: number; roots: string[] } | undefined;
let refreshingDrives: Promise<string[]> | undefined;

async function defaultDriveExists(path: string): Promise<boolean> {
    try {
        await access(path);

        return true;
    } catch {
        return false;
    }
}

export async function probeWindowsDrives(
    platform: NodeJS.Platform = process.platform,
    exists: (path: string) => Promise<boolean> | boolean = defaultDriveExists,
    timeoutMs: number = DRIVE_PROBE_TIMEOUT_MS,
): Promise<string[]> {
    if (platform !== "win32") {
        return [];
    }

    const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`);
    const checks = await Promise.all(
        letters.map(async (root) => {
            let timer: ReturnType<typeof setTimeout> | undefined;

            try {
                const probe = Promise.resolve()
                    .then(() => exists(root))
                    .catch(() => false);
                const timed = new Promise<boolean>((resolve) => {
                    timer = setTimeout(() => resolve(false), timeoutMs);
                    timer.unref?.();
                });

                return (await Promise.race([probe, timed])) ? root : undefined;
            } finally {
                if (timer !== undefined) {
                    clearTimeout(timer);
                }
            }
        }),
    );

    return checks.filter((root): root is string => root !== undefined);
}

function refreshWindowsDrives(): Promise<string[]> {
    if (refreshingDrives === undefined) {
        const pending = probeWindowsDrives().then((roots) => {
            cachedDrives = { at: Date.now(), roots };

            return roots;
        });

        refreshingDrives = pending;
        pending
            .catch(() => {})
            .finally(() => {
                if (refreshingDrives === pending) {
                    refreshingDrives = undefined;
                }
            });
    }

    return refreshingDrives;
}

async function windowsDrives(): Promise<string[]> {
    if (process.platform !== "win32") {
        return [];
    }

    if (cachedDrives === undefined) {
        return refreshWindowsDrives();
    }

    if (Date.now() - cachedDrives.at > DRIVE_CACHE_TTL_MS) {
        void refreshWindowsDrives();
    }

    return cachedDrives.roots;
}

/** What the open pages of a tab ask to read live (`pi.live`), by widget. */
function liveWishes(value: unknown): Record<string, LiveWish> {
    const wishes: Record<string, LiveWish> = {};

    for (const [id, wish] of Object.entries(value ?? {})) {
        const { version, page, topics: raw } = (wish ?? {}) as Record<string, unknown>;
        const topics = checkedTopics(raw);

        if (
            !isThingId(id) ||
            !Number.isSafeInteger(version) ||
            !Number.isSafeInteger(page) ||
            topics === undefined
        ) {
            throw new HttpError(400, "live must be { version, page, topics } by widget id");
        }

        wishes[id] = { version: version as number, page: page as number, topics };
    }

    return wishes;
}

/** The `/api` routes. Each HTTP handler makes its own, and its event streams live as long as it does. */
export function createApi(options: HttpOptions, auth: Auth) {
    const { app } = options;
    const { events, poll } = createEventStreams(app);

    const requireUser = (request: IncomingMessage): User => {
        const user = auth.user(request);

        if (user === undefined) {
            throw new HttpError(401, "Sign in first");
        }

        return user;
    };

    const requireOwner = (user: User): void => {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }
    };

    /**
     * What an invite may grant: viewers and people invited to one session cannot invite anyone, and only the owner can
     * sign a device in as the owner (never for one session).
     */
    const inviteGrant = (user: User, body: { role?: unknown; session?: unknown }): InviteGrant => {
        if (body.role === "owner") {
            requireOwner(user);

            return { role: "owner" };
        }

        if (user.role === "viewer" || user.sessions !== undefined) {
            throw new HttpError(403, "Only people with access to every session can invite others.");
        }

        const role = body.role === "viewer" ? "viewer" : "guest";

        if (body.session === undefined || body.session === null) {
            return { role };
        }

        const session = conversationId(String(body.session));

        if (!app.sessions(user).some((each) => each.id === Number(session))) {
            throw new HttpError(400, "No such session");
        }

        if (!app.mayInviteToSession(user, String(session))) {
            throw new HttpError(
                403,
                "Only the owner can invite someone to this restricted session.",
            );
        }

        return { role, session: String(session) };
    };

    /** How long an invite lasts, in minutes: one of `INVITE_MINUTES`, 15 when not said. */
    const inviteMinutes = (body: { minutes?: unknown }): InviteMinutes => {
        if (body.minutes === undefined) {
            return 15;
        }

        const minutes = INVITE_MINUTES.find((each) => each === body.minutes);

        if (minutes === undefined) {
            throw new HttpError(400, "An invite lasts 15 minutes, an hour, a day, or a week.");
        }

        return minutes;
    };

    /** A guest signed in by a cookie set on a Cloudflare quick tunnel can only come back through it: remember which one. */
    const noteTunnel = (request: IncomingMessage, user: User): void => {
        if (
            user.role === "owner" ||
            user.tunnel !== undefined ||
            !parseCookies(request.headers.cookie)[COOKIE]
        ) {
            return;
        }

        const tunnel = quickTunnelHost(request);

        if (tunnel !== undefined) {
            app.config.updateUser(user.id, { tunnel });
        }
    };

    return async (
        request: IncomingMessage,
        response: ServerResponse,
        url: URL,
        parts: string[],
    ): Promise<void> => {
        const method = request.method ?? "GET";
        const user = requireUser(request);

        noteTunnel(request, user);

        if (method !== "GET" && request.headers["x-pocket"] !== "1") {
            throw new HttpError(403, "Missing X-Pocket header");
        }

        const [first, second, third, fourth] = parts;
        const route: ApiRequest = { app, request, response, url, user };

        if (first === "events" && method === "GET") {
            return events(request, response, url, user);
        }

        if (first === "poll" && method === "GET") {
            return poll(request, response, url, user);
        }

        if (first === "me" && method === "GET") {
            return json(response, 200, await app.hello(user));
        }

        if (first === "me" && second === undefined && method === "POST") {
            const body = await readJson<{ name?: string }>(request);
            const name = String(body.name ?? "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 40);

            if (name === "") {
                throw new HttpError(400, "Name is empty");
            }

            app.rename(user, name);

            return json(response, 200, { ok: true });
        }

        if (first === "me" && second === "avatar" && method === "POST") {
            app.setAvatar(user, await readBody(request, MAX_AVATAR));

            return json(response, 200, { ok: true });
        }

        if (first === "me" && second === "avatar" && method === "DELETE") {
            app.setAvatar(user, undefined);

            return json(response, 200, { ok: true });
        }

        // A picture of anyone this person may see in the people list.
        if (first === "avatar" && second !== undefined && method === "GET") {
            const picture = app.people(user).some((each) => each.id === second)
                ? readAvatar(app.dataDir, second)
                : undefined;

            if (picture === undefined) {
                throw new HttpError(404, "No picture");
            }

            // The address carries the picture's version, so a copy never goes stale.
            response.writeHead(200, {
                "content-type": picture.type,
                "content-length": picture.bytes.length,
                "cache-control": "private, max-age=31536000, immutable",
                "x-content-type-options": "nosniff",
            });
            response.end(picture.bytes);

            return;
        }

        if (first === "folder-favorites" && second === undefined && method === "GET") {
            return json(response, 200, await app.folderFavorites.list(user));
        }

        if (first === "folder-favorites" && second === undefined && method === "POST") {
            await app.folderFavorites.set(user, await readJson(request));

            return json(response, 200, { ok: true });
        }

        // The person's own workspaces (`workspace-names.ts`): one saved, one deleted, or one put back.
        if (first === "workspaces" && method === "POST") {
            const body = (await readJson(request)) as Record<string, unknown>;

            if (second === undefined) {
                return json(response, 200, {
                    workspaces: await app.workspaceNames.save(user, body),
                });
            } else if (second === "delete") {
                return json(response, 200, await app.workspaceNames.remove(user, body.id));
            } else if (second === "restore") {
                await app.workspaceNames.restore(user, body);
            } else {
                throw new HttpError(404, "Not found");
            }

            return json(response, 200, { ok: true });
        }

        if (first === "logout" && method === "POST") {
            auth.endBrowserPush(user, request);
            clearAuthCookie(response);

            return json(response, 200, { ok: true });
        }

        if (first === "users" && second === undefined && method === "GET") {
            return json(response, 200, app.people(user));
        }

        if (first === "users" && second !== undefined && third === "remove" && method === "POST") {
            await app.removeUser(user, second);

            return json(response, 200, { ok: true });
        }

        if (first === "users" && second !== undefined && third === undefined && method === "POST") {
            await app.setAccess(user, second, await readJson(request));

            return json(response, 200, app.people(user));
        }

        if (first === "customization-ready" && method === "POST") {
            const body = await readJson<{
                nonce?: unknown;
                connection?: unknown;
                safeMode?: unknown;
            }>(request);

            return json(response, 200, {
                current: app.customizations.ready(user, body.nonce, body.connection, body.safeMode),
            });
        }

        if (first === "visibility" && method === "POST") {
            const body = await readJson<{ tab?: unknown; visible?: unknown }>(request);

            app.setVisible(user, String(body.tab ?? ""), body.visible !== false);

            return json(response, 200, { ok: true });
        }

        // The sessions a connection shows as peek tiles on screen now: they get `peek` events until it sends another list.
        if (first === "peeks" && method === "POST") {
            const body = await readJson<{ connection?: unknown; ids?: unknown; seq?: unknown }>(
                request,
            );

            if (!Array.isArray(body.ids)) {
                throw new HttpError(400, "ids must be a list of session ids");
            }

            if (body.seq !== undefined && !Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            app.setPeeks(
                user,
                String(body.connection ?? ""),
                body.ids.slice(0, MAX_PEEKS).map((id) => conversationId(String(id))),
                body.seq as number | undefined,
            );

            return json(response, 200, { ok: true });
        }

        // A workspace has a separate, versioned set of read-only session mounts on the same event stream.
        if (first === "panes" && method === "POST") {
            const body = await readJson<Record<string, unknown>>(request);
            const { connection, ids, seq, visit, id, before } = body;
            const whole = (n: unknown): n is number =>
                typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

            if (typeof connection !== "string" || !connection || !whole(seq)) {
                throw new HttpError(400, "Expected a connection and sequence number");
            }

            if (second === "earlier" && whole(id) && whole(before)) {
                const entries = app.paneWatch.earlier(
                    user,
                    connection,
                    seq,
                    conversationId(String(id)),
                    before,
                );

                if (entries === undefined) {
                    throw new HttpError(404, "No such open pane");
                }

                return json(response, 200, entries);
            }

            if (
                second !== undefined ||
                !whole(visit) ||
                !Array.isArray(ids) ||
                ids.length > MAX_PEEKS ||
                !ids.every(whole)
            ) {
                throw new HttpError(400, "Expected a visit number and a list of session ids");
            }

            app.paneWatch.set(
                user,
                connection,
                visit,
                seq,
                ids.map((each) => conversationId(String(each))),
            );

            return json(response, 200, { ok: true });
        }

        // The widgets a connection has open: it gets `widget` events of them until it sends another list.
        if (first === "widgets" && second === "open" && method === "POST") {
            const body = await readJson<{
                connection?: unknown;
                ids?: unknown;
                fresh?: unknown;
                live?: unknown;
                seq?: unknown;
            }>(request);
            const isList = (value: unknown): value is string[] =>
                Array.isArray(value) && value.length <= 200 && value.every(isThingId);

            if (!isList(body.ids) || !isList(body.fresh ?? [])) {
                throw new HttpError(400, "ids and fresh must be lists of widget ids");
            }

            if (!Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            app.setWidgets(
                user,
                String(body.connection ?? ""),
                body.ids,
                body.seq as number,
                (body.fresh ?? []) as string[],
                liveWishes(body.live),
            );

            return json(response, 200, { ok: true });
        }

        // The look of the widget kit, for previews that run no script.
        if (first === "widgets" && second === "kit.css" && method === "GET") {
            response
                .writeHead(200, {
                    "content-type": "text/css; charset=utf-8",
                    "cache-control": "no-cache",
                })
                .end(previewStyle());

            return;
        }

        // Where this person's widgets are, on each of their devices (`widget-layouts.ts`).
        if (first === "widget-layouts") {
            if (second === undefined && method === "GET") {
                return json(response, 200, { devices: await app.widgetLayouts.list(user) });
            }

            if (second !== undefined && method === "PUT") {
                await app.widgetLayouts.save(user, second, await readJson(request));
            } else if (second !== undefined && method === "DELETE") {
                await app.widgetLayouts.forgetDevice(user, second);
            } else {
                throw new HttpError(405, "That route takes GET, PUT, or DELETE");
            }

            return json(response, 200, { ok: true });
        }

        // When this person looked at sessions, for their other tabs and devices (`seen.ts`). A look that is not whole is
        // left out, and the rest still count.
        if (first === "seen" && method === "POST") {
            const body = await readJson<{ items?: unknown }>(request);

            if (!Array.isArray(body.items) || body.items.length > MAX_SEEN_ITEMS) {
                throw new HttpError(
                    400,
                    `items must be a list of at most ${MAX_SEEN_ITEMS} looks, each with a session id and a time`,
                );
            }

            const looks = body.items.flatMap((item: unknown) => {
                const { id, at } = (item ?? {}) as { id?: unknown; at?: unknown };

                return Number.isSafeInteger(id) &&
                    (id as number) >= 0 &&
                    Number.isSafeInteger(at) &&
                    (at as number) >= 0
                    ? [{ id: id as number, at: at as number }]
                    : [];
            });

            app.seen.add(user, looks);

            return json(response, 200, { ok: true });
        }

        // A tab shows another session, or the list (`c` null), on the connection it has; `have` is what it kept of it.
        if (first === "switch" && method === "POST") {
            const body = await readJson<{
                connection?: unknown;
                c?: unknown;
                have?: unknown;
                seq?: unknown;
            }>(request);

            if (!Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            const switched = app.switchTo(
                user,
                String(body.connection ?? ""),
                body.c === null || body.c === undefined
                    ? undefined
                    : conversationId(String(body.c)),
                keptPart(typeof body.have === "string" ? body.have : null),
                body.seq as number,
            );

            if (!switched) {
                throw new HttpError(409, "This connection is not open");
            }

            return json(response, 200, { ok: true });
        }

        // Every subagent in the sessions this person can see, as the subagents board shows them.
        if (first === "subagents" && method === "GET") {
            return json(response, 200, app.subagents(user));
        }

        // The PiP panel opened or closed in a tab: while open, it gets PiP's conversation (`pipview` events). Opening it
        // the first time makes this person's PiP; the answer says which conversation it is.
        if (first === "pip" && second === undefined && method === "POST") {
            const body = await readJson<{ connection?: unknown; on?: unknown; seq?: unknown }>(
                request,
            );

            if (body.seq !== undefined && !Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            await app.setPip(
                user,
                String(body.connection ?? ""),
                body.on === true,
                body.seq as number | undefined,
            );

            return json(response, 200, { pip: app.pip.state(user) });
        }

        // Assistant mode asks PiP: once for each request id, answered with the turn's first snapshot.
        if (first === "pip" && second === "ask" && third === undefined && method === "POST") {
            const body = await readJson<{ text?: unknown; requestId?: unknown }>(request);

            return json(
                response,
                200,
                await app.assistantTurns.ask(user, body.text, body.requestId),
            );
        }

        // One turn of assistant mode, as a long poll: it answers when the turn differs from `v`, or after a while.
        if (
            first === "pip" &&
            second === "turns" &&
            third !== undefined &&
            fourth === undefined &&
            method === "GET"
        ) {
            const turn = /^\d{1,16}$/.test(third) ? Number(third) : NaN;
            const have = Number(url.searchParams.get("have") ?? 0);
            const gone = new AbortController();

            if (!Number.isSafeInteger(turn) || turn <= 0) {
                throw new HttpError(404, "No such turn");
            }

            response.on("close", () => gone.abort());

            const snapshot = await app.assistantTurns.wait(
                user,
                turn,
                Number.isSafeInteger(have) && have > 0 ? have : 0,
                (url.searchParams.get("v") ?? "").slice(0, 32),
                url.searchParams.get("visible") === "1",
                gone.signal,
            );

            // The browser went away while it waited: nothing to answer.
            if (response.destroyed || response.writableEnded) {
                return;
            }

            return json(response, 200, snapshot);
        }

        // Webhooks: the ones this person may manage, with the address to give other services; making and removing one.
        if (first === "hooks" && second === undefined && method === "GET") {
            return json(response, 200, await app.commands.hooks(user));
        }

        if (first === "hooks" && second === undefined && method === "POST") {
            return json(response, 200, await app.commands.addHook(user, await readJson(request)));
        }

        // A repository watch removed, by its person or the owner.
        if (
            first === "repo-watches" &&
            second !== undefined &&
            third === "remove" &&
            method === "POST"
        ) {
            await app.repoWatches.remove(user, second);

            return json(response, 200, { ok: true });
        }

        // A repository watch let hear from anyone, or only from the repository's people: by its person or the owner,
        // never by PiP.
        if (
            first === "repo-watches" &&
            second !== undefined &&
            third === "anyone" &&
            method === "POST"
        ) {
            const body = await readJson<{ anyone?: unknown }>(request);

            if (typeof body.anyone !== "boolean") {
                throw new HttpError(400, "anyone must be true or false");
            }

            await app.repoWatches.setAnyone(user, second, body.anyone);

            return json(response, 200, { ok: true });
        }

        if (first === "hooks" && second !== undefined && third === undefined && method === "POST") {
            const body = await readJson<{ instructions?: unknown }>(request);

            return json(response, 200, await app.hooks.update(user, second, body.instructions));
        }

        // A new secret, for a hook whose address or secret got out.
        if (first === "hooks" && second !== undefined && third === "rotate" && method === "POST") {
            return json(response, 200, await app.hooks.rotate(user, second));
        }

        if (
            first === "hooks" &&
            second !== undefined &&
            parts[2] === "remove" &&
            method === "POST"
        ) {
            await app.commands.removeHook(user, second);

            return json(response, 200, { ok: true });
        }

        // The subagents board opened or closed in a tab: while open, it gets every subagent (`subagents` events).
        if (first === "subagents" && method === "POST") {
            const body = await readJson<{ connection?: unknown; on?: unknown; seq?: unknown }>(
                request,
            );

            if (body.seq !== undefined && !Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            app.setBoard(
                user,
                String(body.connection ?? ""),
                body.on === true,
                body.seq as number | undefined,
            );

            return json(response, 200, { ok: true });
        }

        if (first === "push") {
            return pushRoutes(route, second);
        }

        // The Omarchy desktop's theme, for the app's "Follow desktop" look: colors say nothing about the sessions here, so
        // everyone signed in gets them. The wallpaper may be a personal photo: only the owner gets that.
        if (first === "theme" && second === undefined && method === "GET") {
            const theme = await desktopTheme();

            return json(response, 200, {
                theme:
                    theme === null
                        ? null
                        : { ...theme, wallpaper: theme.wallpaper && user.role === "owner" },
            });
        }

        // Theme folders (`themes.ts`): everyone signed in lists them, as everyone chooses one for their own browsers;
        // only the owner adds, edits, and removes them.
        // The app icon's colors, which the owner's browser reports for the requests that carry no cookie (`icon-store.ts`).
        if (first === "app-icon" && second === undefined && method === "PUT") {
            requireOwner(user);

            const { colors } = await readJson<{ colors?: unknown }>(request);

            if (!isIconColors(colors)) {
                throw new HttpError(400, "Colors are five hex colors joined by dots");
            }

            storeIconColors(app.dataDir, colors);

            return json(response, 200, { ok: true });
        }

        if (first === "themes" && second === undefined && method === "GET") {
            return json(response, 200, { themes: app.themes.list(user.role === "owner") });
        }

        if (first === "themes" && second === "default" && method === "PUT") {
            await app.setThemeDefault(
                user,
                (await readJson<{ default?: unknown }>(request)).default,
            );

            return json(response, 200, { ok: true });
        }

        if (first === "themes" && second === "duplicate" && method === "POST") {
            requireOwner(user);
            const body = await readJson<{ from?: unknown; name?: unknown; colors?: unknown }>(
                request,
            );

            if (typeof body.from !== "string") {
                throw new HttpError(400, "Say which theme or colors to copy");
            }

            return json(response, 200, {
                id: await app.themes.duplicate(body.from, body.name, body.colors === true),
            });
        }

        if (first === "themes" && second !== undefined && third === "fonts" && method === "PUT") {
            requireOwner(user);
            app.themes.setFonts(
                second,
                await readJson<{ sans?: unknown; mono?: unknown; ligatures?: unknown }>(request),
            );

            return json(response, 200, { ok: true });
        }

        if (first === "themes" && second !== undefined && third === "edit" && method === "GET") {
            requireOwner(user);

            return json(response, 200, app.themes.edit(second));
        }

        if (
            first === "themes" &&
            second !== undefined &&
            third === undefined &&
            method === "DELETE"
        ) {
            requireOwner(user);
            app.themes.remove(second);

            return json(response, 200, { ok: true });
        }

        if (first === "theme" && second === "wallpaper" && method === "GET") {
            if (user.role !== "owner") {
                throw new HttpError(403, "Only the owner sees the desktop's wallpaper");
            }

            const file = await wallpaperFile();

            if (file === undefined) {
                throw new HttpError(404, "No wallpaper");
            }

            return serveImage(request, response, file);
        }

        if (first === "running" && second === "board" && method === "GET") {
            return json(response, 200, await runningBoard(app, user));
        }

        if (first === "running" && method === "GET") {
            return json(response, 200, await runningNow(app, user));
        }

        // Usage left of each provider: for whoever may open the Providers sheet, the owner.
        if (first === "usage" && second === undefined && method === "GET") {
            requireOwner(user);
            await app.syncUsageEligibility();

            return json(response, 200, app.usageSnapshot());
        }

        if (first === "usage" && second === "refresh" && method === "POST") {
            requireOwner(user);

            const body = await readJson<{ provider?: unknown }>(request);
            const provider =
                typeof body.provider === "string" && body.provider.trim() !== ""
                    ? body.provider.trim()
                    : undefined;

            return json(response, 200, await app.refreshUsage(provider));
        }

        if (first === "spend" && method === "GET") {
            return json(response, 200, app.spend.summary(user));
        }

        if (first === "spend" && method === "POST") {
            const body = await readJson<{ session?: unknown; person?: unknown; budget?: unknown }>(
                request,
            );

            if (body.session !== undefined) {
                await app.spend.setSessionBudget(
                    user,
                    conversationId(String(body.session)),
                    body.budget,
                );
            } else if (typeof body.person === "string") {
                app.spend.setPersonBudget(user, body.person, body.budget);
            } else {
                throw new HttpError(400, "Say which session or person");
            }

            return json(response, 200, app.spend.summary(user));
        }

        if (first === "sessions" && second === undefined && method === "GET") {
            return json(response, 200, app.sessions(user));
        }

        if (first === "artifacts" && second === undefined && method === "GET") {
            return json(response, 200, await app.artifactOverview(user));
        }

        // Pi's sessions from the terminal, which the owner can continue here.
        if (first === "pi-sessions" && second === undefined && method === "GET") {
            return json(
                response,
                200,
                await app.piSessions.list(user, url.searchParams.get("q") ?? ""),
            );
        }

        if (first === "pi-sessions" && second === "preview" && method === "GET") {
            return json(
                response,
                200,
                await app.piSessions.preview(user, url.searchParams.get("path") ?? ""),
            );
        }

        if (first === "pi-sessions" && second === "continue" && method === "POST") {
            const body = await readJson<{ path?: unknown }>(request);

            if (typeof body.path !== "string") {
                throw new HttpError(400, "path is required");
            }

            return json(response, 200, await app.commands.continuePiSession(user, body.path));
        }

        if (first === "worktree-preview" && second === undefined && method === "GET") {
            const gone = new AbortController();

            response.on("close", () => gone.abort());

            return json(
                response,
                200,
                await app.commands.previewWorktree(
                    user,
                    url.searchParams.get("cwd") ?? undefined,
                    gone.signal,
                ),
            );
        }

        if (first === "sessions" && second === undefined && method === "POST") {
            const body = await readJson<{
                cwd?: string;
                title?: string;
                worktree?: unknown;
                start?: unknown;
            }>(request);

            return json(
                response,
                200,
                typeof body.start === "string" && body.worktree === true
                    ? await app.commands.createCancellable(user, body, body.start)
                    : await app.commands.createSession(user, body),
            );
        }

        if (first === "sessions" && second === "cancel" && method === "POST") {
            const body = await readJson<{ start?: unknown }>(request);

            return json(response, 200, {
                cancelled: app.commands.cancelStart(user, String(body.start)),
            });
        }

        if (first === "sessions" && second !== undefined && method === "POST") {
            const body = await readJson<{ title?: string; archived?: boolean }>(request);

            const { repeating } = await app.commands.updateSession(
                conversationId(second),
                user,
                body,
            );

            return json(response, 200, { ok: true, repeating });
        }

        if (first === "things") {
            return thingsRoutes(route, parts.slice(1));
        }

        if (first === "c" && second !== undefined) {
            const id = conversationId(second);

            app.requireSee(user, id);

            if (third === "browser") {
                return browserRoutes(
                    route,
                    id,
                    fourth,
                    "port" in options.listen ? options.listen.port : undefined,
                );
            }

            return conversationRoutes(route, id, parts);
        }

        if (first === "approvals" && second !== undefined && method === "POST") {
            const body = await readJson<{
                allow?: boolean;
                values?: unknown;
                source?: unknown;
                device?: unknown;
                customization?: unknown;
                connection?: unknown;
                group?: unknown;
            }>(request);

            if (body.source === "push") {
                auth.requirePushDevice(user, request, body.device);
            } else if (body.source !== "app" && parseCookies(request.headers.cookie)[COOKIE]) {
                // Older workers send only { allow }. Never mistake one for an in-app decision.
                throw new HttpError(409, "Reload Pi Pocket to answer this approval.");
            }

            // Only the customization card says so, and only its tab hears what to show.
            if (body.source === "app" && body.allow === true && body.customization === true) {
                return json(response, 200, {
                    ok: true,
                    customization: await app.customizations.allow(
                        parts.slice(1).join("/"),
                        user,
                        body.connection,
                        body.group,
                    ),
                });
            }

            // An id may hold a slash, which the path decoded into a part of its own: a codemode script's calls are
            // named `<call>/<n>`. `values` answer an ask's fields (`host.ask`), and go to the asker alone.
            if (
                !(await app.answerApproval(
                    parts.slice(1).join("/"),
                    body.allow === true,
                    user,
                    body.values,
                ))
            ) {
                throw new HttpError(404, "That approval is no longer pending");
            }

            return json(response, 200, { ok: true });
        }

        if (first === "fs" && method === "GET") {
            app.requireSteer(user);

            if (user.sessions !== undefined) {
                throw new HttpError(403, "You were invited to one session.");
            }

            const requested = url.searchParams.get("path") || "~";
            const path = await app.workspace.checkDirectory(requested);
            const showHidden = url.searchParams.get("hidden") === "1";
            const privateCheck =
                user.role === "owner"
                    ? undefined
                    : {
                          canonicalDataDir: app.canonicalDataDir,
                          managedStorage: app.managedStorage,
                          worktreesDir: app.worktreesDir,
                      };

            if (
                privateCheck !== undefined &&
                (await isPrivateManagedWorktreePath(path, privateCheck))
            ) {
                throw new HttpError(403, "That folder is private to the owner.");
            }

            let dirs;

            try {
                dirs = await listSubfolders(path, showHidden);
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;

                if (code === "EACCES" || code === "EPERM") {
                    throw new HttpError(403, `Pi Pocket cannot read ${path}.`);
                }

                throw error;
            }

            if (privateCheck !== undefined) {
                const hidden = await arePrivateManagedWorktreePaths(
                    path,
                    dirs.map((dir) => dir.path),
                    privateCheck,
                );

                dirs = dirs.filter((_, index) => !hidden[index]);
            }

            // A workspace URI is not a folder the picker can open: its provider's module starts sessions there.
            const local = app
                .sessions(user)
                .map((session) => session.cwd)
                .filter((cwd) => app.workspaceScheme(cwd) === undefined);
            const recent = [...new Set(local)].slice(0, 8);

            return json(response, 200, {
                path,
                parent: dirname(path) === path ? null : dirname(path),
                home: homedir(),
                dirs: dirs.slice(0, 1000),
                recent,
                drives: await windowsDrives(),
            });
        }

        // A new folder, from the folder picker: it opens in the picker, ready to use.
        if (first === "fs" && second === undefined && method === "POST") {
            const body = await readJson<{ path?: unknown }>(request);

            if (typeof body.path !== "string") {
                throw new HttpError(400, "Name the folder to make.");
            }

            if (
                user.role !== "owner" &&
                (await isPrivateManagedWorktreePath(expandHome(body.path.trim()), {
                    canonicalDataDir: app.canonicalDataDir,
                    managedStorage: app.managedStorage,
                    worktreesDir: app.worktreesDir,
                }))
            ) {
                throw new HttpError(403, "That folder is private to the owner.");
            }

            return json(response, 200, { path: await app.workspace.makeFolder(user, body.path) });
        }

        // The bar about old worktrees that go after an update: also with the session-cleanup module off.
        if (first === "old-worktrees" && second === undefined && method === "GET") {
            return json(response, 200, {
                notice: await app.sessionCleanup.oldReleasesNotice(user.id),
            });
        }

        if (first === "old-worktrees" && second === "ok" && method === "POST") {
            await app.sessionCleanup.startOldReleases(user.id);

            return json(response, 200, {
                notice: await app.sessionCleanup.oldReleasesNotice(user.id),
            });
        }

        if (first === "old-worktrees" && second === "closed" && method === "POST") {
            app.sessionCleanup.closeOldReleasesNotice(user.id);

            return json(response, 200, {});
        }

        if (first === "settings" && method === "POST") {
            const body = await readJson<{
                approvalRule?: unknown;
                defaultModel?: unknown;
                pipCompactAt?: unknown;
                subagentModels?: unknown;
                limitWaitHours?: unknown;
                classifierModel?: unknown;
                worktreesEnabled?: unknown;
                worktreeCleanupOnComplete?: unknown;
                worktreeCleanupDelayHours?: unknown;
            }>(request);

            // One at a time: a second that fails must not leave the first changed.
            if (
                [
                    body.approvalRule,
                    body.defaultModel,
                    body.pipCompactAt,
                    body.subagentModels,
                    body.limitWaitHours,
                    body.classifierModel,
                    body.worktreesEnabled,
                    body.worktreeCleanupOnComplete,
                    body.worktreeCleanupDelayHours,
                ].filter((value) => value !== undefined).length > 1
            ) {
                throw new HttpError(400, "Change one setting at a time.");
            }

            // The models subagents may run on: the owner's (checked in `app.ts`).
            if (body.subagentModels !== undefined) {
                await app.setSubagentModels(user, body.subagentModels);
            }

            // The classifier model modules share: the owner's (checked in `app.ts`). Null: none.
            if (body.classifierModel !== undefined) {
                await app.setClassifierModel(user, body.classifierModel);
            }

            if (body.pipCompactAt !== undefined) {
                await app.setPipCompactAt(user, body.pipCompactAt);
            }

            // How long a run waits for a provider's limit to clear: the owner's (checked in `app.ts`).
            if (body.limitWaitHours !== undefined) {
                await app.setLimitWaitHours(user, body.limitWaitHours);
            }

            if (body.approvalRule !== undefined) {
                await app.setApprovalRule(user, body.approvalRule);
            }

            // Null clears it: new sessions start with the last model picked again.
            if (body.defaultModel !== undefined) {
                await app.setDefaultModel(user, body.defaultModel);
            }

            if (body.worktreesEnabled !== undefined) {
                await app.setWorktreesEnabled(user, body.worktreesEnabled);
            }

            if (body.worktreeCleanupOnComplete !== undefined) {
                await app.setWorktreeCleanupOnComplete(user, body.worktreeCleanupOnComplete);
            }

            if (body.worktreeCleanupDelayHours !== undefined) {
                await app.setWorktreeCleanupDelayHours(user, body.worktreeCleanupDelayHours);
            }

            return json(response, 200, { ok: true });
        }

        // The classifier models the owner may choose, from providers they signed in to (plus installed Pulse Nano).
        if (first === "classifier-models" && second === undefined && method === "GET") {
            return json(response, 200, app.classifierModels(user));
        }

        // Optional local Pulse Nano classifier bundle status, on-demand download, and removal (owner-only).
        if (first === "classifier" && second === "local") {
            if (third === undefined && method === "GET") {
                return json(response, 200, app.localClassifierStatus(user));
            }

            if (third === "setup" && parts[3] === undefined && method === "POST") {
                return json(response, 200, await app.setupLocalClassifier(user));
            }

            if (third === undefined && method === "DELETE") {
                return json(response, 200, await app.removeLocalClassifier(user));
            }
        }

        // One model allowed for subagents, or no longer: the rest stay as they are. The owner's (checked in `app.ts`).
        if (first === "subagent-models" && second === undefined && method === "POST") {
            const body = await readJson<{ model?: unknown; allowed?: unknown }>(request);

            return json(response, 200, {
                subagentModels: await app.allowSubagentModel(user, body.model, body.allowed),
            });
        }

        // Optional per-model auto-compaction context token threshold for ordinary sessions (owner-only).
        if (first === "model-auto-compact" && second === undefined && method === "POST") {
            const body = await readJson<{ model?: unknown; tokens?: unknown }>(request);

            return json(response, 200, {
                modelAutoCompactAt: await app.setModelAutoCompactAt(user, body.model, body.tokens),
            });
        }

        // Routes extension modules add, each checking who may use it (`extension-routes.ts`).
        if (first === "x" && second !== undefined) {
            return extensionRoute(route, parts.slice(1));
        }

        // Host-managed record sharing and live record watches (`record-routes.ts`).
        if (first === "extension-records" && second !== undefined) {
            return extensionRecordRoutes(route, parts.slice(1));
        }

        // Depth routes (`depth-contracts.md`): each only while its flag is on, else as in 1.0.0-beta.3.
        if (first === "extension-stores" && app.depth.ownedStores !== undefined) {
            return ownedStoreRoutes(route, parts.slice(1), app.depth.ownedStores);
        }

        if (first === "extensions" && second === "build" && app.depth.depBuilder !== undefined) {
            return depRoutes(route, parts.slice(2), app.depth.depBuilder);
        }

        if (first === "knots" && app.depth.knots !== undefined) {
            return knotRoutes(route, parts.slice(1), app.depth.knots);
        }

        // Beta 5 routes (`beta5-contracts.md`): the owner's Data tab of each app. 501 until Track A1 lands it.
        if (first === "data" && second !== undefined) {
            return dataRoutes(route, parts.slice(1), app.data);
        }

        // Fetch the LANCET model Lancet Guard needs. Answers at once; the download goes on and shows in the guard's status.
        if (first === "guard" && second === "model" && third === undefined && method === "POST") {
            await app.setupGuardModel(user);

            return json(response, 200, await app.extensions(user));
        }

        if (first === "layouts" && !second && (method === "GET" || method === "PUT")) {
            const change = method === "PUT" ? await readJson(request, 132 * 1024) : undefined;

            return json(response, 200, layoutProfiles(app, user, change));
        }

        // A person can change only their own declared preferences, never the module's owner settings.
        if (
            first === "extension-preferences" &&
            second !== undefined &&
            third === undefined &&
            (method === "GET" || method === "PUT")
        ) {
            const change = method === "PUT" ? await readJson(request) : undefined;

            return json(response, 200, app.extensionPreferences(user, second, change));
        }

        // A module's settings (`web.settings`): the owner sets them; `settingsAccess` says who reads them.
        if (first === "extension-settings" && second !== undefined && third === undefined) {
            if (method === "GET") {
                return json(response, 200, app.extensionSettings(user, second));
            }

            if (method === "PUT") {
                requireOwner(user);

                return json(
                    response,
                    200,
                    app.setExtensionSettings(user, second, await readJson(request)),
                );
            }
        }

        // The first-run walkthrough is finished: it closes in every tab of the owner's.
        if (first === "onboarding" && second === undefined && method === "POST") {
            requireOwner(user);
            const body = await readJson<{ status?: unknown } | null>(request);

            await app.setOnboarding(user, body?.status);

            return json(response, 200, { onboarding: app.config.onboarding });
        }

        // "Let Pi update this app" (design §2.4 rule 7): the owner's switch for each app, in the Extensions sheet.
        if (first === "apps" && fourth === undefined) {
            requireOwner(user);

            if (user.sessions !== undefined) {
                throw new HttpError(403, "You were invited to one session.");
            }

            if (second !== undefined && third === "pi-updates" && method === "POST") {
                const body = await readJson<{ on?: unknown }>(request);

                if (typeof body.on !== "boolean") {
                    throw new HttpError(400, "on must be true or false");
                }

                app.customizations.choosePiUpdates(user, second, body.on);
            } else if (second !== undefined || method !== "GET") {
                throw new HttpError(404, "Not found");
            }

            return json(response, 200, { apps: app.customizations.apps() });
        }

        if (first === "extensions" && second === undefined && method === "GET") {
            return json(response, 200, await app.extensions(user));
        }

        // The local launcher reviews the same operation as the conversation. A preview never applies it.
        if (
            first === "extensions" &&
            second === "npm" &&
            third === undefined &&
            method === "POST"
        ) {
            requireOwner(user);

            if (
                user.sessions !== undefined ||
                request.headers.cookie !== undefined ||
                !request.headers.authorization?.startsWith("Bearer ") ||
                !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
                    request.socket.remoteAddress ?? "",
                )
            ) {
                throw new HttpError(403, "Use the local launcher or ask in an owner conversation.");
            }

            const body = await readJson<{ spec?: unknown; action?: unknown; digest?: unknown }>(
                request,
            );
            const plan = await prepareNpm(app, body.action, body.spec);

            return json(
                response,
                200,
                body.digest === undefined
                    ? plan.preview
                    : { result: await applyNpm(app, user, plan, body.digest) },
            );
        }

        // Where a session that makes or changes a drop-in works, and what its message box starts with.
        if (first === "customize" && second === undefined && method === "GET") {
            requireOwner(user);

            return json(
                response,
                200,
                customizeDraft(app, {
                    file: url.searchParams.get("file"),
                    slot: url.searchParams.get("slot"),
                    held: url.searchParams.get("held"),
                }),
            );
        }

        if (
            first === "extensions" &&
            second !== undefined &&
            third === undefined &&
            method === "POST"
        ) {
            requireOwner(user);
            const body = await readJson<{
                enabled?: unknown;
                undo?: unknown;
                npmUndo?: unknown;
                disableUndo?: unknown;
                connection?: unknown;
                dependents?: unknown;
                edit?: unknown;
                revision?: unknown;
            }>(request);

            if (body.disableUndo !== undefined) {
                await app.customizations.undoDisable(
                    user,
                    second,
                    body.disableUndo,
                    body.connection,
                );

                return json(response, 200, await app.extensions(user));
            }

            if (body.npmUndo !== undefined) {
                // `asks`: it loses store writes, so its card waits in the session of the change.
                const asked = await app.customizations.undoNpm(user, second, body.npmUndo);

                return json(response, 200, asked ?? (await app.extensions(user)));
            }

            // Back from an edit of a built-in module: only from the very version that the owner saw.
            if (body.edit !== undefined) {
                if (body.edit !== "undo" && body.edit !== "original") {
                    throw new HttpError(400, "edit must be undo or original");
                }

                await app.customizations.back(user, second, body.edit, body.revision);

                return json(response, 200, await app.extensions(user));
            }

            if (typeof body.enabled !== "boolean") {
                throw new HttpError(400, "enabled must be true or false");
            }

            if (
                !body.enabled &&
                !isDeepStrictEqual(
                    body.dependents ?? [],
                    npmDetails(app).get(second)?.dependents ?? [],
                )
            ) {
                throw new HttpError(
                    409,
                    "The extensions that need this one changed. Check Installed before turning it off.",
                );
            }

            if (body.undo === undefined) {
                await app.setExtensionEnabled(user, second, body.enabled);
            } else if (body.enabled) {
                throw new HttpError(400, "undo only turns an extension off");
            } else {
                await app.customizations.undo(user, second, body.undo);
            }

            return json(response, 200, await app.extensions(user));
        }

        // A one-use customization receipt never enters the loader or the drop-ins' status file.
        if (
            first === "extensions" &&
            second !== undefined &&
            third === "browser" &&
            method === "POST"
        ) {
            requireOwner(user);

            if (user.sessions !== undefined) {
                throw new HttpError(403, "You were invited to one session.");
            }

            const body = await readJson<Record<string, unknown>>(request, 2048);
            const current =
                "nonce" in body || "outcome" in body
                    ? app.customizations.receipt(user, second, body)
                    : app.loader.browserSays(second, body);

            return json(response, 200, { current });
        }

        if (
            first === "extensions" &&
            second !== undefined &&
            third === "reload" &&
            method === "POST"
        ) {
            requireOwner(user);
            await app.reloadExtension(second);

            return json(response, 200, await app.extensions(user));
        }

        if (
            first === "models" &&
            second === "refresh" &&
            third === undefined &&
            method === "POST"
        ) {
            requireOwner(user);

            return json(response, 200, await app.providers.modelRefresh.refresh());
        }

        // OpenAI-compatible endpoints, in Pi's models.json: the owner's alone, as they hold keys and decide models.
        if (first === "custom-providers") {
            requireOwner(user);
            const providers = app.customProviders;

            if (second === undefined && method === "GET") {
                return json(response, 200, providers.list());
            }

            if (second === undefined && method === "POST") {
                return json(response, 200, await providers.create(await readJson(request)));
            }

            if (second === "discover" && third === undefined && method === "POST") {
                return json(response, 200, {
                    models: await providers.discover(await readJson(request)),
                });
            }

            if (second !== undefined && third === undefined && method === "PUT") {
                return json(response, 200, await providers.update(second, await readJson(request)));
            }

            if (second !== undefined && third === undefined && method === "DELETE") {
                await providers.remove(second);

                return json(response, 200, { ok: true });
            }
        }

        // For the owner, each subscription's sign-in is asked afresh first (three seconds at most; a mark found later
        // comes with the models): one that can no longer be renewed shows as needing sign-in. Others see what was last
        // found, so nobody else makes the server ask providers.
        if (first === "providers" && second === undefined && method === "GET") {
            if (user.role === "owner") {
                await app.providers.checkAll(3_000);
            }

            return json(response, 200, app.providers.list(user.role === "owner"));
        }

        if (
            first === "providers" &&
            second !== undefined &&
            third === "login" &&
            method === "POST"
        ) {
            requireOwner(user);
            const body = await readJson<{ type?: string }>(request);

            return json(response, 200, {
                flowId: app.providers.startLogin(
                    user,
                    second,
                    body.type === "oauth" ? "oauth" : "api_key",
                ),
            });
        }

        if (
            first === "providers" &&
            second !== undefined &&
            third === "logout" &&
            method === "POST"
        ) {
            requireOwner(user);
            await app.providers.logout(second);

            return json(response, 200, { ok: true });
        }

        if (first === "auth" && second !== undefined && third === "cancel" && method === "POST") {
            app.providers.cancelLogin(user, second);

            return json(response, 200, { ok: true });
        }

        if (first === "auth" && second !== undefined && third !== undefined && method === "POST") {
            const body = await readJson<{ value?: string; cancel?: boolean }>(request);

            app.providers.answerLogin(
                user,
                second,
                third,
                body.cancel === true ? undefined : String(body.value ?? ""),
            );

            return json(response, 200, { ok: true });
        }

        if (first === "invite" && second === "cancel" && method === "POST") {
            const body = (await readJson(request)) as { code?: unknown };

            if (typeof body.code !== "string") {
                throw new HttpError(400, "Say which invite.");
            }

            // Only whoever made it ends it; for anyone else it stays as it was, and nothing says whether it exists.
            auth.cancelInvite(body.code, user);

            return json(response, 200, { ok: true });
        }

        if (first === "invite" && second === undefined && method === "POST") {
            const body = (await readJson(request)) as {
                role?: unknown;
                session?: unknown;
                minutes?: unknown;
            };
            const grant = inviteGrant(user, body);
            const invite = auth.createInvite(user, grant, inviteMinutes(body));
            const here = origin(request);
            const loopback = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(
                here,
            );
            const { listen } = options;
            // A Unix socket has no address of its own: the reverse proxy's address (here) is the way in.
            const lan =
                "port" in listen && loopback && (listen.host === "0.0.0.0" || listen.host === "::")
                    ? lanAddresses().map((address) => `http://${address}:${listen.port}`)
                    : [];
            // A tunnel the launcher started is the way in for other devices.
            const tunnel = loopback ? app.access?.url : undefined;
            const base = tunnel ?? lan[0] ?? here;
            const link = `${base}/join/${invite.code}`;
            // An invite whose QR code could not be made is never shown: it ends rather than stay live, unseen.
            const svg = await QRCode.toString(link, {
                type: "svg",
                margin: 1,
                color: { dark: "#000000", light: "#ffffff" },
            }).catch((error: unknown) => {
                auth.cancelInvite(invite.code, user);

                throw error;
            });

            return json(response, 200, {
                ...invite,
                grant,
                url: link,
                svg,
                alternatives: (tunnel === undefined ? lan.slice(1) : lan).map(
                    (address) => `${address}/join/${invite.code}`,
                ),
                // Only this device can open a loopback link.
                local: loopback && lan.length === 0 && tunnel === undefined,
                ...(app.access === undefined ? {} : { access: app.access }),
            });
        }

        // A one-time sign-in link for a window of the desktop app, which asks with the owner's token (docs/desktop-app.md).
        if (first === "sign-in-link" && second === undefined && method === "POST") {
            requireOwner(user);

            return json(response, 200, {
                path: `/login?once=${auth.createSignInLink()}`,
                expiresInMs: SIGN_IN_LINK_MS,
            });
        }

        if (first === "restart" && method === "POST") {
            requireOwner(user);

            if (!app.supervised) {
                throw new HttpError(
                    409,
                    "Start Pi Pocket with bin/pi-pocket.js to restart from the app.",
                );
            }

            json(response, 200, { ok: true });
            setTimeout(() => options.restart(), 100);

            return;
        }

        throw new HttpError(404, "Unknown API route");
    };
}
