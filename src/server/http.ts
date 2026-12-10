/**
 * The HTTP server's one request handler: the API (`http/api.ts`), artifacts, the sign-in pages, extensions' browser
 * modules and public pages, and the web app's own files. Each part lives in `http/`; this file routes a request to it and turns what it
 * throws into an answer.
 */
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, normalize, sep } from "node:path";
import { Auth } from "./auth.ts";
import { helloUser } from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import { createApi } from "./http/api.ts";
import { artifact } from "./http/artifacts.ts";
import { publicArtifactBundle } from "./http/artifacts.ts";
import { appleTouchIcon, iconAddress, iconRoute, manifestFor } from "./http/icon-route.ts";
import { extensionFile } from "./http/extension-routes.ts";
import { hookRoute } from "./http/hook-routes.ts";
import { linkRoute } from "./http/link-routes.ts";
import { createPeerIngress, isPeerIngressPath } from "./http/peer-routes.ts";
import {
    KATEX_CSS,
    KATEX_FONT,
    katexFont,
    serveApp,
    serveFile,
    VENDOR,
    WEB,
} from "./http/assets.ts";
import { type HttpOptions, json } from "./http/io.ts";
import { join as joinPage, login, sharePage } from "./http/sign-in.ts";
import { themeFile } from "./http/theme-routes.ts";

/** The version of the app bridge the web app speaks (`web/host.js`). */
const BRIDGE_VERSION = 1;

/**
 * Who is signed in, and this server's build, for the app page (`serveApp`): the same `user` a hello sends, so the tab
 * can check a session the device kept (`usable`) before `/api/me` answers. Absent when signed out or caching is off.
 */
function pageFacts(
    request: IncomingMessage,
    auth: Auth,
    app: HttpOptions["app"],
): { user: ReturnType<typeof helloUser>; build: string } | undefined {
    const user = auth.user(request);

    return user === undefined || process.env.PI_POCKET_SESSION_CACHE === "off"
        ? undefined
        : { user: helloUser(user), build: app.build };
}

