# Desktop Design-Tool Parity Contract

This document defines:

1. **Implemented (v1):** The non-writing server-side preview/snapshot, Design Check, deck slide, component-state, and hit-test HTTP contract under `/api/x/design`.
2. **Proposed (Not Yet Implemented):** The isolated interactive renderer/session contract for live Run/Stop picking, click-to-edit, tweaks, pin highlights, navigation, and Present mode.

---

## 1. Implemented Non-Writing Render & Hit-Test Contract (v1)

### Overview & Endpoints

Both endpoints are registered via `web.conversationRoute` in `src/server/extensions/design/render-routes.ts` under `/api/x/design` with `{ conversation: "conversation", access: "view" }`:

| Method | Path                                            | Access | Purpose                                                                                                                                                      |
| ------ | ----------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET`  | `/api/x/design/c/:conversation/render/snapshot` | `view` | Render an HTML artifact, deck slide, or design-system component specimen to PNG + DOM geometry + editable text blocks + optional single-render Design Check. |
| `GET`  | `/api/x/design/c/:conversation/render/hit-test` | `view` | Resolve the topmost inspectable `Target` and enclosing editable `textBlock` at a viewport CSS coordinate `(x, y)`.                                           |

**Required headers:**

- Standard Pi Pocket session authentication (`Authorization: Bearer <token>` or sign-in cookie).
- `X-Pocket: 1` (required by `src/server/http/extension-routes.ts` on all extension routes, including `GET`).

**Why `GET` (Platform Security Invariant):**

Pi Pocket's core extension router (`src/server/http/extension-routes.ts`) treats every non-`GET` `conversationRoute` as a mutation (`scope.authorize(tx, id !== undefined && method !== "GET")`), which enforces `requireSteer` (`403` for `viewer` users) and Take-Turns driver ownership (`409` for non-drivers). Because snapshot and hit-test are strictly read-only queries that viewers must be able to call for previewing, inspecting, and presenting, both routes use `GET`. Sending `POST` returns `405 Method Not Allowed` with `Allow: GET`.

---

### Request Query Schema

Both routes parse `request.query` through `parseQueryPayload` using **either** a single JSON `spec` parameter **or** individual flat query parameters (never mixed).

#### Mode A: JSON `spec` parameter (exclusive)

```
GET /api/x/design/c/:conversation/render/snapshot?spec=<URL-encoded JSON object>
GET /api/x/design/c/:conversation/render/hit-test?spec=<URL-encoded JSON object>
```

- `spec` must be the **only** query parameter (`400` if any other query parameter is present).
- Maximum raw length: `16,384` characters (`400` if exceeded).
- Must decode to a JSON object matching the normalized payload schema below.

#### Mode B: Individual query parameters

| Parameter         | Route    | Encoding                                                                                         | Validation / Notes                                                                                                                                                                                      |
| ----------------- | -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`              | both     | string                                                                                           | Artifact kebab-case ID (`/^[a-z0-9][a-z0-9-]{0,63}$/`). Mutually exclusive with `component`.                                                                                                            |
| `version`         | both     | integer string                                                                                   | Optional positive safe integer (`>= 1`). Defaults to latest version. Artifact targets only.                                                                                                             |
| `page`            | both     | string                                                                                           | Optional HTML asset name inside the artifact bundle (`1–200` chars). Artifact targets only.                                                                                                             |
| `slide`           | both     | integer string                                                                                   | Optional 1-based slide index (`1–100`). Decks default to `1`; non-decks reject `slide` with `400`. Artifact targets only.                                                                               |
| `tweaks`          | both     | JSON object string                                                                               | Optional `Record<string, string \| number \| boolean>` (max 40 keys, key `1–80` chars, string value `<= 200` chars, finite numbers). Artifact targets only.                                             |
| `component`       | both     | slug string or JSON `{ "slug": string, "state"?: string }`                                       | Component slug (`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`, max 64 chars). Mutually exclusive with `id`. Cannot combine with `version`, `page`, `slide`, `tweaks`, or `check: true`.                                |
| `state`           | both     | string                                                                                           | Optional component state (`/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/`). Valid only when `component` is passed as a slug string. Omit to render all states in a grid.                                           |
| `viewport`        | both     | `"mobile" \| "tablet" \| "desktop"`, `"WIDTHxHEIGHT"`, or JSON `{ "width": int, "height": int }` | Default `"desktop"` (`1920x1080`). Presets: `mobile` (`390x844`), `tablet` (`768x1024`), `desktop` (`1920x1080`). Bounds: width `320–2560`, height `240–2560`. Conflicts with `width`/`height` (`400`). |
| `width`, `height` | both     | integer strings                                                                                  | Exact viewport dimensions (`320–2560` x `240–2560`). Both required if either is passed; cannot combine with `viewport` (`400`).                                                                         |
| `scale`           | both     | number string                                                                                    | Optional device scale factor in `[0.5, 2]` (default `1`, rounded to 2 decimal places).                                                                                                                  |
| `mode`            | both     | string                                                                                           | Optional design-system mode (`1–64` chars), validated against `system.modes`.                                                                                                                           |
| `colorScheme`     | both     | `"light" \| "dark"`                                                                              | Optional color scheme; resolved with `mode` via `modeFor(system, colorScheme ?? "light", mode)`.                                                                                                        |
| `fullPage`        | snapshot | `"true" \| "false" \| "1" \| "0"`                                                                | Default `false`. Ignored for decks (decks always render scaled to `viewport`).                                                                                                                          |
| `check`           | snapshot | `"true" \| "false" \| "1" \| "0"` or JSON `{ "enabled"?: boolean }`                              | Default `false`. Runs `checkPage` on the already-loaded page (no second render) and applies durable accepted findings from `DesignCommentsDoc`. Artifact targets only.                                  |
| `point`           | hit-test | JSON `{ "x": number, "y": number }` or `"x,y"`                                                   | Required (via `point` or `x`+`y`). Viewport CSS pixels: finite, `0 <= x < viewport.width`, `0 <= y < viewport.height`.                                                                                  |
| `x`, `y`          | hit-test | number strings                                                                                   | Alternative to `point`. Both required if either is passed; same viewport bounds.                                                                                                                        |

