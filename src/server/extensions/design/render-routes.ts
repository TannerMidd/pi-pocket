/**
 * Non-writing preview/snapshot and hit-test routes for Design-tool parity:
 * - `GET c/:conversation/render/snapshot` (`access: "view"`)
 * - `GET c/:conversation/render/hit-test` (`access: "view"`)
 *
 * Pi Pocket's extension router treats every non-GET conversation route as a mutation requiring `steer` access and
 * Take-Turns ownership, so these strictly read-only endpoints use `GET` (accepting either flat query parameters or a
 * JSON `spec` parameter). Both routes render in a private, short-lived Chromium context via `withRender` + `DesignPage`
 * (Fetch SSRF guard, no app cookies or credentials) and perform zero document or filesystem writes.
 */
import { createHash } from "node:crypto";
import { readBundle, type DesignBundle } from "../../design/bundle.ts";
import { SLUG } from "../../design/components.ts";
import { localFolder, REMOTE_DESIGN } from "../../design/files.ts";
import { checkPage, modeFor, renderedMode } from "../../design/lint.ts";
import { probeHitTest, probeSnapshot } from "../../design/probe.ts";
import {
    type DesignViewport,
    type TweakValues,
    tweakValues,
    viewportOf,
    withRender,
} from "../../design/render.ts";
import { buildSpecimenDocument, type RenderedSpecimen } from "../../design/specimen.ts";
import type { ComponentSpec, DesignSystem } from "../../design/system-types.ts";
import { ArtifactsDoc, DesignCommentsDoc } from "../../docs.ts";
import type { ConversationWebRequest, ExtensionWeb, PocketHost } from "../../host.ts";
import { loadDesignSystem } from "./system-api.ts";
import { cleanReport, onlyFixable, revisionOf } from "./system-routes.ts";

export const ARTIFACT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COMPONENT_STATE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const STRICT_NUMBER = /^-?\d+(?:\.\d+)?$/;
const STRICT_INT = /^-?\d+$/;
const MAX_QUERY_JSON_BYTES = 16_384;
const RENDER_FIELDS = [
    "id",
    "version",
    "page",
    "slide",
    "tweaks",
    "component",
    "viewport",
    "scale",
    "mode",
    "colorScheme",
];

export const MAX_FRAME_BYTES = 12 * 1024 * 1024;
const MAX_RENDER_LOGS = 50;
const MAX_LOG_CHARS = 500;
const MIN_SCALE = 0.5;
const MAX_SCALE = 2;

export type RenderErrors = Pick<ExtensionWeb, "error">;

interface CommonRenderInput {
    viewport: DesignViewport;
    scale: number;
    colorScheme?: "light" | "dark";
    mode?: string;
}

export interface ArtifactRenderInput extends CommonRenderInput {
    kind: "artifact";
    id: string;
    version?: number;
    page?: string;
    slide?: number;
    tweaks: TweakValues;
    fullPage: boolean;
    check: boolean;
}

interface ComponentRenderInput extends CommonRenderInput {
    kind: "component";
    slug: string;
    state?: string;
    fullPage: boolean;
}

type RenderInput = ArtifactRenderInput | ComponentRenderInput;

export interface ResolvedArtifactTarget {
    kind: "artifact";
    id: string;
    bundle: DesignBundle;
    page: string | null;
    slide?: number;
    tweaks: TweakValues;
    fullPage: boolean;
    check: boolean;
    viewport: DesignViewport;
    scale: number;
    requestedMode?: string;
    colorScheme: "light" | "dark";
    system?: DesignSystem;
    systemRevision: string | null;
    picked?: ReturnType<typeof modeFor>;
    acceptedIds: string[];
}

interface ResolvedComponentTarget {
    kind: "component";
    slug: string;
    state?: string;
    component: ComponentSpec;
    specimen: RenderedSpecimen;
    bundle: DesignBundle;
    system: DesignSystem;
    systemRevision: string;
    fullPage: boolean;
    viewport: DesignViewport;
    scale: number;
}

type ResolvedTarget = ResolvedArtifactTarget | ResolvedComponentTarget;

const own = <T>(items: Record<string, T> | undefined, id: string): T | undefined =>
    items !== undefined && Object.hasOwn(items, id) ? items[id] : undefined;

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

