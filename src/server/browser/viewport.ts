/** Page sizes for the built-in browser: core has them from the file that modules use. */
export {
    presetOf,
    type Viewport,
    viewportFrom,
    type ViewportPreset,
    VIEWPORTS,
} from "../api/browser.ts";

export const clamp = (value: number, low: number, high: number) =>
    Math.min(high, Math.max(low, value));