#### Normalized `spec` JSON Payload Schema

```ts
type RenderTargetSpec =
    | {
          id: string;
          version?: number;
          page?: string;
          slide?: number;
          tweaks?: Record<string, string | number | boolean>;
      }
    | {
          component: {
              slug: string;
              state?: string;
          };
      };

type SnapshotSpec = RenderTargetSpec & {
    viewport?:
        "mobile" | "tablet" | "desktop" | `${number}x${number}` | { width: number; height: number };
    scale?: number; // 0.5..2, default 1
    mode?: string;
    colorScheme?: "light" | "dark";
    fullPage?: boolean; // default false
    check?: boolean | { enabled?: boolean }; // artifact targets only
};

type HitTestSpec = RenderTargetSpec & {
    viewport?:
        "mobile" | "tablet" | "desktop" | `${number}x${number}` | { width: number; height: number };
    scale?: number; // 0.5..2, default 1
    mode?: string;
    colorScheme?: "light" | "dark";
    point: { x: number; y: number }; // 0 <= x < viewport.width, 0 <= y < viewport.height
};
```

---

### Response Schemas

#### Shared Sub-Types

```ts
interface DesignRect {
    x: number; // CSS px in page coordinates, rounded to 0.1px
    y: number;
    width: number;
    height: number;
}

/** Matches `cleanTarget` in `src/server/extensions/design.ts` and `artifact-inspect.ts`. */
interface DesignTarget {
    pid?: string; // nearest `[data-pid]` ancestor or self (max 100 chars)
    selector: string; // short unique CSS selector (max 500 chars)
    tag: string; // lowercased tag name (max 40 chars)
    text: string; // whitespace-squashed textContent (max 200 chars)
    html: string; // valid raw outerHTML (max 1000 chars; control/bidi chars stripped; angle brackets preserved)
    rect: DesignRect;
    styles: Record<string, string>; // computed values for the 10 Design inspect properties (max 200 chars each)
}

/** Editable text block matching `textBlocks()` in `src/server/http/artifact-inspect.ts`. */
interface DesignTextBlock {
    pid?: string; // nearest `[data-pid]` (max 100 chars)
    selector: string; // short unique CSS selector (max 500 chars)
    tag: string; // lowercased tag name (max 40 chars)
    text: string; // whitespace-squashed textContent (max 1000 chars)
    rect: DesignRect;
}

interface ArtifactMetaSummary {
    id: string;
    version: number;
    kind: "page" | "deck";
    title: string;
    page: string | null;
}

interface ComponentMetaSummary {
    slug: string;
    name: string;
    state: string | null; // null when rendering all states grid
    states: string[]; // all available states for the component
    renderedStates: string[]; // states rendered in this frame
    mode: string;
    systemRevision: string;
}

interface DeckMetaSummary {
    slide: number; // 1-based active slide
    count: number; // total slide count (1..100)
    slideSize: { width: number; height: number };
}
```