function sha256(value: unknown, length: number): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, length);
}

export function sanitizeLogs(entries: readonly string[]): string[] {
    return entries
        .slice(0, MAX_RENDER_LOGS)
        .map((entry) => entry.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").slice(0, MAX_LOG_CHARS));
}

export function parseViewport(web: RenderErrors, value: unknown): DesignViewport {
    if (value === undefined) {
        return viewportOf("desktop");
    }

    if (typeof value === "string") {
        try {
            return viewportOf(value);
        } catch (error) {
            throw web.error(400, error instanceof Error ? error.message : "Viewport is not valid.");
        }
    }

    if (isPlainObject(value)) {
        if (typeof value.width !== "number" || typeof value.height !== "number") {
            throw web.error(400, "Viewport width and height must be integers.");
        }

        try {
            return viewportOf({ width: value.width, height: value.height });
        } catch (error) {
            throw web.error(400, error instanceof Error ? error.message : "Viewport is not valid.");
        }
    }

    throw web.error(
        400,
        "Viewport must be mobile, tablet, desktop, WIDTHxHEIGHT, or { width, height }.",
    );
}

export function parseScale(web: RenderErrors, value: unknown): number {
    if (value === undefined) {
        return 1;
    }

    if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < MIN_SCALE ||
        value > MAX_SCALE
    ) {
        throw web.error(
            400,
            `Scale must be a finite number between ${MIN_SCALE} and ${MAX_SCALE}.`,
        );
    }

    return Math.round(value * 100) / 100;
}

export function parseColorScheme(web: RenderErrors, value: unknown): "light" | "dark" | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (value !== "light" && value !== "dark") {
        throw web.error(400, "Choose light or dark for colorScheme.");
    }

    return value;
}

export function parseMode(web: RenderErrors, value: unknown): string | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== "string" || value.trim() === "" || value.length > 64) {
        throw web.error(400, "Choose a mode of the design system.");
    }

    return value;
}

function parseCheck(web: RenderErrors, value: unknown): boolean {
    if (value === undefined || value === false) {
        return false;
    }

    if (value === true) {
        return true;
    }

    if (isPlainObject(value)) {
        if (Object.keys(value).some((key) => key !== "enabled")) {
            throw web.error(400, "Only enabled is valid in check.");
        }

        if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
            throw web.error(400, "check.enabled must be true or false.");
        }

        return value.enabled !== false;
    }

    throw web.error(400, "check must be true, false, or an object.");
}

function parseQueryBool(web: RenderErrors, name: string, value: string): boolean {
    if (value === "true" || value === "1") {
        return true;
    }

    if (value === "false" || value === "0") {
        return false;
    }

    throw web.error(400, `${name} must be true, false, 1, or 0.`);
}

function parseQueryJson(web: RenderErrors, name: string, value: string): unknown {
    if (Buffer.byteLength(value, "utf8") > MAX_QUERY_JSON_BYTES) {
        throw web.error(400, `${name} exceeds ${MAX_QUERY_JSON_BYTES} UTF-8 bytes.`);
    }

    try {
        return JSON.parse(value);
    } catch {
        throw web.error(400, `${name} must be valid JSON.`);
    }
}

