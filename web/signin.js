// The sign-in screen, for a browser that is not signed in.

import { useState } from "preact/hooks";
import { keepSignIn, signInLayout } from "./protected-layout.js";
import { html } from "./ui.js";

export function SignIn() {
    const [value, setValue] = useState("");
    const [presentation, setPresentation] = useState(signInLayout);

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

    return html`<div
        class="signin"
        data-part="sign-in"
        data-review-frame=${presentation?.frame}
        data-review-density=${presentation?.density}
        data-review-actions=${presentation?.actions}
    >
        <div class="pi big">π</div>
        <h1>Pi Pocket</h1>
        <p class="muted">
            Use the startup sign-in link, a token, or an invite from a signed-in device.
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
        ${
            presentation &&
            html`<button class="link" onClick=${() => {
                keepSignIn(null);
                setPresentation(null);
            }}>Reset appearance</button>`
        }
    </div>`;
}
