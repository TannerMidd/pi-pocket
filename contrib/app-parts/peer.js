// Optional companion to app-parts.js. A service belongs to one setup of its browser module.
export class PeerUnavailableError extends Error {
    constructor(module) {
        super(`${module} changed or stopped`);
        this.name = "PeerUnavailableError";
        this.code = "PEER_UNAVAILABLE";
    }
}

// Read only own data properties. Looking for a method must not run a getter.
const own = (service, name) => Object.getOwnPropertyDescriptor(service, name)?.value;

/** Read again while drawing. A button drawn for one service must not act on a different one. */
export function peer(pocket, module, api, methods) {
    const service = pocket.use(module);

    if (
        !Number.isSafeInteger(api) ||
        api < 1 ||
        !service ||
        typeof service !== "object" ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(service)) ||
        own(service, "api") !== api
    ) {
        return undefined;
    }

    const bound = Object.create(null);

    for (const name of Object.keys(methods)) {
        const fn = own(service, name);

        if (typeof fn !== "function") {
            return undefined;
        }

        bound[name] = (...args) => {
            if (
                pocket.use(module) !== service ||
                own(service, "api") !== api ||
                own(service, name) !== fn
            ) {
                throw new PeerUnavailableError(module);
            }

            return Reflect.apply(fn, service, args);
        };
    }

    return Object.freeze(bound);
}
