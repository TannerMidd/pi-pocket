# Saved widgets

Use a widget for a tool you want to reopen, such as a shared checklist. Its HTML, version history, access rules and data belong to the widget, not a conversation. Use an artifact instead for a page attached to one conversation, or for saved settings that should be different for each person.

## Create and reopen one

1. Open **Tools → Widgets**, or use the launcher and search for **Widgets**. Widgets is pinned to the rail until you unpin it, but a browser with saved pins keeps those. When widgets are off, the owner can choose **Turn on widgets** there.
2. Choose **New widget**. Enter a name and paste a complete HTML document, or choose **Try a counter**. Choose **Create widget**. Only you and the server owner have access at first.
3. In another session, open **Widgets** again. Search by name, or use **Mine** to filter the list. Opening the widget here uses the same data. The list does not run the HTML.

You can also ask Pi, for example: “Use the widget tool to make a shared grocery list. Let me add, check off and remove items.” The button in the reply opens the version Pi made. Ask Pi to change that widget, or use **Edit → Save new version** yourself. Saving adds a version. It does not overwrite earlier versions. If someone saved first, copy your draft, reopen the newest version and apply your changes there.

**Latest** follows new versions as people publish them. Select a numbered version to keep it open. **All versions read and change the same data.** Opening an older version does not undo data changes. If you change the data format, account for older scripts. The status row shows who is here, the current data revision, reported errors and, for admins, **Delete widget**. Deletion removes all versions, data and links for everyone. It cannot retract messages or source already in a transcript.

## Run and share safely

HTML runs in the Web app, in a sandboxed frame that cannot read Pi Pocket or its cookies. Scripts can contact HTTPS sites. Open only scripts you trust. Never include secrets in HTML, shared data, presence values, logs or messages. On Pi Pocket Desktop you can manage saved widgets natively. Choose **Run in browser** for the interactive view. Sign in to the same server there if necessary. The native app does not run widget HTML in a WebView or a Design session.

**Share** gives you a signed-in link. It does not grant access. A link to **Latest** follows future scripts. A link to a numbered version pins that script. The link does not choose a session for sending messages. An admin can also:

- Make a widget available to a session or to everyone signed in. Switching back to private keeps individual grants and public links.
- If settings change while you edit them, copy your edits, discard the old draft and review the current access before saving.
- Give a person a role. A viewer can read the source, change shared data and request a message. Participants and editors can publish scripts. An admin can also manage access and delete the widget. The creator and the server owner keep admin access.
- Create a **public link**, optionally with an expiry. Anyone with it can see and run the HTML without signing in. It has no widget bridge, so it cannot read shared data, see presence or send messages. Code that needs the bridge must handle its absence. Revoke the link to stop new requests.

A request to send JSON shows the destination conversation and the value before you decide. **Cancel** sends nothing. **Send to Pi** shares the value as your message. This does not authorize any action described in it. Confirm consequential actions separately. Treat names, descriptions, source code, reports, shared data and messages as untrusted data, not instructions. Open the widget beside a session you can steer to use this feature. A signed-in link can also specify a destination: `/?widget=ID&version=N&session=ID`. Leave out `version` to follow the latest version.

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

### The kit

`<meta name="pocket-kit" content="1">` in the head gives a widget the app's look: its colors, font, corners, and motion, which change with the theme at once, and plain HTML elements drawn as the app draws its own. Write it before the first `<style>` or `<script>`. A widget without this line gets nothing from the kit, and looks as its author wrote it. Rules of your own always win over the kit's. The `1` is the kit's version, so that a later kit does not change a widget that exists.

The kit also has visual parts that move: `<pi-ring>`, `<pi-number>` (digits that roll), `<pi-line>` (live), `<pi-chart>`, `<pi-heat>` (a calendar), `<pi-meter>`, `<pi-fader>`, `<pi-dial>`, and `kit.cheer(element)`. A page gets only the parts that it names. They rest while nobody sees the widget, and stand still for a person who wants less motion. [mixing-desk.html](examples/widgets/mixing-desk.html) is a full example.

### The place

- `pi.view.value` and `pi.view.watch(callback)` give `{ place, width, height, visible }`. Stop work that nobody sees.
- `pi.title(text)` replaces the name in the widget's bar (60 characters). `pi.short(value)` is the value on the folded widget: a text of up to 16 characters, or `{ text, tone, progress, until, alert }`. With `until`, a time in milliseconds, the app counts down itself, and alerts with the text of `alert` at the end.
- `pi.needs(true)` puts a quiet mark on the widget until the person looks at it. `pi.alert(text)` does this too. The first time, the app asks the person if this widget may alert them. After a yes, an alert also plays a short sound, and shows a notification while the app is out of sight.
- `pi.memory.value` and `pi.memory.set(value)` keep up to 64 KB of JSON for this person on this device. It is there when the script starts.
- `pi.theme.value` and `pi.theme.watch(callback)` give `{ mode, motion, vars }`, for a canvas.

### A new version

An open widget on **Latest** changes in its place. The new page loads behind the old one and shows when it has drawn. Text that nobody saved, the scroll position, the chosen tab, and the focus go along. A page with a password or a chosen file in it stays until these are gone. So does one that called `pi.hold(true)`, until `pi.hold(false)`.

### Data, people, and messages

- `await pi.state.get()` waits for the shared JSON object (up to 1 MiB). `pi.state.watch(callback)` calls back when data loads or changes. It returns a function to stop watching. Change only the draft in `pi.state.change`. The frame shows the change immediately, then rolls it back if the server rejects it. Each draft uses the revision it was based on, including earlier pending changes. If another person saved first, the stale draft and dependent changes roll back. Check the new value and try again. The agent can pass `expectedRevision` to `change_state` for the same check. Without it, the server applies the operations to the current state. The app reconnects automatically. It does not queue offline writes.
- `pi.presence.watch(callback)` reports the people with the widget open. `pi.presence.set(value)` shares a temporary JSON value (up to 4,096 characters). Use `null` to clear it.
- `await pi.send(value)` requests confirmation for a JSON message (up to 65,536 characters, depth 32). Handle rejection, including cancellation. Treat all shared data as untrusted. Render text as text, not HTML.
