/** `host.gallery`: the extension gallery, each step for the owner whose live request asks for it. */
import type { Gallery, WebRequest } from "../../../types/pocket.d.ts";
import type { PocketApp } from "../app.ts";

export function galleryApi(app: PocketApp): Gallery {
    const { gallery } = app;
    const owner = (request: WebRequest) => app.webs.request(request, "owner");

    /** The gallery, once the request is the owner's. */
    const asked = (request: WebRequest) => {
        owner(request);

        return gallery;
    };

    return Object.freeze({
        listing: async (request, fresh) => asked(request).listing(fresh === true),
        installed: async (request) => asked(request).installed(),
        reach: async (request) => asked(request).reach(),
        source: async (request, name) => asked(request).source(name, request.signal),
        install: async (request, name, pin) => asked(request).install(name, pin, request.signal),
        updatePreview: async (request, name) => asked(request).updatePreview(name, request.signal),
        update: async (request, name, pin, enabled) =>
            asked(request).update(name, pin, enabled, request.signal),
        uninstall: async (request, name) => gallery.uninstall(owner(request), name),
        review: async (request, name) => asked(request).review(name),
        share: async (request, file) => asked(request).share(file),
        shareTheme: async (request, id) => asked(request).shareTheme(id),
        settings: async (request) => asked(request).settings(),
        setIndex: async (request, address) => asked(request).setIndex(address),
        check: () => gallery.check(),
    } satisfies Gallery);
}
