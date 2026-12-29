# Action keys

A launcher action of your extension can have a key that works anywhere in the app. It came in 0.38.0, and is experimental: it can change in a minor release ([API versions](reference/api-versions.md)).

Use `keys` on [`pocket.launcher`](reference/pocket.md). To add a key inside a message box, which reads or edits its text, use [`composerKey`](browser-modules.md) instead.

## Example: open today's log

Two files in `~/.pi-pocket/extensions/`. The action opens a page, from the launcher or with Alt+Shift+L.

`day-log.ts`:

```typescript
/** Day log: notes for today, on a page. */
import type { Web } from "./_pocket.d.ts";

export const pocketApi = 2;

export default function dayLog(_host: unknown, web: Web) {
    web.client("day-log.js", { access: "view" });
}
```

`day-log.js`:

```javascript
export const pocketApi = 2;

export default function setup(pocket) {
    const { html, useState } = pocket;

    function Log() {
        // One log for each person and day, in this browser.
        const [name] = useState(() => `day-log.${pocket.me().id}.${new Date().toDateString()}`);
        const [text, setText] = useState(() => localStorage.getItem(name) ?? "");

        const save = (event) => {
            setText(event.currentTarget.value);
            localStorage.setItem(name, event.currentTarget.value);
        };

        return html`<textarea
            aria-label="Notes for today"
            value=${text}
            onInput=${save}
        ></textarea>`;
    }

    pocket.page({ id: "log", title: "Day log", component: Log });
    pocket.launcher({ id: "open", label: "Open the day log", page: "log", keys: "Alt+Shift+L" });
}
```

The key does what a tap on the action in the launcher does. An error shows as a notice.

## Which key

- Write one key as text: modifiers, then a character or a named key, such as `"Alt+Shift+L"`, `"Mod+Shift+J"`, or `"F8"`. `Mod` is ⌘ on Apple's systems, and Ctrl elsewhere.
- It needs Ctrl, Alt, or ⌘, or must be a function key.
- `pocket.launcher` throws for a key that the app keeps: Esc, Enter, Tab, Alt+1 to 9, the launcher's key, and copy, paste, undo, and select all.
- With Alt, a letter, digit, or sign means its place on a US keyboard, as Option types other characters.
- A browser or the system can take a key before the page gets it, such as Ctrl+W. Alt+Shift with a letter is usually free.
- Change the key later with `update({ keys })` on what `pocket.launcher` returned.

## The person decides

`keys` is only a suggestion. In **Keyboard shortcuts** (press `?`), a person can change the key of your action and of the app's own actions, remove it, or give a key to an action that has none. **Reset** brings your key back. The choice is saved for that person in that browser, and stays while your module is off.

One key runs one action. The first of these has it:

1. The action that the person gave it to.
2. The app's own action.
3. An extension's action, in the server's order of modules.

When another action has the key, yours has none. The sheet says which action has it, and the person can choose another key. So do not write the key in your own texts: the sheet and the launcher show the right one.

Assistant mode's key and the keys of the app that are not outlined in the sheet do not change there.

## When it does not run

- While a sheet or the launcher is open.
- While the person records a key, or composes text with an input method.
- When the focused part of the app already used the key, such as the message box.
- In a text field, when the key types or edits there: Option or Ctrl with a key on a Mac, and Ctrl, ⌘, or Alt with Backspace, Delete, or a key that moves the caret.
- While the page in the built-in browser, or a widget, has the keyboard. In a widget, Alt+W always goes to the next one.
- Again while the key is held down.

Your module never sees the key press, only that its action runs. Allow, Deny, Send, and stopping Pi are not actions here: an extension or a person cannot give them another key.
