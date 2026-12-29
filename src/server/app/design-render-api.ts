/** Keep the transport, browser and auxiliary target IDs private. Each page can control only its own isolated target. */
import type {
    DesignAuxiliaryPageHandle,
    DesignBrowserHandle,
    DesignPage,
    IsolatedRender,
    OpenSession,
    PageCommand,
} from "../api/design-render.ts";
import type {
    DesignPage as PrivatePage,
    DesignAuxiliaryPageHandle as PrivateAuxiliary,
} from "../design/render.ts";
import type { PocketHost } from "../host.ts";
import { HttpError } from "../errors.ts";

const commands = new Set<PageCommand>([
    "Input.dispatchMouseEvent",
    "Input.dispatchKeyEvent",
    "Input.insertText",
    "Runtime.addBinding",
    "Page.addScriptToEvaluateOnNewDocument",
]);

function view(page: PrivatePage): DesignPage {
    return {
        get errors() {
            return page.errors;
        },
        get failedRequests() {
            return page.failedRequests;
        },
        get mainExecutionContextId() {
            return page.mainExecutionContextId;
        },
        setBindingHandler: page.setBindingHandler.bind(page),
        setNavigationHandler: page.setNavigationHandler.bind(page),
        send(method, params) {
            if (!commands.has(method)) {
                throw new Error("Not a page command.");
            }

            return page.send(method, params);
        },
        evaluate: page.evaluate.bind(page),
        evaluateIsolated: page.evaluateIsolated.bind(page),
        load: page.load.bind(page),
        setScale: page.setScale.bind(page),
        settle: page.settle.bind(page),
        applyView: page.applyView.bind(page),
        applyTweakDelta: page.applyTweakDelta.bind(page),
        act: page.act.bind(page),
        screenshot: page.screenshot.bind(page),
        viewportScreenshot: page.viewportScreenshot.bind(page),
        isDeck: page.isDeck.bind(page),
        slideSize: page.slideSize.bind(page),
        pdf: page.pdf.bind(page),
        slides: page.slides.bind(page),
        showSlide: page.showSlide.bind(page),
    };
}

type Transport = Pick<PocketHost, "fetchPublic">;

export function isolated(host: Transport, check: () => void): IsolatedRender {
    return {
        async render(bundle, signal, run) {
            const { withRender } = await import("../design/render.ts");

            check();

            return withRender(bundle, host, signal, async (page) => {
                check();
                const result = await run(view(page));

                check();

                return result;
            });
        },
    };
}

export function sessionOpener(host: Transport) {
    let active = 0;

    return (drive: () => Promise<void>): OpenSession =>
        async (bundle, signal, options) => {
            const { openDesignBrowser } = await import("../design/render.ts");

            await drive();

            signal.throwIfAborted();

            if (active >= 2) {
                throw new HttpError(503, "Interactive render session pool is full.");
            }

            active++;
            let closed = false;

            const release = () => {
                if (!closed) {
                    closed = true;
                    active--;
                }
            };

            try {
                const handle = await openDesignBrowser(bundle, host, signal, {
                    onClose: () => {
                        release();
                        options?.onClose?.();
                    },
                });

                try {
                    await drive();
                } catch (error) {
                    await handle.close();

                    throw error;
                }

                let current = view(handle.page);
                const auxiliary = new WeakMap<DesignAuxiliaryPageHandle, PrivateAuxiliary>();

                return {
                    get page() {
                        return current;
                    },
                    async openAuxiliaryPage(signal) {
                        const page = await handle.openAuxiliaryPage!(signal);
                        const result = { page: view(page.page), close: () => page.close() };

                        auxiliary.set(result, page);

                        return result;
                    },
                    async adoptAuxiliaryPage(aux) {
                        const page = auxiliary.get(aux);

                        if (!page) {
                            throw new Error("This page belongs to another renderer.");
                        }

                        auxiliary.delete(aux);
                        await handle.adoptAuxiliaryPage!(page);
                        current = aux.page;
                    },
                    async close() {
                        try {
                            await handle.close();
                        } finally {
                            release();
                        }
                    },
                } satisfies DesignBrowserHandle;
            } catch (error) {
                release();

                throw error;
            }
        };
}
