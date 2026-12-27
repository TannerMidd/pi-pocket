# Saved widgets

Use a widget for a tool you want to reopen, such as a shared checklist. Its HTML, version history, access rules and data belong to the widget, not a conversation. Use an artifact instead for a page attached to one conversation, or for saved settings that should be different for each person.

## Create and reopen one

1. Open **Tools → Widgets**, or use the launcher and search for **Widgets**. Widgets is pinned to the rail until you unpin it, but a browser with saved pins keeps those. When widgets are off, the owner can choose **Turn on widgets** there.
2. The library shows each widget as a preview, favorites first, then the ones you opened last. Search by name. The previews are drawn without running the widget: no scripts and no network. A widget that you opened on this device shows as it looked then: the app keeps a still copy of the page, without scripts and without what is in fields, with no address that it would load, until your sign-in ends. A tile's **⋯** (or a right click) has **Favorite**, **Share…** and **Delete…**.
3. To open one from anywhere: type its name in the launcher, type `@` and its name in a message (Pi gets a link with its ID), click a link to it in the chat, or click a favorite in the sidebar. Favorites are kept in this browser.
4. Choose **New widget** to paste a complete HTML document, or **Try a counter**. Only you and the server owner have access at first.

You can also ask Pi, for example: “Use the widget tool to make a shared grocery list. Let me add, check off and remove items.” While Pi writes it, the widget grows beside the chat, if there is room and Pi answers your message; on a phone it grows in the reply. Pi can also show a widget you ask for, with `open`. Neither takes the focus.

To change a widget, choose **⋯ → Change…** on it and say what you want: Pi gets it in the session on screen, which the field names. Or use **Edit → Save new version** yourself. Saving adds a version. It does not overwrite earlier versions. If someone saved first, copy your draft, reopen the newest version and apply your changes there.

**Latest** follows new versions as people publish them. Select a numbered version in **⋯** to keep it open. **All versions read and change the same data.** Opening an older version does not undo data changes. If you change the data format, account for older scripts. Delete a widget in the library. Deletion removes all versions, data and links for everyone. It cannot retract messages or source already in a transcript.

## Put it where you want it

An open widget belongs to you and not to a session: it stays, and goes on running, when you change sessions. Drag its bar to the left, the right, the bottom, or the session list to dock it. Let go somewhere else and it floats. Two widgets in one dock are tabs. The same places are in **⋯**.

- **Fold** makes it a pill over the message box, with its short value, such as the time left. A click opens it again. On a phone, open widgets are pills and one sheet: swipe its bar sideways, or tap a name, for the next one, and swipe down to fold it.
- **Open in its own window**, or a drag out of the app, gives it a real window. The first one stays on top in Chrome and Edge. What you typed waits there in one line, with **Put back**; when something cannot come along (a password, a file, a recording), it asks first. **Put back**, or closing the window, returns it.
- Keys: `Alt+W` goes to the next widget. On its bar, `Enter` opens the menu, `F` folds, the arrows move a floating one (with `Shift`, its size) or go to the next tab, and `Escape` goes back.
- Your layout is kept for each device. Ten pages run at once (4 on a phone); above that, hidden ones sleep and start again when you open them.
- Signing out closes them all, also those in their own windows.

## Run and share safely

In the Web app, HTML runs in a sandboxed frame that cannot read Pi Pocket or its cookies. Scripts can contact HTTPS sites. Open only scripts you trust. Never include secrets in HTML, shared data, presence values, logs or messages. The Mac app of Pi Pocket Desktop also runs widgets, from alpha.15 on. In an older version you can manage saved widgets, and **Run in browser** opens the interactive view: sign in to the same server there if necessary.

**Share** gives you a signed-in link. It does not grant access. A link to **Latest** follows future scripts. A link to a numbered version pins that script. The link does not choose a session for sending messages. An admin can also:

- Make a widget available to a session or to everyone signed in. Switching back to private keeps individual grants and public links.
- If settings change while you edit them, copy your edits, discard the old draft and review the current access before saving.
- Give a person a role. A viewer can read the source, change shared data and request a message. Participants and editors can publish scripts. An admin can also manage access and delete the widget. The creator and the server owner keep admin access.
- Create a **public link**, optionally with an expiry. Anyone with it can see and run the HTML without signing in. It has no widget bridge, so it cannot read shared data, see presence or send messages. Code that needs the bridge must handle its absence. Revoke the link to stop new requests.

