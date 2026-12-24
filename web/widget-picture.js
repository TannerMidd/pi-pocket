// What a widget looked like when it was last open here: a still copy of its page for the library, as a widget that its
// scripts draw has nothing to show without them. It is only HTML and styles: no script, no address, and nothing that is
// in a field. Kept on this device for this person (IndexedDB, or only in this tab where the server allows no device
// cache), and gone at sign-out. The library draws it in the same frame as any preview, which runs and loads nothing.
import { store } from "./store.js";

const NAME = "pocket-widget-pictures";
const OPEN_MS = 1000;
/** A larger page keeps no copy. */
const LONGEST = 400_000;
/** The copies used longest ago go first. */
const MOST = 60;

/** The copies of this tab, by person and widget: `{ owner, id, version, width, html, at }`. */
const pictures = new Map();
/** The open widgets: how to ask each one's page for a copy (`widget-layer.js`). */
const cameras = new Map();
let opening;

const keyOf = (id) => `${store.state.me?.id}:${id}`;
const onDevice = () => store.state.server?.deviceCache === true && typeof indexedDB !== "undefined";

function database() {
    opening ??= new Promise((resolve, reject) => {
        const request = indexedDB.open(NAME, 1);

        setTimeout(() => reject(new Error("The widget pictures did not open")), OPEN_MS);
        request.onupgradeneeded = () => request.result.createObjectStore("pictures");
        request.onerror = () => reject(request.error);

        request.onsuccess = () => {
            request.result.onversionchange = () => {
                request.result.close();
                opening = undefined;
            };

            resolve(request.result);
        };
    }).catch((error) => {
        opening = undefined;

        throw error;
    });

    return opening;
}

/** Run `action` on the kept copies. A browser that refuses keeps nothing: a copy is only something nice to have. */
async function onDisk(mode, action) {
    try {
        const pile = (await database()).transaction("pictures", mode).objectStore("pictures");
        const request = action(pile);

        return await new Promise((resolve) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => resolve(undefined);
        });
    } catch {
        return undefined;
    }
}

/** Make a page's copy safe and small: the page wrote it, so nothing of it is trusted. "" when it shows nothing. */
export function stillOf(source) {
    const page = new DOMParser().parseFromString(source, "text/html");
    const { body } = page;
    const kit = page.querySelector('meta[name="pocket-kit"][content="1"]') !== null;

    // The app gives the kit's style and the colors of now (`InertPage`), so they are not in the copy.
    for (const each of page.querySelectorAll(
        "script, noscript, template, meta, base, link, title, iframe, frame, object, embed, portal, #pocket-kit",
    )) {
        each.remove();
    }

    for (const each of page.querySelectorAll("style")) {
        if (each.textContent.startsWith("@layer pocket{:root{")) {
            each.remove();
        }
    }

    // What a person wrote is theirs, also where the page itself put it into the field.
    for (const each of page.querySelectorAll("textarea, [contenteditable]")) {
        each.textContent = "";
    }

    for (const each of page.querySelectorAll(
        "input:not([type=button], [type=submit], [type=reset])",
    )) {
        each.removeAttribute("value");
    }

    for (const each of page.querySelectorAll("*")) {
        for (const { name, value } of [...each.attributes]) {
            if (
                /^(on|srcdoc$|srcset$|ping$|action$|formaction$|autofocus$)/i.test(name) ||
                (/(^|:)(href|src|data|poster)$/i.test(name) && !/^(data:image\/|#)/i.test(value))
            ) {
                each.removeAttribute(name);
            }
        }
    }

    if (!body || (body.textContent.trim() === "" && body.children.length === 0)) {
        return "";
    }

    const root = page.createElement("html");

    // Nothing in it moves.
    root.dataset.motion = "reduced";

    for (const name of ["class", "data-place"]) {
        if (page.documentElement.hasAttribute(name)) {
            root.setAttribute(name, page.documentElement.getAttribute(name));
        }
    }

    const styles = [...page.head.querySelectorAll("style")].map((each) => each.outerHTML).join("");

    return `<!doctype html>${kit ? '<meta name="pocket-kit" content="1">' : ""}${root.outerHTML.replace("</html>", "")}${styles}${body.outerHTML}`;
}

/** An open widget can give a copy of its page: `take()` resolves to `{ html, width, version }`, or null. */
export function openCamera(id, take) {
    cameras.set(id, take);

    return () => {
        if (cameras.get(id) === take) {
            cameras.delete(id);
        }
    };
}

/** Copy the page of an open widget now, and keep it. */
export async function takePicture(id) {
    const key = keyOf(id);
    const owner = store.state.me?.id;
    const shot = await cameras.get(id)?.();

    // The account can change while the page answers.
    if (!shot || !owner || key !== keyOf(id) || shot.html.length > LONGEST) {
        return;
    }

    const html = stillOf(shot.html);

    if (html === "") {
        return;
    }

    const picture = { owner, id, version: shot.version, width: shot.width, html, at: Date.now() };

    pictures.delete(key);
    pictures.set(key, picture);

    if (pictures.size > MOST) {
        pictures.delete(pictures.keys().next().value);
    }

    if (onDevice()) {
        await onDisk("readwrite", (pile) => pile.put(picture, key));
    }
}

/** The last copy of a widget, a fresh one if it is open. */
export async function pictureOf(id) {
    const key = keyOf(id);

    await takePicture(id);

    return (
        pictures.get(key) ??
        (onDevice() ? await onDisk("readonly", (pile) => pile.get(key)) : undefined)
    );
}

/** Keep only the copies of this person's widgets that are in `ids`, their library now, and the newest of those. */
export async function keepPictures(ids) {
    const owner = store.state.me?.id;
    const known = new Set(ids);
    const stays = ({ owner: whose, id }) => whose === owner && known.has(id);

    for (const [key, picture] of pictures) {
        if (!stays(picture)) {
            pictures.delete(key);
        }
    }

    if (typeof indexedDB === "undefined") {
        return;
    }

    if (!onDevice()) {
        await onDisk("readwrite", (pile) => pile.clear());

        return;
    }

    const all = (await onDisk("readonly", (pile) => pile.getAll())) ?? [];
    const kept = all.filter(stays).sort((a, b) => b.at - a.at);

    for (const each of all) {
        if (!stays(each) || kept.indexOf(each) >= MOST) {
            await onDisk("readwrite", (pile) => pile.delete(`${each.owner}:${each.id}`));
        }
    }
}

addEventListener("pocket:signedOut", () => {
    pictures.clear();
    cameras.clear();

    if (typeof indexedDB !== "undefined") {
        void onDisk("readwrite", (pile) => pile.clear());
    }
});
