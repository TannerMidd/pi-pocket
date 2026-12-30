/**
 * The registry that the app gives Pi Durable, its host and its loader, with 1 more way to change it: `prepare` makes a
 * whole list ready. Durable's own registry publishes each `install` and `uninstall` by itself, so a change of several
 * modules would show its listeners states in between. Here the next list is built and checked by Durable in a registry of
 * its own, and then takes the place of the present one: nobody can read a mix.
 */
import { createRegistry, type Extension, type Registry } from "@earendil-works/pi-durable";

/** A whole list that Durable accepted. */
export interface NextRegistry {
    /** Hold it from now. It cannot fail, and tells nobody yet: until `tell`, the registry takes no other change. */
    swap(): void;
    /** Tell each listener once. What one throws goes to `failed`, and the others hear it all the same. */
    tell(failed: (error: unknown) => void): void;
}

export interface GroupRegistry extends Registry {
    /** Make exactly these ready, in this order. Throws on a clash, or when a task that stays would not be the same one. */
    prepare(extensions: readonly Extension[]): NextRegistry;
}

export function createGroupRegistry(): GroupRegistry {
    const listeners = new Set<() => void>();
    let current = createRegistry();
    let switching = false;

    const open = () => {
        if (switching) {
            throw new Error("The registry changes right now: do that after it.");
        }
    };

    const publish = () => {
        for (const listener of [...listeners]) {
            listener();
        }
    };

    return {
        snapshot: () => current.snapshot(),
        subscribe(listener) {
            listeners.add(listener);

            return () => void listeners.delete(listener);
        },
        install(extension) {
            open();
            current.install(extension);
            publish();
        },
        uninstall(extension) {
            open();

            const before = current.snapshot();

            current.uninstall(extension);

            // As Durable's: one that is not there tells nobody.
            if (current.snapshot() !== before) {
                publish();
            }
        },
        prepare(extensions) {
            open();

            const from = current.snapshot();
            const next = createRegistry();

            for (const extension of extensions) {
                next.install(extension);
            }

            // Work that is stored finds its task by name, and the app compares the very object: both must hold on.
            const gone = from.installed().filter((each) => !extensions.includes(each));
            const theirs = new Set(gone.flatMap((extension) => extension.tasks ?? []));
            const to = next.snapshot();

            for (const task of from.tasks()) {
                if (!theirs.has(task) && to.task(task.definition.name) !== task) {
                    throw new Error(`the task ${task.definition.name} would not stay the same`);
                }
            }

            return {
                swap() {
                    current = next;
                    switching = true;
                },
                tell(failed) {
                    try {
                        for (const listener of [...listeners]) {
                            try {
                                listener();
                            } catch (error) {
                                failed(error);
                            }
                        }
                    } finally {
                        switching = false;
                    }
                },
            };
        },
    };
}

export function canPrepare(registry: Registry): registry is GroupRegistry {
    return typeof (registry as Partial<GroupRegistry>).prepare === "function";
}
