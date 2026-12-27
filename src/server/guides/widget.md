# Making a widget

A widget is a small tool that stays open in the app, beside the conversation. It must belong to the app, and be the thing on the screen that a person likes to look at. The kit gives the look and strong visual parts. You decide what the widget shows. It works in a 340 px column, in a wide low row, and in a tiny window.

## Decide before you write

1. **The one thing.** What does a person want to see from 2 m away? The time that is left, the winner, how much of the list is done, the money of the month. It takes most of the room, as a picture and not as text: a ring, a line, a level, a calendar, or a very large number. Choose the part that fits the thing. A widget that is only a line of text, a number, and a form is not finished.
2. **The moment.** What is worth a small joy? The last item is checked, the time is over, the poll has a new leader. 1 moment, `kit.cheer(element)`, and only when a person or the time caused it, never when the page opens.
3. **The rest.** What does a person need 1 time a day or less? Adding, prices, and settings go behind a button, not on the page. A list that people fill all day can keep its field.
4. **Colour.** `--accent` is for the one thing only. Everything else is grey. Use `--blue --green --violet --yellow` only to tell groups apart.

## Start from this

<!-- prettier-ignore -->
```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="pocket-kit" content="1">
<title>Water</title>
<main class="center">
    <pi-ring id="ring"><pi-number id="count" class="big">0</pi-number><small class="muted" id="goal"></small></pi-ring>
    <div class="row">
        <button class="quiet" id="less" data-icon="minus" aria-label="One less"></button>
        <button class="primary round" id="more" data-icon="plus" aria-label="A glass"></button>
        <button class="quiet" popovertarget="setup" data-icon="edit" aria-label="Goal"></button>
    </div>
    <form id="setup" popover><label class="field">Glasses a day <input type="number" name="goal" min="1" autofocus></label></form>
</main>
<script>
const $ = (id) => document.getElementById(id);
const change = (edit) => pi.state.change(edit).catch(() => {}); // the app says why, and puts the old value back
const today = () => "day:" + new Date().toLocaleDateString("en-CA");

const add = (glasses) => change((draft) => {
    const day = today();

    draft[day] = Math.max(0, (draft[day] ?? 0) + glasses);
    if (glasses > 0 && draft[day] === (draft.goal ?? 8)) kit.cheer($("ring"));
});

$("more").onclick = () => add(1);
$("less").onclick = () => add(-1);
$("setup").onsubmit = (event) => { event.preventDefault(); $("setup").hidePopover(); };
$("setup").onchange = ({ target }) => change((draft) => { draft.goal = Math.max(1, Number(target.value)); });

pi.state.watch((state) => {
    const goal = state.goal ?? 8;
    const count = state[today()] ?? 0;

    $("count").value = count;
    $("ring").value = count / goal;
    $("goal").textContent = "of " + goal;
    $("setup").goal.value = goal;
    pi.short(count + " of " + goal);
});
</script>
```

A list, drawn again after each change (the keyboard focus stays):

<!-- prettier-ignore -->
```js
function row(key, { text, done }) {
    const li = document.createElement("li");

    li.innerHTML = '<label><input type="checkbox"><span></span></label><button class="quiet" data-icon="close" aria-label="Remove"></button>';
    li.querySelector("span").textContent = text;
    li.querySelector("input").checked = done;
    li.querySelector("input").onchange = ({ target }) => { const done = target.checked; change((draft) => { if (draft[key]) draft[key].done = done; }); };
    li.querySelector("button").onclick = () => change((draft) => { delete draft[key]; });
    return li;
}
// <ul class="list" id="items" data-empty="Nothing to buy"></ul>
$("items").replaceChildren(...Object.entries(state).filter(([key]) => key.startsWith("item:")).map(([key, item]) => row(key, item)));
```

The kit shows the page only when the theme, the font, and the first state are there: write no loading state. `data-empty` is the empty state.

## Rules

- The app shows the name over the widget. Write no title, no description, no help text, and no footer.
- 1 primary button at most. Every other button is quiet.
- One line for each row. No box around a thing at rest, no line between rows, no gradient, no shadow, no emoji.
- A label says it in 1 to 3 words, in sentence case. Put the unit in the value (`$1,732`, `25M`), or in the label of a number field: `Price, $`.
- Do not ask what the app knows, such as the name of the person (`pi.presence.me.name`).
- Write no colours, fonts, or font sizes. If you must, use the variables. Text is never smaller than 11 px.
- No scroll at 340 × 420, except for a list that is long.

