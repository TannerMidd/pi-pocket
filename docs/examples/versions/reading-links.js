// This module need not import Reading or Shelf. It supplies only the owner's choice of destinations.
/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const notes = "screen:reading:panel:notes";
    const shelf = "screen:shelf:page:shelf";
    /** @type {import("pi-pocket").CommandBindings} */
    const data = {
        bindings: [
            { from: "core:find", to: notes, when: { surface: "places" } },
            { from: shelf, to: notes },
            { from: notes, to: shelf, when: { surface: "launcher" } },
        ],
    };

    pocket.contribute("screen:core:panel:launcher", {
        id: "reading",
        title: "Reading notes from Find and Shelf, help from Reading notes",
        data,
    });
}
