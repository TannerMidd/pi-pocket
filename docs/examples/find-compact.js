// Keep the real options, in keyboard order. No search logic or dependency on another drop-in.
export const pocketApi = 2;

export default function setup({ contribute, h }) {
    contribute("screen:core:sheet:find", {
        id: "compact",
        title: "Compact results",
        component({ model, parts }) {
            return model.results.length
                ? h(
                      "div",
                      {
                          role: "group",
                          "aria-label": "Compact results",
                          style: {
                              display: "grid",
                              gridTemplateColumns:
                                  "repeat(auto-fit, minmax(clamp(50%, 9.5rem, 100%), 1fr))",
                              flex: "none",
                          },
                      },
                      model.results.map(({ id }) => h(parts[`result:${id}`], { key: id })),
                  )
                : null;
        },
    });
}
