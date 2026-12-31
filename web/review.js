import { h } from "preact";
import { flowFor, REVIEW } from "./protected-layout.js";
import { screenBody, screenRows } from "./screen-view.js";
import { CORE_SCREENS } from "./screens.js";
import { store } from "./store-state.js";
import { chooseViews, screenChoicesOf } from "./view-choices.js";
import { hasView, viewRules } from "./views.js";

export { flowFor };

/** Read the accepted copy. No access to a module, markup, facts, decisions or text. */
export function reviewStyle(flow) {
    const layout = flow && viewRules(REVIEW)?.data.layout;

    return layout && (layout.default || layout[flow]) && { ...layout.default, ...layout[flow] };
}

// The closed vocabulary maps only to host styles. There is no rule that hides, moves or disables
// a required control. Synthetic clicks are not a way to operate the new presentation.
export function reviewProps(flow) {
    const style = reviewStyle(flow) || (flow && hasView(REVIEW) && {});

    return style
        ? {
              "data-review": flow,
              "data-review-frame": style.frame,
              "data-review-density": style.density,
              "data-review-actions": style.actions,
              onClickCapture(event) {
                  if (!event.isTrusted) {
                      event.preventDefault();
                      event.stopPropagation();
                  }
              },
          }
        : {};
}

export function ResetReview({ flow }) {
    if (!flow || !(reviewStyle(flow) || hasView(REVIEW))) {
        return null;
    }

    const slots = screenChoicesOf(REVIEW);

    return slots.length
        ? h(
              "button",
              {
                  type: "button",
                  class: "button small sheet-reset",
                  "aria-label": "Reset review layout",
                  onClick: () => chooseViews(Object.fromEntries(slots.map((slot) => [slot, null]))),
              },
              "Reset",
          )
        : null;
}

/** A replaceable navigator, always separate from the actual review. An entry only opens a
 * destination or scrolls there. No host review node, form, confirmation or decision is a part. */
export function directory(flow, entries, original, { instance, current, close }) {
    if (!hasView(REVIEW)) {
        return original;
    }

    const { title } = CORE_SCREENS[REVIEW];

    return screenBody(CORE_SCREENS[REVIEW], () => original, {
        module: "core",
        kind: "panel",
        id: "review",
        title,
        instance,
        current,
        close,
        describe() {
            const rows = screenRows(
                "entry",
                entries,
                ({ id, label, group = "", detail = "", current = false }) => ({
                    id,
                    label,
                    group,
                    detail,
                    current: Boolean(current),
                }),
            );

            return {
                model: { flow, entries: rows.list },
                actions: { visit: (id) => rows.find(id)?.visit() },
            };
        },
    });
}

/** Navigate among fixed sections of the host review, never into a form field. */
export function reviewIndex(flow, sections, root, close) {
    const sheet = store.state.sheet;

    const cards = flow === "approval" && !sheet ? store.state.view.approvals : null;

    if (
        (!sheet && !cards) ||
        !sections.length ||
        (!hasView(REVIEW) && reviewStyle(flow)?.navigation !== "index")
    ) {
        return null;
    }

    const entries = sections.map(([id, label]) => ({
        id,
        label,
        visit() {
            const node = root.current?.querySelector(`[data-review-section="${id}"]`);

            if (node?.localName === "details") {
                node.open = true;
            }

            node?.scrollIntoView({ block: "nearest" });
            node?.querySelector("summary")?.focus({ preventScroll: true });
        },
    }));
    const plain =
        reviewStyle(flow)?.navigation === "index" &&
        entries.map(({ id, label, visit }) =>
            h("button", { key: id, type: "button", class: "button small", onClick: visit }, label),
        );

    return h(
        "nav",
        { class: "review-index", "aria-label": "Review sections" },
        directory(flow, entries, plain, {
            instance: cards ?? sheet,
            current: () =>
                store.state.sheet === sheet &&
                (!cards || store.state.view.approvals === cards) &&
                !store.state.auth &&
                !store.state.launcher,
            close,
        }),
    );
}
