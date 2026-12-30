// Another way for the open Find to match: `deploy from:pi -staging`. The app runs the rule and draws the results.
export const pocketApi = 2;

export default function setup({ contribute }) {
    contribute("screen:core:sheet:find", {
        id: "find-from",
        title: "Every word, with from: and -",
        data: {
            match: {
                every: {
                    prefix: "from:",
                    then: { speaker: "start" },
                    else: {
                        prefix: "-",
                        then: { not: { text: "part" } },
                        else: { text: "part" },
                    },
                },
            },
        },
    });
}
