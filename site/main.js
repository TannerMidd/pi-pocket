const menu = document.querySelector(".menu");

if (menu) {
    document.addEventListener("click", (event) => {
        if (!menu.contains(event.target) || event.target.closest("a")) {
            menu.open = false;
        }
    });
    document.addEventListener("keydown", (event) => {
        if (menu.open && event.key === "Escape") {
            menu.open = false;
            menu.querySelector("summary").focus();
        }
    });
}

for (const button of document.querySelectorAll("[data-copy]")) {
    const command = document.getElementById(button.dataset.copy);
    const status = button.nextElementSibling;
    let timeout;

    button.hidden = false;
    button.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(command.textContent.trim());
            status.textContent = "Copied";
        } catch {
            const range = document.createRange();
            const selection = window.getSelection();

            range.selectNodeContents(command);
            selection.removeAllRanges();
            selection.addRange(range);
            status.textContent = "Selected — copy manually";
        }

        clearTimeout(timeout);
        timeout = setTimeout(() => {
            status.textContent = "";
        }, 2500);
    });
}

const search = document.getElementById("search");

if (search) {
    const entries = document.querySelectorAll(".entries li");
    const results = document.getElementById("results");
    const query = document.getElementById("query");

    search.hidden = false;
    results.textContent = "Try ‘shipping’, ‘cents’ or ‘test’. Clear the search to show all turns.";

    for (const entry of entries) {
        entry.hidden = true;
    }

    function lookup() {
        const words = query.value.toLowerCase().trim().split(/\s+/);
        let hits = 0;

        for (const entry of entries) {
            const text = entry.querySelector("p").textContent.toLowerCase();

            entry.hidden = !words.every((word) => text.includes(word));

            if (!entry.hidden) {
                hits++;
            }
        }

        results.textContent = hits
            ? `${hits} ${hits === 1 ? "match" : "matches"} in this example`
            : "No matches. Try ‘shipping’, ‘cents’ or ‘test’.";
    }

    search.addEventListener("submit", (event) => {
        event.preventDefault();
        lookup();
    });
    query.addEventListener("input", lookup);
}

const viewer = document.querySelector("dialog");

if (viewer?.showModal) {
    const image = viewer.querySelector("img");

    for (const link of document.querySelectorAll("[data-zoom]")) {
        link.setAttribute("aria-haspopup", "dialog");
        link.addEventListener("click", (event) => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
                return;
            }

            event.preventDefault();
            image.alt = link.dataset.zoom || link.querySelector("img").alt;
            image.src = link.href;
            viewer.querySelector("a").href = link.href;
            viewer.showModal();
        });
    }

    viewer.addEventListener("click", (event) => {
        if (event.target === viewer) {
            viewer.close();
        }
    });
}
