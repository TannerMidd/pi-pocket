// PiP's choices in the app's existing sheets. The recorder and sound switch are real controls, never callbacks
// that a module could use to record a key or turn on speech. No preference is copied into extension storage.
export function addSettings(pocket) {
    const { html, Switch } = pocket;

    function Row({ title, detail, children }) {
        return html`<div class="setting-row">
            <div class="setting-text">
                <span>${title}</span>
                <span>${detail}</span>
            </div>
            ${children}
        </div>`;
    }

    function App({ model, actions, parts }) {
        if (!parts.Shortcut) {
            return null;
        }

        const { enabled, keyboard, shortcut, dictation, speech } = model;
        const help = !enabled
            ? "Off: the Assistant button and the shortcut do nothing."
            : keyboard && shortcut
              ? `Hold ${shortcut} anywhere to talk to PiP.`
              : "Hold the Assistant button to talk to PiP.";

        return html`<section class="group menu-group">
            <div class="menu-group-head"><h3 class="group-title">Assistant mode</h3></div>
            <div class="sheet-list">
                <${Row} title="Assistant mode" detail=${help}>
                    <${Switch} on=${enabled} label="Assistant mode" onChange=${actions.toggle} />
                <//>
                <${Row}
                    title="Set up"
                    detail=${
                        dictation
                            ? "Local dictation ready."
                            : "Requires local dictation from Pocket Models."
                    }
                >
                    <button type="button" class="button small" onClick=${actions.setup}>
                        ${dictation ? "Manage…" : "Set up…"}
                    </button>
                <//>
                ${shortcut && html`<${parts.Shortcut} />`}
                <${Row}
                    title="Spoken replies"
                    detail=${
                        speech !== null
                            ? `Using ${speech}`
                            : "Unavailable: no speech extension is active"
                    }
                >
                    <${parts.Speech} />
                <//>
            </div>
        </section>`;
    }

    function Window({ model, actions }) {
        return (
            actions.place &&
            html`<${Row} title="PiP" detail="Corner window or full conversation view">
                <div class="segmented">
                    ${[
                        ["floating", "Floating"],
                        ["board", "Board"],
                    ].map(
                        ([value, label]) =>
                            html`<button
                                class=${model.place === value ? "on" : ""}
                                aria-pressed=${model.place === value}
                                onClick=${() => actions.place(value)}
                            >
                                ${label}
                            </button>`,
                    )}
                </div>
            <//>`
        );
    }

    function Passage({ model, actions }) {
        return (
            actions.toggle &&
            html`<${Row}
                title="Ask PiP about a passage"
                detail="Show a PiP button when selecting text in Pi's replies"
            >
                <${Switch}
                    on=${model.enabled}
                    label="Ask PiP about a passage"
                    onChange=${actions.toggle}
                />
            <//>`
        );
    }

    function Shortcut({ parts }) {
        return (
            parts.Chords &&
            html`<dt><${parts.Chords} /></dt>
                <dd>Hold for Assistant mode (change in App settings)</dd>`
        );
    }

    for (const [key, title, component] of [
        ["app", "Assistant mode", App],
        ["placement", "PiP", Window],
        ["passages", "Ask PiP about a passage", Passage],
        ["shortcuts", "Hold for Assistant mode", Shortcut],
    ]) {
        pocket.contribute("core:settings", { id: `settings-${key}`, key, title, component });
    }
}
