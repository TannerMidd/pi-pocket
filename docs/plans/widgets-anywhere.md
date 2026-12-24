# Widgets anywhere: the rules for the web app and the desktop app

Status: draft 2, for the version after 0.37.0. Both apps follow this page. A widget is a small tool that belongs to a person, not to a session.

All sizes are logical pixels (CSS pixels in the web app, points in the native app).

## 1. The model

- A person has 1 **layout** on each device. It lists the open widgets and the place of each one.
- A widget is open at most 1 time on a device. To open it again brings it to the front.
- The layout does not depend on the session. A session change, Home, a board, or a page never changes it.
- 1 **layer** owns each widget from open to close. The app never moves or makes again the web view of a widget when its place in the app changes. It changes only the rectangle.
- With no open widget, the layer draws nothing and keeps no connection. The app looks the same as before.

## 2. The places

| Place     | What it is                                     | Default size  | Limits                                     |
| --------- | ---------------------------------------------- | ------------- | ------------------------------------------ |
| `right`   | A column at the right, beside the chat         | 340 wide      | 260 to 50% of the app                      |
| `left`    | A column between the sidebar and the chat      | 340 wide      | 260 to 50% of the app                      |
| `bottom`  | A row below the chat, from sidebar to app edge | 240 high      | 140 to 50% of the app                      |
| `sidebar` | Below the session list, as wide as the sidebar | 220 high      | 120 to 50% of the sidebar                  |
| `float`   | A small window in the app, over the chat       | 340 x 420     | 220 x 140, to the app less 12 on each side |
| `window`  | A real window of the computer                  | the last size | 220 x 140; the system limits the maximum   |
| `sheet`   | Phone only: over the session, from the bottom  | 60% high      | 1 sheet at a time                          |

- **Folded** is not a place. It is a switch on any place. A folded widget is a pill, and it goes back to its place when it opens.
- A new widget opens in `right`, or where it was last on this device. On a phone it opens as a sheet.
- The chat always keeps 420 of width and 320 of height. When a dock does not fit, its widgets show as pills. The stored layout does not change, so they come back when there is room. The same applies to `sidebar` while the sidebar is folded.
- A Files, Browser, or extension panel stays between the chat and the `right` dock.
- Sheets, the launcher, the sign-in screen, and Assistant mode are above widgets. A widget never covers a question for approval.

### Tabs

2 or more widgets in 1 dock are tabs. There is no split. The tab row is 30 high and shows only with 2 or more. A tab shows the name, and the short value if there is one. Drag a tab out to move that widget. The hidden tabs continue to run.

### Drag and snap

1. A press on the bar and a move of 4 starts the drag. The widget becomes a float under the pointer.
2. The possible places light up softly. A place becomes stronger when the pointer is in it: within 72 of the left, right, or bottom edge of the area right of the sidebar, or on the sidebar.
3. Let go in a place: the widget docks and the app makes room. Let go in a different position: it floats there.
4. A float snaps to 12 from an edge when it is within 16 of that line. Hold Alt (Option) for no snap.
5. Escape during the drag puts it back.
6. A drag out of the app window: let go outside, and the widget detaches there. A browser that does not allow this keeps it as a float at the edge.

Motion: 220 ms with the ease-out of the theme. With reduced motion there is no movement: the new place shows at once.

### The bar

The bar is 28 high. At rest it shows only the name, in muted text. On hover, on focus, or on touch it shows 3 controls: fold, detach, and a menu. The menu has the places, the versions, share, reload, and close. There is no other frame, and no status row. An offline widget shows 1 small dot.

### The pill

- Height 32, width up to 220. It shows a 6 dot in the colour of the tone, the name, and 1 short value.
- Pills stand in 1 row at the bottom right of the chat, 12 above the message box. A new pill comes at the left end. More than 4 pills become 1 pill with a number.
- A click opens the widget in its place. Drag a pill to dock it or to float it.

### Detach

- 1 click opens a real window with the last window size. The window has no app frame: only the widget.
- When the window closes, the widget goes back to its last place in the app. If the main window is closed, that place is stored.
- **Browser:** Document Picture-in-Picture, which stays on top. The browser permits 1 such window. A second widget, or a browser that cannot do it, uses a normal small window.
- **Native app:** always a native window. "Stay on top" is in its menu, is on by default, and is stored. Any number can be open.
- A web page cannot take a live page to a different window: the widget starts again there. It gets its device memory back (section 6), so a timer continues. The native app must move the web view if the system permits it, and uses the same rule if it does not.

### Phone (width below 700, or touch with height below 500)

- Only pills and 1 sheet. The pill row is above the message box, over any session and Home, and scrolls sideways.
- A tap opens the sheet. A swipe down on its bar, Back, or a tap outside folds it. The widget continues to run.
- Close is in the menu.
- The phone does not change the places of a different device.

## 3. Keys