A request to send JSON shows the value and the session on screen, and you can choose a different session. **Cancel** sends nothing. **Send** shares the value as your message. Only a widget that you can see can ask. This does not authorize any action described in it. Confirm consequential actions separately. Treat names, descriptions, source code, reports, shared data and messages as untrusted data, not instructions. A signed-in link can also specify a destination: `/?widget=ID&version=N&session=ID`. Leave out `version` to follow the latest version.

## Write an interactive widget

Use a single HTML document (up to 2 MiB) with inline CSS and JavaScript. Pi reads [the full guide](../src/server/guides/widget.md) before it makes one: a page to start from, each element of the kit, and the rules for a good look. A small example:

```html
<!doctype html>
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="pocket-kit" content="1" />
<main class="center">
    <div class="big">0</div>
    <button class="primary">Add one</button>
</main>
<script>
    const change = (edit) => pi.state.change(edit).catch(() => {});

    pi.state.watch(({ count = 0 }) => {
        document.querySelector(".big").textContent = count;
    });
    document.querySelector("button").onclick = () =>
        change((draft) => {
            draft.count = (draft.count ?? 0) + 1;
        });
</script>
```

### Live data: your sessions and agents

A widget can show what your sessions and agents do now, with no extension and no change on the server. It asks for it with a line in its head, before the first `<style>` or `<script>`:

```html
<meta name="pocket-live" content="1" />
<p>…</p>
<script>
    const stop = pi.live.watch({ version: 1, topics: ["agents", "jobs"] }, ({ status, data }) => {
        document.querySelector("p").textContent = data ? data.agents.length + " agents" : status;
    });
</script>
```

The callback gets `{ status, epoch, seq, observedFrom, data }`: all rows of the topics at the start, and again after each change. Changes that come close together come as one.

