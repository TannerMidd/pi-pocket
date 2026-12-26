# Desktop Design-Tool Parity Contract

This document defines:

1. **Implemented (v1):** The non-writing server-side preview/snapshot, Design Check, deck slide, component-state, and hit-test HTTP contract under `/api/x/design`.
2. **Implemented (v1):** The isolated interactive renderer/session contract under `/api/x/design/c/:conversation/render/sessions` for live Run/Stop, inspect/pick, plain-text click-to-edit preview, tweaks, pin highlights, scroll/bundle navigation, arbitrary bounded page input, in-app Present, and HTML Run state/follow-up bridge.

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

Both routes parse `request.query` through `parseQueryPayload` using **either** a single JSON `spec` parameter **or** individual flat query parameters (never mixed). Each query parameter may appear only once. Unknown top-level fields, snapshot flags (including `false`) on hit-test, and `check` on components return `400` in either encoding. A top-level `state` is valid only with a flat component slug, never with a JSON component object.

#### Mode A: JSON `spec` parameter (exclusive)

```
GET /api/x/design/c/:conversation/render/snapshot?spec=<URL-encoded JSON object>
GET /api/x/design/c/:conversation/render/hit-test?spec=<URL-encoded JSON object>
```

- `spec` must be the **only** query parameter (`400` if any other query parameter is present).
- The route limits each JSON query value, including `spec`, to `16,384` UTF-8 bytes after URL decoding (`400` if exceeded).
- The production server first applies Node's HTTP parser limit (`16 KiB` by default) to the encoded request URL and headers together. The URL path, percent encoding, authentication, and other headers reduce the space available for `spec`. A request can return `431` before it reaches the route, even when the decoded value would fit.
- Must decode to a JSON object matching the normalized payload schema below.

#### Mode B: Individual query parameters

