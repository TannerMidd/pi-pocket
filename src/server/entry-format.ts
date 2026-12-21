/**
 * What Pi Pocket writes into stored conversations: the kinds of its own entries, and the markers it puts into message
 * text. Stored entries and the web app depend on these exact values: never change them.
 */

/** How a file sent along with a message starts (`<file name="path">`): such parts show as the file's name only. */
export const FILE_BLOCK = '<file name="';
/**
 * How what Pi Pocket adds to a message for the model only starts (`<pocket-context …>`), such as where a passage asked
 * about came from: after the message's first part, such parts never show to people.
 */
export const CONTEXT_BLOCK = "<pocket-context";
/** The entry kind of a note about what a person did (`Commands.note`). */
export const NOTE_ENTRY = "pocket.note";
/** A user input with server-validated upload references. */
export const UPLOAD_INPUT = "pocket.upload-input";
/** The entry kind of a turn note (`turn-notes.ts`): not the person's words. */
export const TURN_NOTE_ENTRY = "pocket.turn-note";

/** The entry kind of a value a Saved Widget Thing sent to a conversation (`things.ts`, `pi.send`). */
export const WIDGET_SEND_ENTRY = "pocket.widget-send";

/** What a widget send carries: the Thing, its name and version, the value as compact JSON, and who sent it. */
export type WidgetSendData = {
    thing: string;
    name: string;
    version: number;
    json: string;
    by: string;
    byName: string;
};

function xmlAttribute(value: string): string {
    return value.replace(/[&<>"']/g, (char) => {
        switch (char) {
            case "&":
                return "&amp;";
            case "<":
                return "&lt;";
            case ">":
                return "&gt;";
            case '"':
                return "&quot;";
            default:
                return "&apos;";
        }
    });
}

/** The model-facing text of a widget send: a `widget-send` tag the widget cannot close with its value. */
export function widgetSendTag(data: WidgetSendData): string {
    const json = data.json.replace(/</g, "\\u003c");

    return `<widget-send widget="${xmlAttribute(data.thing)}" name="${xmlAttribute(data.name)}" version="${data.version}">${json}</widget-send>`;
}

export type TurnNoteData = { source: string; text: string };

/** The speaker prefix Pi Pocket adds to messages when several people share the server. */
export const FROM_PREFIX = /^\[from: ([^\]\n]{1,60})\] /;

/** What separates a message from the list of files attached to it. The web app splits messages on it too. */
export const ATTACHMENTS_HEADING = "\n\nAttached files (saved on the server):\n";

/**
 * A message shown to people (its speaker taken off) in two: what they wrote, and the list of attached files if any. One
 * of files alone sent before 0.14.0 has the heading without the blank line before it.
 */
export function splitAttachments(text: string): [written: string, files: string | undefined] {
    const whole = text.startsWith(ATTACHMENTS_HEADING.trimStart()) ? `\n\n${text}` : text;
    const [written = "", files] = whole.split(ATTACHMENTS_HEADING);

    return [written, files];
}

/** The entry kind of a command someone ran. */
export const SHELL_ENTRY = "pocket.shell";

/**
 * The entry kind that ends a session continued from Pi in the terminal: what comes before it is Pi's. It gives the model
 * nothing; it carries the context edits Pi had made to that history.
 */
export const FROM_PI_ENTRY = "pocket.from-pi";

/** What that entry holds: the Pi session's id, its title, and its file. */
export type FromPiData = { session: string; title: string; file: string };
/** The entry kind of an extension command's card: text for the people here, never in Pi's context. */
export const COMMAND_ENTRY = "pocket.extension-command";

export type CommandData = {
    command: string;
    by: string;
    name: string;
    output: string;
    taskId: number;
    /** Only the end of a longer output is kept. */
    clipped?: boolean;
};

/** What a command's entry holds. */
export type ShellData = {
    command: string;
    by: string;
    name: string;
    /** Pi sees this command and its output. */
    context: boolean;
    output: string;
    /** Absent when the command did not get to exit. */
    code?: number;
    status: "done" | "timeout" | "failed" | "interrupted" | "stopped";
    /** The output was longer: this is its end. */
    clipped?: boolean;
    taskId: number;
};