## Visual parts

A page gets only the parts that it names. All follow the theme, move smoothly from the old value to the new one, rest when nobody sees them, and stand still for a person who wants no motion. Do not animate them yourself. A colour other than the accent: `style="--tone: var(--blue)"`.

- `<pi-ring value="0.4">…</pi-ring>`: how much of a thing, 0 to 1, with a number inside. `ring.value = 0.5`. For a countdown `ring.run(endTime, length)` empties it smoothly by itself (times in ms), and `ring.value = left / length` stops it. `ticks="60"`: marks, as on a clock. It takes the width, up to 330 px. Over a list, give it `style="width: 140px"`.
- `<pi-number class="big">0</pi-number>`: its digits roll. `number.value = 1733` with `number.format = (value) => "$" + value`, or a text: `number.value = "18:42"`.
- `<pi-line seconds="30" min="0" max="100">`: a live line. `line.push(value)` adds the value of now.
- `<pi-chart type="line">` or `type="bars"`: a history. `chart.data = [{ name: "Mon", value: 12 }, …]` or numbers, and `chart.format`. It takes the height that is left, 72 to 240 px. It draws itself in and shows the value under the pointer: write no axis. `style="--tone: …"`.
- `<pi-heat>`: a calendar of the last weeks, as many as fit. `heat.data = { "2026-12-23": 4, … }` (local days), and `heat.format = (value, day) => "$" + value`. A click on a day fires `pick`, with the day in `event.detail`. The best picture for what a person does each day.
- `<pi-meter>`: a level, 0 to 1. `meter.value = 0.6`, up to 60 times each second: it rises at once, falls slowly, and holds the peak. `across`: it lies.
- `<pi-fader label="Bass" value="0.7" rest="0.75">` and `<pi-dial label="Pan" min="-1" max="1" rest="0">`: to drag, for a value that a person plays with. `.value`, `input` while it moves, `change` at the end, `min`, `max`, `step`, `format`. `rest` is where it catches. `across`: a fader that lies. Save on `change`, not on `input`. A fader that gets a new value from the state moves there by itself.
- `<li style="--part: 0.6">` in a list: the row is a bar, 0 to 1. For the leader, `--tone: var(--accent-soft)`. Change `li.style` of the same `<li>`, and it grows: a new `<li>` does not.
- `kit.cheer(element)`: the moment. A short burst.
- `kit.frame((now, passed) => { … })`: your own drawing, before each picture. It rests while nobody sees the widget. Return `false` to end it.

Compose them. A poll is a list of rows that are bars. A list is a ring that fills, and the items. Show 1 large part, not 4 small ones.

## Elements

- `<button>`, with `class="primary"`, `quiet`, `danger`, or `round` (a large round one). `data-icon="…"` puts an icon before the words, or alone, with an `aria-label`: plus minus close check play pause reset skip trash edit search send copy back next more. A script can change `button.dataset.icon`. `aria-pressed="true"` for a choice that is on.
- `<form>` or `<div class="row">`: 1 line, which does not wrap (for many tags add `style="flex-wrap: wrap"`). The text field of a form grows, a number field stays small, and so does `class="grow"`. A form with `.field` labels in it is a column.
- `<label class="field">Cached <output>70%</output><input type="range"></label>`: the label, its value at the right, and the control under them. A number field, a `<select class="short">`, or a switch stands on the line itself: `<label class="field">Sound <input type="checkbox" role="switch"></label>`.
- `<ul class="list">`: rows with a checkbox label (a radio when only 1 can be on), or `<span class="grow">` and a value. A quiet button at the end of a row shows on hover. A long name wraps. What is checked steps back by itself.
- `<progress value="3" max="8">`, without `value` while something runs.
- `<pi-tabs><button value="day">Day</button>…</pi-tabs>`: `tabs.value`, and a `change` event when the person chooses (not when a script sets `value`). An element with `data-tab="day"` shows with that tab.
- `popover`: what a quiet button calls up, over the page: `<button popovertarget="add" data-icon="plus" class="quiet corner" aria-label="Add">` and `<form id="add" popover>`, closed with `form.hidePopover()`. A form in it with a field to add something needs a `class="primary"` button; Enter then works. `class="corner"` puts the button in the corner at the top right: write it after `<main>`, and keep that corner free of other things.
- `.big` (a number, or 1 or 2 short words), `.muted`, `<small>`, `.tag`, `.card` (only for a thing apart), `.ok` `.warn` `.err` (a state, never decoration), `.empty`, `<table>`.
- Variables: `--bg --card --raised --field --line --edge --text --body --muted --accent --accent-fill --accent-ink --accent-soft --ok --warn --err --blue --green --violet --yellow --radius --radius-card --sans --mono --ease --fast`. They change with the theme, also inside SVG: `stroke="var(--accent)"`.

