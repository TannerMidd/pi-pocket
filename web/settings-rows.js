// A section in an existing sheet. Each contributor has its own boundary, not the sheet's. A failed row cannot
// remove its neighbors. Only safe mode substitutes plain controls for the modules it deliberately skips.
import { safeMode } from "./safe-mode.js";
import { listViews, renderContribution } from "./views.js";

export function settingsRows(section, describe = () => ({}), recovery = () => null) {
    if (safeMode()) {
        return recovery();
    }

    return listViews("core:settings", section).map((entry) =>
        renderContribution(
            entry,
            () => null,
            () => {
                const data = describe();

                return { ...data, model: { ...data.model, section } };
            },
        ),
    );
}