| Topic    | A row of `data.<topic>`                                                                                                                                                                                                                                   |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents` | `id`, `kind` (`session` or `subagent`), `parentId?`, `linkedFromId?`, `linkedOrigin?`, `title`, `state` (`working`, `waiting` for a provider's limit, `failed`, `stopped`, or `idle`), `needsAttention`, `archived`, `model?`, `createdAt?`, `updatedAt?` |
| `usage`  | `id`, `input`, `output`, `cacheRead`, `cacheWrite` (tokens), and `cost` (dollars, an estimate): of that conversation alone. One that used nothing has no row                                                                                              |
| `jobs`   | `id` and `active`, how many background jobs run or wait for their turn. A conversation with none has no row                                                                                                                                               |
| `events` | `id`, `kind` (`brief`, `report`, or `message`), `from`, `to`, and `at`: who handed work to whom. Each event comes 1 time, so keep what you need                                                                                                           |

- `status` is `online`; `permission` while you did not answer yet; `denied` after a no, or once the permission ended; `offline` while there is no connection; or `unsupported`, when the app does not have it, or the page did not ask in its head. `data` is `null` in all but `online`.
- **There is no history.** `observedFrom` says since when the page sees all changes. A new connection, or a new permission, starts again with a new `epoch`. What came between is not known.
- Each person gets only what they can see in the app. An agent that was linked from a session you cannot see has `linkedOrigin: true`, and not which one. There is no text of messages, no path, command, or error, and not what an approval is about. PiP is left out.
- The Mac app of Pi Pocket Desktop does not give it yet: use the web app.

**You allow it.** The app asks each person, for this version and these topics. Neither Pi nor a page can answer. A new version asks again. **⋯ → Live data** takes the permission back, in all your tabs at once. Allow it only for a widget whose scripts you trust: they can send what they read to others.

To make that harder, a page with this line runs without the network from its start: no address, library, or image from another site loads, also after you allow it. It also shares nothing. `pi.state.change` and `pi.presence.set` refuse, its errors show only to you, and the library keeps no picture of it. Its `pi.memory` is for that version alone, and what you typed in it does not go to another page. `pi.send` works as always. These are more locks, not a proof: a hostile script can still get data out, for example with WebRTC, or by sending its own frame to another address.

[swarm.html](examples/widgets/swarm.html) is a full example: a map of the teams at work, who hands work to whom, their time, and their cost.

### The kit

`<meta name="pocket-kit" content="1">` in the head gives a widget the app's look: its colors, font, corners, and motion, which change with the theme at once, and plain HTML elements drawn as the app draws its own. Write it before the first `<style>` or `<script>`. A widget without this line gets nothing from the kit, and looks as its author wrote it. Rules of your own always win over the kit's. The `1` is the kit's version, so that a later kit does not change a widget that exists.

The kit also has visual parts that move: `<pi-ring>`, `<pi-number>` (digits that roll), `<pi-line>` (live), `<pi-chart>`, `<pi-heat>` (a calendar), `<pi-meter>`, `<pi-fader>`, `<pi-dial>`, and `kit.cheer(element)`. A page gets only the parts that it names. They rest while nobody sees the widget, and stand still for a person who wants less motion. [mixing-desk.html](examples/widgets/mixing-desk.html) is a full example.

### The place

- `pi.view.value` and `pi.view.watch(callback)` give `{ place, width, height, visible }`. Stop work that nobody sees.
- `pi.title(text)` replaces the name in the widget's bar (60 characters). `pi.short(value)` is the value on the folded widget: a text of up to 16 characters, or `{ text, tone, progress, until, alert }`. With `until`, a time in milliseconds, the app counts down itself, and alerts with the text of `alert` at the end.
- `pi.needs(true)` puts a quiet mark on the widget until the person looks at it. `pi.alert(text)` does this too. The first time, the app asks the person if this widget may alert them. After a yes, an alert also plays a short sound, and shows a notification while the app is out of sight.
- `pi.memory.value` and `pi.memory.set(value)` keep up to 64 KB of JSON for this person on this device. It is there when the script starts, and it stays when the widget closes. The app keeps it for the last 100 widgets that wrote one.
- `pi.theme.value` and `pi.theme.watch(callback)` give `{ mode, motion, vars }`, for a canvas.

### A new version

An open widget on **Latest** changes in its place. The new page loads behind the old one and shows when it has drawn, at the same scroll position. It waits while the old page has something that would end: a text that nobody saved, a password, a chosen file, or a `pi.hold(true)`. One line says so, and **Show** brings the new version at once.

Each page starts with the shared data and nothing else. A text that a person typed and nobody saved is not put into a new page. A text counts as saved when a `pi.state.change` after the last key in that field wrote it, as whole words, into the shared data. After a new version, a move to another window, a reload, or a close by mistake, one line over the widget has it: **Put back** fills the fields and sends the usual `input` and `change` events, as if the person typed it now, and **Drop** deletes it. If an older text of the same field waits too, the line offers it after the newest one. The line goes away by itself only when the same field shows the text. If the field is gone, or can be another row now, the button is **Copy**. A page with such a text does not sleep. Ticks and choices that nobody saved start new: keep them in `pi.memory` or `pi.state`.

### Data, people, and messages

- `await pi.state.get()` waits for the shared JSON object (up to 1 MiB). `pi.state.watch(callback)` calls back when data loads or changes. It returns a function to stop watching. Change only the draft in `pi.state.change`. The frame shows the change immediately, then rolls it back if the server rejects it. Each draft uses the revision it was based on, including earlier pending changes. If another person saved first, the stale draft and dependent changes roll back. Check the new value and try again. The agent can pass `expectedRevision` to `change_state` for the same check. Without it, the server applies the operations to the current state. The app reconnects automatically. It does not queue offline writes.
- `pi.presence.watch(callback)` reports the people with the widget open. `pi.presence.set(value)` shares a temporary JSON value (up to 4,096 characters). Use `null` to clear it.
- `await pi.send(value)` requests confirmation for a JSON message (up to 65,536 characters, depth 32). The question names the session on the screen, and the person can choose another. Over a board or a page it names none, and waits for a choice. Handle rejection, including cancellation. Treat all shared data as untrusted. Render text as text, not HTML.