#### `GET /api/x/design/c/:conversation/render/snapshot` Response (`200 OK`)

```ts
interface SnapshotResponse {
    kind: "artifact" | "component";
    renderKey: string; // deterministic handle: "rnd:<24 hex>"
    revision: string; // deterministic source revision: "art:<16 hex>" or "cmp:<16 hex>"
    coordinateSpace: "page";
    scroll: { x: number; y: number };
    contentSize: { width: number; height: number };
    viewport: { width: number; height: number };
    scale: number;
    fullPage: boolean;
    colorScheme: "light" | "dark";
    mode: string | null;
    tweaks: Record<string, string | number | boolean>;
    artifact: ArtifactMetaSummary | null;
    component: ComponentMetaSummary | null;
    deck: DeckMetaSummary | null;
    frame: {
        mime: "image/png";
        encoding: "base64";
        data: string; // PNG base64 (decoded size <= 12 MiB)
        width: number; // decoded PNG pixel width
        height: number; // decoded PNG pixel height
        cssWidth: number; // captured CSS width
        cssHeight: number; // captured CSS height
        scale: number; // effective deviceScaleFactor
        bytes: number; // decoded PNG byte size
    };
    geometry: DesignTarget[]; // bounded (max 400), deterministic DOM pre-order
    geometryTruncated: boolean;
    textBlocks: DesignTextBlock[]; // bounded (max 300), deterministic DOM pre-order
    textBlocksTruncated: boolean;
    check: (CheckReport & { accepted: CheckFinding[]; order: string[] }) | null;
    errors: string[]; // bounded (max 50 entries, max 500 chars each)
    failedRequests: string[]; // bounded (max 50 entries, max 500 chars each)
}
```

#### `GET /api/x/design/c/:conversation/render/hit-test` Response (`200 OK`)

```ts
interface HitTestResponse {
    kind: "artifact" | "component";
    renderKey: string; // matches snapshot renderKey when snapshot has check=false and fullPage=false
    revision: string;
    coordinateSpace: "page";
    scroll: { x: number; y: number };
    viewport: { width: number; height: number };
    scale: number;
    colorScheme: "light" | "dark";
    mode: string | null;
    tweaks: Record<string, string | number | boolean>;
    point: { x: number; y: number };
    artifact: ArtifactMetaSummary | null;
    component: ComponentMetaSummary | null;
    deck: DeckMetaSummary | null;
    target: DesignTarget | null; // null on blank canvas (html, or body without data-pid)
    textBlock: DesignTextBlock | null; // enclosing editable text block, or null
    errors: string[];
    failedRequests: string[];
}
```

---

### Coordinate Space & Alignment Rules

