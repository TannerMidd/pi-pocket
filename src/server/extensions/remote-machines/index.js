// Remote machines browser module: owner-only Machines sheet listing other Pi Pockets by address,
// opening each in its own tab and origin.
export const pocketApi = 2;

/** Server stack icon (24x24 stroked SVG path). */
const MACHINES_PATH = "M2 4h20v6H2z M2 14h20v6H2z M6 7h.01 M6 17h.01";

/** Return a safe http(s) href without credentials, or null. */
function safeHref(url) {
    if (typeof url !== "string") {
        return null;
    }

    if (!url.startsWith("https://") && !url.startsWith("http://")) {
        return null;
    }

    try {
        const parsed = new URL(url);

        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return null;
        }

        if (parsed.username !== "" || parsed.password !== "") {
            return null;
        }

        return parsed.href;
    } catch {
        return null;
    }
}

/** True when `url` shares this browser tab's origin. */
function isThisPocket(url) {
    if (typeof location !== "object" || location === null || typeof location.origin !== "string") {
        return false;
    }

    if (location.origin === "" || location.origin === "null") {
        return false;
    }

    try {
        return new URL(url).origin === location.origin;
    } catch {
        return false;
    }
}

export default function setup(pocket) {
    const { html, useEffect, useState } = pocket;

    if (typeof pocket.style === "function") {
        pocket.style("style.css");
    }

    let state = { loading: true, pockets: [], error: "" };
    let requestSeq = 0;
    const listeners = new Set();

    function emit() {
        for (const listener of [...listeners]) {
            listener();
        }
    }

    async function load() {
        const seq = ++requestSeq;

        try {
            const answer = await pocket.api("pockets");

            if (seq !== requestSeq) {
                return;
            }

            const items = Array.isArray(answer?.pockets) ? answer.pockets : [];

            state = { loading: false, pockets: items, error: "" };
            emit();
        } catch (error) {
            if (seq !== requestSeq) {
                return;
            }

            state = {
                loading: false,
                pockets: state.pockets,
                error: error instanceof Error ? error.message : String(error),
            };
            emit();
        }
    }

    function usePockets() {
        const [, bump] = useState(0);

        useEffect(() => {
            const listener = () => bump((n) => n + 1);

            listeners.add(listener);

            if (state.loading || state.error !== "") {
                void load();
            }

            return () => listeners.delete(listener);
        }, []);

        return state;
    }

    // The list loads only while the sheet shows; a change that comes meanwhile makes the next opening load again.
    function refresh() {
        if (listeners.size > 0) {
            void load();
        } else {
            requestSeq += 1;
            state = { ...state, loading: true };
        }
    }

    pocket.onDispose(pocket.on("changed", refresh));

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        const onVisible = () => {
            if (document.visibilityState === "visible") {
                refresh();
            }
        };

        document.addEventListener("visibilitychange", onVisible);
        pocket.onDispose(() => document.removeEventListener("visibilitychange", onVisible));
    }

    function MachinesSheet() {
        const current = usePockets();
        const [name, setName] = useState("");
        const [url, setUrl] = useState("");
        const [saving, setSaving] = useState(false);
        const [formError, setFormError] = useState("");
        const [confirmingId, setConfirmingId] = useState(null);
        const [removingId, setRemovingId] = useState(null);
        const [actionError, setActionError] = useState("");

        async function handleAdd(event) {
            event.preventDefault();

            if (saving) {
                return;
            }

            setSaving(true);
            setFormError("");
            setActionError("");

            try {
                await pocket.api("pockets", { name, url });
                setName("");
                setUrl("");
                await load();
            } catch (error) {
                setFormError(error instanceof Error ? error.message : String(error));
            } finally {
                setSaving(false);
            }
        }

        async function handleRemove(id) {
            if (removingId !== null) {
                return;
            }

            setRemovingId(id);
            setActionError("");

            try {
                await pocket.api(`pockets/${encodeURIComponent(id)}`, undefined, {
                    method: "DELETE",
                });
                setConfirmingId((was) => (was === id ? null : was));
                await load();
            } catch (error) {
                setActionError(error instanceof Error ? error.message : String(error));
            } finally {
                setRemovingId(null);
            }
        }

        const note =
            "Each one opens in its own tab with its own sign-in. This Pi Pocket does not connect to it and shares nothing with it.";

        return html`<div class="rm-sheet">
            <section class="rm-section">
                <h3 class="rm-heading">Other Pi Pockets</h3>
                <p class="muted small">${note}</p>
                ${
                    current.loading
                        ? typeof pocket.Loader === "function"
                            ? html`<${pocket.Loader} label="Loading machines" />`
                            : html`<p class="muted">Loading…</p>`
                        : current.error !== ""
                          ? html`<div class="rm-error-row">
                                <div class="error-box">${current.error}</div>
                                <button type="button" class="button" onClick=${() => void load()}>
                                    Retry
                                </button>
                            </div>`
                          : current.pockets.length === 0
                            ? html`<p class="muted small">No other Pi Pockets listed yet.</p>`
                            : html`<ul class="rm-list">
                                  ${current.pockets.map((entry) => {
                                      const here = isThisPocket(entry.url);
                                      const href = here ? null : safeHref(entry.url);
                                      const confirming = confirmingId === entry.id;
                                      const removing = removingId === entry.id;
                                      const busy = removingId !== null;

                                      return html`<li key=${entry.id} class="rm-item setting">
                                          <div class="rm-info">
                                              <div class="rm-title-row">
                                                  <span class="rm-name">${entry.name}</span>
                                                  ${
                                                      here &&
                                                      html`<span class="rm-here muted small">
                                                          this Pi Pocket
                                                      </span>`
                                                  }
                                              </div>
                                              <div class="rm-url mono muted small">
                                                  ${entry.url}
                                              </div>
                                              ${
                                                  entry.unencrypted &&
                                                  html`<div class="rm-warn small">
                                                      Not encrypted (http)
                                                  </div>`
                                              }
                                          </div>
                                          <div class="rm-actions">
                                              ${
                                                  confirming
                                                      ? html`<button
                                                                type="button"
                                                                class="button danger"
                                                                disabled=${busy}
                                                                onClick=${() =>
                                                                    void handleRemove(entry.id)}
                                                            >
                                                                ${
                                                                    removing
                                                                        ? "Removing…"
                                                                        : "Confirm remove"
                                                                }
                                                            </button>
                                                            <button
                                                                type="button"
                                                                class="button"
                                                                disabled=${busy}
                                                                onClick=${() =>
                                                                    setConfirmingId(null)}
                                                            >
                                                                Cancel
                                                            </button>`
                                                      : html`${
                                                                href !== null &&
                                                                html`<a
                                                                    class="button"
                                                                    href=${href}
                                                                    target="_blank"
                                                                    rel="noopener noreferrer"
                                                                >
                                                                    Open
                                                                </a>`
                                                            }<button
                                                                type="button"
                                                                class="button"
                                                                disabled=${busy}
                                                                onClick=${() => {
                                                                    setActionError("");
                                                                    setConfirmingId(entry.id);
                                                                }}
                                                            >
                                                                Remove
                                                            </button>`
                                              }
                                          </div>
                                      </li>`;
                                  })}
                              </ul>`
                }
                ${actionError !== "" && html`<div class="error-box">${actionError}</div>`}
            </section>
            <section class="rm-section">
                <h4 class="rm-subheading">Add a Pi Pocket</h4>
                <form class="rm-form" onSubmit=${handleAdd} novalidate>
                    <label class="rm-field">
                        <span class="small">Name (optional)</span>
                        <input
                            class="rm-input"
                            type="text"
                            maxlength="60"
                            placeholder="Workstation"
                            value=${name}
                            onInput=${(event) => setName(event.currentTarget.value)}
                        />
                    </label>
                    <label class="rm-field">
                        <span class="small">Address</span>
                        <input
                            class="rm-input mono"
                            type="text"
                            inputmode="url"
                            autocapitalize="none"
                            autocorrect="off"
                            spellcheck=${false}
                            placeholder="https://box.example"
                            value=${url}
                            onInput=${(event) => setUrl(event.currentTarget.value)}
                        />
                    </label>
                    ${formError !== "" && html`<div class="error-box">${formError}</div>`}
                    <div class="rm-submit-row">
                        <button type="submit" class="button primary" disabled=${saving}>
                            ${saving ? "Adding…" : "Add"}
                        </button>
                    </div>
                </form>
            </section>
        </div>`;
    }

    pocket.sheet({ id: "machines", title: "Machines", component: MachinesSheet });

    if (typeof pocket.menu === "function") {
        pocket.menu({
            id: "machines",
            label: "Machines",
            hint: "Your other Pi Pockets",
            sheet: "machines",
        });
    }

    if (typeof pocket.launcher === "function") {
        pocket.launcher({
            id: "machines",
            label: "Machines",
            detail: "Open your other Pi Pockets",
            iconPath: MACHINES_PATH,
            keywords: ["machines", "pockets", "remote", "peers"],
            sheet: "machines",
        });
    }
}
