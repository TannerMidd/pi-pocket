// <pi-meter label="Kick">: a level that moves, with its peak held for a second. meter.value = 0.6 (0 to 1) as often as
// you like: it rises at once and falls slowly. across: lies on its side.
(() => {
    const { kit } = window;

    class Meter extends HTMLElement {
        #value = 0;
        #shown = 0;
        #peak = 0;
        #until = 0;
        #running = false;

        connectedCallback() {
            this.role = "img";
            this.ariaLabel = this.getAttribute("label") ?? "Level";

            if (!this.firstChild) {
                this.innerHTML = "<i></i><b></b>";
            }

            this.value = this.getAttribute("value") ?? this.#value;
        }

        get value() {
            return this.#value;
        }

        set value(value) {
            this.#value = Math.max(0, Math.min(1, Number(value) || 0));

            if (!this.#running && this.isConnected) {
                this.#running = true;
                kit.frame((now, passed) => this.#step(now, passed));
            }
        }

        #step(now, passed) {
            this.#shown = kit.still
                ? this.#value
                : Math.max(this.#value, this.#shown - (passed / 1000) * (0.35 + this.#shown));

            if (this.#shown >= this.#peak) {
                this.#peak = this.#shown;
                this.#until = now + 900;
            } else if (now > this.#until) {
                this.#peak = Math.max(this.#shown, this.#peak - passed / 1400);
            }

            this.style.setProperty("--level", this.#shown.toFixed(4));
            this.style.setProperty("--peak", this.#peak.toFixed(4));
            this.#running = this.isConnected && (this.#peak > 0 || this.#value > 0);

            return this.#running;
        }
    }

    customElements.define("pi-meter", Meter);
})();
