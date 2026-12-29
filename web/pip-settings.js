// The owner alone gets these mounts. A drawing can position the recorder and sound switch, not write keys or
// unlock audio. Each edit belongs to this person in this browser and does not change anyone else's settings.
import { useState } from "preact/hooks";
import { recordKey, shortcutChords, shortcutKeys, shortcutText } from "./assistant-shortcut.js";
import { holdsKey } from "./assistant-state.js";
import { pipAvailable } from "./pip.js";
import { speechAvailable, speechProvider, unlockSpeech } from "./speech.js";
import { openSheet, store } from "./store.js";
import { prefs, setPrefs } from "./theme.js";
import { html, Switch } from "./ui.js";
import { moduleDictationAvailable } from "./voice.js";

const here = () => pipAvailable() && store.state.me?.role === "owner";
const keyboardLikely = () => matchMedia("(any-pointer: fine)").matches;

/** Assistant mode's shortcut: a field that records the keys pressed in it, and Reset for the platform's default. */
function ShortcutSetting({ disabled }) {
    const [recording, setRecording] = useState(false);
    // What the live line under the help says, and whether it is a refusal. `seq` makes the same words new again, so a
    // screen reader says a second refusal too.
    const [status, setStatus] = useState({ text: "", refused: false, seq: 0 });
    const chosen = prefs().assistantShortcut != null;
    const say = (text, refused = false) =>
        setStatus((last) => ({ text, refused, seq: last.seq + 1 }));

    const stop = (text = "Shortcut unchanged.") => {
        if (recording) {
            setRecording(false);
            say(text);
        }
    };

    const onKeyDown = (event) => {
        if (!here() || disabled || event.isComposing) {
            return;
        }

        // Esc held down: its repeats after the first cancelled must not close App settings too.
        if (!recording) {
            if (event.key === "Escape" && event.repeat) {
                event.preventDefault();
            }

            return;
        }

        // Tab and Shift+Tab move on, as everywhere: leaving the field cancels.
        if (event.code === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) {
            return;
        }

        // Ahead of the app's own shortcuts, the sheet's Esc, and the browser's where it lets a page have them.
        event.preventDefault();
        const result = recordKey(event);

        if (result.pending) {
            return;
        }

        if (result.cancel) {
            stop();

            return;
        }

        if (result.reason) {
            say(result.reason, true);

            return;
        }

        setPrefs({ assistantShortcut: result.shortcut });
        setRecording(false);
        say(`Shortcut set to ${shortcutText(result.shortcut)}.`);
    };

    return html`<div class="setting-row shortcut-setting">
        <div class="setting-text">
            <span>Shortcut</span>
            <span
                class=${`shortcut-status${status.refused ? " refused" : ""}`}
                role="status"
                aria-live="polite"
            >
                ${status.text || (keyboardLikely() ? "" : "For a hardware keyboard.")}${
                    status.seq % 2 === 0 ? "" : "\u00a0"
                }
            </span>
        </div>
        <div class="shortcut-actions">
            <button
                type="button"
                class=${`button small shortcut-field${recording ? " recording" : ""}`}
                aria-label=${recording ? "Shortcut: press the new keys" : `Shortcut: ${shortcutText()}`}
                aria-pressed=${recording}
                data-recording=${recording}
                disabled=${disabled}
                onClick=${(event) => {
                    if (recording) {
                        stop();

                        return;
                    }

                    // Safari leaves a clicked button unfocused, and the keys go to what has focus.
                    event.currentTarget.focus();
                    setRecording(true);
                    say(
                        keyboardLikely()
                            ? "Press the new keys. Esc cancels."
                            : "Press the new keys on a keyboard. Tap again to cancel.",
                    );
                }}
                onKeyDown=${onKeyDown}
                onBlur=${() => stop()}
            >
                ${recording ? "Press keys…" : shortcutKeys().map((key) => html`<kbd>${key}</kbd>`)}
            </button>
            <button
                type="button"
                class="button small ghost"
                aria-label="Reset shortcut"
                disabled=${disabled || !chosen}
                onClick=${() => {
                    if (!here() || disabled) {
                        return;
                    }

                    setPrefs({ assistantShortcut: null });
                    setRecording(false);
                    say(`Shortcut reset to ${shortcutText()}.`);
                }}
            >
                Reset
            </button>
        </div>
    </div>`;
}

