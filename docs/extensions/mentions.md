# Sources for `@`

A browser module can add rows to the list that `@` opens in the message box, below files and widgets: an issue of a tracker, a page of a team wiki, another session. This is experimental since 0.38.0.

## Add a source

```javascript
export default function setup(pocket) {
    // An older app has no `@` sources.
    if (typeof pocket.mention !== "function") {
        return;
    }

    pocket.mention({
        id: "issue",
        title: "Issues",
        icon: "chat",
        async search(query, { signal }) {
            const found = await pocket.api(`issues?q=${encodeURIComponent(query)}`, undefined, {
                signal,
            });

            return found.map((issue) => ({
                label: `#${issue.number} ${issue.title}`,
                hint: issue.state,
                text: `[#${issue.number}](${issue.url})`,
            }));
        },
    });
}
```

- `id` and `title` name the source. The title shows as a row's tooltip. `icon` or `iconPath` is the rows' icon, as for a rail button ([Browser modules](browser-modules.md)).
- `search(query, { signal })` returns a list of `{ label, hint, text }`, or a promise of one.
    - `label` is the row's words, and `hint` a few more on its right.
    - `text` goes into the message box in place of `@` and the words after it, when the person picks the row. Nothing is sent: the person reads it, and Pi gets it as plain text. A Markdown link works well.

It returns `{ update(patch), remove() }`, and goes with the version of the module that added it. The [limits](reference/limits.md) say how many rows a source gives, and how long each part can be. The members are in [the pocket reference](reference/pocket.md#mention).

The [session mention example](../examples/session-mention.js) is a whole source, with [its route](../examples/session-mention.ts).

## When it is asked

- `query` is what stands between the `@` at the caret and the caret. It can be a file's path: the person does not choose a source first. A source never gets the rest of the message, or the session's messages.
- It is asked from 1 character on, when the words stay the same for a moment. It is not asked while ↑ shows an older message.
- `signal` aborts when the words change, when the list closes, and after 5 seconds. Pass it to `fetch` or `pocket.api`. An answer after that is not shown.
- A source that fails or is slow shows nothing, and holds nothing up. Its first error goes to the browser console.

## Where the rows go

Files and widgets keep their places, and the rows of sources go below them. The file rows come from Pi Pocket's own Files module: while it is off, the others stay. A source that answers later goes below the ones before it, so no row moves and the chosen row stays chosen. ↑ and ↓ move through all the rows, and Tab or Enter picks one, as for a file. On a touch screen a tap picks.

## Keys and other sites

The browser module runs in the app's page, which connects only to its own server. Ask another site in a [route](routes.md), where its key stays secret. Words from another site are data: put them in `label` and `hint`, and build `text` so that it starts with characters of your own. A `text` that starts with `!` or `/` can make the message a command.
