(() => {
    // ─── <pi-chart>: chart.data = [3, 5, 4] or [{ name: "Mon", value: 3 }, …] ───

    // type="line" (default) or "bars". chart.format = (value) => "$" + value. min and max attributes fix the scale.
    class Chart extends HTMLElement {
        #data = [];
        #at = null;
        format = (value) => value.toLocaleString();

        connectedCallback() {
            this.role = "img";

            this.onpointermove = ({ clientX }) => {
                const box = this.getBoundingClientRect();
                const part = (clientX - box.left) / box.width;
                const { length } = this.#data;
                const at =
                    this.getAttribute("type") === "bars"
                        ? Math.floor(part * length)
                        : Math.round(part * (length - 1));

                this.#point(Math.max(0, Math.min(length - 1, at)));
            };

            this.onpointerleave = () => this.#point(null);
            this.#draw();
        }

        get data() {
            return this.#data;
        }

        set data(data) {
            this.#data = Array.from(data, (each) =>
                typeof each === "object" ? each : { value: each },
            );

            if (this.isConnected) {
                this.#draw();
            }
        }

        #draw() {
            const data = this.#data;
            const values = data.map(({ value }) => Number(value) || 0);
            const bars = this.getAttribute("type") === "bars";
            const low = Number(this.getAttribute("min") ?? Math.min(0, ...values));
            const high = Number(this.getAttribute("max") ?? Math.max(...values)) || 1;
            const y = (value) => 100 - ((value - low) / (high - low || 1)) * 100;
            const x = (at) => (data.length > 1 ? (at / (data.length - 1)) * 100 : 50);
            const words = data.map(
                ({ name }, at) => `${name ?? at + 1} ${this.format(values[at])}`,
            );
            const names = data.length > 1 && data[0].name !== undefined;

            this.ariaLabel = `${this.getAttribute("label") ?? "Chart"}: ${words.join(", ")}`;
            this.toggleAttribute("data-names", names);

            if (this.children.length === 0) {
                this.innerHTML =
                    '<div><svg viewBox="0 0 100 100" preserveAspectRatio="none"><path/><path/></svg></div>' +
                    '<div class="tip" hidden></div><div class="names"><span></span><span></span></div>';
            }

            const [plot, , ends] = this.children;

            plot.className = bars ? "bars" : "";
            plot.firstChild.toggleAttribute("hidden", bars);

            // The marks stay the same elements, so a new value moves them.
            const marks = [...plot.querySelectorAll("i")];

            for (const mark of marks.splice(bars ? data.length : Math.min(1, data.length))) {
                mark.remove();
            }

            while (marks.length < (bars ? data.length : Math.min(1, data.length))) {
                marks.push(plot.appendChild(document.createElement("i")));
            }

            if (bars) {
                marks.forEach((mark, at) => {
                    mark.style = `height:${100 - y(values[at])}%`;
                    mark.className = at === data.length - 1 ? "on" : "";
                });
            } else if (data.length > 0) {
                const line = values
                    .map((value, at) => {
                        const middle = (x(at - 1) + x(at)) / 2;

                        return at === 0
                            ? `M${x(0)} ${y(value)}`
                            : `C${middle} ${y(values[at - 1])} ${middle} ${y(value)} ${x(at)} ${y(value)}`;
                    })
                    .join("");

                plot.firstChild.children[0].setAttribute("d", line);
                plot.firstChild.children[1].setAttribute("d", `${line}V100H${x(0)}Z`);
                marks[0].className = "dot";
            }

            ends.hidden = !names;
            ends.children[0].textContent = data[0]?.name ?? "";
            ends.children[1].textContent = data.at(-1)?.name ?? "";
            this.#place = { x, y: (at) => y(values[at]), values, bars };
            this.#point(this.#at);
        }

        #place;

        /** Mark one value: the one under the pointer, or the last. */
        #point(at) {
            const { x, y, values, bars } = this.#place;
            const [plot, tip] = this.children;
            const last = this.#data.length - 1;
            const shown = Math.min(at ?? last, last);

            this.#at = at;
            tip.hidden = at === null || last < 0;

            if (last < 0) {
                return;
            }

            const marks = plot.querySelectorAll("i");

            if (bars) {
                marks.forEach((mark, each) => mark.classList.toggle("on", each === shown));
            } else {
                marks[0].style = `left:${x(shown)}%;top:${y(shown)}%`;
            }

            const part = bars ? ((shown + 0.5) / (last + 1)) * 100 : x(shown);

            const { name } = this.#data[shown];

            tip.textContent = `${name === undefined ? "" : `${name} · `}${this.format(values[shown])}`;
            tip.style = `left:${part}%;transform:translateX(-${part}%)`;
        }
    }

    customElements.define("pi-chart", Chart);
})();
