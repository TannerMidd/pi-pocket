// Another way for the open Find to match: `port` no longer finds "import" or "ports".
export const pocketApi = 2;

export default function setup({ contribute }) {
    contribute("screen:core:sheet:find", {
        id: "find-exact",
        title: "Whole words only",
        data: { match: { text: "word" } },
    });
}
