// 2 switches in the open Find. The app draws them and runs the rule, whoever lays out the results.
export const pocketApi = 2;

/** A look for what was typed, with its capitals or without. */
const look = (text) => ({ when: "case", then: { text, case: "exact" }, else: { text } });

export default function setup({ contribute }) {
    contribute("screen:core:sheet:find", {
        id: "find-case",
        title: "With Match case and Whole words",
        data: {
            match: {
                toggles: [
                    { id: "case", label: "Match case" },
                    { id: "words", label: "Whole words" },
                ],
                rule: { when: "words", then: look("word"), else: look("part") },
            },
        },
    });
}
