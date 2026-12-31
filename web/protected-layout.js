// A closed vocabulary, not HTML, arbitrary CSS, a template, or a callback. Nothing is evaluated
// with the facts being reviewed. Only the host decides which controls and facts a review needs.
export const REVIEW = "screen:core:panel:review";
export const FLOWS = Object.freeze({
    account: ["name", "people", "invite"],
    signin: ["auth", "providers"],
    approval: ["trust"],
    spend: ["spend"],
    recovery: [],
    sharing: ["artifact-share", "widget-share", "record-share", "gallery-share"],
    extensions: [
        "extensions",
        "extension-detail",
        "gallery",
        "gallery-entry",
        "gallery-source",
        "gallery-update",
    ],
    destructive: ["widget-delete", "reset", "worktree"],
});

export const flowFor = (type) => Object.keys(FLOWS).find((flow) => FLOWS[flow].includes(type));

const choices = {
    frame: ["plain", "inset", "rail"],
    density: ["normal", "roomy"],
    actions: ["row", "stack"],
    navigation: ["plain", "index"],
};
const presentation = {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(
        Object.entries(choices).map(([key, values]) => [key, { enum: values }]),
    ),
};

export const REVIEW_SCHEMA = {
    type: "object",
    minProperties: 1,
    additionalProperties: false,
    properties: Object.fromEntries(
        ["default", ...Object.keys(FLOWS)].map((flow) => [flow, presentation]),
    ),
};

function object(value) {
    return value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

export function readReview(value) {
    if (!object(value) || !Object.keys(value).length) {
        throw new Error("layout needs a protected flow or default");
    }

    const result = {};

    for (const [flow, spec] of Object.entries(value)) {
        if (!Object.hasOwn(REVIEW_SCHEMA.properties, flow) || !object(spec)) {
            throw new Error(`Unknown review layout: ${flow}`);
        }

        for (const [key, token] of Object.entries(spec)) {
            if (!Object.hasOwn(choices, key) || !choices[key].includes(token)) {
                throw new Error(`Unknown review layout option: ${flow}.${key}`);
            }
        }

        result[flow] = Object.freeze({ ...spec });
    }

    return Object.freeze(result);
}

// An explicit copy for this tab, not a view choice or an account. No module loads at sign-in.
// Only the three appearance tokens may cross the boundary. Revalidate even our own storage.
const SIGN_IN = "pocket.signin.layout";

export function signInLayout() {
    try {
        const saved = sessionStorage.getItem(SIGN_IN);

        return saved ? readReview({ signin: JSON.parse(saved) }).signin : null;
    } catch {
        return null;
    }
}

export function keepSignIn(layout) {
    try {
        if (layout) {
            const { frame, density, actions } = layout;

            sessionStorage.setItem(SIGN_IN, JSON.stringify({ frame, density, actions }));
        } else {
            sessionStorage.removeItem(SIGN_IN);
        }

        return true;
    } catch {
        return false;
    }
}