export function createHandler(options: HttpOptions) {
    const { app } = options;
    const auth = new Auth(app.config, app.pushStore);
    const api = createApi(options, auth);
    const peerIngress = createPeerIngress(app, options.peerIngress);

    return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        const rawTarget = request.url ?? "/";

        response.setHeader("x-content-type-options", "nosniff");

        // Handle raw `/peer/v1/*` BEFORE URL normalization or decodeURIComponent so encoded paths
        // never silently redirect to a different peer operation.
        if (isPeerIngressPath(rawTarget)) {
            return await peerIngress(request, response, rawTarget);
        }

        // Reject raw traversal / encoded slash/dot tricks under `/api/peers/*` BEFORE WHATWG URL
        // normalizes `..` out of `/api/peers`, while preserving owner-only 401/403 route boundary.
        const rawPathOnly = rawTarget.split("?", 1)[0] ?? "";

        if (
            (rawPathOnly === "/api/peers" || rawPathOnly.startsWith("/api/peers/")) &&
            (/(?:^|\/)\.\.(?:\/|$)|%(?:2e|2f|5c|00)|\\/i.test(rawPathOnly) ||
                rawTarget.includes("#"))
        ) {
            const user = auth.user(request);

            if (user === undefined) {
                return json(response, 401, { error: "Sign in first" });
            }

            if (user.role !== "owner") {
                return json(response, 403, { error: "Only the owner can do that" });
            }

            return json(response, 400, { error: "Invalid peer route." });
        }

        const url = new URL(rawTarget, "http://pocket.local");

        try {
            let path: string;

            try {
                path = decodeURIComponent(url.pathname);
            } catch {
                throw new HttpError(400, "Bad path");
            }

            if (isPeerIngressPath(rawTarget, path)) {
                return await peerIngress(request, response, rawTarget);
            }

            const parts = path.split("/").filter((part) => part !== "");

            // What an embedder (an app that shows Pi Pocket) asks before it signs in: that this is
            // Pi Pocket, and which version of the app bridge its page speaks (`web/host.js`,
            // docs/embedders.md). No version of Pi Pocket, ever.
            if (path === "/api/pocket/info" && request.method === "GET") {
                return json(response, 200, { name: "pi-pocket", bridge: BRIDGE_VERSION });
            }

            if (parts[0] === "api") {
                return await api(request, response, url, parts.slice(1));
            }

            // Webhooks: posts from other services, let in by the hook's secret, not by a sign-in.
            if (parts[0] === "hook" && parts[1] !== undefined) {
                return await hookRoute(app, request, response, parts[1], parts[2]);
            }

            // An artifact published to anyone with its address: the token is the whole of the access, no sign-in.
            // `/pub/<token>` is the page, and `/pub/<token>/<name>` one of its bundle's files (`http/artifact-assets.ts`).
            if (parts[0] === "pub") {
                const token = parts.length >= 2 ? parts[1] : undefined;
                const name = parts.slice(2).join("/");

                return await publicArtifactBundle(
                    app,
                    request,
                    response,
                    token,
                    name,
                    url.searchParams,
                );
            }

            // A page an extension module shows to anyone with its link: the token is the whole of the access, no sign-in.
            // Exactly `/l/<token>`.
            if (parts[0] === "l") {
                const token = parts.length === 2 ? parts[1] : undefined;

                return await linkRoute(app, request, response, token, url);
            }

            if (parts[0] === "a") {
                return await artifact(
                    app,
                    response,
                    parts.slice(1),
                    auth.user(request),
                    url.searchParams,
                );
            }

            // An extension module's browser module, for the people it is for (`extension-web.ts`).
            if (parts[0] === "x" && parts[1] !== undefined) {
                return extensionFile(app, request, response, parts.slice(1), auth.user(request));
            }

            // A theme's files, for everyone signed in (`themes.ts`): not the folders under web/themes/ as they are.
            if (parts[0] === "themes") {
                return themeFile(app, request, response, parts.slice(1), auth.user(request));
            }

            if (parts[0] === "vendor" && parts[1] !== undefined && VENDOR[parts[1]] !== undefined) {
                return await serveFile(
                    request,
                    response,
                    VENDOR[parts[1]]!,
                    "text/javascript; charset=utf-8",
                );
            }

            // The app icon in chosen colors, for the home screen (`web/app-icon.js`): a fetch by the phone, no sign-in.
            if (parts.length === 1 && parts[0] === "app-icon.png") {
                return iconRoute(request, response, url);
            }

            // The icon a phone fetches itself, in the owner's colors (`icon-store.ts`).
            if (
                parts.length === 1 &&
                parts[0] === "apple-touch-icon.png" &&
                (request.method === "GET" || request.method === "HEAD") &&
                appleTouchIcon(request, response, app.dataDir)
            ) {
                return;
            }

            // The manifest, with the icons of the colors this browser chose when it has chosen (`http/icon-route.ts`).
            if (
                parts.length === 1 &&
                parts[0] === "manifest.webmanifest" &&
                request.method === "GET"
            ) {
                const body = manifestFor(
                    request,
                    readFileSync(join(WEB, "manifest.webmanifest"), "utf8"),
                    app.dataDir,
                );

                if (body !== null) {
                    response.writeHead(200, {
                        "content-type": "application/manifest+json",
                        "cache-control": "no-cache",
                    });

                    return void response.end(body);
                }
            }

            if (parts[0] === "vendor" && parts[1] === "katex.css" && parts.length === 2) {
                return await serveFile(request, response, KATEX_CSS, "text/css; charset=utf-8");
            }

            // Only the names the stylesheet asks for: nothing else under the package is reachable.
            if (
                parts[0] === "vendor" &&
                parts[1] === "fonts" &&
                parts.length === 3 &&
                KATEX_FONT.test(parts[2]!)
            ) {
                return await serveFile(request, response, katexFont(parts[2]!), "font/woff2");
            }

            if (parts[0] === "login" && (request.method === "GET" || request.method === "POST")) {
                return await login(auth, request, response, url);
            }

            if (parts[0] === "join" && parts[1] !== undefined) {
                return await joinPage(app, auth, request, response, parts[1]);
            }

            // Shares from other apps go to the service worker (web/sw.js). One that reaches the server came before the
            // worker was installed on this device; nothing here knows where it should go.
            if (parts[0] === "share" && request.method === "POST") {
                return sharePage(response);
            }

            // The web app: index.html for app routes, files from web/ otherwise. Who is signed in, and this
            // server's build, go in the page (`serveApp`): the tab checks a session the device kept before `/api/me`.
            if (parts.length === 0 || parts[0] === "s") {
                return serveApp(
                    response,
                    iconAddress(request, app.dataDir),
                    pageFacts(request, auth, app),
                );
            }

            const file = normalize(join(WEB, ...parts));

            if (!file.startsWith(WEB + sep)) {
                throw new HttpError(404, "Not found");
            }

            if (file === join(WEB, "index.html")) {
                return serveApp(
                    response,
                    iconAddress(request, app.dataDir),
                    pageFacts(request, auth, app),
                );
            }

            return await serveFile(request, response, file);
        } catch (error) {
            const status = error instanceof HttpError ? error.status : 500;

            if (status === 500) {
                console.error(error);
            }

            if (response.headersSent || response.destroyed || response.writableEnded) {
                if (!response.destroyed && !response.writableEnded) {
                    response.end();
                }

                return;
            }

            json(response, status, {
                error: describe(error),
            });
        }
    };
}
