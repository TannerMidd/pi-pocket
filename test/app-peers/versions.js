// What each author wrote alone, held against the other's own declarations.
/** @typedef {import("./peer.d.ts").PeerService<import("./reading.js").Shelf>} OldReader */
/** @typedef {import("./peer.d.ts").PeerService<import("./numbers.js").Shelf>} NewReader */

/** @param {import("./numbered-shelf.js").ShelfV1} v1 @param {import("./numbered-shelf.js").ShelfV2} v2 */
export default function check(v1, v2) {
    /** @type {OldReader} */
    const old = v1;
    /** @type {NewReader} */
    const next = v2;

    // @ts-expect-error A new version is not the old one, though each method would fit.
    /** @type {OldReader} */ const wrong = v2;
    // @ts-expect-error Nor the other way: version 1 has no keys.
    /** @type {NewReader} */ const back = v1;
    // The types stop here: a session id and a key are both numbers. Only the author knows that this is wrong.
    /** @type {OldReader["pin"]} */
    const forwarded = v2.pin;

    return [old, next, wrong, back, forwarded];
}
