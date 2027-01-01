/** A shared list of notes. Pi can read the open ones. */
import type { Host, Web } from "pi-pocket";

type Note = { id: string; title: string; done: boolean; at: number };

export default function setup(_host: Host, web: Web) {
    const notes = web.data.table<Note>("notes");

    web.route("GET", "notes", (request) => notes.query(request, { orderBy: ["-at"], limit: 50 }), {
        access: "view",
    });
    web.route("POST", "notes", (request) => {
        const { title } = request.body;

        if (typeof title !== "string" || !title.trim()) {
            throw web.error(400, "Give the note a title.");
        }

        return notes.put(request, { id: crypto.randomUUID(), title, done: false, at: Date.now() });
    });
}
