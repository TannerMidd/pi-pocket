// Helper for mutations that leave errors to the app’s notices. Reads show their own inline error.
export function kit(pocket) {
    return {
        ...pocket.use("core:automations").ui,
        attempt: async (run) => {
            try {
                return await run();
            } catch (error) {
                pocket.notify("error", error.message);
            }
        },
    };
}
