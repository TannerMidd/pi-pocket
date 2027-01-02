// The layers that the app itself draws over a view: sheets, the launcher, the drawer, PiP, notices, a covering panel.
// The app names them by drawing each in `HostLayer`. A view can copy a class, a role or `aria-modal`, and not this.
import { Component } from "preact";

const layers = new Set();

/** Draws its child, and marks the child's own element (1 root) as a layer of the host's. It adds no element. */
export class HostLayer extends Component {
    componentDidMount() {
        layers.add(this);
    }

    componentWillUnmount() {
        layers.delete(this);
    }

    render({ children }) {
        return children;
    }
}

/** The element that `layer` draws now, or null: Preact's own `findDOMNode`, in its built names (`preact/compat`). */
const elementOf = (layer) => layer.__v?.__e ?? null;

/** Whether `node` is in a layer of the host's. */
export const inHostLayer = (node) => [...layers].some((layer) => elementOf(layer)?.contains(node));

const MODAL = '[aria-modal="true"], .drawer';

/** The host's layers that take the window until the person closes them: a sheet, the launcher, the drawer. */
export function openHostModals() {
    return [...layers]
        .map(elementOf)
        .filter((element) => element instanceof Element)
        .map((element) => (element.matches(MODAL) ? element : element.querySelector(MODAL)))
        .filter((modal) => modal !== null && !modal.closest("[inert]"));
}
