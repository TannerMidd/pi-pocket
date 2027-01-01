// The depth feature flags of the server that served this page (`src/server/depth-flags.ts`). The page carries them
// (`serveApp`) only while one is on, so modules can read them as they load; `hello` says the same in `server.depth`, also only while one is on.
// A flag changes only when the server restarts. With every flag off, or outside a page (Node tests), all are off.

const NAMES = ["recordsV2", "ownedStores", "agentFacets", "depBuilder", "universalKnots"];

function read() {
    try {
        const text = globalThis.document?.getElementById("pocket-depth")?.textContent;

        return text ? JSON.parse(text) : {};
    } catch {
        return {};
    }
}

const given = read();

/** Each flag, true only when the page says so. */
export const DEPTH = Object.freeze(
    Object.fromEntries(NAMES.map((name) => [name, given?.[name] === true])),
);