- All `rect` objects in `geometry`, `textBlocks`, `check.findings[].rect`, `check.findings[].elements[].rect`, `hit-test.target.rect`, and `hit-test.textBlock.rect` use **page CSS pixel coordinates** (`rect.x = boundingClientRect.x + scroll.x`, `rect.y = boundingClientRect.y + scroll.y`), matching `artifact-inspect.ts` and `lint-page-values.ts`.
- `hit-test` accepts `point: { x, y }` in **viewport CSS pixel coordinates** (`0 <= x < viewport.width`, `0 <= y < viewport.height`).
- To map any page-coordinate `rect` onto the returned PNG frame:
    - Frame CSS coordinates: `frameCssX = rect.x - scroll.x`, `frameCssY = rect.y - scroll.y`.
    - Frame PNG pixel coordinates: `framePxX = frameCssX * frame.scale`, `framePxY = frameCssY * frame.scale`.
    - At initial render load, `scroll` is `{ x: 0, y: 0 }`, so page CSS coordinates equal viewport/frame CSS coordinates directly.
- Every `DesignTarget` returned in `geometry` and `hit-test.target` is bounded to `<= 4000` JSON bytes (matching `MAX_TARGET` in `src/server/extensions/design.ts`), so a picked target can be submitted directly to `POST /api/x/design/c/:conversation/designs/:artifact/comments` without transformation.
- For **component-state renders**, `geometry` reports the visible specimen layout elements (`.grid`, `<figure data-state>`, `<figcaption>`, `<div class="stage" data-state>`, and rendered component DOM elements inside `.stage`), and `hit-test` resolves elements inside the rendered component stages using the exact same probe rules.
- For **blank areas** in `hit-test` (`document.elementsFromPoint(x, y)` resolving only to `<html>`, `<body>` without `data-pid`, or empty), `target` and `textBlock` are `null`.

---

### Deterministic `revision` & `renderKey` Formulas

Both keys are pure SHA-256 digests over canonical JSON (sorted object/array inputs, no timestamps, no process-local state), so they are stable across repeated calls and server restarts:

1. **Artifact `revision`** (`art:<16 hex>`):

    ```
    sha256(JSON.stringify({
      kind: "artifact",
      id,
      version,
      page,                     // string | null
      contentHash,              // sha256(bundle.content)
      assetHashes,              // sorted [name, type, sha256(bytes)][]
      systemRevision,           // revisionOf(system) when system loaded, else null
      acceptedIds               // sorted accepted finding IDs when check enabled, else []
    })).slice(0, 16)
    ```

2. **Component `revision`** (`cmp:<16 hex>`):

    ```
    sha256(JSON.stringify({
      kind: "component",
      slug,
      systemRevision,           // revisionOf(system)
      sourceDigest              // sha256({ slug, name, states, markup, css, mode, scheme, theme, colors }).slice(0, 24)
    })).slice(0, 16)
    ```

3. **`renderKey`** (`rnd:<24 hex>`):
    ```
    sha256(JSON.stringify({
      v: 1,
      revision,
      kind,
      target,                   // artifact: { id, version, page, slide, fullPage } | component: { slug, state, fullPage }
      viewport: { width, height },
      scale,                    // rounded to 2 decimal places
      mode,                     // resolved mode or null
      colorScheme,              // resolved "light" | "dark"
      tweaks,                   // sorted [name, value][] entries
      check,                    // boolean
      acceptedIds               // sorted accepted IDs when check=true, else []
    })).slice(0, 24)
    ```

When `snapshot` is called with `check: false` and `fullPage: false`, a `hit-test` call for the same target and render parameters produces the exact same `revision` and `renderKey`.

---

### Role Enforcement, Non-Writing Guarantees, & Security

