// The widget kit's script (docs/widgets.md, "The kit"): it puts the app's theme on the page, shows the page once it is
// complete, and defines the two controls that HTML does not have. A classic script, with no import: it is put inside the
// widget's page (src/server/http/thing-frame.ts), after the bridge. On a public link there is no `pi`.
(() => {
    const root = document.documentElement;
    const { pi } = window;
    const sheet = document.createElement("style");

    document.getElementById("pocket-kit").after(sheet);

    // ─── The theme, the place, and the first look ───

    pi?.theme.watch(({ mode, motion, vars }) => {
        const list = Object.entries(vars).map(([name, value]) => `--${name}:${value}`);

        // In the kit's own layer: a colour that the widget sets itself stays.
        sheet.textContent = `@layer pocket{:root{color-scheme:${mode};${list.join(";")}}}`;
        root.dataset.mode = mode;
        root.dataset.motion = motion;
    });
    pi?.view.watch(({ place, visible }) => {
        root.dataset.place = place;
        root.toggleAttribute("data-hidden", !visible);
    });
    // A widget that draws its list again after each change takes the focus away with the old elements. Before it draws,
    // note where the focus is; after, give it to what stands there now.
    pi?.state.watch(() => {
        const focused = document.activeElement;

        if (!focused || focused === document.body) {
            return;
        }

        const path = [];

        for (let each = focused; each !== document.body; each = each.parentElement) {
            path.unshift([...each.parentElement.children].indexOf(each));
        }

        queueMicrotask(() => {
            if (!focused.isConnected && document.activeElement === document.body) {
                path.reduce((part, at) => part?.children[at], document.body)?.focus();
            }
        });
    });
    root.dataset.wait = "";

    const parsed = new Promise((resolve) => addEventListener("DOMContentLoaded", resolve));
    const soon = new Promise((resolve) => setTimeout(resolve, 600));

    Promise.race([soon, Promise.all([parsed, pi?.state.get(), pi?.theme.fonts])]).then(() =>
        root.removeAttribute("data-wait"),
    );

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
            parsed.then(() => this.#draw());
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

    customElements.define("pi-tabs", Tabs);
    customElements.define("pi-chart", Chart);
})();