function parseQueryPayload(
    web: RenderErrors,
    query: URLSearchParams,
    allowPoint: boolean,
): Record<string, unknown> {
    const keys = new Set(query.keys());
    const fields = [...RENDER_FIELDS, ...(allowPoint ? ["point"] : ["fullPage", "check"])];

    if (keys.size !== query.size) {
        throw web.error(400, "Pass each render query parameter only once.");
    }

    if (query.has("spec")) {
        if (keys.size !== 1) {
            throw web.error(400, "Pass either spec JSON or individual query parameters, not both.");
        }

        const parsed = parseQueryJson(web, "spec", query.get("spec") ?? "");

        if (!isPlainObject(parsed)) {
            throw web.error(400, "spec must be a JSON object.");
        }

        if (Object.keys(parsed).some((key) => !fields.includes(key))) {
            throw web.error(400, "Unsupported field in render spec.");
        }

        return parsed;
    }

    const flatFields = [...fields, "state", "width", "height", ...(allowPoint ? ["x", "y"] : [])];

    if ([...keys].some((key) => !flatFields.includes(key))) {
        throw web.error(400, "Unsupported render query parameter.");
    }

    const out: Record<string, unknown> = {};

    if (query.has("id")) {
        out.id = query.get("id")!;
    }

    if (query.has("version")) {
        const raw = query.get("version")!;

        out.version = STRICT_INT.test(raw) ? Number(raw) : Number.NaN;
    }

    if (query.has("component")) {
        const raw = query.get("component")!;

        if (raw.startsWith("{")) {
            if (query.has("state")) {
                throw web.error(400, "Pass state inside the component object.");
            }

            out.component = parseQueryJson(web, "component", raw);
        } else {
            out.component = {
                slug: raw,
                ...(query.has("state") ? { state: query.get("state")! } : {}),
            };
        }
    } else if (query.has("state")) {
        throw web.error(400, "state requires a component parameter.");
    }

    if (query.has("width") || query.has("height")) {
        if (query.has("viewport")) {
            throw web.error(400, "Pass either viewport or width/height, not both.");
        }

        const rawW = query.get("width") ?? "";
        const rawH = query.get("height") ?? "";

        out.viewport = {
            width: STRICT_INT.test(rawW) ? Number(rawW) : Number.NaN,
            height: STRICT_INT.test(rawH) ? Number(rawH) : Number.NaN,
        };
    } else if (query.has("viewport")) {
        const raw = query.get("viewport")!;

        out.viewport = raw.startsWith("{") ? parseQueryJson(web, "viewport", raw) : raw;
    }

    if (query.has("scale")) {
        const raw = query.get("scale")!;

        out.scale = STRICT_NUMBER.test(raw) ? Number(raw) : Number.NaN;
    }

    if (query.has("mode")) {
        out.mode = query.get("mode")!;
    }

    if (query.has("colorScheme")) {
        out.colorScheme = query.get("colorScheme")!;
    }

    if (query.has("page")) {
        out.page = query.get("page")!;
    }

    if (query.has("slide")) {
        const raw = query.get("slide")!;

        out.slide = STRICT_INT.test(raw) ? Number(raw) : Number.NaN;
    }

    if (query.has("fullPage")) {
        out.fullPage = parseQueryBool(web, "fullPage", query.get("fullPage")!);
    }

    if (query.has("check")) {
        const raw = query.get("check")!;

        out.check = raw.startsWith("{")
            ? parseQueryJson(web, "check", raw)
            : parseQueryBool(web, "check", raw);
    }

    if (query.has("tweaks")) {
        out.tweaks = parseQueryJson(web, "tweaks", query.get("tweaks")!);
    }

    if (allowPoint) {
        if (query.has("point")) {
            if (query.has("x") || query.has("y")) {
                throw web.error(400, "Pass either point or x/y, not both.");
            }

            const raw = query.get("point")!;

            if (raw.startsWith("{")) {
                out.point = parseQueryJson(web, "point", raw);
            } else {
                const pair = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(raw);

                out.point = pair === null ? raw : { x: Number(pair[1]), y: Number(pair[2]) };
            }
        } else if (query.has("x") || query.has("y")) {
            const rawX = query.get("x") ?? "";
            const rawY = query.get("y") ?? "";

            out.point = {
                x: STRICT_NUMBER.test(rawX) ? Number(rawX) : Number.NaN,
                y: STRICT_NUMBER.test(rawY) ? Number(rawY) : Number.NaN,
            };
        }
    }

    return out;
}

