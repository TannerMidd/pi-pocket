// What a widget looked like when it was last open here: a still copy of its page for the library, as a widget that its
// scripts draw has nothing to show without them. It is only HTML and styles: no script, no address, and nothing that is
// in a field. Kept on this device for this person (IndexedDB, or only in this tab where the server allows no device
// cache), and gone at sign-out. The library draws it in the same frame as any preview, which runs and loads nothing.
import { store } from "./store.js";
import { keepsCopies, onDisk } from "./widget-copies.js";

/** A larger page keeps no copy. */
const LONGEST = 400_000;
/** The copies used longest ago go first. */
const MOST = 60;

/** The copies of this tab, by person and widget: `{ owner, id, version, width, html, at }`. */
const pictures = new Map();
/** The open widgets: how to ask each one's page for a copy (`widget-layer.js`). */
const cameras = new Map();

const keyOf = (id) => `${store.state.me?.id}:${id}`;
const onDevice = () => store.state.server?.deviceCache === true && keepsCopies();

/** What can hold an address in CSS. */
const ADDRESSES = /@import|(?:-webkit-)?image-set\(|\b(?:url|src|image)\(|\/\//gi;

/** Where the quoted text that starts at `at` ends, after its quote; the end of `css` when nothing closes it. */
function endOfText(css, at) {
    for (let end = at + 1; end < css.length; end++) {
        if (css[end] === "\\") {
            end++;
        } else if (css[end] === css[at]) {
            return end + 1;
        }
    }

    return css.length;
}

/**
 * CSS without any address: only pictures that are in the text itself (`data:image/`) and marks of the same page
 * (`url(#…)`) stay. A name can hide behind escapes, so those of letters are read first. The frame that draws the copy
 * loads nothing either; this keeps the addresses off the device too. The page wrote the text, so this reads it once from
 * start to end: a regular expression that goes back for another try can take minutes for a text made for that.
 */
export function withoutAddresses(written) {
    const css = written
        .replace(/\/\*[^]*?(?:\*\/|$)/g, "")
        .replace(/\\([0-9a-f]{1,6})\s?/gi, (all, code) => {
            const letter = String.fromCodePoint(Math.min(parseInt(code, 16), 0x10ffff));

            return /[a-z-]/i.test(letter) ? letter : all;
        })
        .replace(/\\([g-z])/gi, "$1");
    const kept = [];
    let from = 0;
    let found;

    ADDRESSES.lastIndex = 0;

    while ((found = ADDRESSES.exec(css)) !== null) {
        const word = found[0].toLowerCase();
        let at = found.index + word.length;

        kept.push(css.slice(from, found.index));

        if (word === "@import") {
            while (at < css.length && css[at] !== ";") {
                at = css[at] === '"' || css[at] === "'" ? endOfText(css, at) : at + 1;
            }

            at++;
        } else if (word === "//") {
            while (at < css.length && !/[\s"')]/.test(css[at])) {
                at++;
            }
        } else if (word === "url(") {
            while (/\s/.test(css[at] ?? "")) {
                at++;
            }

            const start = at;

            if (css[at] === '"' || css[at] === "'") {
                at = endOfText(css, at);
            }

            const close = css.indexOf(")", at);
            const address = css.slice(start, close === -1 ? css.length : close);

            at = close === -1 ? css.length : close + 1;
            // A line break ends a quoted text for the browser: what comes after it would be CSS again.
            kept.push(
                close !== -1 &&
                    /^["']?(?:data:image\/|#)/i.test(address) &&
                    !/[\n\r\f]/.test(address)
                    ? `url(${address})`
                    : "none",
            );
        } else {
            kept.push("none(");
        }

        from = ADDRESSES.lastIndex = Math.min(at, css.length);
    }

    kept.push(css.slice(from));

    return kept.join("");
}

/** Make a page's copy safe and small: the page wrote it, so nothing of it is trusted. "" when it shows nothing. */
export function stillOf(source) {
    const page = new DOMParser().parseFromString(source, "text/html");
    const { body } = page;
    const kit = page.querySelector('meta[name="pocket-kit"][content="1"]') !== null;

    // The app gives the kit's style and the colors of now (`InertPage`), so they are not in the copy.
    for (const each of page.querySelectorAll(
        "script, noscript, template, meta, base, link, title, iframe, frame, object, embed, portal, animate, set, animateMotion, animateTransform, #pocket-kit",
    )) {
        each.remove();
    }

    for (const each of page.querySelectorAll("style")) {
        if (each.textContent.startsWith("@layer pocket{:root{")) {
            each.remove();
        } else {
            each.textContent = withoutAddresses(each.textContent);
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
                /^(on|srcdoc$|srcset$|imagesrcset$|ping$|action$|formaction$|autofocus$|background$|lowsrc$|dynsrc$|cite$|longdesc$|codebase$|manifest$)/i.test(
                    name,
                ) ||
                (/(^|:)(href|src|data|poster)$/i.test(name) && !/^(data:image\/|#)/i.test(value))
            ) {
                each.removeAttribute(name);
            } else if (name === "style" || /[(\\]/.test(value)) {
                each.setAttribute(name, withoutAddresses(value));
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
    if (!shot || !owner || !keepsCopies() || key !== keyOf(id) || shot.html.length > LONGEST) {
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

// The copies on the device go with `personStorage` (`store.js`).
addEventListener("pocket:signedOut", () => {
    pictures.clear();
    cameras.clear();
});
