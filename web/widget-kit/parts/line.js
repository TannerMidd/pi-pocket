// <pi-line seconds="30" label="Load">: a live line. line.push(value) adds the value of now; the line flows to the left
// by itself. min and max fix the scale (else it fits). line.format gives the words of its label.
(() => {
    const { kit } = window;

    class Line extends HTMLElement {
        #points = [];
        #head = 0;
        #low = 0;
        #high = 1;
        #drawn = 0;
        format = (value) => value.toLocaleString();

        connectedCallback() {
            this.role = "img";

            if (!this.firstChild) {
                this.innerHTML =
                    '<svg viewBox="0 0 100 100" preserveAspectRatio="none"><path/><path/></svg><i></i>';
            }

            kit.frame((now, passed) => this.#step(now, passed));
        }

        push(value) {
            const now = performance.now();

            this.#points.push({ at: now, value });
            this.ariaLabel = `${this.getAttribute("label") ?? "Now"}: ${this.format(value)}`;

            if (this.#points.length === 1) {
                this.#head = value;
            }
        }

        #step(now, passed) {
            const points = this.#points;

            if (points.length === 0 || (kit.still && now - this.#drawn < 1000)) {
                return this.isConnected;
            }

            const span = Number(this.getAttribute("seconds") ?? 30) * 1000;

            while (points.length > 2 && points[1].at < now - span) {
                points.shift();
            }

            const ease = kit.still ? 1 : 1 - 0.99 ** passed;
            const values = points.map(({ value }) => value);
            const low = Number(this.getAttribute("min") ?? Math.min(0, ...values));
            const high = Number(this.getAttribute("max") ?? Math.max(...values) * 1.15) || 1;

            // The scale glides too: a new high does not make the line jump.
            const start = this.#drawn === 0;

            this.#drawn = now;
            this.#low = start ? low : this.#low + (low - this.#low) * ease;
            this.#high = start ? high : this.#high + (high - this.#high) * ease;
            this.#head += (points.at(-1).value - this.#head) * ease;

            const y = (value) =>
                (100 - ((value - this.#low) / (this.#high - this.#low || 1)) * 100).toFixed(2);
            const shown = points
                .slice(0, -1)
                .map(({ at, value }) => [100 - ((now - at) / span) * 100, y(value)]);

            shown.push([100, y(this.#head)]);

            const path = shown
                .map(([x, height], at) => {
                    if (at === 0) {
                        return `M${x.toFixed(2)} ${height}`;
                    }

                    const [last, from] = shown[at - 1];
                    const middle = ((last + x) / 2).toFixed(2);

                    return `C${middle} ${from} ${middle} ${height} ${x.toFixed(2)} ${height}`;
                })
                .join("");
            const [line, area] = this.firstChild.children;

            line.setAttribute("d", path);
            area.setAttribute("d", `${path}V100H${shown[0][0].toFixed(2)}Z`);
            this.lastChild.style.top = `${shown.at(-1)[1]}%`;

            return this.isConnected;
        }
    }

    customElements.define("pi-line", Line);
})();
