# The widget kit: decisions, and live app data

Status: the kit is a prototype. The part about live app data is a proposal: nothing of it is built.

## How the look gets into a widget

1. The server puts the kit inline into a page that asks for it (`src/server/http/thing-kit.ts`, `web/widget-kit/`). The frame loads nothing from the app, and the content policy and the sandbox do not change.
2. The app resolves the theme to plain values (`web/widget-theme.js`) and gives them to the page: in the frame's `name` for the first paint, and as a `theme` message after that. The page's first script empties the name. The values are colors, corners, fonts, and motion: no name of a theme, and nothing of the person.
3. The font goes along as bytes, only to a page with the kit.

A native app gives the same: `{ channel: "pocket-html-widget", theme, view, kept }` as JSON in the frame's `name`, then `{ kind: "theme" | "view", value }` on the port. `theme` is `{ mode: "dark" | "light", motion: "full" | "fluid" | "reduced", vars }`, and `vars` has the names in `web/widget-theme.js` without the two dashes.

## The visual parts

- Each part is a file pair in `web/widget-kit/parts/`. The server adds a part when its name stands in the page, so an old or simple widget does not get larger. All parts together stay under 40 kB (`test/widget-kit.test.ts`).
- All movement goes through `kit.frame`: 1 loop for the page, which ends when nothing moves and rests while the widget is hidden.
- The accent is for the 1 thing that matters. For this reason sliders and checked rows are grey in the kit.

## Proposal: live app data

A widget could show the running agents. This is the one part that adds a right, so it needs a decision.

- **What:** `pi.app.watch("agents", callback)` gives `[{ title, state, since }]`, at most once a second. Nothing else: no text of a session, no id, no folder, no model, no cost. There is no way to act.
- **How:** the app asks the person, for each widget and each kind of data: "Let this widget see your running agents?" The answer is kept for this person and this version of the widget. A new version by another person asks again. The bridge reads only what this person's session list already shows. A public link has no bridge, so it never has this.
- **Risk:** a widget can contact any HTTPS site. After a yes, its author can send the titles of the person's sessions out, and titles tell a lot. The question must say this. The author can be another person on the server.
- **Safer choice:** no titles, only counts (`{ running: 3, waiting: 1 }`). This is enough for a useful widget, and tells almost nothing. **Recommended first step.** Titles can come later, and only for widgets that the person made.
