// Static catalog, shared with offline discovery. Each flow has its own choice and local consent.
export const CONTROLS = "core:controls";
export const controlSlot = (key) => `${CONTROLS}/${key}`;
export const CONTROL_FLOWS = Object.freeze({
    approval: ["Approval card", "Title Reason Subject Choice Notice Cancel Confirm", "Shield"],
    question: ["Question card", "Title Reason Fields Notice Cancel Confirm", "Shield"],
    peek: ["Peek request", "Tool Subject Reason", "Shield"],
    call: ["Work bar request", "Tool Subject Reason", "Shield"],
    answer: ["Request buttons", "Cancel Confirm", "Shield"],
    running: ["Running board Stop", "Label", "Icon"],
    team: ["Work bar Stop", "Label", "Icon"],
    confirm: ["Board and removal confirmation", "Title Reason Cancel Confirm", "Shield"],
    "team-confirm": ["Work bar confirmation", "Title Jobs Cancel Confirm", "Icon"],
    mode: ["Send mode", "Steer Queue Interrupt", "Label"],
    mic: ["Microphone", "Icon", "Label"],
    stop: ["Stop this run", "Label", "Icon"],
    navigation: ["Navigation pins", "Mark Label Badge", "Hint"],
    account: ["Account control", "Mark Label", "Hint"],
    sharing: ["Share access", "Identity Access Remove Confirm", "Hint"],
    publish: ["Share links", "Notice Version Expiry Copy Open Help Confirm", "Icon"],
});

const reject = () => {
    throw new Error(
        "Invalid control tree: use only host fields once, then the final controls together",
    );
};

// A fresh copy, with a fixed depth and size. Never spread a provider object into DOM props,
// interpolate its text, call a supplied component or let the provider see a host node.
export function readTree(value, required, optional) {
    const left = new Set([...required, ...optional]);
    const order = [];
    let count = 0;
    let decisions;

    function read(node, depth, parent) {
        if (++count > 40 || depth > 6) {
            reject();
        }

        if (typeof node === "string") {
            if (!left.delete(node)) {
                reject();
            }

            if (node === "Cancel" || node === "Confirm") {
                if (decisions && decisions !== parent) {
                    reject();
                }

                decisions = parent;
            }

            order.push(node);

            return node;
        }

        if (
            !node ||
            typeof node !== "object" ||
            Object.getPrototypeOf(node) !== Object.prototype ||
            Object.keys(node).some((key) => !["layout", "children", "tone"].includes(key))
        ) {
            reject();
        }

        const { layout, children, tone = "plain" } = node;

        if (
            !["stack", "row", "grid", "split"].includes(layout) ||
            !["plain", "panel", "stripe", "strong", "outline"].includes(tone) ||
            !Array.isArray(children)
        ) {
            reject();
        }

        const length = children.length;
        const region = { layout, tone, children: [] };

        if (!Number.isInteger(length) || length < 1 || length > 20) {
            reject();
        }

        for (let i = 0; i < length; i++) {
            region.children.push(read(children[i], depth + 1, region));
        }

        return region;
    }

    const tree = read(value, 1);
    const last = ["Cancel", "Confirm"].filter((name) => required.includes(name));

    if (
        typeof tree === "string" ||
        required.some((name) => left.has(name)) ||
        last.some((name, index) => order.at(index - last.length) !== name)
    ) {
        reject();
    }

    return tree;
}