| Parameter         | Route    | Encoding                                                                                         | Validation / Notes                                                                                                                                                                                                                     |
| ----------------- | -------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`              | both     | string                                                                                           | Artifact kebab-case ID (`/^[a-z0-9][a-z0-9-]{0,63}$/`). Mutually exclusive with `component`.                                                                                                                                           |
| `version`         | both     | integer string                                                                                   | Optional positive safe integer (`>= 1`). Defaults to latest version. Artifact targets only.                                                                                                                                            |
| `page`            | both     | string                                                                                           | Optional HTML asset name inside the artifact bundle (`1–200` chars). Artifact targets only.                                                                                                                                            |
| `slide`           | both     | integer string                                                                                   | Optional 1-based slide index (`1–100`). Decks default to `1`; non-decks reject `slide` with `400`. Artifact targets only.                                                                                                              |
| `tweaks`          | both     | JSON object string                                                                               | Optional `Record<string, string \| number \| boolean>` (max 40 keys, key `1–80` chars, string value `<= 200` chars, finite numbers). Artifact targets only.                                                                            |
| `component`       | both     | slug string or JSON `{ "slug": string, "state"?: string }`                                       | Component slug (`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`, max 64 chars). Mutually exclusive with `id`. Cannot combine with `version`, `page`, `slide`, `tweaks`, or `check`.                                                                     |
| `state`           | both     | string                                                                                           | Optional component state (`/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/`). Valid only when `component` is passed as a slug string. Omit to render all states in a grid.                                                                          |
| `viewport`        | both     | `"mobile" \| "tablet" \| "desktop"`, `"WIDTHxHEIGHT"`, or JSON `{ "width": int, "height": int }` | Default `"desktop"` (`1920x1080`). Presets (from `web/viewport-sizes.js`): `mobile` (`390x844`), `tablet` (`820x1180`), `desktop` (`1920x1080`). Bounds: width `320–2560`, height `240–2560`. Conflicts with `width`/`height` (`400`). |
| `width`, `height` | both     | integer strings                                                                                  | Exact viewport dimensions (`320–2560` x `240–2560`). Both required if either is passed; cannot combine with `viewport` (`400`).                                                                                                        |
| `scale`           | both     | number string                                                                                    | Optional device scale factor in `[0.5, 2]` (default `1`, rounded to 2 decimal places).                                                                                                                                                 |
| `mode`            | both     | string                                                                                           | Optional design-system mode (`1–64` chars), validated against `system.modes`.                                                                                                                                                          |
| `colorScheme`     | both     | `"light" \| "dark"`                                                                              | Optional color scheme; resolved with `mode` via `modeFor(system, colorScheme ?? "light", mode)`.                                                                                                                                       |
| `fullPage`        | snapshot | `"true" \| "false" \| "1" \| "0"`                                                                | Default `false`. Ignored for decks (decks always render scaled to `viewport`).                                                                                                                                                         |
| `check`           | snapshot | `"true" \| "false" \| "1" \| "0"` or JSON `{ "enabled"?: boolean }`                              | Default `false`. Runs `checkPage` on the already-loaded page (no second render) and applies durable accepted findings from `DesignCommentsDoc`. Artifact targets only.                                                                 |
| `point`           | hit-test | JSON `{ "x": number, "y": number }` or `"x,y"`                                                   | Required (via `point` or `x`+`y`). Viewport CSS pixels: finite, `0 <= x < viewport.width`, `0 <= y < viewport.height`.                                                                                                                 |
| `x`, `y`          | hit-test | number strings                                                                                   | Alternative to `point`. Both required if either is passed; same viewport bounds.                                                                                                                                                       |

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

/** Editable text block shared by the isolated probe and session edit hints. */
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
- Every `DesignTarget` returned in `geometry` and `hit-test.target` is bounded to `<= 4000` UTF-8 JSON bytes (`Buffer.byteLength(JSON.stringify(target), "utf8") <= 4000`, matching `MAX_TARGET` in `src/server/extensions/design.ts`), truncated safely without splitting UTF-16 surrogate pairs / UTF-8 code points so a picked target (including multibyte CJK/emoji text) can be submitted directly to `POST /api/x/design/c/:conversation/designs/:artifact/comments` without transformation.
- The isolated probe and session edit hints walk the children of `body` in DOM order. They skip invisible, non-rendered, content-editable, and non-text subtrees. An eligible block has its own nonblank text, only inline descendants, at most 2,000 characters after whitespace normalization, and at most 16,384 original characters. The isolated renderer excludes `body` itself and reports up to 300 blocks. The Web canvas inspector separately starts at `body` and can mark up to 2,000 blocks.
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
- **Payload & count bounds:** `spec <= 16,384` UTF-8 bytes; `frame <= 12 MiB` (`413` if exceeded); `geometry <= 400` targets (each `<= 4000` UTF-8 JSON bytes); `textBlocks <= 300` (each text `<= 1000` chars); `check` cleaned with `cleanReport` (`<= 300` open + `<= 300` accepted findings); `errors` & `failedRequests` capped at `50` entries x `500` chars.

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
| `431`  | The encoded URL and headers exceed the HTTP transport limit. The request does not reach the route.                                                                                                                                                                                                                                                                      |
| `503`  | Chromium unavailable, stopped, or render queue full.                                                                                                                                                                                                                                                                                                                    |
| `504`  | Render timed out (including CDP not responding) or aborted.                                                                                                                                                                                                                                                                                                             |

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

## 2. Implemented Isolated Interactive Renderer / Session Contract (v1)

> **Status:** Implemented in `src/server/extensions/design/render-sessions.ts` and `src/server/design/session-dom.ts`, wired in `src/server/extensions/design.ts`.

Interactive desktop parity (Run/Stop live picking, click-to-edit plain-text preview, live tweaks, pin highlights, scroll/bundle navigation, arbitrary bounded page input, in-app Present, and HTML Run state/follow-up bridge) uses a short-lived isolated Chromium session separate from stateless `/render/snapshot` renders.

### Architecture & Isolation

- **Per-session Chromium isolation:** Each session owns one private incognito `Target.createBrowserContext`, one `DesignPage`, and one per-session random-token loopback bundle server (`openDesignBrowser` in `src/server/design/render.ts`).
- **Network & cookie isolation:** Identical to stateless snapshots — CDP `Fetch` interception routes external requests strictly through `host.fetchPublic` (blocking private/loopback IPs, non-HTTPS URLs, external document navigations, and enforcing request/byte budgets), sandboxed opaque origin (no `document.cookie` / app credentials), and WebRTC/WebTransport disabled before any untrusted script runs.
- **No raw CDP passthrough:** Clients send strictly typed, allowlisted command envelopes. DOM inspection, overlays, scrolling, and plain-text preview overrides execute in an isolated world (`evaluateIsolated`); overlays render inside a closed shadow root `<pocket-overlay>` using DOM/CSSOM only (no `innerHTML` from untrusted data); bounded page interaction (`input`) dispatches only allowlisted CDP `Input.*` events (never arbitrary JS `eval`).
- **Separate session pool:** Interactive sessions maintain their own pool (default `maxSessions = 2` server-wide, `maxPerUserConversation = 1`), completely separate from the stateless `withRender` slot pool so live sessions cannot starve `design_preview`, `render/snapshot`, or `render/hit-test`.
- **Non-writing guarantee:** Interactive sessions never mutate `ArtifactsDoc`, `ArtifactBodyDoc`, `DesignCommentsDoc`, `ChatDoc`, or workspace/export files. The sole durable write is `ArtifactStateDoc` via the explicit `bridge` `state-set` operation or in-page `pocket-state-set` strictly during active `"edit"`-mode session initial load, validated `goto`, or `input` interactions (never during `slide`, `highlight`, `inspect`, `pick`, `edit-text`, `tweak-set`, `stop`, frame polls, bridge reads, or idle), preserving per-person HTML Run state across Stop → Run under the shared `20` saves / `10s` limiter (`recordArtifactStateSave` in `src/server/artifact-state.ts`).

### Platform Router Note & Role Access

Pi Pocket's core extension router (`src/server/http/extension-routes.ts`) treats every non-`GET` conversation route as a mutation requiring `steer` access and Take-Turns driver ownership, and hides routes above the caller's access level (`404 Not Found`). Because this contract does not modify the core router:

- All interactive render-session routes register with `{ conversation: "conversation", access: "steer" }`.
- **`owner` and app-wide `guest` (steer users):** Can create and drive interactive sessions (`capabilities: "edit"` or `"present"`).
- **`viewer` users (e.g. Vic):** Receive `404 Not Found` on all `/render/sessions*` routes. For read-only Present mode and slide viewing, viewers continue to use stateless `GET /api/x/design/c/:conversation/render/snapshot` (which uses `access: "view"`).
- **Session-invited `guest` (e.g. Sid):** Receives `404 Not Found` (extension routes are app-wide).
- **Server-side session ownership:** Every session is bound to `(conversationId, createdBy)`.
    - `GET /frame`, `GET /events`, `POST /commands`, and `POST /bridge` are strictly restricted to the **session creator** in the **same conversation** (`404 Not Found` for any other user or conversation, never leaking existence).
    - `DELETE /sessions/:sessionId` is permitted for the **session creator** OR any user with `role === "owner"` in the same conversation (`404 Not Found` for other steer users or foreign conversations).
    - The internal `canDriveDesign` check revalidates the creator's current app-wide steering access, source visibility, and Take Turns driver status. It runs at command start, on every frame poll, after the final bridge drain before publishing a frame, before returning the command response, before SSE data delivery (including terminal events), and every second while idle. Revocation stops the browser, rejects queued commands, and closes streams without sending pending events. A running capture cannot publish after a failed access check.
    - Stopped/expired/crashed session tombstones are scoped to the same ownership check and return `410 Gone` only to authorized callers (`404 Not Found` to others).

### Endpoints

All endpoints require standard Pi Pocket authentication (`Authorization: Bearer <token>` or sign-in cookie) and `X-Pocket: 1`.

| Method   | Path                                                                          | Access  | Ownership           | Purpose                                                                                                                                |
| -------- | ----------------------------------------------------------------------------- | ------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/x/design/c/:conversation/render/sessions`                               | `steer` | authenticated steer | Create an isolated interactive render session for an HTML artifact and return initial `seq: 0` frame, probe geometry, and metadata.    |
| `GET`    | `/api/x/design/c/:conversation/render/sessions/:sessionId/frame?since=<seq>`  | `steer` | creator only        | Poll latest frame + state (`204 No Content` when `since >= current seq`). Resets idle timeout.                                         |
| `GET`    | `/api/x/design/c/:conversation/render/sessions/:sessionId/events?since=<seq>` | `steer` | creator only        | SSE (`text/event-stream`, `cache-control: no-store`) stream of typed session events with monotonic `seq`, `revision`, and `renderKey`. |
| `POST`   | `/api/x/design/c/:conversation/render/sessions/:sessionId/commands`           | `steer` | creator only        | Execute one typed interactive command (serialized queue, optional `expectedRevision` optimistic concurrency check).                    |
| `POST`   | `/api/x/design/c/:conversation/render/sessions/:sessionId/bridge`             | `steer` | creator only        | Typed HTML Run bridge operations (`state-get`, `state-set`, `follow-up`) scoped to the session owner and artifact.                     |
| `DELETE` | `/api/x/design/c/:conversation/render/sessions/:sessionId`                    | `steer` | creator or `owner`  | Immediately stop and tear down Chromium, temp profile, loopback server, timers, and SSE streams; emit `closed`.                        |

