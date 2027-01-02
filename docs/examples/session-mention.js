// Session mention's browser module: a source for the message box's `@` list. The app loads it and calls its default
// export with `pocket` (docs/extensions/mentions.md).

/** The version of `pocket` this module was written for: an older app does not load it. */
export const pocketApi = 1;

export default function setup(pocket) {
    // An older app has no `@` sources.
    if (typeof pocket.mention !== "function") {
        return;
    }

    pocket.mention({
        id: "sessions",
        title: "Sessions",
        icon: "chat",
        async search(query, { signal }) {
            const found = await pocket.api(`sessions?q=${encodeURIComponent(query)}`, undefined, {
                signal,
            });

            return found.map(({ id, title }) => ({
                label: title,
                hint: "session",
                text: `[${title.replace(/[[\]\\]/g, "")}](/s/${id})`,
            }));
        },
    });
}