## Places

It fills the width, from 220 to 1200 px, and any height. The kit gives:

- `<main class="center">` for one thing in the middle.
- `<main class="split">`: parts one over the other, and side by side in a wide place. Give it 2 `<section>`s: the point, and the rest.
- `class="grid"`: columns that fit. `class="end"`: at the bottom.
- `class="extra"`: gone in a tiny window (under 190 px high or 230 px wide). Mark all but the point of the widget with it.
- For more, `@media (min-width: 560px)` is the wide place. Never set a height in px on the page.

## With the app

- `pi.state`: the data, shared by everyone who has the widget. Give each thing its own key (`"item:" + id`), so that 2 people can change things at once. Take the value now from the draft, never from an old one. The edit runs 1 time. `pi.state.watch(draw)` runs at the start and after each change: draw all from it.
- For a tool of 1 person, use `pi.state` when the data is worth keeping (it follows them to each device), and `pi.memory` for how they left it.
- `pi.memory.value`, and `pi.memory.set(value)`: JSON for this person on this device (the unit, a filter, a private timer). It is there when the script starts, and null at first. Keep an end time, not a count of seconds: the page can sleep or start again.
- `pi.short(value)`: what the folded widget shows, up to 16 characters: `"3 left"`, or `{ text, tone: "ok" | "warn" | "accent", progress: 0.4 }`. For a countdown `{ until: endTime, alert: "Time for a break" }`: the app counts, and alerts 1 time at the end, also when the page sleeps or sets the next value at that moment. `null` removes it. Set it for each widget that has 1 value to know.
- `pi.alert("Build failed")`: a mark, and a sound or a notification if the person permits it: the app asks. Play no other sound, except in a widget that is about sound. `pi.needs(true)`: only a quiet mark.
- `pi.hold(true)` while something runs that a new page would stop, such as a recording or a sound: a new version then waits, the page does not sleep, and the app asks before it moves the widget to its own window. `pi.hold(false)` after it.
- `pi.presence.watch((people) => …)`: `[{ person, name, me, value }]`, who has it open, each 1 time. The person here is the one with `me: true`, also as `pi.presence.me` (undefined until the first call). `person` is the stable id: use it for a vote (`"vote:" + person`). Show each `name` as a `.tag`.
- `pi.view.watch(({ place, width, height, visible }) => …)`: stop work that nobody sees. `pi.title("Sprint 12")` replaces the name in the bar.
- `await pi.send(value)`: a message to Pi, which the person confirms. It rejects when they cancel, and at once while the widget is folded: call it from a click.
- `pi.live.watch({ version: 1, topics }, ({ status, observedFrom, data }) => …)`: the sessions and agents of the person, live and read only. The page needs `<meta name="pocket-live" content="1">` in its head, before the first `<style>` or `<script>`, and the person allows each version: you cannot. Topics, each a list in `data`: `agents` (`id kind parentId linkedFromId title state needsAttention archived model createdAt updatedAt`, with `state` = working, waiting, failed, stopped, idle), `usage` (`id input output cacheRead cacheWrite cost`), `jobs` (`id active`), `events` (`id kind from to at`, each event 1 time). `data` is null unless `status` is `online`: show what `permission`, `denied`, `offline`, and `unsupported` mean, and never invent data. There is no history before `observedFrom`. Such a page has no network (write all code inline) and shares nothing: `pi.state.change` and `pi.presence.set` refuse, and `errors` of the tool stays empty. Use `pi.memory` for the view; each version has its own.
- A public link has the kit and no `pi`. Write `window.pi?.` only if the widget must work there.

A game or an instrument can have its own look: write your own rules, which always win over the kit's, or leave the kit out. `pi.theme.watch(({ mode, vars }) => …)` gives the colours to a canvas.

## Before you say it is done

Look at it as a designer. From 2 m away: is there 1 thing, and is it beautiful? Which text, button, or field can go? Then check it at 340 × 420, 900 × 220, and 220 × 140, in light and dark, with no data and with 20 rows. `errors` of the widget tool gives what went wrong for people.