---

### Route Request & Response Schemas

#### 1. `POST /api/x/design/c/:conversation/render/sessions`

**Request Body (`application/json`):**

```ts
interface CreateRenderSessionRequest {
    id: string; // required HTML artifact kebab-case id (/^[a-z0-9][a-z0-9-]{0,63}$/)
    version?: number; // optional positive safe integer; defaults to latest
    page?: string; // optional bundle HTML asset name (1–200 chars)
    viewport?:
        | "mobile" // 390x844 (from web/viewport-sizes.js)
        | "tablet" // 820x1180 (from web/viewport-sizes.js)
        | "desktop" // 1920x1080 (default)
        | `${number}x${number}`
        | { width: number; height: number }; // 320–2560 x 240–2560
    scale?: number; // 0.5..2, default 1
    mode?: string; // optional design-system mode (1–64 chars)
    colorScheme?: "light" | "dark";
    tweaks?: Record<string, string | number | boolean>; // max 40 keys
    slide?: number; // optional 1–100 (decks default to 1; 400 on non-decks)
    capabilities?: "present" | "edit"; // optional, default "edit"
}
```

> Component targets (`component`) are rejected with `400` on interactive sessions (use `GET /render/snapshot` / `GET /render/hit-test` for components).

**Response (`200 OK`):**

