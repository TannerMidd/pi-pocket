// Only a registered page can own a piece of Home or a session's address. It is not a server route.
const MODULE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PAGE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const BASE = /^\/(?:s\/[1-9]\d*)?$/;

export function pageHref(path, module, id, piece = "") {
    if (!BASE.test(path) || !MODULE.test(module) || !PAGE.test(id)) {
        throw new Error("A page address needs Home or a session, a module and a page");
    }

    if (typeof piece !== "string" || piece.length > 256 || /\p{Cc}/u.test(piece)) {
        throw new Error("Give a page piece of up to 256 characters without control characters");
    }

    return `${path}#x/${module}/${id}${piece ? `/${encodeURIComponent(piece)}` : ""}`;
}

/** Untrusted, including on reload. Only accept the spelling the formatter writes. */
export function pageAt({ pathname, hash }) {
    if (!hash?.startsWith("#x/") || hash.length > 2440) {
        return null;
    }

    const [, module, id, raw = ""] = hash.split("/");

    try {
        const piece = decodeURIComponent(raw);
        const href = pageHref(pathname, module, id, piece);

        return href === pathname + hash ? { module, id, piece, href } : null;
    } catch {
        return null;
    }
}
