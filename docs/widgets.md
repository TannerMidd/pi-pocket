# Saved widgets

Use a widget for a tool you want to reopen, such as a shared checklist. Its HTML, version history, access rules and data belong to the widget, not a conversation. Use an artifact instead for a page attached to one conversation, or for saved settings that should be different for each person.

## Create and reopen one

1. Open **Tools → Widgets**, or use the launcher and search for **Widgets**. Widgets is pinned to the rail until you unpin it, but a browser with saved pins keeps those. When widgets are off, the owner can choose **Turn on widgets** there.
2. The library shows each widget as a preview, favorites first, then the ones you opened last. Search by name. The previews are drawn without running the widget: no scripts and no network. A tile's **⋯** (or a right click) has **Favorite**, **Share…** and **Delete…**.
3. To open one from anywhere: type its name in the launcher, type `@` and its name in a message (Pi gets a link with its ID), click a link to it in the chat, or click a favorite in the sidebar. Favorites are kept in this browser.
4. Choose **New widget** to paste a complete HTML document, or **Try a counter**. Only you and the server owner have access at first.

You can also ask Pi, for example: “Use the widget tool to make a shared grocery list. Let me add, check off and remove items.” While Pi writes it, the widget grows beside the chat, if there is room and Pi answers your message; on a phone it grows in the reply. Pi can also show a widget you ask for, with `open`. Neither takes the focus.

To change a widget, choose **Change** on it and say what you want: Pi gets it in the session on screen, which the field names. Or use **Edit → Save new version** yourself. Saving adds a version. It does not overwrite earlier versions. If someone saved first, copy your draft, reopen the newest version and apply your changes there.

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

Use a single HTML document (up to 2 MiB) with inline CSS and JavaScript. Set the viewport for phones. For example:

```html
<!doctype html>
<meta name="viewport" content="width=device-width,initial-scale=1" />
<button disabled>Add one</button>
<p role="status"></p>
<script>
    const button = document.querySelector("button");
    const status = document.querySelector("p");

    if (window.pi) {
        pi.state.watch(({ count = 0 }, { pending }) => {
            button.textContent = "Add one · " + count;
            button.disabled = pending > 0;
        });
        button.onclick = async () => {
            status.textContent = "";
            try {
                await pi.state.change((draft) => {
                    draft.count = (draft.count ?? 0) + 1;
                });
            } catch (error) {
                status.textContent = error.message;
            }
        };
    } else {
        status.textContent = "Open in Pi Pocket to change the counter.";
    }
</script>
```

- `await pi.state.get()` waits for the shared JSON object (up to 1 MiB). `pi.state.watch(callback)` calls back when data loads or changes. It returns a function to stop watching. Change only the draft in `pi.state.change`. The frame shows the change immediately, then rolls it back if the server rejects it. Each draft uses the revision it was based on, including earlier pending changes. If another person saved first, the stale draft and dependent changes roll back. Check the new value and try again. The agent can pass `expectedRevision` to `change_state` for the same check. Without it, the server applies the operations to the current state. The app reconnects automatically. It does not queue offline writes.
- `pi.presence.watch(callback)` reports the people with the widget open. `pi.presence.set(value)` shares a temporary JSON value (up to 4,096 characters). Use `null` to clear it.
- `await pi.send(value)` requests confirmation for a JSON message (up to 65,536 characters, depth 32). Handle rejection, including cancellation. Treat all shared data as untrusted. Render text as text, not HTML.