```ts
interface CreateRenderSessionResponse {
    sessionId: string; // 48-char random hex (192 bits entropy)
    seq: number; // 0
    revision: string; // initial "art:<16 hex>" (identical to GET /render/snapshot revision)
    renderKey: string; // initial "rnd:<24 hex>" (identical to GET /render/snapshot renderKey with check=false, fullPage=false)
    capabilities: "present" | "edit";
    ttlMs: number; // configured idle timeout in ms (default 120_000)
    idleTimeoutMs: number; // default 120_000
    maxLifetimeMs: number; // default 900_000
    createdAt: number;
    expiresAt: number; // createdAt + maxLifetimeMs
    coordinateSpace: "page";
    artifact: ArtifactMetaSummary;
    viewport: { width: number; height: number };
    scale: number;
    colorScheme: "light" | "dark";
    mode: string | null;
    tweaks: Record<string, string | number | boolean>;
    scroll: { x: number; y: number };
    contentSize: { width: number; height: number };
    deck: DeckMetaSummary | null;
    frame: SessionFramePayload; // PNG base64 (<= 12 MiB) + width/height/cssWidth/cssHeight/scale/bytes
    geometry: DesignTarget[];
    geometryTruncated: boolean;
    textBlocks: DesignTextBlock[];
    textBlocksTruncated: boolean;
    errors: string[];
    failedRequests: string[];
}
```

#### 2. `GET /api/x/design/c/:conversation/render/sessions/:sessionId/frame?since=<seq>`

- Query parameter `since` (optional): non-negative integer (`400` if invalid).
- When `since !== undefined && since >= session.seq`, returns **`204 No Content`** with an empty body.
- Otherwise returns **`200 OK`**:

```ts
interface PollFrameResponse {
    sessionId: string;
    seq: number;
    revision: string;
    renderKey: string;
    capabilities: "present" | "edit";
    coordinateSpace: "page";
    artifact: ArtifactMetaSummary;
    viewport: { width: number; height: number };
    scale: number;
    colorScheme: "light" | "dark";
    mode: string | null;
    tweaks: Record<string, string | number | boolean>;
    scroll: { x: number; y: number };
    contentSize: { width: number; height: number };
    deck: DeckMetaSummary | null;
    frame: SessionFramePayload;
    geometry: DesignTarget[];
    geometryTruncated: boolean;
    textBlocks: DesignTextBlock[];
    textBlocksTruncated: boolean;
    state: {
        inspectEnabled: boolean;
        editTextEnabled: boolean;
        highlightCount: number;
        textOverrideCount: number;
        artifactStateAt: number | null;
    };
    errors: string[];
    failedRequests: string[];
}
```

#### 3. `GET /api/x/design/c/:conversation/render/sessions/:sessionId/events?since=<seq>`