export function parseRenderInput(
    web: RenderErrors,
    body: Readonly<Record<string, unknown>>,
    allowSnapshotOnly: boolean,
): RenderInput {
    const hasId = body.id !== undefined;
    const hasComponent = body.component !== undefined;

    if (hasId === hasComponent) {
        throw web.error(400, "Provide either an artifact id or a component target, not both.");
    }

    const viewport = parseViewport(web, body.viewport);
    const scale = parseScale(web, body.scale);
    const colorScheme = parseColorScheme(web, body.colorScheme);
    const mode = parseMode(web, body.mode);
    const fullPage = allowSnapshotOnly ? body.fullPage : undefined;

    if (fullPage !== undefined && typeof fullPage !== "boolean") {
        throw web.error(400, "fullPage must be true or false.");
    }

    if (hasComponent) {
        if (
            body.version !== undefined ||
            body.page !== undefined ||
            body.slide !== undefined ||
            body.tweaks !== undefined ||
            body.check !== undefined
        ) {
            throw web.error(
                400,
                "version, page, slide, tweaks, and check are only valid for artifact targets.",
            );
        }

        if (!isPlainObject(body.component)) {
            throw web.error(400, "component must be an object with a slug and optional state.");
        }

        const slug = body.component.slug;

        if (typeof slug !== "string" || slug.length > 64 || !SLUG.test(slug)) {
            throw web.error(400, "component.slug must be lowercase letters, digits, and hyphens.");
        }

        const state = body.component.state;

        if (state !== undefined && (typeof state !== "string" || !COMPONENT_STATE.test(state))) {
            throw web.error(
                400,
                "component.state must be letters, digits, hyphens, or underscores.",
            );
        }

        return {
            kind: "component",
            slug,
            ...(state === undefined ? {} : { state }),
            viewport,
            scale,
            ...(colorScheme === undefined ? {} : { colorScheme }),
            ...(mode === undefined ? {} : { mode }),
            fullPage: fullPage === true,
        };
    }

    const id = body.id;

    if (typeof id !== "string" || id.trim() === "") {
        throw web.error(400, "Provide the artifact id.");
    }

    const version = body.version;

    if (
        version !== undefined &&
        (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)
    ) {
        throw web.error(400, "version must be a positive integer.");
    }

    const page = body.page;

    if (
        page !== undefined &&
        (typeof page !== "string" || page.trim() === "" || page.length > 200)
    ) {
        throw web.error(400, "page must be an HTML asset name up to 200 characters.");
    }

    const slide = body.slide;

    if (
        slide !== undefined &&
        (typeof slide !== "number" || !Number.isInteger(slide) || slide < 1 || slide > 100)
    ) {
        throw web.error(400, "Slide must be an integer from 1 to 100.");
    }

    let tweaks: TweakValues;

    try {
        tweaks = tweakValues(body.tweaks);
    } catch (error) {
        throw web.error(400, error instanceof Error ? error.message : "Tweaks are not valid.");
    }

    const check = allowSnapshotOnly ? parseCheck(web, body.check) : false;

    return {
        kind: "artifact",
        id,
        ...(version === undefined ? {} : { version }),
        ...(page === undefined ? {} : { page }),
        ...(slide === undefined ? {} : { slide }),
        tweaks,
        viewport,
        scale,
        ...(colorScheme === undefined ? {} : { colorScheme }),
        ...(mode === undefined ? {} : { mode }),
        fullPage: fullPage === true,
        check,
    };
}

export function parsePoint(
    web: RenderErrors,
    value: unknown,
    viewport: DesignViewport,
): { x: number; y: number } {
    if (!isPlainObject(value)) {
        throw web.error(400, "Provide point as { x, y } in viewport CSS pixels.");
    }

    const { x, y } = value;

    if (
        typeof x !== "number" ||
        !Number.isFinite(x) ||
        typeof y !== "number" ||
        !Number.isFinite(y)
    ) {
        throw web.error(400, "point.x and point.y must be finite numbers.");
    }

    if (x < 0 || x >= viewport.width || y < 0 || y >= viewport.height) {
        throw web.error(
            400,
            `point must be inside the viewport (0 <= x < ${viewport.width}, 0 <= y < ${viewport.height}).`,
        );
    }

    return {
        x: Math.round(x * 10) / 10,
        y: Math.round(y * 10) / 10,
    };
}

export function artifactRevision(params: {
    id: string;
    version: number;
    page: string | null;
    content: string;
    assets: readonly { name: string; type: string; bytes: Buffer }[];
    systemRevision: string | null;
    acceptedIds: readonly string[];
}): string {
    const contentHash = createHash("sha256").update(params.content, "utf8").digest("hex");
    const assetHashes = [...params.assets]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((asset) => [
            asset.name,
            asset.type,
            createHash("sha256").update(asset.bytes).digest("hex"),
        ]);

    return `art:${sha256(
        {
            kind: "artifact",
            id: params.id,
            version: params.version,
            page: params.page,
            contentHash,
            assetHashes,
            systemRevision: params.systemRevision,
            acceptedIds: params.acceptedIds,
        },
        16,
    )}`;
}

