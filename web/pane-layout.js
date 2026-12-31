// The portable arrangement describes space, never what is open. Reject unknown fields rather
// than keeping a provider's session ids, titles or other private data in an account preference.
export function parsePaneLayout(value) {
    let leaves = 0;
    let sessions = 0;

    function read(node, depth) {
        if (!node || typeof node !== "object" || Array.isArray(node) || depth > 7) {
            return null;
        }

        const keys = Object.keys(node);

        if (keys.length === 1 && keys[0] === "mode") {
            const mode = node.mode;

            if (mode === "session") {
                sessions++;
            } else if (mode !== "reader" || !leaves) {
                return null;
            }

            return ++leaves <= 8 && sessions <= 4 ? Object.freeze({ mode }) : null;
        }

        const { axis, ratio } = node;

        if (
            keys.length !== 4 ||
            !keys.every((key) => ["axis", "ratio", "first", "second"].includes(key)) ||
            (axis !== "row" && axis !== "column") ||
            !Number.isFinite(ratio) ||
            ratio < 0.2 ||
            ratio > 0.8
        ) {
            return null;
        }

        const first = read(node.first, depth + 1);
        const second = first && read(node.second, depth + 1);

        return second ? Object.freeze({ axis, ratio, first, second }) : null;
    }

    return read(value, 0);
}
