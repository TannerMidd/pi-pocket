# How tool calls show

A browser module can say how the calls of its own tools show in transcripts and peek tiles, and can draw their results. Without this, a call shows as the name of the tool, and its arguments as JSON.

To change an entire card, including one for a tool you do not own, use the [tool card point](points.md#tool-cards). It gives [display parts](views.md#individual-steps), not the tool's arguments or result data. A chosen card takes the place of this result renderer. `pocket.toolCall` still describes a tool and supplies its own result renderer when there is no replacement.

## Describe a tool's calls

Call `pocket.toolCall({ tool, icon or iconPath, label, subject, summary })` in the browser module:

```javascript
pocket.toolCall({
    tool: "my_word_count",
    icon: "search",
    label: () => "count words",
    subject: (args) => `${args.text.length} characters`,
    summary: () => ({ verb: "counted", noun: "text" }),
});
```

- `tool` is the exact name by which Pi runs the tool.
- `label(args)` gives the words of the call's line, for example `"start session"`. It is required.
- `subject(args)` gives what the call acts on. It is optional, as `summary` and the icon are.
- `summary(args)` tells how a group of calls counts this call, as `{ verb, noun, by }`. See below.
- `icon` or `iconPath` is its icon in peek tiles, as for a rail button ([Browser modules](browser-modules.md)).

It returns `{ remove() }`. It goes with the version of the module that added it.

## Draw the result

Experimental since 0.38.0. Two more fields show what the tool gave. Older apps ignore them.

```javascript
pocket.toolCall({
    tool: "my_tests",
    label: () => "run tests",
    outcome: (call) => /^\d+ failed/.exec(call.output)?.[0],
    component: ({ call, load, BuiltIn }) =>
        call.details?.failed
            ? html`<ul>
                  ${call.details.failed.map((name) => html`<li>${name}</li>`)}
              </ul>`
            : html`<${BuiltIn} />`,
});
```

- `outcome(call)` gives a few words on the right of a finished call's line. Give nothing for no words.
- `component` draws the call when a person opens it. It gets `call`, `load`, `BuiltIn`, and `pocket` ([`ToolCallProps`](reference/pocket.md#toolcallprops)). `BuiltIn` is the input and output as the app draws them. A closed call draws nothing.
- `call.details` is the `details` that the tool returned beside its `output`. Pi does not read them, so put there what only people need.

**Large results.** The app sends long text cut, and leaves out large `details` ([limits](reference/limits.md#tool-calls)). `call.clipped` is then true, and `details` can be `undefined`. Call `load()` in an effect to get the whole call: `call` changes when it is there. `outcome` cannot call `load`, so take its words from the start of `output`.

**What stays the app's.** The line's mark, the words of an error, and who allowed or denied the call. The app draws the whole call while Pi still writes it, while it waits for approval, and when it was denied or stopped. Below your component, **Show input and output** always shows what the tool got and gave.

**When the component throws,** the built-in view shows, and a notice says why. It draws again when the call ends, when `load` got the rest, or when you change the module.

[examples/link-check.ts](../examples/link-check.ts) with [examples/link-check.js](../examples/link-check.js) is a whole module.

## Groups of calls

When Pi makes many calls, the app counts them in a group's summary, for example "messaged 2 sessions".

- Calls count by the value of their `by` argument. `{ verb: "messaged", noun: "session", by: "to" }` makes "messaged 2 sessions" for calls to two addresses, for any number of calls.
- A kind without `noun` is only its verb, for example "checked linked sessions".

## Rules

- Each function gets a copy of the arguments, or of the call.
- The label and the subject are each one line, cut to a length ([limits](reference/limits.md#tool-calls)).
- `verb`, `noun`, and `by` have a length limit too. A longer one gives the default display.
- What it gives shows as one line of text, never as HTML.
- When a function throws, or gives something that is not text (or not such a kind), the call shows the default way. The error is in the browser's console.
- `tool` must be a tool that the module's own extensions install. The server lists them with the browser module. Pi Pocket refuses any other name, so another module cannot get a copy of the call through `toolCall`.
- A server older than that list does nothing with `toolCall`, and the calls show the default way.