function componentRevision(params: {
    slug: string;
    systemRevision: string;
    sourceDigest: string;
}): string {
    return `cmp:${sha256(
        {
            kind: "component",
            slug: params.slug,
            systemRevision: params.systemRevision,
            sourceDigest: params.sourceDigest,
        },
        16,
    )}`;
}

export function computeRenderKey(params: {
    revision: string;
    kind: "artifact" | "component";
    target:
        | {
              id: string;
              version: number;
              page: string | null;
              slide: number | null;
              fullPage: boolean;
          }
        | {
              slug: string;
              state: string | null;
              fullPage: boolean;
          };
    viewport: DesignViewport;
    scale: number;
    mode: string | null;
    colorScheme: "light" | "dark";
    tweaks: TweakValues;
    check: boolean;
    acceptedIds: readonly string[];
}): string {
    const sortedTweaks = Object.entries(params.tweaks).sort(([a], [b]) => a.localeCompare(b));

    return `rnd:${sha256(
        {
            v: 1,
            revision: params.revision,
            kind: params.kind,
            target: params.target,
            viewport: { width: params.viewport.width, height: params.viewport.height },
            scale: params.scale,
            mode: params.mode,
            colorScheme: params.colorScheme,
            tweaks: sortedTweaks,
            check: params.check,
            acceptedIds: params.check ? params.acceptedIds : [],
        },
        24,
    )}`;
}

export function pngMetadata(
    web: RenderErrors,
    base64: string,
): { width: number; height: number; bytes: number } {
    const bytes = Buffer.from(base64, "base64");

    if (bytes.length > MAX_FRAME_BYTES) {
        throw web.error(413, `Rendered frame exceeds ${MAX_FRAME_BYTES} bytes.`);
    }

    const width = bytes.length >= 24 ? bytes.readUInt32BE(16) : 0;
    const height = bytes.length >= 24 ? bytes.readUInt32BE(20) : 0;

    return { width, height, bytes: bytes.length };
}

export function renderFailure(web: RenderErrors, error: unknown, fallback: string): Error {
    if (
        error instanceof Error &&
        "status" in error &&
        typeof (error as { status: unknown }).status === "number"
    ) {
        return error;
    }

    const message = error instanceof Error ? error.message.slice(0, 300) : fallback;

    if (
        /Install Chromium|PI_POCKET_BROWSER|already waiting|^The browser (?:stopped|closed)\.$|^Could not start |^The browser exited as it started /.test(
            message,
        )
    ) {
        return web.error(503, message);
    }

    if (/Waited too long|render stopped|^The browser did not answer /.test(message)) {
        return web.error(504, message);
    }

    return web.error(400, message);
}

