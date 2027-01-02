// Only public API 2. Select drawings and the review layout separately in Appearance → Layout.
export const pocketApi = 2;

// Subsequence cost: prefer word starts, then runs of adjacent letters. Not the host rank or cap.
function cost(label, letters) {
    const text = label.toLowerCase();
    let next = 0;
    let score = 0;

    for (const letter of letters) {
        const at = text.indexOf(letter, next);

        if (at < 0) {
            return Infinity;
        }

        score += at - next + (at && text[at - 1] !== " " && at !== next ? 8 : 0);
        next = at + 1;
    }

    return score;
}

export default function setup({ h, contribute, useState }) {
    // No command, answers, input events or callback cross this point. Put the review facts
    // next to the title and leave the real decisions in one group at the end.
    for (const key of ["approval", "question", "confirm", "team-confirm", "publish"]) {
        contribute("core:controls", {
            id: `brief-${key}`,
            key,
            title: "Decision brief",
            run({ required, optional, busy }) {
                const heading = [...optional, ...required.filter((field) => field === "Title")];
                const decisions = required.filter((field) => ["Cancel", "Confirm"].includes(field));
                const facts = required.filter(
                    (field) => ![...heading, ...decisions].includes(field),
                );
                const children = [];

                if (heading.length) {
                    children.push({ layout: "row", tone: "strong", children: heading });
                }

                if (facts.length) {
                    children.push({ layout: "stack", tone: "stripe", children: facts });
                }

                if (decisions.length) {
                    children.push({
                        layout: "split",
                        tone: busy ? "panel" : "outline",
                        children: decisions,
                    });
                }

                return { layout: "stack", children };
            },
        });
    }

    for (const key of [
        "mode",
        "mic",
        "stop",
        "running",
        "team",
        "answer",
        "peek",
        "call",
        "sharing",
        "account",
        "navigation",
    ]) {
        contribute("core:controls", {
            id: `console-${key}`,
            key,
            title: "Console strip",
            run({ flow, required, optional, active, compact }) {
                const fields = flow === "mode" ? ["Queue", "Steer", "Interrupt"] : required;
                const children = compact ? fields : [...optional, ...fields];

                return {
                    layout: compact ? "stack" : "row",
                    tone: active ? "stripe" : "plain",
                    children,
                };
            },
        });
    }

    contribute("screen:core:panel:launcher", {
        id: "jump",
        title: "Fuzzy destinations",
        contract: 2,
        component({ model, actions }) {
            const letters = model.query.toLowerCase().replace(/^>|\s/g, "");
            const commands = model.commands
                .map((row) => ({ ...row, score: cost(row.label, letters) }))
                .filter((row) => Number.isFinite(row.score))
                .sort((a, b) => a.score - b.score || a.label.localeCompare(b.label));
            const other = model.results.filter((row) => row.kind !== "action");
            const button = (row, run) =>
                h(
                    "button",
                    {
                        key: row.id,
                        class: "dialog-row",
                        onClick: () => run(row.id),
                    },
                    row.label,
                );

            return h(
                "div",
                { role: "group", "aria-label": "Fuzzy destinations" },
                commands.map((row) => button(row, actions.command)),
                other.map((row) => button(row, actions.choose)),
                !commands.length &&
                    !other.length &&
                    h("button", { onClick: actions.clear }, "Clear search"),
            );
        },
    });

    contribute("core:artifacts", {
        id: "table",
        title: "Version table",
        component({ model, actions, parts }) {
            const [order, sort] = useState("at");
            const [filter, search] = useState("");
            const rows = model.items
                .filter((item) => item.title.toLowerCase().includes(filter))
                .sort((a, b) => (order === "at" ? b.at - a.at : a.title.localeCompare(b.title)));
            const heading = (key, label) =>
                h("th", null, h("button", { class: "link", onClick: () => sort(key) }, label));

            if (parts.Error) {
                return h(parts.Error);
            }

            if (model.loading) {
                return "Loading…";
            }

            return h(
                "div",
                { style: { overflow: "auto" } },
                h("input", {
                    type: "search",
                    "aria-label": "Filter versions",
                    onInput: (event) => search(event.currentTarget.value.toLowerCase()),
                }),
                h(
                    "table",
                    { "aria-label": "Artifact versions", style: { width: "100%" } },
                    h(
                        "thead",
                        null,
                        h(
                            "tr",
                            null,
                            heading("title", "Artifact"),
                            h("th", null, "Version"),
                            heading("at", "Updated"),
                            h("th", null, "Size"),
                            h("th"),
                        ),
                    ),
                    h(
                        "tbody",
                        null,
                        rows.map((row) => {
                            const Delete = parts[`delete:${row.key}`];

                            return h(
                                "tr",
                                { key: row.key },
                                h(
                                    "td",
                                    null,
                                    h(
                                        "button",
                                        { class: "link", onClick: () => actions.open(row.key) },
                                        row.title,
                                    ),
                                ),
                                h("td", null, row.version),
                                h("td", null, row.age),
                                h("td", null, row.size),
                                h("td", null, Delete && h(Delete)),
                            );
                        }),
                    ),
                ),
                !rows.length && "No matching artifacts.",
            );
        },
    });

    contribute("screen:core:panel:review", {
        id: "reading",
        title: "Spacious review",
        data: {
            layout: {
                default: { frame: "rail", density: "roomy", actions: "stack", navigation: "index" },
                extensions: { frame: "inset" },
            },
        },
    });

    contribute("screen:core:panel:review", {
        id: "index",
        title: "Review by topic",
        component({ model, actions }) {
            const [filter, setFilter] = useState("");
            const groups = new Map();

            for (const row of model.entries) {
                if (row.label.toLowerCase().includes(filter)) {
                    const title = row.detail || row.group || model.flow;

                    if (!groups.has(title)) {
                        groups.set(title, []);
                    }

                    groups.get(title).push(row);
                }
            }

            return h(
                "div",
                { "aria-label": "Review by topic" },
                model.entries.length > 4 &&
                    h("input", {
                        type: "search",
                        "aria-label": "Filter topics",
                        onInput: (event) => setFilter(event.currentTarget.value.toLowerCase()),
                    }),
                [...groups].map(([title, rows]) =>
                    h(
                        "section",
                        { key: title },
                        h("h3", null, title),
                        rows.reverse().map((row) =>
                            h(
                                "button",
                                {
                                    class: "button small",
                                    key: row.id,
                                    "aria-current": row.current,
                                    onClick: () => actions.visit(row.id),
                                },
                                row.label,
                            ),
                        ),
                    ),
                ),
            );
        },
    });
}
