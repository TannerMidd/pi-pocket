import type { DesignBundle } from "./artifacts.ts";

/** Dimensions and input validation shared by the isolated renderer and its callers. */
export const VIEWPORTS = {
    mobile: { width: 390, height: 844 },
    tablet: { width: 820, height: 1180 },
    desktop: { width: 1920, height: 1080 },
} as const;

export type ViewportName = keyof typeof VIEWPORTS;
export type TweakValues = Record<string, string | number | boolean>;
export type DesignAction = { type: "hover" | "click" | "focus"; selector: string };
export type DesignViewport = { width: number; height: number };

/** The default slide size of a deck, as the canvas lays slides out. */
export const SLIDE_SIZE: DesignViewport = { width: 1920, height: 1080 };

/** A `pocket-slide-size` value (`WxH`, each 320 to 3840), or the default for anything else. */
export function parseSlideSize(value: string): DesignViewport {
    const match = /^\s*(\d{3,4})\s*[x×]\s*(\d{3,4})\s*$/i.exec(value);

    if (match === null) {
        return SLIDE_SIZE;
    }

    const width = Number(match[1]);
    const height = Number(match[2]);

    if (width < 320 || height < 320 || width > 3840 || height > 3840) {
        return SLIDE_SIZE;
    }

    return { width, height };
}

export function tweakValues(value: unknown): TweakValues {
    if (value === undefined || value === null) {
        return {};
    }

    if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Tweaks must be an object of names and values.");
    }

    const entries = Object.entries(value);

    if (entries.length > 40) {
        throw new Error("Tweaks can set up to 40 values.");
    }

    const out: TweakValues = {};

    for (const [name, item] of entries) {
        if (name.length === 0 || name.length > 80) {
            throw new Error("A tweak name is 1 to 80 characters.");
        }

        if (
            !(typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) &&
            !(typeof item === "string" && item.length <= 200)
        ) {
            throw new Error(
                `Tweak ${name} needs a string (up to 200 characters), number, or boolean.`,
            );
        }

        out[name] = item;
    }

    return out;
}

export function designActions(value: unknown): DesignAction[] {
    if (value === undefined || value === null) {
        return [];
    }

    if (!Array.isArray(value) || value.length > 10) {
        throw new Error("Actions must be a list of up to 10 steps.");
    }

    return value.map((item, index) => {
        const { type, selector } = (item ?? {}) as { type?: unknown; selector?: unknown };

        if (
            (type !== "hover" && type !== "click" && type !== "focus") ||
            typeof selector !== "string" ||
            selector.length === 0 ||
            selector.length > 300
        ) {
            throw new Error(
                `Action ${index + 1} needs a type (hover, click, or focus) and a selector of up to 300 characters.`,
            );
        }

        return { type, selector };
    });
}

export function viewportOf(value: string | DesignViewport = "desktop"): DesignViewport {
    if (typeof value === "string") {
        if (Object.hasOwn(VIEWPORTS, value)) {
            return VIEWPORTS[value as ViewportName];
        }

        const match = /^(\d{3,4})x(\d{3,4})$/.exec(value);

        if (match === null) {
            throw new Error("Viewport must be mobile, tablet, desktop, or WIDTHxHEIGHT.");
        }

        value = { width: Number(match[1]), height: Number(match[2]) };
    }

    if (
        !Number.isInteger(value.width) ||
        !Number.isInteger(value.height) ||
        value.width < 320 ||
        value.width > 2560 ||
        value.height < 240 ||
        value.height > 2560
    ) {
        throw new Error("Viewport must be 320–2560 pixels wide and 240–2560 pixels tall.");
    }

    return { ...value };
}

/** An isolated, temporary page. No connection, profile, browser credentials or arbitrary CDP requests. */
export interface DesignPage {
    readonly errors: string[];
    readonly failedRequests: string[];
    readonly mainExecutionContextId: number | null;
    setBindingHandler(
        handler: ((name: string, payload: string, executionContextId?: number) => void) | undefined,
    ): void;
    setNavigationHandler(handler: (() => void) | undefined): void;
    send(method: PageCommand, parameters: Record<string, unknown>): Promise<unknown>;
    evaluate(expression: string): Promise<unknown>;
    evaluateIsolated(expression: string): Promise<unknown>;
    load(viewport: DesignViewport, options?: { scale?: number; page?: string }): Promise<void>;
    setScale(viewport: DesignViewport, scale?: number): Promise<void>;
    settle(): Promise<void>;
    applyView(view?: {
        colorScheme?: "light" | "dark";
        theme?: string;
        forceTheme?: boolean;
        tweaks?: TweakValues;
    }): Promise<void>;
    applyTweakDelta(values: Record<string, string | number | boolean | null>): Promise<void>;
    act(actions: DesignAction[]): Promise<string[]>;
    screenshot(viewport: DesignViewport, fullPage?: boolean, preview?: boolean): Promise<string>;
    viewportScreenshot(): Promise<string>;
    isDeck(): Promise<boolean>;
    slideSize(): Promise<DesignViewport>;
    pdf(viewport?: DesignViewport): Promise<string>;
    slides(): Promise<string[]>;
    showSlide(slide: number, viewport?: DesignViewport): Promise<void>;
}
export type PageCommand =
    | "Input.dispatchMouseEvent"
    | "Input.dispatchKeyEvent"
    | "Input.insertText"
    | "Runtime.addBinding"
    | "Page.addScriptToEvaluateOnNewDocument";
export interface DesignAuxiliaryPageHandle {
    readonly page: DesignPage;
    close(): Promise<void>;
}
export interface DesignBrowserHandle extends DesignAuxiliaryPageHandle {
    openAuxiliaryPage?(signal?: AbortSignal): Promise<DesignAuxiliaryPageHandle>;
    adoptAuxiliaryPage?(aux: DesignAuxiliaryPageHandle): Promise<void>;
}
export type OpenSession = (
    bundle: DesignBundle,
    signal: AbortSignal,
    options?: { onClose?: () => void },
) => Promise<DesignBrowserHandle>;
export interface IsolatedRender {
    render<T>(
        bundle: DesignBundle,
        signal: AbortSignal | undefined,
        run: (page: DesignPage) => Promise<T>,
    ): Promise<T>;
}