export async function resolveTarget(
    web: RenderErrors,
    host: PocketHost,
    request: ConversationWebRequest,
    input: RenderInput,
): Promise<ResolvedTarget> {
    const loadSystem = async (cwd: string): Promise<DesignSystem | undefined> => {
        try {
            return await loadDesignSystem(cwd);
        } catch (error) {
            throw web.error(
                400,
                error instanceof Error ? error.message : "The design system could not be read.",
            );
        }
    };

    if (input.kind === "component") {
        const cwd = request.conversation.cwd;

        if (!cwd) {
            throw web.error(400, "This session has no folder.");
        }

        if (localFolder(cwd) === undefined) {
            throw web.error(400, REMOTE_DESIGN);
        }

        const system = await loadSystem(cwd);

        if (system === undefined) {
            throw web.error(404, "There is no design system yet.");
        }

        const component = system.components.find((item) => item.slug === input.slug);

        if (component === undefined) {
            throw web.error(404, `No such component "${input.slug}".`);
        }

        if (
            input.state !== undefined &&
            (!component.states.includes(input.state) ||
                !Object.hasOwn(component.markup, input.state))
        ) {
            throw web.error(404, `No such state "${input.state}" for component "${input.slug}".`);
        }

        if (input.mode !== undefined && !system.modes.includes(input.mode)) {
            throw web.error(
                400,
                `The design system has no mode "${input.mode}". Modes: ${system.modes.join(", ")}.`,
            );
        }

        const specimen = buildSpecimenDocument(system, component, {
            mode: input.mode,
            colorScheme: input.colorScheme,
            state: input.state,
        });
        const bundle: DesignBundle = {
            meta: {
                title: component.name,
                type: "html",
                versions: [],
            },
            version: 1,
            content: specimen.html,
            assets: [],
        };

        return {
            kind: "component",
            slug: component.slug,
            ...(input.state === undefined ? {} : { state: input.state }),
            component,
            specimen,
            bundle,
            system,
            systemRevision: revisionOf(system),
            fullPage: input.fullPage,
            viewport: input.viewport,
            scale: input.scale,
        };
    }

    const conversation = request.conversation.id;
    const index = await request.snapshot(ArtifactsDoc, conversation, request.context);
    const meta = own(index?.items, input.id);

    if (meta === undefined || meta.type !== "html" || !ARTIFACT_ID.test(input.id)) {
        throw web.error(404, "No such design.");
    }

    if (
        input.version !== undefined &&
        !meta.versions.some((record) => record.version === input.version)
    ) {
        throw web.error(404, "That version is not there.");
    }

    const bundle = await readBundle(
        host,
        request.snapshot,
        conversation,
        input.id,
        input.version,
        request.context,
    );

    if (input.page !== undefined) {
        const asset = bundle.assets.find((item) => item.name === input.page);

        if (asset === undefined || !/^text\/html\b/.test(asset.type)) {
            throw web.error(404, `The bundle has no HTML page "${input.page}".`);
        }
    }

    let system: DesignSystem | undefined;
    let picked: ReturnType<typeof modeFor> | undefined;

    if (input.mode !== undefined || input.check) {
        const cwd = request.conversation.cwd;
        const folder = localFolder(cwd);

        if (folder !== undefined) {
            system = await loadSystem(folder);
        }

        if (input.mode !== undefined) {
            if (cwd !== undefined && folder === undefined) {
                throw web.error(400, REMOTE_DESIGN);
            }

            if (system === undefined) {
                throw web.error(400, "A mode needs a design system: this project has none.");
            }

            if (!system.modes.includes(input.mode)) {
                throw web.error(
                    400,
                    `The design system has no mode "${input.mode}". Modes: ${system.modes.join(", ")}.`,
                );
            }
        }

        if (system !== undefined) {
            picked = modeFor(system, input.colorScheme ?? "light", input.mode);
        }
    }

    const colorScheme = picked?.scheme ?? input.colorScheme ?? "light";
    let acceptedIds: string[] = [];

    if (input.check) {
        const notes = await request.snapshot(DesignCommentsDoc, conversation, request.context);
        const item = own(notes?.items, input.id);

        acceptedIds = Object.keys(item?.accepted ?? {}).sort();
    }

    return {
        kind: "artifact",
        id: input.id,
        bundle,
        page: input.page ?? null,
        ...(input.slide === undefined ? {} : { slide: input.slide }),
        tweaks: input.tweaks,
        fullPage: input.fullPage,
        check: input.check,
        viewport: input.viewport,
        scale: input.scale,
        ...(input.mode === undefined ? {} : { requestedMode: input.mode }),
        colorScheme,
        system,
        systemRevision: system === undefined ? null : revisionOf(system),
        picked,
        acceptedIds,
    };
}

