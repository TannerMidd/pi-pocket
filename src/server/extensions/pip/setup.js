// The owner sees this at the head of Pocket Models. Only the app can offer the download, retry and sound switches.
export function setupCard({ model, actions, parts, pocket }) {
    const { html, Icon, Loader } = pocket;
    const { state, hush, voice, percent, update, keys } = model;
    const speaker = "M4 9.5h3L12 5v14l-5-4.5H4z M15.5 8.5a5 5 0 0 1 0 7 M18.5 5.5a9 9 0 0 1 0 13";
    let title;
    let summary;

    switch (state) {
        case "checking":
            title = "Assistant";
            summary = html`<${Loader} label="Checking" />`;
            break;
        case "unavailable":
            title = "Dictation is not available here";
            break;
        case "working":
            title = html`Getting ready${" "}<span class="models-hero-num">${percent}%</span>`;
            break;
        case "failed":
            title =
                model.failed === "hush"
                    ? "Dictation did not set up"
                    : "Spoken replies did not set up";
            break;
        case "local":
            title = "Dictation is ready on the server";
            break;
        case "ready":
            title = "Ready to talk";
            summary = html`<p>
                ${
                    update
                        ? `Hush v${update} available in its card below.`
                        : voice
                          ? "Dictation and spoken replies run locally."
                          : "Dictation runs locally. Spoken replies not set up."
                }
            </p>`;
            break;
        default:
            title = "Talk to PiP, on this server";
            summary = html`<p>
                Hush (dictation) and Pippen voice run locally — no audio leaves this machine. Pippen
                voice supports English only for now; Hush adds 25 European languages on its
                Multilingual tier.
            </p>`;
    }

    return html`<div class="models-hero-summary">
            <div class="models-hero-top">
                <div class="models-duo" aria-hidden="true">
                    <span class=${hush ? "" : "off"}>
                        <${Icon} name="mic" size=${16} stroke=${1.7} />
                    </span>
                    <span class=${voice ? "" : "off"}>
                        <${Icon} path=${speaker} size=${16} stroke=${1.7} />
                    </span>
                </div>
                <div>
                    <div class="models-kicker">Assistant</div>
                    <h3 id="models-hero-title" tabindex="-1">${title}</h3>
                </div>
            </div>
            ${summary} ${parts.Issue && html`<${parts.Issue} />`}
        </div>
        ${
            (parts.Steps || parts.Setup || parts.Speech) &&
            html`<div class="models-hero-controls">
                ${
                    parts.Steps &&
                    html`<${parts.Steps} />
                        <p class="small muted">You can close this sheet; setup goes on.</p>`
                }
                ${parts.Setup && html`<${parts.Setup} />`}
                ${
                    parts.Speech &&
                    html`<div class="models-hero-row">
                        <div class="grow">
                            <div class="models-hero-row-title">Spoken replies</div>
                            <div class="small muted">
                                ${model.speech ? "PiP reads answers aloud · this browser" : "Requires Pippen voice · this browser"}
                            </div>
                        </div>
                        <${parts.Speech} />
                    </div>`
                }
            </div>`
        }
        ${
            actions.change &&
            html`<div class="models-hero-shortcut small muted">
                <span class="models-keys">
                    Hold ${keys.map((key) => html`<kbd key=${key}>${key}</kbd>`)}
                    <span>to talk</span>
                </span>
                <div class="models-shortcut-actions">
                    ${
                        actions.try &&
                        html`<button
                            type="button"
                            class="button small ghost"
                            onClick=${actions.try}
                        >
                            Try it
                        </button>`
                    }
                    <button type="button" class="models-link" onClick=${actions.change}>
                        Change
                    </button>
                </div>
            </div>`
        }`;
}
