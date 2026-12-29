// Done when, in the message box: `/until npm test`. The bar that shows the goal is pocket-progress's, so a goal from
// before this was turned off still shows, and can still be dropped.
export const pocketApi = 2;

export default function setup(pocket) {
    const goals = () => pocket.use("core:goals");

    pocket.launcher({
        id: "until",
        label: "Done when",
        // A command with an argument that it needs: the launcher has nothing to run.
        listed: false,
        available: () => goals().available(),
        run() {},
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
