// 2 switches in the open Find: only what people wrote, and the words typed in any order. This one starts on.
export const pocketApi = 2;

const words = { when: "any-order", then: { every: { text: "part" } }, else: { text: "part" } };

export default function setup({ contribute }) {
    contribute("screen:core:sheet:find", {
        id: "find-people",
        title: "With Only people and Any word order",
        data: {
            match: {
                toggles: [
                    { id: "people", label: "Only people" },
                    { id: "any-order", label: "Any word order", default: true },
                ],
                rule: { when: "people", then: { all: [{ role: "user" }, words] }, else: words },
            },
        },
    });
}
