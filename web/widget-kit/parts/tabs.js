(() => {
    // ─── <pi-tabs><button value="day">Day</button>…</pi-tabs> ───

    // The chosen button's value is `value`, and a choice fires "change". Elements with data-tab="day" show with it.
    class Tabs extends HTMLElement {
        connectedCallback() {
            this.role = "tablist";
            this.onclick = ({ target }) => this.#choose(target.closest("button"));

            this.onkeydown = (event) => {
                const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
                const all = [...this.children];

                if (step) {
                    event.preventDefault();
                    this.#choose(all.at((all.indexOf(this.#on) + step) % all.length));
                    this.#on.focus();
                }
            };

            new ResizeObserver(() => this.#draw()).observe(this);
            // The buttons, and the parts that they show, are parsed after this tag.
            window.kit.parsed.then(() => this.#draw());
        }

        get #on() {
            return this.querySelector('[aria-selected="true"]') ?? this.querySelector("button");
        }

        get value() {
            return this.#on?.value;
        }

        set value(value) {
            const next = [...this.children].find((each) => each.value === String(value));

            if (next) {
                this.#draw(next);
            }
        }

        #choose(button) {
            if (button && button !== this.#on) {
                this.#draw(button);
                this.dispatchEvent(new Event("change", { bubbles: true }));
            }
        }

        #draw(on = this.#on) {
            if (!on) {
                return;
            }

            for (const each of this.children) {
                each.type = "button";
                each.role = "tab";
                each.ariaSelected = String(each === on);
                each.tabIndex = each === on ? 0 : -1;

                for (const part of document.querySelectorAll("[data-tab]")) {
                    if (part.dataset.tab === each.value) {
                        part.hidden = each !== on;
                    }
                }
            }

            this.style.setProperty("--x", `${on.offsetLeft}px`);
            this.style.setProperty("--w", `${on.offsetWidth}px`);
        }
    }

    customElements.define("pi-tabs", Tabs);
})();