| Actor                              | `GET render/snapshot` & `hit-test`              | Mutating Design routes (`comments`, `tweaks`, `accepted`, `restore`, `export`, `system/check`, `system/fix`, `POST system`) |
| ---------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `owner`                            | `200 OK`                                        | Allowed (`steer`)                                                                                                           |
| `guest` (all sessions)             | `200 OK`                                        | Allowed (`steer`, subject to author/owner rules)                                                                            |
| `viewer` (e.g. Vic)                | `200 OK` (read-only)                            | `404 Not Found` (hidden by route access)                                                                                    |
| Session-invited `guest` (e.g. Sid) | `404 Not Found` (extension routes are app-wide) | `404 Not Found`                                                                                                             |
| Unauthenticated                    | `401 Unauthorized`                              | `401 Unauthorized`                                                                                                          |
| Missing `X-Pocket: 1`              | `403 Forbidden`                                 | `403 Forbidden`                                                                                                             |

- **Non-writing guarantee:** Neither route ever calls `request.commit`, mutates `ArtifactsDoc` / `ArtifactBodyDoc` / `DesignCommentsDoc`, or writes to the session directory or `exports/`.
- **Browser & network isolation:** Renders execute through `withRender` + `DesignPage` in a fresh incognito `Target.createBrowserContext` with a per-render random-token loopback bundle server, CSP `sandbox allow-scripts allow-modals; frame-src 'none'; worker-src 'none'; object-src 'none'; connect-src http: https:;` (opaque origin — no `document.cookie` access, no app credentials), WebRTC/WebTransport disabled, and CDP `Fetch` interception routing external requests strictly through `host.fetchPublic` (blocking private/loopback IPs, non-HTTPS URLs, external document navigations, and enforcing request/byte budgets). Blocked requests are reported in `failedRequests`.
- **Component specimen hardening:** `buildSpecimenDocument` (`src/server/design/specimen.ts`) strips unsafe tags (`script`, `iframe`, `link`, `meta`, `base`, `form`, `object`, `embed`, `template`, `noscript`), strips inline `on*=` attributes, escapes `</` and `<!--` inside CSS, and embeds `SPECIMEN_CSP` (`default-src 'none'; script-src 'none'; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'`).
- **Payload & count bounds:** `spec <= 16,384` chars; `frame <= 12 MiB` (`413` if exceeded); `geometry <= 400` targets (each `<= 4000` JSON bytes); `textBlocks <= 300` (each text `<= 1000` chars); `check` cleaned with `cleanReport` (`<= 300` open + `<= 300` accepted findings); `errors` & `failedRequests` capped at `50` entries x `500` chars.

---

### Status Codes

