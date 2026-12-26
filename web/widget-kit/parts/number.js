// <pi-number class="big">0</pi-number>: a number whose digits roll when it changes. number.value = 1733, with
// number.format = (value) => "$" + value, or a text as it is: number.value = "18:42".
(() => {
    const { kit } = window;
    const DIGITS = "0123456789";

    class Rolling extends HTMLElement {
        #value;
        format = (value) => value.toLocaleString();

        connectedCallback() {
            this.role = "text";

            // Its text is there once the page is parsed.
            void kit.parsed.then(() => {
                if (this.#value === undefined && this.textContent.trim() !== "") {
                    this.value = this.textContent.trim();
                }
            });
        }

        get value() {
            return this.#value;
        }

        set value(value) {
            const text = typeof value === "number" ? this.format(value) : String(value);
            const first = this.#value === undefined;

            this.#value = value;

            if (this.ariaLabel === text) {
                return;
            }

            if (first) {
                this.replaceChildren();
            }

            this.ariaLabel = text;

            // From the right, so that the units stay the units when a digit comes in front.
            const signs = [...text].reverse();
            const cells = [...this.children].reverse();

            cells.splice(signs.length).forEach((cell) => cell.remove());
            signs.forEach((sign, at) => {
                const digit = DIGITS.indexOf(sign);
                let cell = cells[at];

                if (!cell || (cell.className === "digit") !== digit >= 0) {
                    const fresh = document.createElement("span");

                    fresh.ariaHidden = "true";

                    if (digit >= 0) {
                        fresh.className = "digit";
                        fresh.append(document.createElement("span"));
                        fresh.firstChild.textContent = [...DIGITS].join("\n");
                    }

                    if (cell) {
                        cell.replaceWith(fresh);
                    } else {
                        this.prepend(fresh);
                    }

                    cell = fresh;
                }

                if (digit < 0) {
                    cell.textContent = sign;
                } else {
                    cell.firstChild.style.transform = `translateY(${-digit * 10}%)`;
                    cell.firstChild.style.transitionDelay = `${at * 25}ms`;
                }
            });
        }
    }

    customElements.define("pi-number", Rolling);
})();
