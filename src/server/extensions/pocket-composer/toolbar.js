// Fold Plan and extensions first, then Attach if there is not room for about 8 characters
// of the model's name. Try both states of Send and the mic: typing must not move a button.
function tight(row) {
    const box = row.closest(".composer");

    if (!box) {
        return false;
    }

    const was = box.classList.contains("filled");
    const result = [true, false].some((filled) => {
        box.classList.toggle("filled", filled);

        const name = row.querySelector(".model-name");

        return (
            (name && name.scrollWidth > name.clientWidth && name.clientWidth < 52) ||
            row.scrollWidth > row.clientWidth
        );
    });

    box.classList.toggle("filled", was);

    return result;
}

export function makeToolbar(pocket) {
    const { html, Icon, useLayoutEffect, useRef, useState } = pocket;

    function Model({ model, actions }) {
        const { model: name, shortModel, thinking, unavailable } = model;

        return html`<button
            class=${`model-chip ${unavailable ? "warn" : ""}`}
            data-part="model-chip"
            aria-label=${`Model: ${name}${thinking ? `, thinking ${thinking}` : ""}${unavailable ? ", unavailable" : ""}`}
            title=${`Model and thinking: ${name}${thinking ? `, ${thinking}` : ""}${unavailable ? " (unavailable)" : ""}`}
            onClick=${actions.chooseModel}
        >
            <${Icon} name="sparkle" size=${12} class="model-spark" />
            <span class="model-name">${shortModel}</span>
            ${
                unavailable
                    ? html`<span class="model-off">unavailable</span>`
                    : thinking && html`<span class="model-level">${thinking}</span>`
            }
            <${Icon} name="chevron" size=${12} stroke=${2.2} class="model-caret" />
        </button>`;
    }

    pocket.definePoint("model", { mode: "slot", title: "Model button", default: Model });

    function Places({ model, actions }) {
        const { places, news } = model;

        return html`<button
            class="icon-button places-button badge-host"
            data-part="composer-button"
            aria-label=${places.length ? `Places: ${places.join(", ")}, and more` : "Places"}
            title="Places (or swipe up here)"
            onClick=${actions.places}
        >
            <${Icon} name="grid" />
            ${news && html`<span class="browser-dot" aria-hidden="true"></span>`}
        </button>`;
    }

    // The protected sheet runs only live actions of visible items. Keep it in step with the
    // row, and put dictation there too when a narrow busy box has no room beside Send.
    function More({ entries, actions }) {
        const news = entries.some((entry) => entry.on || entry.badge);
        const notes = entries.flatMap((entry) => [
            entry.on && `${entry.name} on`,
            entry.badge && `${entry.name} ${entry.badge}`,
        ]);
        const ids = entries.map((entry) => entry.id);

        useLayoutEffect(() => actions.overflow(ids), [ids.join()]);

        return (
            entries.length > 0 &&
            html`<button
                class=${`icon-button more-button ${news ? "on" : ""}`}
                data-part="composer-button composer-more"
                aria-label=${["More actions", ...notes].filter(Boolean).join(", ")}
                aria-haspopup="dialog"
                title="More actions"
                onClick=${() => actions.more(ids)}
            >
                <${Icon} name="more" size=${18} stroke=${2.6} />
                ${news && html`<span class="more-dot" aria-hidden="true"></span>`}
            </button>`
        );
    }

    return function Toolbar({ model, actions, parts }) {
        const ModelButton = pocket.usePoint(`${pocket.module}.model`);
        const row = useRef(null);
        const [grown, setGrown] = useState(false);
        const [fonts, setFonts] = useState(0);
        const { part, busy, filled, listening, mode, shortModel, thinking, unavailable, width } =
            model;
        const narrow = width > 0 && width <= 480;
        const folds = narrow && model.foldable.some((entry) => entry.fold === 1);
        const fold = folds ? (grown ? 2 : 1) : 0;
        const entries = model.foldable.filter((entry) => entry.fold <= fold);
        const gone = new Set(entries.map((entry) => entry.id));
        const key = `${width}|${busy}|${filled}|${listening}|${mode}|${shortModel}|${thinking}|${unavailable}|${fonts}|${model.items}`;

        useLayoutEffect(() => {
            const source = row.current?.ownerDocument.fonts;
            const changed = () => setFonts((count) => count + 1);

            source?.ready.then(changed);
            source?.addEventListener("loadingdone", changed);

            return () => source?.removeEventListener("loadingdone", changed);
        }, []);
        useLayoutEffect(() => setGrown(false), [key]);
        useLayoutEffect(() => {
            if (fold === 1 && row.current && tight(row.current)) {
                setGrown(true);
            }
        }, [key, fold]);

        if (narrow && busy && filled && model.canDictate) {
            entries.push({ id: "core:dictate", name: "Dictate" });
        }

        const button = (id) => {
            if (gone.has(id)) {
                return null;
            }

            if (id === "core:model") {
                const facts = Object.freeze({
                    model: model.model,
                    shortModel,
                    thinking,
                    unavailable,
                });

                return html`<${ModelButton}
                    key=${id}
                    model=${facts}
                    actions=${Object.freeze({ chooseModel: actions.chooseModel })}
                />`;
            }

            if (id === "core:places") {
                return html`<${Places} key=${id} model=${model} actions=${actions} />`;
            }

            return html`<${parts[id]} key=${id} />`;
        };

        const more = html`<${More} entries=${entries} actions=${actions} />`;

        if (part === "Items") {
            return model.items.map(button);
        }

        if (part === "More") {
            return more;
        }

        if (part === "Places" || part === "Model") {
            return button(`core:${part.toLowerCase()}`);
        }

        // Wide: the mic and Send stay put. Narrow: they share a place to the left of Stop.
        return html`<div class="composer-row" data-part="composer-tools" ref=${row}>
            ${part !== "Delivery" && model.items.map(button)} ${part !== "Delivery" && more}
            <span class="grow"></span>
            ${busy && html`<${parts.Mode} />`} ${busy && !narrow && html`<${parts.Stop} />`}
            <${parts.Mic} />
            <${parts.Send} />
            ${busy && narrow && html`<${parts.Stop} />`}
        </div>`;
    };
}
