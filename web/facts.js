// Facts for modules' views: frozen records that stay the same object until something of them changes, so that what a view
// drew from one need not draw again.

const same = (before, next) => {
    const keys = Object.keys(next);

    return (
        Object.keys(before).length === keys.length &&
        keys.every((key) => Object.is(before[key], next[key]))
    );
};

/** `next`, frozen, or `before` when it says the same: its values are compared as they are, one level deep. */
export const steady = (before, next) =>
    before && same(before, next) ? before : Object.freeze(next);

/** Keeps the last facts of each thing by its key: `keep(key, next)`, then `done()` once all of a draw are kept. */
export function keeper() {
    let last = new Map();
    let now = new Map();

    return {
        keep(key, next) {
            const facts = steady(last.get(key), next);

            now.set(key, facts);

            return facts;
        },
        done() {
            last = now;
            now = new Map();
        },
    };
}
