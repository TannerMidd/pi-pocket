/** A reading list, version 2. The owner can share each book with individual readers. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function setup(_host: Host, web: Web) {
    const books = web.records("books", {
        scope: "app",
        grants: true,
        versions: [{ version: 1, fields: { title: "string" } }],
    });

    web.client("book-club.js", { access: "view" });
    web.route("GET", "books", books.read, { access: "view" });

    // Only the owner can see the recipients and grants, add a book or change who sees it.
    web.route("GET", "manage", async (request) => ({
        ...(await books.read(request)),
        recipients: await books.recipients(request),
    }));
    web.route("POST", "add", (request) => {
        const { revision, title } = request.body;

        if (typeof revision !== "string" || typeof title !== "string" || !title.trim()) {
            throw web.error(400, "Give a revision and a book title.");
        }

        return books.save(request, revision, [{ add: { title } }]);
    });
    web.route("POST", "share", (request) => {
        const { revision, row, user, access } = request.body;

        if (
            typeof revision !== "string" ||
            typeof row !== "string" ||
            typeof user !== "string" ||
            (access !== "read" && access !== null)
        ) {
            throw web.error(400, "Give a revision, book id, reader id and read or null.");
        }

        return books.save(request, revision, [{ grant: row, user, access }]);
    });
}