| Status | Meaning                                                                                                                                                                                                                                                                                                                                                                 |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`  | Render or hit-test succeeded.                                                                                                                                                                                                                                                                                                                                           |
| `400`  | Invalid parameters (missing/both `id` & `component`, bad JSON `spec`, mixed `spec` + flat params, invalid viewport/scale/mode/colorScheme/tweaks/slide/point, conflicting `viewport` vs `width`/`height`, out-of-range slide, slide on non-deck, `check`/`tweaks`/`slide`/`version`/`page` on component, remote or missing session cwd when design system is required). |
| `401`  | Not signed in.                                                                                                                                                                                                                                                                                                                                                          |
| `403`  | Missing `X-Pocket: 1` header.                                                                                                                                                                                                                                                                                                                                           |
| `404`  | Unknown conversation, unauthorized viewer/session-guest on hidden route, missing/non-HTML/foreign artifact, missing version, missing bundle HTML page, missing design system (component target), missing component slug or state.                                                                                                                                       |
| `405`  | Non-`GET` method on `/render/snapshot` or `/render/hit-test` (`Allow: GET`).                                                                                                                                                                                                                                                                                            |
| `413`  | Rendered PNG exceeds 12 MiB cap.                                                                                                                                                                                                                                                                                                                                        |
| `503`  | Chromium unavailable or render queue full.                                                                                                                                                                                                                                                                                                                              |
| `504`  | Render timed out or aborted.                                                                                                                                                                                                                                                                                                                                            |

---

### Examples

#### 1. Artifact snapshot with tweaks and Design Check (`?spec=`)

```http
GET /api/x/design/c/1/render/snapshot?spec=%7B%22id%22%3A%22landing%22%2C%22version%22%3A3%2C%22viewport%22%3A%7B%22width%22%3A800%2C%22height%22%3A600%7D%2C%22tweaks%22%3A%7B%22--accent%22%3A%22%23ff0000%22%2C%22shout%22%3Atrue%7D%2C%22check%22%3Atrue%7D HTTP/1.1
Authorization: Bearer <token>
X-Pocket: 1
```

#### 2. Component-state snapshot (flat query params)

```http
GET /api/x/design/c/1/render/snapshot?component=button&state=hover&viewport=420x240&mode=dark HTTP/1.1
Authorization: Bearer <token>
X-Pocket: 1
```

#### 3. Deck slide snapshot (flat query params)

```http
GET /api/x/design/c/1/render/snapshot?id=pitch&viewport=960x540&slide=4 HTTP/1.1
Authorization: Bearer <token>
X-Pocket: 1
```

#### 4. Hit-test (flat query params)

```http
GET /api/x/design/c/1/render/hit-test?id=landing&version=3&width=800&height=600&x=240&y=132 HTTP/1.1
Authorization: Bearer <token>
X-Pocket: 1
```

---

## 2. Proposed Isolated Interactive Renderer / Session Contract (PROPOSED — NOT YET IMPLEMENTED)

> **Status:** Proposed design specification only. **Not implemented** in this branch.

Interactive desktop parity (Run/Stop live picking, click-to-edit text bridge, live tweaks, pin highlights, scroll/goto, and Present mode) requires a short-lived stateful Chromium session rather than one-shot stateless snapshots.

### Architecture & Isolation

- Each interactive session owns one private incognito `Target.createBrowserContext` + one `DesignPage` served from a per-session random-token loopback bundle server.
- Same network and cookie isolation as stateless snapshots: Fetch SSRF guard (`host.fetchPublic`), opaque sandboxed origin, WebRTC/WebTransport disabled, zero app cookies/tokens.
- Clients never speak raw CDP; all interaction goes through a typed, allowlisted command envelope executed in an isolated world (`evaluateIsolated`) on the server.
- Separate slot pool from stateless snapshots (e.g., max `2` interactive sessions per server, max `1` per user+conversation) so live sessions cannot starve `design_preview` or `render/snapshot`.

### Proposed Endpoints

> **Platform router note:** Because `src/server/http/extension-routes.ts` currently requires `steer` on all non-`GET` conversation routes, enabling viewer-accessible interactive Present sessions (`POST` create / `POST` slide command / `DELETE` stop) will require either an explicit core router capability flag for read-only session lifecycle or restricting interactive sessions to `steer` while viewers use stateless `GET /render/snapshot` prefetch for Present mode.

| Method   | Path                                                                         | Role                                     | Purpose                                                                                                                                                                                                                                                                                   |
| -------- | ---------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/x/design/c/:conversation/render/sessions`                              | `view` (present) / `steer` (interactive) | Create an isolated interactive render session for an artifact (`id`, `version?`, `viewport`, `scale?`, `mode?`, `colorScheme?`, `tweaks?`, `slide?`, `capabilities: "present" \| "edit"`). Returns `{ sessionId, revision, renderKey, capabilities, ttlMs, idleTimeoutMs, frame, deck }`. |
| `GET`    | `/api/x/design/c/:conversation/render/sessions/:sessionId/events`            | session owner                            | SSE stream emitting `frame`, `picked`, `text-edited`, `pin`, `slide`, `error`, and `closed` events with monotonic `seq`, `revision`, and `renderKey`. Supports `Last-Event-ID` resume.                                                                                                    |
| `GET`    | `/api/x/design/c/:conversation/render/sessions/:sessionId/frame?since=<seq>` | session owner                            | Poll fallback returning `204` / `{ unchanged: true }` when unchanged, or latest coalesced frame + `scroll` + `deck` + `seq` + `renderKey`.                                                                                                                                                |
| `POST`   | `/api/x/design/c/:conversation/render/sessions/:sessionId/commands`          | per-command (see below)                  | Send one bounded interactive command. Returns `{ ok: true, seq, revision, renderKey, result? }`.                                                                                                                                                                                          |
| `DELETE` | `/api/x/design/c/:conversation/render/sessions/:sessionId`                   | session owner or `owner`                 | Stop and immediately tear down the Chromium context, temp profile, and bundle server.                                                                                                                                                                                                     |

