// Shared syntax only. A name says nothing about the presence, access or actions of a screen.
export const ADDRESS =
    /^screen:([A-Za-z0-9][A-Za-z0-9_-]{0,63}):(page|sheet|panel):([A-Za-z0-9][A-Za-z0-9_.:-]{0,63})$/;

export const screenTarget = (module, kind, id) => `screen:${module}:${kind}:${id}`;
export const screenAddress = (name) => typeof name === "string" && ADDRESS.exec(name);
