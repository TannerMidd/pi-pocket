// Home: the welcome beside the session list, or the list itself where it does not stand beside. Another module can take
// the place of either: `pocket.contribute("home", …)`, or `pocket.contribute("pocket-home.welcome", …)` for the welcome
// alone, which gets Home's `model` and `actions`.
import { createKit } from "./kit.js";
import { createWelcome } from "./welcome.js";

export const pocketApi = 2;

export default async function setup(pocket) {
    const { html } = pocket;
    const kit = createKit(pocket);

    // It is the first screen, so it waits for its look. Until then, and without it, the app shows its own plain one. An
    // app from before `style` said so answers nothing.
    if ((await pocket.style("home.css")) === false) {
        return;
    }

    const welcome = pocket.definePoint("welcome", {
        mode: "slot",
        title: "Welcome",
        default: createWelcome(pocket, kit),
    });

    function Page({ model, actions, parts, BuiltIn }) {
        const { beside } = kit.useHome();
        const Welcome = pocket.usePoint(welcome.id);

        if (beside) {
            return html`<${Welcome}
                model=${model}
                actions=${actions}
                fallback=${html`<${BuiltIn} />`}
            />`;
        }

        return html`<div class="home-list" data-part="home-list">
            ${!model.wide && html`<${parts.Shortcuts} />`}
            <${parts.List} />
        </div>`;
    }

    pocket.contribute("home", { id: "page", title: "Home", component: Page });
}
