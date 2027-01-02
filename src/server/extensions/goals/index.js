// Done when, in the message box: `/until npm test`. The bar that shows the goal is pocket-progress's, so a goal from
// before this was turned off still shows, and can still be dropped.
export const pocketApi = 2;

export default function setup(pocket) {
    const goals = () => pocket.use("core:goals");

    pocket.launcher({
        id: "until",
        label: "Done when",
        // It needs a command, which only the person knows: the launcher has no row for it, and its key puts the start of
        // `/until` in an empty message box, to finish and send. The app leaves a box with words in it alone.
        listed: false,
        available: () => goals().available(),
        run: () => pocket.insertText("/until ", { inline: true }),
        slash: {
            name: "until",
            args: "<command>",
            description: "Pi keeps going until a check passes, such as npm test (5 checks at most)",
            async run(command) {
                if (command === "") {
                    throw new Error("Say which command has to pass, such as /until npm test.");
                }

                await goals().set(command);
                pocket.notify(
                    "info",
                    `Pi keeps going until ${command} passes, checked after each answer.`,
                );
            },
        },
    });
}