### Command Schema & Per-Command Role Matrix

| Command `type` | Payload                                                                                 | Minimum Role             | Effect / Emitted Event                                                                                                                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slide`        | `{ index: number } \| { delta: -1 \| 1 }`                                               | `view`                   | Switch active deck slide (`showSlide`), emit `slide` + coalesced `frame`.                                                                                                                                               |
| `goto`         | `{ selector?: string, pid?: string, scroll?: { x: number, y: number }, page?: string }` | `view`                   | Scroll element into view or navigate within bundle HTML assets; emit `frame` with updated `scroll`.                                                                                                                     |
| `highlight`    | `{ targets: { selector: string, pid?: string, label?: string, reveal?: boolean }[] }`   | `view`                   | Render ephemeral pin/outline overlay inside closed shadow root (max 100 pins); emit `frame`.                                                                                                                            |
| `stop`         | `{}`                                                                                    | `view` (session creator) | Terminate session cleanly; emit `closed`.                                                                                                                                                                               |
| `inspect`      | `{ enabled: boolean, hoverPoint?: { x: number, y: number } }`                           | `steer`                  | Toggle inspect hover outline in isolated world; emit hover target + `frame`.                                                                                                                                            |
| `pick`         | `{ point: { x: number, y: number } }`                                                   | `steer`                  | Pick topmost element at viewport point without firing page click handlers; returns & emits `picked` with `DesignTarget` (compatible with comment creation).                                                             |
| `edit-text`    | `{ enabled: boolean } \| { selector: string, pid?: string, text: string }`              | `steer`                  | Toggle editable text-block hints or apply a plain-text edit (bounded <= 2000 chars); emits `text-edited` (`{ target, before, after }`) for desktop to stage/send to Pi (does not directly overwrite `ArtifactBodyDoc`). |
| `tweak-set`    | `{ values: Record<string, string \| number \| boolean> }`                               | `steer`                  | Apply validated CSS custom properties + `pocket:tweak` event in the live page; updates `renderKey` and emits coalesced `frame`.                                                                                         |

Viewers creating a session are locked to `capabilities: "present"`; any `steer`-only command (`inspect`, `pick`, `edit-text`, `tweak-set`) returns `403` and leaves page state untouched.

### Lifecycle, Quotas, Backpressure, & Error Handling

- **TTLs:** `idleTimeoutMs = 120_000` (2 min without command or active SSE/poll), `maxLifetimeMs = 900_000` (15 min hard cap). Browser process killed and temp profile removed unconditionally in `finally`.
- **Frame-rate & backpressure:** Server coalesces rapid mutations/hover updates to at most `15 fps` (min `66ms` interval) and keeps only the latest pending frame in memory (slot depth `1`). Slow SSE readers drop superseded frames rather than buffering unbounded PNGs, while control events (`picked`, `text-edited`, `closed`) are never dropped.
- **Command queue:** Per-session serialized command queue with max depth `16`; overflow returns `429 Too Many Requests`.
- **Revision & cache handles:** Every frame and event includes `{ seq, revision, renderKey }`. Commands may pass optional `expectedRevision` to detect stale views (`409 Conflict`).
- **Reconnect & errors:**
    - `409 Conflict`: `expectedRevision` mismatch or Take-Turns driver conflict (for `steer` commands).
    - `410 Gone`: Session stopped, timed out, or browser crashed (client recreates session from durable artifact/tweak state).
    - `429 Too Many Requests`: Command queue full or frame-rate limit exceeded.
    - `503 Service Unavailable`: Interactive session pool exhausted or Chromium unavailable.
