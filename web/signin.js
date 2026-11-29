// The sign-in screen, for a browser that is not signed in.

import { useState } from "preact/hooks";
import { html } from "./ui.js";

export function SignIn() {
    const [value, setValue] = useState("");

    const go = () => {
        const text = value.trim();

        if (!text) {
            return;
        }

        try {
            const url = new URL(text, location.origin);

            if (url.pathname.startsWith("/join/") || url.searchParams.has("token")) {
                location.href = `${url.pathname}${url.search}`;

                return;
            }
        } catch {
            // not a URL
        }

        // Invite codes are ten lowercase letters and digits, and phones capitalize the first letter typed. Tokens are longer.
        // The invite sheet shows a code in two groups, so spaces typed or copied between them are dropped.
        const code = text.toLowerCase().replace(/\s+/g, "");

        location.href = /^[a-z0-9]{10}$/.test(code)
            ? `/join/${code}`
            : `/login?token=${encodeURIComponent(text)}`;
    };

    const onSubmit = (event) => {
        event.preventDefault();
        go();
    };

    return html`<div class="signin" data-part="sign-in">
        <div class="pi big">π</div>
        <h1>Pi Pocket</h1>
        <p class="muted">
            Open the sign-in link Pi Pocket printed when it started, or an invite from a signed-in device. You can also paste the link, the token, or an invite code here.
        </p>
        <form class="row" onSubmit=${onSubmit}>
            <input
                value=${value}
                placeholder="Link, token, or invite code"
                aria-label="Sign-in link or invite code"
                enterkeyhint="go"
                autocapitalize="none"
                autocorrect="off"
                autocomplete="off"
                spellcheck=${false}
                onInput=${(event) => setValue(event.currentTarget.value)}
            />
            <button class="button primary" type="submit" disabled=${!value.trim()}>Sign in</button>
        </form>
    </div>`;
}