export function SpeechSwitch() {
    if (!here()) {
        return null;
    }

    const has = speechAvailable();

    return html`<${Switch}
        on=${has && prefs().assistantSpeak === true}
        disabled=${!has || prefs().assistantMode === false}
        label="Spoken replies"
        onChange=${() => {
            if (!here() || !speechAvailable() || prefs().assistantMode === false) {
                return;
            }

            if (!prefs().assistantSpeak) {
                unlockSpeech();
            }

            setPrefs({ assistantSpeak: !prefs().assistantSpeak });
        }}
    />`;
}

/** No general preferences reader or writer. Only a visible row for this sheet can make its own edit. */
function change(run) {
    const { me, sheet } = store.state;

    return (value) => {
        if (here() && store.state.me?.id === me?.id && store.state.sheet === sheet) {
            run(value);
        }
    };
}

export function appPreferences() {
    if (!here()) {
        return {};
    }

    return {
        model: {
            enabled: prefs().assistantMode !== false,
            shortcut: holdsKey() ? shortcutText() : "",
            keyboard: keyboardLikely(),
            dictation: moduleDictationAvailable(),
            speech: speechAvailable() ? speechProvider().label : null,
        },
        actions: {
            toggle: change(() => setPrefs({ assistantMode: prefs().assistantMode === false })),
            setup: change(() => openSheet({ type: "models", focus: "assistant" })),
        },
        parts: {
            Shortcut: () =>
                html`<${ShortcutSetting} disabled=${prefs().assistantMode === false} />`,
            Speech: SpeechSwitch,
        },
    };
}

export function heldShortcut(Chords) {
    return here() && holdsKey() && prefs().assistantMode !== false
        ? { parts: { Chords: () => html`<${Chords} keys=${shortcutChords()} />` } }
        : {};
}

export function plainShortcut(Chords) {
    const { parts } = heldShortcut(Chords);

    return (
        parts &&
        html`<dt><${parts.Chords} /></dt>
        <dd>Hold for Assistant mode (change in App settings)</dd>`
    );
}

export function windowPreferences() {
    return here()
        ? {
              model: { place: prefs().pip },
              actions: {
                  place: change((pip) => {
                      if (pip === "board" || pip === "floating") {
                          setPrefs({ pip });
                      }
                  }),
              },
          }
        : {};
}

export function passagePreferences() {
    return here()
        ? {
              model: { enabled: prefs().askPipQuote !== false },
              actions: { toggle: change(() => setPrefs({ askPipQuote: !prefs().askPipQuote })) },
          }
        : {};
}

/** The equivalent choices without a browser module, in safe mode only. */
export function plainAppPreferences() {
    const { model, actions, parts } = appPreferences();

    return (
        model &&
        html`<section class="group menu-group">
        <h3 class="group-title">Assistant mode</h3>
        <div class="sheet-list">
            <div class="setting-row">
                Assistant mode
                <${Switch} label="Assistant mode" on=${model.enabled} onChange=${actions.toggle} />
            </div>
            <button class="list-item" onClick=${actions.setup}>Set up</button>
            <${parts.Shortcut} />
            <div class="setting-row">Spoken replies <${parts.Speech} /></div>
        </div>
    </section>`
    );
}

export function plainWindowPreferences() {
    const { model, actions } = windowPreferences();

    return (
        model &&
        html`<div class="setting-row">
        PiP
        <div class="segmented">
            ${["floating", "board"].map(
                (value) => html`<button
                class=${model.place === value ? "on" : ""}
                aria-pressed=${model.place === value}
                onClick=${() => actions.place(value)}
            >
                ${value === "board" ? "Board" : "Floating"}
            </button>`,
            )}
        </div>
    </div>`
    );
}

export function plainPassagePreferences() {
    const { model, actions } = passagePreferences();

    return (
        model &&
        html`<div class="setting-row">
        Ask PiP about a passage
        <${Switch} label="Ask PiP about a passage" on=${model.enabled} onChange=${actions.toggle} />
    </div>`
    );
}
