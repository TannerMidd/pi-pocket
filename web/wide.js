// Where the rail stands at the side, with the session list beside the conversation: from 960px, and from 600px on a touch
// screen that is tall enough too (a tablet, a phone unfolded). Style.css and the files beside it write the same query.

/**
 * A large touch screen: a window taller than a phone on its side, or a device that is large both ways, whose window an
 * open keyboard can make that short. The device's size alone is not enough: an iPhone Duo reports its closed screen in
 * every pose.
 */
export const TOUCH_WIDE_QUERY =
    "(min-width: 600px) and (pointer: coarse) and ((min-height: 501px) or ((min-device-width: 600px) and (min-device-height: 600px)))";

export const TOUCH = matchMedia("(pointer: coarse)");
export const TOUCH_WIDE = matchMedia(TOUCH_WIDE_QUERY);
export const WIDE = matchMedia(`(min-width: 960px), ${TOUCH_WIDE_QUERY}`);

/** Large, but too narrow for the list and the conversation side by side (a tablet held upright): the list opens over it. */
export const LIST_OVER = matchMedia(`(max-width: 839px) and ${TOUCH_WIDE_QUERY}`);
