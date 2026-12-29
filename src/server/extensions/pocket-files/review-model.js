// The files of a review in order and as a tree, and the line someone reads in it. No imports, so Node tests the tree.

/** Paths in the order the tree shows them: at each level, folders before files, each by name. */
export function treeOrder(a, b) {
    const left = a.path.split("/");
    const right = b.path.split("/");

    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const leftDir = index < left.length - 1;
        const rightDir = index < right.length - 1;

        if (leftDir !== rightDir) {
            return leftDir ? -1 : 1;
        }

        if (left[index] !== right[index]) {
            return left[index].localeCompare(right[index]);
        }
    }

    return left.length - right.length;
}

/** How many files show, and of how many: "3 files", or "1 of 3 files" while a filter leaves some out. */
export const shownCount = (shown, all) =>
    `${shown === all ? "" : `${shown} of `}${all} ${all === 1 ? "file" : "files"}`;

/** The folders and files of a list of changed paths, as a tree whose single-child folders are joined: `src/server/`. */
export function treeOf(files) {
    const root = { name: "", dirs: new Map(), files: [] };

    for (const file of files) {
        const parts = file.path.split("/");
        let node = root;

        for (const part of parts.slice(0, -1)) {
            if (!node.dirs.has(part)) {
                node.dirs.set(part, { name: part, dirs: new Map(), files: [] });
            }

            node = node.dirs.get(part);
        }

        node.files.push(file);
    }

    const join = (node) => {
        for (const [key, child] of node.dirs) {
            let each = child;

            while (each.files.length === 0 && each.dirs.size === 1) {
                const [only] = each.dirs.values();

                each = { ...only, name: `${each.name}/${only.name}` };
            }

            node.dirs.set(key, each);
            join(each);
        }
    };

    join(root);

    return root;
}

/** The line under the review's sticky header, to come back to after the rows above it change. */
export function reviewLine(review, box) {
    const x = box.left + box.width * 0.75;
    const head = document.elementFromPoint(x, box.top + 8)?.closest(".dv-head");
    const section = head?.closest(".dr-file");

    if (!section || !review.contains(section)) {
        return null;
    }

    const edge = head.getBoundingClientRect().bottom;
    const row = document.elementFromPoint(x, edge + 6)?.closest("tr.dv-row");

    if (!row || !section.contains(row)) {
        return null;
    }

    // Split pairs become two rows. Prefer the new line, or the old one for a deletion.
    const current = row.querySelector(":scope > .dv-n:not(:first-child)")?.dataset.n;
    const side = current ? ":not(:first-child)" : ":first-child";
    const number = current || row.firstElementChild?.dataset.n;

    if (!number) {
        return null;
    }

    return {
        path: section.dataset.path,
        selector: `.dv-n${side}[data-n="${number}"]`,
        offset: row.getBoundingClientRect().top - edge,
    };
}

/** Scroll `box` so that a line `reviewLine` gave is where it was. False when it is no longer drawn. */
export function restoreLine(box, top, section, line) {
    const row = section.querySelector(line.selector)?.closest("tr");

    if (!row) {
        return false;
    }

    const edge = top + section.querySelector(".dv-head").offsetHeight;
    const offset = line.offset + row.offsetHeight > 6 ? line.offset : 0;

    box.scrollTop += row.getBoundingClientRect().top - edge - offset;

    return true;
}
