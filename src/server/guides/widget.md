# Making a widget

A widget is a small tool that stays open in the app, beside the conversation. It must look as if the app drew it, and work in a 340 px column, in a wide low row, and in a tiny window. The kit does most of it: write plain HTML and almost no CSS.

## Start from this

<!-- prettier-ignore -->
```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="pocket-kit" content="1">
<title>Groceries</title>
<main>
    <form id="add"><input name="text" placeholder="Add an item" aria-label="Item" autocomplete="off"><button class="primary">Add</button></form>
    <ul class="list" id="items" data-empty="Nothing to buy"></ul>
</main>
<script>
const items = document.getElementById("items");
const change = (edit) => pi.state.change(edit).catch(() => {}); // the app says why, and puts the old value back

function row(key, { text, done }) {
    const li = document.createElement("li");

    li.innerHTML = '<label><input type="checkbox"><span></span></label><button class="quiet" data-icon="close" aria-label="Remove"></button>';
    li.querySelector("span").textContent = text;
    li.querySelector("input").checked = done;
    li.querySelector("input").onchange = (event) => { const done = event.target.checked; change((draft) => { if (draft[key]) draft[key].done = done; }); };
    li.querySelector("button").onclick = () => change((draft) => { delete draft[key]; });
    return li;
}

document.getElementById("add").onsubmit = (event) => {
    event.preventDefault();
    const text = event.target.text.value.trim();

    if (text) {
        event.target.reset();
        change((draft) => { draft["item:" + Date.now()] = { text, done: false }; });
    }
};

pi.state.watch((state) => {
    const all = Object.entries(state).filter(([key]) => key.startsWith("item:"));
    const left = all.filter(([, item]) => !item.done).length;

    items.replaceChildren(...all.map(([key, item]) => row(key, item)));
    pi.short(left ? left + " left" : null);
});
</script>
```

The kit shows the page only when the theme, the font, and the first state are there: write no loading state. `data-empty` is the empty state.

## Rules

- The app shows the name over the widget. Write no title, no description, no help text, and no footer.
- One thing is the point: a `.big` number, a list, or a chart. Give it the room. 1 primary button at most. Everything else is quiet, or is not there.
- One line for each row. No box around a thing at rest, no line between rows, no gradient, no shadow, no emoji.
- A label says it in 1 to 3 words. Put the unit in the value (`$1,732`, `25M`), not in the label. For a number field, put it in the label: `Price, $`. Sentence case.
- Do not ask what the app knows, such as the name of the person (`pi.presence.me.name`).
- Do not write colours, fonts, or font sizes. If you must, use the variables. Text is never smaller than 12 px.
- A small tool should need no scroll at 340 × 420. Put what people set once behind a tab or in `<details>`.

## Elements

- `<button>`, with `class="primary"`, `quiet`, `danger`, or `round` (a large round one). `data-icon="…"` puts an icon before the words, or alone, with an `aria-label`: plus minus close check play pause reset skip trash edit search send copy back next more. A script can change `button.dataset.icon`. `aria-pressed="true"` for a choice that is on.
- `<form>` or `<div class="row">`: 1 line. The text field of a form grows, and so does `class="grow"`. A form with `.field` labels in it is a column.
- `<label class="field">Cached <output>70%</output><input type="range"></label>`: the label, its value at the right, and the control under them. A number field, a `<select class="short">`, or a switch stands on the line itself: `<label class="field">Sound <input type="checkbox" role="switch"></label>`.
- `<ul class="list">`: rows with a checkbox label (a radio when only 1 can be on), or `<span class="grow">` and a value. A quiet button at the end of a row shows on hover. Draw the whole list again after a change: the keyboard focus stays.
- `<progress value="3" max="8">`, without `value` while something runs.
- `<pi-tabs><button value="day">Day</button>…</pi-tabs>`: `tabs.value`, and a `change` event when the person chooses (not when a script sets `value`). An element with `data-tab="day"` shows with that tab.
- `<pi-chart type="line" label="Spending">`, or `type="bars"`: `chart.data = [{ name: "Mon", value: 12 }, …]` (or numbers), `chart.format = (value) => "$" + value`. `min` and `max` fix the scale. It shows the value under the pointer: write no axis. It is 96 px high, or as high as its place permits.
- `.big`, `.muted`, `<small>`, `.tag`, `.card` (only for a thing apart), `.ok` `.warn` `.err` (a state, never decoration), `.empty`, `<table>`.
- Variables: `--bg --card --raised --field --line --edge --text --body --muted --accent --accent-fill --accent-ink --accent-soft --ok --warn --err --blue --green --violet --yellow --radius --radius-card --sans --mono --ease --fast`. They change with the theme, also inside SVG: `stroke="var(--accent)"`.

## Places

It fills the width, from 220 to 1200 px, and any height. The kit gives:

- `<main class="center">` for one thing in the middle.
- `<main class="split">`: parts one over the other, and side by side in a wide place. Use it when there are 2 parts.
- `class="grid"`: columns that fit. `class="end"`: at the bottom.
- `class="extra"`: gone in a tiny window (under 190 px high or 230 px wide). Mark all but the point of the widget with it.
- For more, `@media (min-width: 560px)` is the wide place. Never set a height in px on the page.

## With the app

- `pi.state`: the data, shared by everyone who has the widget. Give each thing its own key (`"item:" + id`), so that 2 people can change things at once. Take the value now from the draft, never from an old one. `pi.state.watch(draw)` runs at the start and after each change: draw all from it.
- For a tool of 1 person, use `pi.state` when the data is worth keeping (it follows them to each device), and `pi.memory` for how they left it.
- `pi.memory.value`, and `pi.memory.set(value)`: JSON for this person on this device (the unit, a filter, a private timer). It is there when the script starts, and null at first. Keep an end time, not a count of seconds: the page can sleep or start again.
- `pi.short(value)`: what the folded widget shows, up to 16 characters: `"3 left"`, or `{ text, tone: "ok" | "warn" | "accent", progress: 0.4 }`. For a countdown `{ until: endTime, alert: "Time for a break" }`: the app counts, and alerts 1 time at the end, also when the page sleeps or sets the next value at that moment. `null` removes it. Set it for each widget that has 1 value to know.
- `pi.alert("Build failed")`: a mark, and a sound or a notification if the person permits it: the app asks. Do not play a sound yourself. `pi.needs(true)`: only a quiet mark.
- `pi.hold(true)` while something runs that a new page would stop, such as a recording or a sound: a new version then waits, the page does not sleep, and the app asks before it moves the widget to its own window. `pi.hold(false)` after it.
- `pi.presence.watch((people) => …)`: `[{ person, name, me, value }]`, who has it open. The person here is the one with `me: true`, also as `pi.presence.me` (undefined until the first call). `person` is the stable id: use it for a vote (`"vote:" + person`), and `name` to show.
- `pi.view.watch(({ place, width, height, visible }) => …)`: stop work that nobody sees. `pi.title("Sprint 12")` replaces the name in the bar.
- `await pi.send(value)`: a message to Pi, which the person confirms. It rejects when they cancel, and at once while the widget is folded: call it from a click.
- A public link has the kit and no `pi`. Write `window.pi?.` only if the widget must work there.

A script that runs a lot (a canvas, a game) can have its own look: leave the kit out, or keep it and write your own rules, which always win. `pi.theme.watch(({ mode, vars }) => …)` gives the colours to a canvas.

## Before you say it is done

Read it once as a designer: what can go? Then check it at 340 × 420, 900 × 220, and 220 × 140, in light and dark, with no data and with 20 rows. `errors` of the widget tool gives what went wrong for people.