| Key                          | Result                                                                 |
| ---------------------------- | ---------------------------------------------------------------------- |
| Alt+W (Option+W)             | Go to the next widget (its bar). From inside a widget too.             |
| Enter or Space on a bar      | Open the menu. The menu holds each place, so all moves work with keys. |
| Arrows on the bar of a float | Move 16. With Shift: change the size by 16.                            |
| Arrows on the bar in a dock  | Go to the other tabs.                                                  |
| F on a bar                   | Fold or open.                                                          |
| Escape on a bar              | Go back to where the focus was.                                        |
| Arrows on the edge of a dock | Change its size by 16.                                                 |

A widget never takes the focus by itself. A screen reader hears each move, for example "Focus timer, docked at the right".

## 4. Where `pi.send` goes

**The rule: a widget sends to the session on the screen, and the confirmation names it.**

1. When the widget calls `pi.send`, the app takes the session on the screen at that moment. It does not change after that, also when the person goes to a different session.
2. The confirmation shows over the widget with the name of the session and the value. The person can choose a different session there.
3. With no session on the screen (Home, or a detached window with the main app closed), no session is selected. The person must choose one before "Send" works.
4. The widget does not know the session, and cannot choose it.
5. The list has only sessions where the person can steer. The server checks this again.

The confirmation always shows. There is no "always allow".

## 5. Contract 1: open a widget (for the library)

`web/widget-target.js` is the only module that opens, moves, or closes a widget. `web/widget-layer.js` draws them.

```js
openWidget(id, version, { place, focus, from }); // version null: always the latest. focus: true if left out
placeWidget(id, place); // "right" | "left" | "bottom" | "sidebar" | "float" | "window"
foldWidget(id, folded);
closeWidget(id);
widgets().widgets; // [{ id, version, place, folded, … }], for a mark in the library
openDraft(key, { name, render }); // a widget that Pi makes now and that has no ID yet
closeDraft(key);
```

- `openWidget` without `place` uses the last place on this device, then `right`. It opens a folded widget. It keeps the present signature `openWidget(id, version)`, so old calls work.
- `place: "window"` works only in a click or a key press, because browsers block other windows.
- It shows its own error for a bad ID or no access. The caller does nothing more.
- The address `/?widget=ID&version=N` calls the same function. `&place=float` is new and optional. `&session=N` opens that session first.
- **Draft.** The layer gives a draft a box in the usual place. `render(holder)` fills it, and gives back a function to clean up. A draft is not stored. The next `openWidget(id, null, { focus: false, from: key })` takes the same box, with no jump.
- **Without a click**, the app can open a widget only in a dock, only for the person whose request runs, and never with focus. With no room, or on a phone, it opens as a pill. A floating or a detached window always needs a click.

The native app has the same 5 operations with the same names and values.

## 6. Contract 2: the layer and the widget (for the look and kit)

The layer calls `attachWidget(frame, options)` and gives the bridge this object at the start and at each change, at most 1 time for each frame of the screen:

```js
bridge.show({
    place: "right", // a place of section 2, "sheet" included
    width: 340, // the inner size of the widget, without the bar
    height: 720,
    visible: true, // false: folded, a hidden tab, or a hidden app window
});
```

The bridge calls these options of the layer when the widget asks. All values are data from an unsafe page: text only, clipped, never HTML.

```js
title(text); // up to 60 characters. Shows in the bar in place of the name. "" gives the name back
short(value); // for the pill and the tab. null removes it
memory(value); // the device memory: JSON, up to 64 KB
```

`short` is a text of up to 16 characters, or this object:

```js
{ text: "3 running", tone: "ok", progress: 0.4, until: 1760000000000 }
```

- `tone` is `ok`, `warn`, `accent`, or nothing. `progress` is 0 to 1.
- `until` is a time in milliseconds. **The app counts down itself** and shows `12:41`. Thus the value is right also when the widget sleeps.

**Device memory.** The layer gives `options.kept` (the last `memory` value on this device, or null) when a page starts. It keeps the value for the person and the device, and removes it when the widget closes or the person signs out. It is the reason that a timer continues after a reload or a detach. It is not `pi.state`, which all people share.

Owner C chooses the public names. Proposal: `pi.view.watch(fn)`, `pi.title(text)`, `pi.short(value)`, `pi.memory.value`, `pi.memory.set(value)`.

Owner C also adds these, and the layer uses them:

- `mountWidget(holder, options)` in `web/widget-frame.js` gives `{ open(version), update(live), show(view), dispose() }`. It makes the frame, and shows a new version only when it is ready.
- `needs(on)`: a quiet "needs you" mark on the pill, the tab, and the bar. It goes away when the person sees the widget.
- `alert(text)` and `short({ until, alert })`: the app tells the person at that time, also when the page sleeps.

Keys: the bridge sends Alt+W and Escape (if the page did not use it) to the layer with `key(name)`. No other key leaves the widget.

