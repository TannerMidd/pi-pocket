// <pi-ring value="0.4">…</pi-ring>: a ring around what stands in it. ring.value = 0.4 glides there. For a countdown,
// ring.run(endTime, length) empties it by itself, and ring.run(null) stops it where it is. ticks="60" draws marks.
(() => {
    const { kit } = window;

    class Ring extends HTMLElement {
        #shown = 0;
        #want = 0;
        #stop = null;
        #run = null;

        connectedCallback() {
            if (this.querySelector("svg.ring")) {
                return;
            }

            const ticks = Number(this.getAttribute("ticks") ?? 0);
            const marks =
                ticks > 0 ? `class="ticks" pathLength="${ticks * 4}"` : 'pathLength="1000"';
            const circle = (rest) => `<circle cx="100" cy="100" r="93" ${rest}/>`;

            this.insertAdjacentHTML(
                "afterbegin",
                `<svg class="ring" viewBox="0 0 200 200" aria-hidden="true">${
                    ticks > 0
                        ? `<mask id="pi-ring-ticks">${circle(`${marks} stroke="#fff"`)}</mask>`
                        : ""
                }<g ${ticks > 0 ? 'mask="url(#pi-ring-ticks)"' : ""}>${circle('class="track"')}${circle(
                    'class="done" pathLength="1000"',
                )}</g>${ticks > 0 ? "" : '<circle class="head" cx="100" cy="7" r="3"/>'}</svg>`,
            );
            this.value = this.getAttribute("value") ?? 0;
        }

        get value() {
            return this.#want;
        }

        set value(value) {
            this.#run = null;
            this.#want = Math.max(0, Math.min(1, Number(value) || 0));
            this.#move();
        }

        run(end, length) {
            if (end) {
                this.#run = { end, length };
                this.#move();
            } else {
                this.value = this.#shown;
            }
        }

        #move() {
            this.#stop?.();
            this.#stop = kit.frame((now, passed) => {
                if (this.#run) {
                    const { end, length } = this.#run;

                    this.#want = Math.max(0, Math.min(1, (end - Date.now()) / length));
                }

                const gap = this.#want - this.#shown;

                this.#shown =
                    kit.still || Math.abs(gap) < 0.0005
                        ? this.#want
                        : this.#shown + gap * (1 - 0.988 ** passed);
                this.#draw();

                return this.isConnected && (this.#run !== null || this.#shown !== this.#want);
            });
        }

        #draw() {
            const done = this.querySelector(".done");

            if (done) {
                done.style.strokeDashoffset = 1000 - this.#shown * 1000;
                done.style.opacity = this.#shown > 0.001 ? 1 : 0;
                this.style.setProperty("--turn", `${this.#shown}turn`);
            }
        }
    }

    customElements.define("pi-ring", Ring);
})();