- **Resume mechanism:** Because `ConversationWebRequest` does not expose arbitrary raw HTTP request headers, resume uses the query parameter `?since=<seq>` (non-negative integer; `400` if invalid) rather than `Last-Event-ID`. Every SSE event still carries `id: <seq>` and `event: <type>` for standard SSE consumers.
- On connect, flushes headers (`content-type: text/event-stream; charset=utf-8`, `cache-control: no-store`) and writes an initial comment `: connected seq=<currentSeq>\n\n`.
- When `since=<seq>` is passed, immediately replays any retained control events with `event.seq > since` merged with the latest `frame` event (when `lastFrameSeq > since`) in **strictly ascending `seq` order**, never emitting duplicate or decreasing event IDs.
- **Strict monotonic ordering:** Every SSE stream maintains a per-subscriber `lastSentSeq` watermark. Queued control events and the slot-depth-1 `pendingFrame` are always delivered in strictly ascending `seq` order (`id:` always equals JSON `seq`), and any stale/superseded frame with `seq <= lastSentSeq` (for example, a delayed coalesced frame overtaken by a newer control event) is dropped rather than emitted out of order.
- Heartbeat comments (`: ping\n\n`) are emitted every `15s` (`sseHeartbeatMs`, unref'd and always cleared on disconnect/close).
- **Event payload envelope:** Every SSE `data:` JSON object carries `{ type, sessionId, seq, revision, renderKey, at, ... }`:
    - `frame`: `{ frame, scroll, contentSize, deck, tweaks }`
    - `picked`: `{ point, target, textBlock, scroll }`
    - `text-edited`: `{ target, textBlock?, before, after, reverted?: true }`
    - `inspect`: `{ enabled, hoverPoint, hovered, textBlock }`
    - `slide`: `{ deck }`
    - `highlight`: `{ count, matched, revealed }`
    - `follow-up`: `{ text, selection?, source }`
    - `state`: `{ op: "get" | "set", schema: string | null, savedAt: number | null, cleared?: boolean }`
    - `closed`: `{ reason: "stopped" | "idle" | "expired" | "crashed" | "disposed" }`
    - `error`: `{ message }` on a failed live frame update, followed by `closed` with `reason: "crashed"`.

#### 4. `POST /api/x/design/c/:conversation/render/sessions/:sessionId/commands`

**Request Body (`application/json`):**

Accepts either a direct command envelope `{ type, expectedRevision?, ...payload }` (canonical) or `{ command: { type, ...payload }, expectedRevision? }`.

**Response (`200 OK`):**

- Visual commands (`slide`, `goto`, `highlight`, `inspect`, `pick`, `edit-text`, `tweak-set`, `input`) return the newly rendered frame directly alongside `seq`, `revision`, `renderKey`, and `result`:

```ts
interface CommandResponse<TResult = Record<string, unknown>> {
    ok: true;
    seq: number; // matches the newly published frame seq (or close seq on stop)
    revision: string;
    renderKey: string;
    result: TResult;
    frame?: SessionFramePayload; // present on all visual commands; omitted on stop
    scroll?: { x: number; y: number };
    contentSize?: { width: number; height: number };
    deck?: DeckMetaSummary | null;
    tweaks?: Record<string, string | number | boolean>;
}
```

##### Command Matrix & Capability Rules

| Command `type` | Payload                                                                                                                              | Capabilities          | Behavior, Response `result`, & Emitted SSE Events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slide`        | `{ index: number } \| { delta: -1 \| 1 }`                                                                                            | `"present"`, `"edit"` | Switch active deck slide via `showSlide`. `400` on non-deck or out-of-range slide (no mutation). Returns `result: { deck }` + new `frame`; emits `slide` + coalesced `frame`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `goto`         | `{ selector?: string, pid?: string, scroll?: { x: number, y: number }, page?: string \| null }`                                      | `"present"`, `"edit"` | Atomic, runtime-preserving navigation: scroll target into view (`404` if missing), `window.scrollTo`, and/or navigate to bundle HTML asset `page` (`null` returns to root page; `404` if asset missing/non-HTML; reapplies mode/tweaks). All `page` navigations, including those without `selector` or `pid`, are preflighted in an isolated auxiliary target in the same session browser context with real bridge semantics: `pocket-state-set` writes are validated and staged, and committed only after destination validation succeeds. On success that same validated target is adopted as the live page with no second document load, and only after previous-target close and successful frame capture are staged state writes committed and SSE state events emitted; promotion rechecks session cancellation, browser state, and auxiliary ownership after every await and aborts cleanly if invalidated. On validation failure the auxiliary target closes and the live page and stored state stay unchanged. Capture or commit failure after adoption closes the session. State writes are frozen on both pages and on the explicit bridge route for the whole preflight/adoption/commit window: overlapping in-page saves receive an error reply and no SSE event, explicit `state-set` returns `409`, and no phantom saved state is created. Same-page lookups query the current document before any scroll — so failed `404`/`400` `goto` calls never reload or mutate the live page (preserving live JS runtime state, click counters, typed `<input>` values/focus, DOM, tweaks, text overrides, pins, scroll, deck, `revision`, `renderKey`, `seq`, and `frame`). Any `goto` specifying `page` advances the document epoch and invalidates any previously armed gesture before validation, preflight, or navigation. Returns `result: { page, scroll, target? }` + new `frame`; emits coalesced `frame`. |
| `highlight`    | `{ targets: Array<{ selector?: string, pid?: string, label?: string \| number, reveal?: boolean }> }`                                | `"present"`, `"edit"` | Draw ephemeral numbered pin badges & outlines inside closed shadow root `<pocket-overlay>` using DOM/CSSOM only (max `100`, `[]` clears). `reveal: true` scrolls the element into view once. Subsequent overlay refreshes retain its visual emphasis without scrolling. Returns `result: { count, matched, revealed }` + new `frame`; emits `highlight` + coalesced `frame`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `inspect`      | `{ enabled: boolean, hoverPoint?: { x: number, y: number } }`                                                                        | `"edit"` only (`403`) | Toggle inspect hover outline in `<pocket-overlay>`. When `hoverPoint` is supplied, resolves topmost target without firing page click/pointer handlers. Returns `result: { enabled, hoverPoint, hovered, textBlock }` + new `frame`; emits `inspect` + coalesced `frame`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `pick`         | `{ point: { x: number, y: number } }`                                                                                                | `"edit"` only (`403`) | Resolve topmost `DesignTarget` (directly compatible with `cleanTarget` comment creation) + enclosing `DesignTextBlock` via isolated probe without firing page click/pointer handlers; draws selected outline. Returns `result: { point, target, textBlock }` + new `frame`; emits `picked` + coalesced `frame`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `edit-text`    | `{ enabled: boolean }` \| `{ selector?: string, pid?: string, text: string }` \| `{ revert: true, selector?: string, pid?: string }` | `"edit"` only (`403`) | **Hints:** `{ enabled }` toggles editable text-block outlines (`result: { enabled, count }`). **Live preview override:** `{ selector?, pid?, text }` (`selector` or `pid` required; `pid` optional; `text <= 2000` chars) verifies element is an eligible text block (`404` if missing, `400` if non-editable), replaces plain text via `textContent` (never `innerHTML`, never commits `ArtifactBodyDoc`), returns `result: { target, textBlock, before, after }` + NEW `frame` & `seq`, and emits `text-edited` + coalesced `frame`. **Revert:** `{ revert: true, selector?, pid? }` restores exact original plain text, including whitespace. Omit both fields for a global revert. Supplied `selector` and `pid` must be nonblank strings up to 500 and 100 characters respectively (`result: { reverted, items }`, emits `text-edited` with `reverted: true`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `tweak-set`    | `{ values: Record<string, string \| number \| boolean \| null> }`                                                                    | `"edit"` only (`403`) | Validate keys/values (`null` deletes key; max `40` active keys), update session tweaks, apply CSS custom properties + dispatch `pocket:tweak` event in live page, update `revision` & `renderKey`. Returns `result: { tweaks }` + new `frame`; emits coalesced `frame`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `input`        | `{ events: InputEventSpec[] }` (or `{ event: InputEventSpec }`), 1–16 events                                                         | `"present"`, `"edit"` | Dispatch bounded CDP `Input.dispatchMouseEvent` (`move`, `down`, `up`, `click`, `wheel`), `Input.dispatchKeyEvent` (`keyDown`, `keyUp`, `keyPress`), or `Input.insertText` (`insertText`, `<= 1000` chars). Real page handlers & in-page bridge callbacks execute. Returns `result: { dispatched, notes }` + new `frame`; emits coalesced `frame`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `stop`         | `{}`                                                                                                                                 | `"present"`, `"edit"` | Cleanly terminate session, emit `closed` (`reason: "stopped"`), and return `{ ok: true, seq, revision, renderKey, result: { stopped: true } }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

**`InputEventSpec` union (bounded; zero arbitrary JS eval):**

```ts
type InputModifiers = { alt?: boolean; ctrl?: boolean; meta?: boolean; shift?: boolean };

type InputEventSpec =
    | { kind: "move"; x: number; y: number; modifiers?: InputModifiers }
    | {
          kind: "down" | "up" | "click";
          x: number;
          y: number;
          button?: "left" | "middle" | "right";
          clickCount?: 1 | 2 | 3;
          modifiers?: InputModifiers;
      }
    | {
          kind: "wheel";
          x: number;
          y: number;
          deltaX?: number; // finite in [-5000, 5000]
          deltaY?: number; // finite in [-5000, 5000]
          modifiers?: InputModifiers;
      }
    | {
          kind: "keyDown" | "keyUp" | "keyPress";
          key: string; // 1–32 chars
          code?: string; // optional alphanumeric <= 32 chars
          modifiers?: InputModifiers;
      }
    | { kind: "insertText"; text: string }; // 1–1000 chars, no NUL bytes
```

All pointer coordinates `(x, y)` must satisfy `0 <= x < viewport.width` and `0 <= y < viewport.height`.

#### 5. `POST /api/x/design/c/:conversation/render/sessions/:sessionId/bridge`

Typed HTML Run / state bridge scoped to the session creator and artifact (`ArtifactStateDoc`):

| `op`        | Request Fields                                             | Capabilities          | Behavior & Response                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------- | ---------------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state-get` | `{ op: "state-get", requestId?, schema? }`                 | `"present"`, `"edit"` | Reads this user's saved state for the session's artifact from `ArtifactStateDoc` (`{ ok: true, op: "state-get", requestId?, state, at }`; `null` if absent or schema mismatch). Emits `state` SSE event.                                                                                                                                                                                                                                                              |
| `state-set` | `{ op: "state-set", requestId?, state, schema? }`          | `"edit"` only (`403`) | Validates `schema` (`/^[A-Za-z0-9._:-]{1,64}$/`), `state` (`<= 16 KB` JSON, `413` if exceeded), shared per-`(conversation, user, artifact)` save-rate limit (`20` saves / `10s`, `429`, unified with `src/server/artifact-state.ts` `writeState`), session cap (`300` entries, `409`). Commits per-user state to `ArtifactStateDoc` (`state: null` clears). Survives Stop → Run. Returns `{ ok: true, op: "state-set", requestId?, at }` and emits `state` SSE event. |
| `follow-up` | `{ op: "follow-up", text: string, selection?: JsonValue }` | `"edit"` only (`403`) | Explicit authenticated route: validates `text <= 2000` chars, non-empty after removing controls, bidi marks, and surrounding whitespace, optional JSON `selection <= 2000` chars, and cooldown (`2s`, `429`). Emits `follow-up` SSE event for desktop to insert into composer (never auto-sends, never writes to chat/transcript). Returns `{ ok: true, op: "follow-up", seq, revision, renderKey, followUp }`.                                                       |

**In-page bridge shim (`parent.postMessage`) & Trust Boundary:** Interactive sessions inject a design-only prelude (`installSessionBridge` in `src/server/design/session-dom.ts`) via `Runtime.addBinding` + `Page.addScriptToEvaluateOnNewDocument` (without modifying `src/server/http/artifacts.ts` or `web/artifact-bridge.js`). Before any untrusted page script runs, the prelude captures all required intrinsics, immediately deletes/hides the private CDP binding from `globalThis`, exposes no mutable bridge state, serializes outgoing messages exclusively with captured intrinsics (immune to global/`Object.prototype.toJSON` monkey-patching), and receives server replies over a private isolated-world `InputEvent` channel on `document`. Artifact HTML calling `parent.postMessage({ type: "pocket-state-get" | "pocket-state-set" | "pocket-follow-up", ... })` receives `{ type: "pocket-state", requestId, ok, state, at, error }` / `{ type: "pocket-follow-up", ok, error }` replies:

- **Boot `seq: 0` & settled boot drain guarantee:** During `createSession` initial load, chained `pocket-state-get` (and `pocket-state-set` in `"edit"` mode) replies are drained until settled — looping across in-flight bridge work plus browser macrotask/microtask quiet checks, bounded safely by `bridgeDrainMaxRounds` (default `64`) and `bridgeDrainTimeoutMs` (default `2000ms`) — and the final drain and layout settle run **before** frame `0` capture and geometry/text-block probing, without incrementing `seq`, mutating `revision`/`renderKey`, or emitting pre-create SSE/replay events. `createSession` always returns `seq: 0` and base `revision` (`art:<16 hex>`), `GET /frame?since=0` returns `204`, and the first post-create command or bridge event starts at `seq: 1`.
- **Restricted in-page persistence window:** `pocket-state-set` persists durably to `ArtifactStateDoc` (sharing the `20` saves / `10s` per-`(conversation, user, artifact)` limiter in `src/server/artifact-state.ts`) ONLY during active `"edit"`-mode session initial load, validated `goto`, and `input` interactions. Initial load and all bundle page navigations stage writes until slide validation and frame capture succeed. A `goto` also requires successful adoption and confirmed closure of the previous target. A failed load, validation, adoption, or frame capture discards staged writes and emits no state event. An adopted page reads its own staged value until commitment. Explicit bridge reads still return only committed data. After validation, overlapping state writes are rejected with `A state save is in progress.` and emit no SSE event. It is denied in `"present"` mode (`"View only"`) and rejected during `slide`, `highlight`, `inspect`, `pick`, `edit-text`, `tweak-set`, `stop`, frame polls, bridge reads, and any asynchronous callback after an active interaction window closes (`"State saves require an active interaction"`).
- **Auxiliary bridge isolation:** Auxiliary preflight target bridge requests share the session's `60` messages / `1s` (`MAX_BRIDGE_PER_SECOND`) limit with the live page, and auxiliary `state-get` reads never update the live session's state cache.
- **Server-enforced document-bound trusted gesture boundary:** The server **never** trusts page-supplied `trusted` flags or page-dispatched events. Trusted gestures are tracked exclusively server-side from actual CDP `input` pointer (`down`/`up`/`click`) and non-Escape key (`keyDown`/`keyPress`) events dispatched by the server within a `5s` window (`followUpGestureWindowMs`), and are bound to both the server's monotonic document epoch and the top-level document's CDP `executionContextId`. Every navigation or reload attempt (`initialize`, any `goto` carrying `page` including failed preflight/validation attempts, and top-level `Page.frameNavigated`) advances the document epoch and invalidates any armed gesture before validation returns. `pocket-follow-up` accepts only a fresh gesture matching the current document epoch and execution context (stale queued binding messages from a prior document or new destination pages cannot consume an old gesture), consumes the gesture on any valid attempt (rejecting forged direct calls, fake `isTrusted` events, stale cross-navigation gestures, and unsolicited scripts with `{ ok: false, error: "Only after the person taps the page" }`), enforces `"edit"` capability, validates `text`/`selection` server-side, enforces the `2s` cooldown, and emits the `follow-up` SSE event.

#### 6. `DELETE /api/x/design/c/:conversation/render/sessions/:sessionId`

- Permitted for the session creator or workspace `owner` in the same conversation (`404` otherwise; `410` if already closed).
- Immediately closes targets while CDP `Fetch` interception stays active until `Target.targetDestroyed` confirms termination (a target close failure or timeout kills Chromium instead of leaving a target running), awaits full Chromium exit, removes temp profile/directory, closes the loopback bundle server, clears all timers, emits `closed` (`reason: "stopped"`), closes SSE streams, and records a tombstone.
- Response (`200 OK`): `{ ok: true, sessionId, closed: true, reason: "stopped" }`.

---

### Lifecycle, Quotas, Backpressure, Revisions, & Cleanup

- **Quotas & caps:** Default `maxPerUserConversation = 1` (`409 Conflict` on duplicate active session by the same user in the same conversation) and `maxSessions = 2` server-wide (`503 Service Unavailable` when full). Configurable via `RenderSessionOptions` on `renderSessionRoutes` / `RenderSessionManager`.
- **TTLs:** `idleTimeoutMs = 120_000` (2 min; reset on create, command, bridge, and frame poll — passive SSE listeners receive `closed` with `reason: "idle"` on expiry), `maxLifetimeMs = 900_000` (15 min hard cap; closes with `reason: "expired"`). Unexpected Chromium exit closes with `reason: "crashed"`.
- **Tombstones:** Closed sessions retain an owner-scoped tombstone for `10 min` (`tombstoneTtlMs = 600_000`, max `500` entries); subsequent requests from the authorized caller return `410 Gone`.
- **Serialized command queue & cancellation:** Per-session FIFO command queue with max pending depth `16` (`429 Too Many Requests` on overflow). Aborted queued requests are removed before execution; closing a session immediately rejects queued commands and aborts in-flight CDP calls with `410 Gone`.
- **Optimistic revision checks:** Initial `revision` equals `art:<16 hex>` (`artifactRevision`). Each state-mutating command advances `revision` (`art:<16 hex>:r<n>`) and recomputes `renderKey` (`rnd:<24 hex>` via `computeRenderKey`). Any command carrying `expectedRevision` that does not match the session's current `revision` fails with `409 Conflict` without mutating DOM, state, `seq`, or `revision`.
- **Frame update failures:** While a command runs, frame polls return the last published snapshot. After a live mutation starts, any failure before publication (including script, layout, overlay, probe, or PNG capture errors) terminates the session. This avoids exposing partially changed DOM, revision, geometry, and pixels. A failed interaction disables state saves before the final bridge drain. Cancellation immediately after page promotion also closes the session. The failing command receives the update error; later requests return `410`.
- **Frame coalescing & SSE backpressure:** SSE `frame` broadcasts are rate-limited to at most `15 fps` (`minFrameIntervalMs = 66ms`) with one replaceable pending frame at the timer and one per subscriber. A stream encodes a frame only on demand (`highWaterMark: 0`); this excludes bytes already sent to the HTTP transport. A session admits at most 4 simultaneous streams (`429` thereafter). Every stream strictly enforces monotonic `seq`/`id` ordering across live coalesced frames, control events, and `?since=` replay (dropping stale frames with `seq <= lastSentSeq` rather than reordering). Control events have a separate queue (disconnect at 256 pending per slow subscriber). Terminal events bypass this queue and discard any remaining backlog.
- **Cleanup & disposal guarantees:** All timers call `.unref()` and are cleared on close; SSE disconnect cleans up heartbeats and removes the subscriber; `web.onDispose` awaits `manager.disposeAll()`, which marks the manager disposed, rejects subsequent `createSession` calls (`503`), cancels and awaits all pending in-flight session starts — keeping `#starting` entries registered through failed-start `session.close()` / `handle.close()` cleanup until `finally` and awaiting in-flight live-session closes so `disposeAll()` never resolves before browser handles finish closing — and tears down all active Chromium processes, auxiliary preflight targets (keeping page listeners and interception active until target destruction is confirmed, with browser kill as the failure fallback), temp profiles, and loopback servers on module reload or server shutdown. Rejected session close promises are handled without unhandled rejections.

### Session Status Codes

| Status | Meaning                                                                                                                                                                                                        |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `200`  | Session created, frame/command/bridge succeeded, SSE connected, or session stopped.                                                                                                                            |
| `204`  | `GET /frame?since=<seq>` unchanged (`since >= current seq`).                                                                                                                                                   |
| `400`  | Invalid parameters, component target on session create, bad command/bridge/input/since payload, slide on non-deck or out of range, non-editable text target.                                                   |
| `401`  | Not signed in.                                                                                                                                                                                                 |
| `403`  | Missing `X-Pocket: 1` header, or edit-only command/bridge operation attempted on a `"present"` session.                                                                                                        |
| `404`  | Unknown conversation, viewer/session-guest (`access: "steer"` hidden), unknown/foreign-user/foreign-conversation `sessionId`, missing artifact/page/element.                                                   |
| `409`  | Duplicate active session for `(user, conversation)`, `expectedRevision` mismatch, Take-Turns driver conflict, artifact-state session cap reached, or `state-set` during a pending goto promotion/state commit. |
| `410`  | Session was stopped, expired (idle/max lifetime), crashed, or disposed.                                                                                                                                        |
| `413`  | Frame PNG exceeds `12 MiB` or `state-set` JSON exceeds `16 KB`.                                                                                                                                                |
| `429`  | More than 4 concurrent SSE streams, command queue full (`> 16`), `state-set` rate limit exceeded (`> 20 / 10s`), or `follow-up` cooldown (`2s`).                                                               |
| `503`  | Interactive session pool full (`maxSessions`), or Chromium unavailable, closed, stopped, or failed to start.                                                                                                   |
| `504`  | Render/command timed out or aborted.                                                                                                                                                                           |

### Session Examples

#### 1. Create interactive edit session

```http
POST /api/x/design/c/1/render/sessions HTTP/1.1
Authorization: Bearer <token>
X-Pocket: 1
Content-Type: application/json

{
  "id": "landing",
  "version": 3,
  "viewport": "tablet",
  "scale": 1,
  "capabilities": "edit"
}
```

#### 2. Live plain-text click-to-edit preview with optimistic revision check

```http
POST /api/x/design/c/1/render/sessions/<sessionId>/commands HTTP/1.1
Authorization: Bearer <token>
X-Pocket: 1
Content-Type: application/json

{
  "type": "edit-text",
  "expectedRevision": "art:0123456789abcdef",
  "selector": "[data-pid=\"headline\"]",
  "pid": "headline",
  "text": "Fresh coffee, roasted daily"
}
```

#### 3. Resume SSE stream after `seq=4`

```http
GET /api/x/design/c/1/render/sessions/<sessionId>/events?since=4 HTTP/1.1
Authorization: Bearer <token>
X-Pocket: 1
```

#### 4. Persist HTML Run state & trigger follow-up

```http
POST /api/x/design/c/1/render/sessions/<sessionId>/bridge HTTP/1.1
Authorization: Bearer <token>
X-Pocket: 1
Content-Type: application/json

{
  "op": "state-set",
  "requestId": "save-1",
  "schema": "v1",
  "state": { "count": 3, "filter": "active" }
}
```
