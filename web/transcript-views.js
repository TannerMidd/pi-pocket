// The words a conversation view can present. Keep the projection independent of Preact and of the store.
// A reply is one prose run, not a copy of the entry: thinking, calls and their arguments never go with it.

/** A skill run as Pi gets it. The view can see the invocation, not the expanded skill or its path. */
export const SKILL =
    /^<skill name="([^"]+)" location="([^"]+)">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;

export function promptText(text, skill = SKILL.exec(text)) {
    return skill ? `/skill:${skill[1]}${skill[3] ? ` ${skill[3]}` : ""}` : text;
}

// A message sent on someone's behalf is not one they wrote. A presentation and an agent card have their own rules.
export function personalPrompt(entry, authors) {
    return (
        entry.kind === "user" &&
        authors?.[entry.id] !== undefined &&
        !entry.presentation &&
        !entry.text.startsWith("[scheduled] ")
    );
}

export function runText(blocks) {
    if (blocks.length === 1) {
        return blocks[0].block.text;
    }

    return blocks.map(({ block }) => block.text).join("\n");
}

// `itemsOf` makes new item objects on every streaming update. A committed entry and each of its text blocks,
// however, keep their identity. Do not split the attachments, join text, or freeze all the old rows on every tick.
const snapshots = new WeakMap();

export function viewRows(items, authors, writtenText) {
    const rows = [];

    for (const item of items) {
        const { entry } = item;
        const reply = item.type === "reply";

        if (reply ? !item.blocks.length : item.type !== "row" || !personalPrompt(entry, authors)) {
            continue;
        }

        const key = String(item.key);
        const anchor = reply ? item.blocks[0].block : entry;
        const id = entry.id == null ? null : String(entry.id);
        const saved = id === null ? undefined : snapshots.get(anchor);

        if (saved?.entry === entry && saved.row.key === key) {
            rows.push(saved.row);
            continue;
        }

        const row = Object.freeze({
            key,
            id,
            role: reply ? "assistant" : "user",
            text: reply ? runText(item.blocks) : promptText(writtenText(entry)),
            at: entry.at ?? null,
        });

        if (id !== null) {
            snapshots.set(anchor, { entry, row });
        }

        rows.push(row);
    }

    return Object.freeze(rows);
}