export function renderRoutes(web: ExtensionWeb, host: PocketHost): void {
    const viewAccess = { conversation: "conversation", access: "view" } as const;

    const executeRender = async <T>(
        request: ConversationWebRequest,
        target: ResolvedTarget,
        action: (context: {
            page: Parameters<Parameters<typeof withRender>[3]>[0];
            resolvedMode: string | null;
            colorScheme: "light" | "dark";
            isDeck: boolean;
            deck: { slide: number; count: number; slideSize: DesignViewport } | null;
            revision: string;
            renderKey: string;
        }) => Promise<T>,
    ): Promise<T> =>
        withRender(target.bundle, host, request.signal, async (page) => {
            if (target.kind === "component") {
                await page.load(target.viewport, { scale: target.scale });
                await page.applyView({ colorScheme: target.specimen.scheme });

                const revision = componentRevision({
                    slug: target.slug,
                    systemRevision: target.systemRevision,
                    sourceDigest: target.specimen.sourceDigest,
                });
                const renderKey = computeRenderKey({
                    revision,
                    kind: "component",
                    target: {
                        slug: target.slug,
                        state: target.state ?? null,
                        fullPage: target.fullPage,
                    },
                    viewport: target.viewport,
                    scale: target.scale,
                    mode: target.specimen.mode,
                    colorScheme: target.specimen.scheme,
                    tweaks: {},
                    check: false,
                    acceptedIds: [],
                });

                return action({
                    page,
                    resolvedMode: target.specimen.mode,
                    colorScheme: target.specimen.scheme,
                    isDeck: false,
                    deck: null,
                    revision,
                    renderKey,
                });
            }

            await page.load(target.viewport, {
                scale: target.scale,
                page: target.page ?? undefined,
            });
            await page.applyView({
                colorScheme: target.colorScheme,
                theme: target.picked?.theme,
                forceTheme: target.picked?.named,
                tweaks: target.tweaks,
            });

            const isDeck = await page.isDeck();
            let deck: { slide: number; count: number; slideSize: DesignViewport } | null = null;

            if (isDeck) {
                const slides = await page.slides();
                const slideSize = await page.slideSize();
                const slide = target.slide ?? 1;

                if (slide < 1 || slide > slides.length) {
                    throw web.error(400, `Slide must be between 1 and ${slides.length}.`);
                }

                await page.showSlide(slide, target.viewport);
                await page.settle();
                deck = { slide, count: slides.length, slideSize };
            } else if (target.slide !== undefined) {
                throw web.error(400, "Slide is only valid for a deck.");
            }

            const resolvedMode =
                target.system === undefined
                    ? null
                    : ((await renderedMode(
                          page,
                          target.system,
                          target.requestedMode,
                          target.picked?.mode,
                      )) ?? null);
            const revision = artifactRevision({
                id: target.id,
                version: target.bundle.version,
                page: target.page,
                content: target.bundle.content,
                assets: target.bundle.assets,
                systemRevision: target.systemRevision,
                acceptedIds: target.acceptedIds,
            });
            const renderKey = computeRenderKey({
                revision,
                kind: "artifact",
                target: {
                    id: target.id,
                    version: target.bundle.version,
                    page: target.page,
                    slide: deck?.slide ?? null,
                    fullPage: target.fullPage && !isDeck,
                },
                viewport: target.viewport,
                scale: target.scale,
                mode: resolvedMode,
                colorScheme: target.colorScheme,
                tweaks: target.tweaks,
                check: target.check,
                acceptedIds: target.acceptedIds,
            });

            return action({
                page,
                resolvedMode,
                colorScheme: target.colorScheme,
                isDeck,
                deck,
                revision,
                renderKey,
            });
        });

    web.conversationRoute(
        "GET",
        "c/:conversation/render/snapshot",
        async (request) => {
            const payload = parseQueryPayload(web, request.query, false);
            const input = parseRenderInput(web, payload, true);
            const target = await resolveTarget(web, host, request, input);

            try {
                return await executeRender(
                    request,
                    target,
                    async ({
                        page,
                        resolvedMode,
                        colorScheme,
                        isDeck,
                        deck,
                        revision,
                        renderKey,
                    }) => {
                        const captureFullPage = target.fullPage && !isDeck;
                        const pngBase64 = await page.screenshot(
                            target.viewport,
                            captureFullPage,
                            false,
                        );
                        const info = pngMetadata(web, pngBase64);
                        const probe = await probeSnapshot(page);
                        const cssWidth = captureFullPage
                            ? Math.round(info.width / target.scale)
                            : target.viewport.width;
                        const cssHeight = captureFullPage
                            ? Math.round(info.height / target.scale)
                            : target.viewport.height;

                        let check: ReturnType<typeof cleanReport> | null = null;

                        if (target.kind === "artifact" && target.check) {
                            const rawReport = await checkPage(page, target.system, {
                                viewport: target.viewport,
                                colorScheme,
                                mode: resolvedMode ?? undefined,
                            });
                            const acceptedSet = new Set(target.acceptedIds);

                            check = cleanReport(
                                onlyFixable(target.bundle, target.system, rawReport, acceptedSet),
                                acceptedSet,
                            );
                        }

                        const artifactMeta =
                            target.kind === "artifact"
                                ? {
                                      id: target.id,
                                      version: target.bundle.version,
                                      kind:
                                          isDeck ||
                                          (target.bundle.meta as { kind?: string }).kind === "deck"
                                              ? ("deck" as const)
                                              : ("page" as const),
                                      title: target.bundle.meta.title,
                                      page: target.page,
                                  }
                                : null;
                        const componentMeta =
                            target.kind === "component"
                                ? {
                                      slug: target.component.slug,
                                      name: target.component.name,
                                      state: target.state ?? null,
                                      states: target.specimen.states,
                                      renderedStates: target.specimen.renderedStates,
                                      mode: target.specimen.mode,
                                      systemRevision: target.systemRevision,
                                  }
                                : null;

                        return {
                            kind: target.kind,
                            renderKey,
                            revision,
                            coordinateSpace: "page" as const,
                            scroll: probe.scroll,
                            contentSize: probe.contentSize,
                            viewport: target.viewport,
                            scale: target.scale,
                            fullPage: captureFullPage,
                            colorScheme,
                            mode: resolvedMode,
                            tweaks: target.kind === "artifact" ? target.tweaks : {},
                            artifact: artifactMeta,
                            component: componentMeta,
                            deck,
                            frame: {
                                mime: "image/png" as const,
                                encoding: "base64" as const,
                                data: pngBase64,
                                width: info.width,
                                height: info.height,
                                cssWidth,
                                cssHeight,
                                scale: target.scale,
                                bytes: info.bytes,
                            },
                            geometry: probe.geometry,
                            geometryTruncated: probe.geometryTruncated,
                            textBlocks: probe.textBlocks,
                            textBlocksTruncated: probe.textBlocksTruncated,
                            check,
                            errors: sanitizeLogs(page.errors),
                            failedRequests: sanitizeLogs(page.failedRequests),
                        };
                    },
                );
            } catch (error) {
                if (request.signal.aborted) {
                    throw error;
                }

                throw renderFailure(web, error, "The design snapshot failed.");
            }
        },
        viewAccess,
    );

    web.conversationRoute(
        "GET",
        "c/:conversation/render/hit-test",
        async (request) => {
            const payload = parseQueryPayload(web, request.query, true);
            const input = parseRenderInput(web, payload, false);
            const point = parsePoint(web, payload.point, input.viewport);
            const target = await resolveTarget(web, host, request, input);

            try {
                return await executeRender(
                    request,
                    target,
                    async ({
                        page,
                        resolvedMode,
                        colorScheme,
                        isDeck,
                        deck,
                        revision,
                        renderKey,
                    }) => {
                        const hit = await probeHitTest(page, point);
                        const artifactMeta =
                            target.kind === "artifact"
                                ? {
                                      id: target.id,
                                      version: target.bundle.version,
                                      kind:
                                          isDeck ||
                                          (target.bundle.meta as { kind?: string }).kind === "deck"
                                              ? ("deck" as const)
                                              : ("page" as const),
                                      title: target.bundle.meta.title,
                                      page: target.page,
                                  }
                                : null;
                        const componentMeta =
                            target.kind === "component"
                                ? {
                                      slug: target.component.slug,
                                      name: target.component.name,
                                      state: target.state ?? null,
                                      states: target.specimen.states,
                                      renderedStates: target.specimen.renderedStates,
                                      mode: target.specimen.mode,
                                      systemRevision: target.systemRevision,
                                  }
                                : null;

                        return {
                            kind: target.kind,
                            renderKey,
                            revision,
                            coordinateSpace: "page" as const,
                            scroll: hit.scroll,
                            viewport: target.viewport,
                            scale: target.scale,
                            colorScheme,
                            mode: resolvedMode,
                            tweaks: target.kind === "artifact" ? target.tweaks : {},
                            point,
                            artifact: artifactMeta,
                            component: componentMeta,
                            deck,
                            target: hit.target,
                            textBlock: hit.textBlock,
                            errors: sanitizeLogs(page.errors),
                            failedRequests: sanitizeLogs(page.failedRequests),
                        };
                    },
                );
            } catch (error) {
                if (request.signal.aborted) {
                    throw error;
                }

                throw renderFailure(web, error, "The design hit-test failed.");
            }
        },
        viewAccess,
    );
}
