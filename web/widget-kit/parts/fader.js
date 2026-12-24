// <pi-fader label="Kick" value="0.7" rest="0.75"> and <pi-dial label="Pan" min="-1" max="1" rest="0">: controls to
// drag. "input" while it moves, "change" at the end, and .value. rest is the place that it catches at, and goes back to
// on a double click. Shift is fine. A fader stands; across lies on its side. .format gives the words over it.
(() => {
    const { kit } = window;
    const clamp = (value) => Math.max(0, Math.min(1, value));

    class Control extends HTMLElement {
        #part = 0;
        #shown = 0;
        #moving = false;
        format = (value) => `${Math.round(this.partOf(value) * 100)}`;

        connectedCallback() {
            this.role = "slider";
            this.tabIndex = 0;
            this.ariaLabel = this.getAttribute("label") ?? "";
            this.ariaOrientation = this.hasAttribute("across") ? "horizontal" : "vertical";
            this.ariaValueMin = this.min;
            this.ariaValueMax = this.max;

            if (!this.firstChild) {
                this.innerHTML = this.inside;
            }

            if (this.hasAttribute("rest")) {
                this.style.setProperty("--rest", this.partOf(this.rest));
            }

            this.#shown = this.#part = this.partOf(
                this.getAttribute("value") ?? (this.hasAttribute("rest") ? this.rest : this.min),
            );
            this.#draw();
            this.onpointerdown = (event) => this.#drag(event);
            this.ondblclick = () =>
                this.hasAttribute("rest") && this.#set(this.partOf(this.rest), true);

            this.onkeydown = (event) => {
                const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[event.key];
                const end = { Home: 0, End: 1 }[event.key];

                if (step || end !== undefined) {
                    event.preventDefault();
                    this.#set(end ?? this.#part + step * (event.shiftKey ? 0.01 : 0.05), true);
                }
            };
        }

        get min() {
            return Number(this.getAttribute("min") ?? 0);
        }

        get max() {
            return Number(this.getAttribute("max") ?? 1);
        }

        get rest() {
            return Number(this.getAttribute("rest"));
        }

        get held() {
            return this.hasAttribute("data-held");
        }

        partOf(value) {
            return clamp((Number(value) - this.min) / (this.max - this.min || 1));
        }

        get value() {
            const step = Number(this.getAttribute("step") ?? 0);
            const value = this.min + this.#part * (this.max - this.min);

            return step ? Number((Math.round(value / step) * step).toFixed(6)) : value;
        }

        /** A value from the shared data does not pull it out of the person's hand. */
        set value(value) {
            if (!this.held) {
                this.#part = this.partOf(value);
                this.#glide();
            }
        }

        #set(part, last = false) {
            this.#part = clamp(part);
            this.#glide();
            this.dispatchEvent(new Event("input", { bubbles: true }));

            if (last) {
                this.dispatchEvent(new Event("change", { bubbles: true }));
            }
        }

        #drag(event) {
            if (event.button !== 0) {
                return;
            }

            const box = this.getBoundingClientRect();
            const across = this.hasAttribute("across");
            const length = this.travel(across ? box.width : box.height);
            const rest = this.hasAttribute("rest") ? this.partOf(this.rest) : null;
            let last = across ? event.clientX : event.clientY;
            // Where the hand is: the control may stand still in the catch while the hand goes on.
            let hand = this.#part;

            this.setPointerCapture(event.pointerId);
            this.dataset.held = "";
            this.focus({ preventScroll: true });

            this.onpointermove = (next) => {
                const now = across ? next.clientX : next.clientY;

                hand += ((across ? now - last : last - now) / length) * (next.shiftKey ? 0.2 : 1);
                last = now;

                const caught = rest !== null && Math.abs(hand - rest) < 0.018;

                if (caught && this.#part !== rest) {
                    navigator.vibrate?.(6);
                }

                this.#set(caught ? rest : hand);
            };

            this.onpointerup = this.onpointercancel = () => {
                this.onpointermove = this.onpointerup = this.onpointercancel = null;
                delete this.dataset.held;
                this.dispatchEvent(new Event("change", { bubbles: true }));
            };
        }

        #glide() {
            if (this.#moving || !this.isConnected) {
                return;
            }

            this.#moving = true;
            kit.frame((now, passed) => {
                const gap = this.#part - this.#shown;
                // In the hand it follows at once, else it glides.
                const ease = kit.still ? 1 : 1 - (this.held ? 0.94 : 0.988) ** passed;

                this.#shown = Math.abs(gap) < 0.0008 ? this.#part : this.#shown + gap * ease;
                this.#draw();
                this.#moving = this.isConnected && this.#shown !== this.#part;

                return this.#moving;
            });
        }

        #draw() {
            this.style.setProperty("--at", this.#shown.toFixed(4));
            this.ariaValueNow = this.value.toFixed(3);
            this.ariaValueText = this.format(this.value);
            this.dataset.words = this.ariaValueText;
        }
    }

    class Fader extends Control {
        inside = "<i></i><b></b>";
        travel = (length) => length - 30;
    }

    class Dial extends Control {
        inside =
            '<svg viewBox="0 0 48 48"><path d="M12.7 37.3A17 17 0 1 1 35.3 37.3" pathLength="100"/><path d="M12.7 37.3A17 17 0 1 1 35.3 37.3" pathLength="100"/></svg><b></b>';
        travel = () => 150;
    }

    customElements.define("pi-fader", Fader);
    customElements.define("pi-dial", Dial);
})();
