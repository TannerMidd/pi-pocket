// The public transcript is not the store, the durable log or a provider message. Allow only fields of
// Pocket's display projection. In particular never forward arbitrary new fields, approvals, provider
// metadata, hidden reasoning or references (even nested ones) into the view being drawn.
const freeze = Object.freeze;
const sensitive =
    /password|passphrase|secret|credential|authorization|cookie|privatekey|apikey|accesskey|authkey|token$|^passwordhash$|^passwd$|^keymaterial$|^signature$|^thinking$|^reasoning$/i;
const secretKey = (name) => sensitive.test(name.replace(/[^a-z0-9]/gi, ""));
const withheld = "[withheld]";

// Arbitrary prose, code and images can still contain personal data. This is a sensitive access
// grant. Suppress credential fields, tagged values and common inline credentials as defense in depth.
function scrub(text) {
    return text
        .replace(/\bBearer\s+[^\s"'`,;]+/gi, "Bearer [withheld]")
        .replace(
            /\b(password|secret|api[-_ ]?key|token|authorization|cookie)["']?\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;]+)/gi,
            "$1=[withheld]",
        );
}

function valueOf(item, depth = 0, context = null) {
    if (typeof item === "string") {
        return scrub(item);
    }

    if (!item || typeof item !== "object") {
        return item;
    }

    if (
        depth >= 64 ||
        item.secret === true ||
        item.redacted === true ||
        item.type === "secret" ||
        item.type === "password" ||
        (typeof item.name === "string" && secretKey(item.name) && "value" in item)
    ) {
        return withheld;
    }

    if (Array.isArray(item)) {
        return freeze(item.map((child) => valueOf(child, depth + 1, context)));
    }

    // Edit details pair a display diff with a private patch (projection.ts). Other tools
    // can take a patch as their primary input, or return it as ordinary structured data.
    const privatePatch =
        context === "edit" || (context === "details" && typeof item.diff === "string");

    return freeze(
        Object.fromEntries(
            Object.entries(item)
                .filter(
                    ([name]) =>
                        !secretKey(name) &&
                        !(privatePatch && name === "patch") &&
                        !["__proto__", "constructor", "prototype"].includes(name),
                )
                .map(([name, child]) => [name, valueOf(child, depth + 1, context)]),
        ),
    );
}

const toolContext = (tool, field) =>
    tool === "edit" || tool === "apply_customization" ? "edit" : field;
const copy = (source, fields) =>
    Object.fromEntries(
        fields
            .split(" ")
            .filter((key) => source[key] !== undefined)
            .map((key) => [
                key,
                valueOf(source[key], 0, key === "details" ? toolContext(source.name, key) : null),
            ]),
    );

export function publicBlock(block, thought) {
    if (block.type === "text") {
        return freeze({ type: "text", text: scrub(block.text) });
    }

    if (block.type === "toolCall") {
        const args = valueOf(block.args, 0, toolContext(block.name, "args"));

        return freeze({
            type: "toolCall",
            ...copy(block, "id name partial clipped withheld"),
            ...(args && typeof args === "object" ? { args } : { args: freeze({}), withheld: true }),
        });
    }

    return freeze({
        type: "thinking",
        ...(thought && !block.partial && !block.redacted && block.type === "thinking"
            ? { text: scrub(block.text) }
            : { withheld: true }),
    });
}

const fields = {
    user: "text images files from at",
    assistant: "at model provider stopReason error partial timing",
    toolResult: "at callId name isError text images details clipped detailsClipped partial",
    reset: "text",
    compaction: "summary",
    shell: "command name output code status context clipped truncated",
    command: "command name output clipped truncated",
    fromPi: "title file",
    note: "text name",
    turnNote: "text source",
    widgetSend: "name byName at",
    other: "entryKind",
};

export function publicEntry(entry, { authors, users, me, thought }) {
    const { id, kind } = entry;
    const source = Object.hasOwn(fields, kind) ? fields[kind] : null;

    if (!source) {
        return freeze({ id, kind: "other" });
    }

    const out = { id, kind, ...copy(entry, source) };
    const person =
        authors?.[id] ?? (["shell", "command", "widgetSend"].includes(kind) ? entry.by : undefined);

    if (person !== undefined) {
        out.author = freeze({
            id: person,
            name: users.find((user) => user.id === person)?.name ?? null,
            mine: me === person,
        });
    }

    if (kind === "assistant") {
        out.blocks = freeze(entry.blocks.map((block) => publicBlock(block, thought)));
    } else if (kind === "user" && entry.presentation) {
        out.presentation = freeze(copy(entry.presentation, "entryKind label clipped"));
    }

    return kind === "toolResult" ? withNested(out) : freeze(out);
}

// Codemode keeps summaries, not child input or output. Unknown tools own the shape of their details.
function withNested(out) {
    if (out.name === "codemode" && Array.isArray(out.details?.calls)) {
        out.nested = freeze(
            out.details.calls
                .filter((call) => typeof call?.name === "string" && typeof call.status === "string")
                .map((call) => freeze(copy(call, "name status path durationMs error"))),
        );
    }

    return freeze(out);
}

export const publicSlot = (slot) =>
    withNested(copy(slot, "callId name status output clipped details detailsClipped"));

export function publicLive(live, thought) {
    const generation = live.generation;

    return freeze({
        busy: live.busy,
        ...(generation && {
            attempt: generation.attempt,
            ...(generation.retry && { retry: freeze(copy(generation.retry, "at error")) }),
        }),
        blocks: freeze(
            (generation?.message?.blocks ?? []).map((block) => publicBlock(block, thought)),
        ),
        tools: freeze((live.tools ?? []).map(publicSlot)),
        compacting: Boolean(live.compactions?.length),
    });
}
