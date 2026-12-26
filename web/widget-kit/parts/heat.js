// <pi-heat label="Runs">: a small calendar, a column for each week, as many as fit. heat.data = { "2026-12-23": 4 }.
// heat.format = (value, day) => "4 runs" gives the words under the pointer. A click on a day fires "pick" (detail: day).
(() => {
    const pad = (number) => String(number).padStart(2, "0");
    const keyOf = (day) => `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;

    class Heat extends HTMLElement {
        #data = {};
        #weeks = 0;
        format = (value) => value.toLocaleString();

        connectedCallback() {
            this.role = "img";

            new ResizeObserver(([{ contentRect }]) => {
                const cell = Math.max(11, Math.min(22, (contentRect.height - 18) / 7 - 3));
                const weeks = Math.max(
                    1,
                    Math.min(53, Math.floor((contentRect.width + 3) / (cell + 3))),
                );

                this.style.setProperty("--cell", `${cell}px`);

                if (weeks !== this.#weeks) {
                    this.#weeks = weeks;
                    this.#draw();
                }
            }).observe(this);
            this.onpointerover = ({ target }) => target.dataset?.day && this.#say(target);
            this.onpointerleave = () => this.#say(null);
            this.onclick = ({ target }) =>
                target.dataset?.day &&
                this.dispatchEvent(new CustomEvent("pick", { detail: target.dataset.day }));
        }

        get data() {
            return this.#data;
        }

        set data(data) {
            this.#data = data;

            if (this.#weeks > 0) {
                this.#draw();
            }
        }

        #say(cell) {
            const words = this.lastChild;

            if (words) {
                const day = cell && new Date(`${cell.dataset.day}T12:00`);

                words.textContent = cell
                    ? `${day.toLocaleDateString(undefined, { month: "short", day: "numeric" })} · ${this.format(this.#data[cell.dataset.day] ?? 0, cell.dataset.day)}`
                    : "";
            }
        }

        #draw() {
            const today = new Date();
            const day = new Date(today);
            const most = Math.max(1, ...Object.values(this.#data));

            day.setDate(day.getDate() - day.getDay() - (this.#weeks - 1) * 7);

            const count = (this.#weeks - 1) * 7 + today.getDay() + 1;

            // The days stay the same elements, so a new value fades in.
            if (this.children.length !== count + 1) {
                this.replaceChildren(
                    ...Array.from({ length: count }, () => document.createElement("i")),
                    document.createElement("small"),
                );
            }

            for (let at = 0; at < count; at++) {
                const cell = this.children[at];
                const value = this.#data[keyOf(day)] ?? 0;

                cell.dataset.day = keyOf(day);
                cell.style = `--heat:${value > 0 ? Math.round(24 + (value / most) * 76) : 0}%;--late:${Math.floor(at / 7) * 14}ms`;
                day.setDate(day.getDate() + 1);
            }

            const filled = Object.values(this.#data).filter((value) => value > 0).length;

            this.ariaLabel = `${this.getAttribute("label") ?? "Calendar"}: ${filled} days`;
        }
    }

    customElements.define("pi-heat", Heat);
})();
