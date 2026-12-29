// The user chooses whether a thought opens. Only the open display has a Words mount. With Show thinking off,
// the original hand-opened line stays in the app. Never offer that line, a redaction or a partial entry to a point.
import { prefs } from "./theme.js";
import { renderView } from "./views.js";

export const THOUGHT = "pocket-transcript.thought";

export function drawThought(
    { conversationId, block, part, label, streaming, open, opening, toggle, words },
    original,
) {
    if (prefs().showThinking === "off" || block?.redacted || block?.partial) {
        return original();
    }

    return renderView(THOUGHT, original, () => ({
        model: { conversationId, part, label, streaming, open, opening: Boolean(opening) },
        actions: { toggle },
        parts: {
            ...(part === "Step" && { Label: () => label }),
            ...(open && { Words: words }),
        },
        required: [...(part === "Step" ? ["Label"] : []), ...(open ? ["Words"] : [])],
    }));
}
