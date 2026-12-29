// Opening a page uses exactly the same navigation as the address bar. The server checks the address,
// who can drive this session, and who can open files on this machine.
export async function attempt(pocket, action) {
    try {
        return await action();
    } catch (error) {
        pocket.notify("error", error.message ?? String(error));
    }
}

export function navigate(pocket, id, url) {
    return attempt(pocket, async () => {
        const result = await pocket.use("core:browser").control(id, "navigate", { url });

        if (result?.error) {
            pocket.notify(
                "error",
                /CONNECTION_REFUSED/.test(result.error)
                    ? `Nothing answers at that address (${result.error}). Is the server running?`
                    : `Could not open it: ${result.error}`,
            );
        }
    });
}

/** The address as the address bar shows it: without http:// and a lone trailing slash. */
export function displayUrl(url) {
    if (!url || url === "about:blank") {
        return "";
    }

    return url.replace(/^https?:\/\//, "").replace(/^([^/?#]+)\/$/, "$1");
}
