// Link check's browser module: how its tool's calls show. The line says how many links are broken, and the opened step
// lists them. On an app before 0.38, the line shows, and the step has the tool's input and output.

/** The version of `pocket` this module was written for: an older app does not load it. */
export const pocketApi = 1;

export default function setup(pocket) {
    const { html, useEffect } = pocket;

    /** `call.details` can be missing: Pi Pocket leaves out large ones until `load` gets the whole call. */
    function Links({ call, load, BuiltIn }) {
        useEffect(() => {
            if (call.clipped) {
                load();
            }
        }, [call.state, call.clipped]);

        const links = call.details?.links;

        if (call.state !== "ok" || !Array.isArray(links)) {
            return html`<${BuiltIn} />`;
        }

        return html`<div class="small">
            ${[...links]
                .sort((a, b) => Number(a.ok) - Number(b.ok))
                .map(
                    ({ url, ok, says }) =>
                        html`<div style="display:flex;gap:12px;padding:4px 0">
                            <span style="flex:1;min-width:0;overflow-wrap:anywhere">${url}</span>
                            <span
                                style=${`max-width:40%;text-align:right;color:var(${ok ? "--muted" : "--err"})`}
                            >
                                ${ok ? "works" : says}
                            </span>
                        </div>`,
                )}
        </div>`;
    }

    pocket.toolCall({
        tool: "link_check",
        icon: "globe",
        label: () => "check links",
        subject: ({ urls }) => (urls.length === 1 ? urls[0] : `${urls.length} links`),
        summary: () => ({ verb: "checked links" }),
        // The first line of the tool's text, which is there also when the details are too large.
        outcome: ({ output }) => /^\d+ broken/.exec(output)?.[0],
        component: Links,
    });
}