The bridge must not use the session. `current()`, `session`, and `review` change: the layer gives `review(message)`, and `message.confirm(conversationId)` sends to the session of section 4.

## 7. Contract 3: the stored layout (for both apps)

```json
{
    "v": 1,
    "widgets": [
        {
            "id": "thg_…",
            "version": null,
            "place": "float",
            "back": "right",
            "folded": false,
            "float": { "x": "right", "dx": 24, "y": "bottom", "dy": 96, "w": 340, "h": 420 },
            "window": { "x": 1500, "y": 80, "w": 340, "h": 420, "top": true }
        }
    ],
    "docks": {
        "right": { "size": 340, "active": "thg_…" },
        "bottom": { "size": 240, "active": null }
    }
}
```

- `widgets` is in order: tabs from left to right, and floats from back to front.
- `back` is the last place in the app. A detached widget goes back there.
- `float` is the distance to the nearest 2 edges of the app, so a float keeps its corner when the window size changes.
- `window` is in screen coordinates. An app that cannot use them ignores them. A window that would be off the screen moves to the nearest visible position.
- An app keeps a field that it does not know, and writes it back.
- At most 32 widgets and 32 KB.

**Where:** the device keeps a copy, so that the layout shows at once. The server keeps 1 for each person and device:

- `GET /api/widget-layouts` gives `{ "devices": [{ "device", "name", "app", "form", "updatedAt", "layout" }] }`, only of the person who asks. `app` is `web` or `desktop`. `form` is `wide` or `phone`.
- `PUT /api/widget-layouts/<device>` with `{ "name", "app", "form", "layout" }` saves it, 1 s after the last change.
- `DELETE /api/widget-layouts/<device>` forgets a device. The server keeps the 20 newest.

2 tabs of 1 browser are 1 device. The newest change wins, and a tab reads the layout again when it gets the focus.

`device` is a random UUID that the app makes 1 time and keeps after sign-out. A browser and the native app on 1 computer are 2 devices. A new device starts with a copy of the newest layout of the same `form`. After that, each device keeps its own. A widget that the person may not see is left out of each answer.

Device memory (section 6) and the short value do not go to the server.

## 8. Safety

- The sandbox, the content policy, the frame ticket for 1 use, and the check of the first message do not change. The layer adds no permission.
- The layer opens a widget only after the server gives the details to this person. After "forbidden" or "deleted", the widget goes from the layout and from each window at once.
- **Sign-out** closes the layer and each detached window of that person, and removes the device copy and the device memory. A detached window hears it from the main app and also from the server: its own stream ends. A different person who signs in never sees the names.
- The name in a pill or a bar is text from a different person. It is never HTML. A widget title shows only in its own bar and pill.
- A page in a picture-in-picture window has the same sandbox. The confirmation of `pi.send` shows in the window where the widget is.

## 9. Speed: 10 open widgets

- **1 connection.** At present each open widget holds its own event stream. A browser permits 6 connections to 1 server without HTTP/2. **Measured: with 5 open widgets, the requests of the app stop.** Thus this is the first thing to build. The complete feature must have 1 stream for all open widgets of a device: `GET /api/things/stream?ids=…`.
- **Hidden widgets** get `visible: false`. They must stop animations. State and presence still arrive, but at most 1 time each second.
- **10 live pages** on a computer and 4 on a phone. Above this, the hidden widget that was not used for the longest time goes to sleep: its page closes, and its pill keeps the last short value and the countdown. It starts again with its device memory when it opens.
- A drag changes only a transform. The app makes the layout again 2 times: when the widget leaves its dock, and when it lands.
- The layer must not measure the page at each update of a running session. It measures only when a size changes.

## 10. Who builds what

| Part                                                                   | Owner      |
| ---------------------------------------------------------------------- | ---------- |
| `web/widget-layer.js`, `web/widget-places.js`, layout, detach, phone   | A, places  |
| The native app                                                         | B, desktop |
| `web/widget-bridge.js`, `thing-frame.ts`, theme, controls, agent guide | C, look    |
| The library, make, edit, share, launcher, the button in a reply        | D, flow    |

`web/widget-panel.js` goes away: its bar moves to the layer, its version list and share move to the menu.

## 11. The prototype

`node test/widgets-demo.ts` starts a throwaway server with invented sessions and the 3 widgets of `docs/examples/widgets/`. It prints the sign-in links.

It does: stay, float, snap, change the size, dock at 4 places, tabs, fold, detach, the phone sheet, keys, the send rule, and the device memory.

It does not do yet: the 1 stream for all widgets, the server copy of the layout, sleep, drafts, the drag out of the app window, the list of versions in the menu, a pill for more than 4, and a drag of a pill. The old panel (`web/widget-panel.js`) and its test (`test/widgets-ui.test.ts`) are still there and must go.
