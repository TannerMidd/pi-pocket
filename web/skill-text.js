// The text in which /skill: references can be typed. Keep offsets, but hide Markdown quotes and code.
export function skillText(text) {
    let fence;
    const hide = (part) => "\0".repeat(part.length);

    return text.replace(/^[^\r\n]+/gm, (line) => {
        const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);

        if (fence !== undefined) {
            if (mark?.[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) {
                fence = undefined;
            }

            return hide(line);
        }

        if (mark) {
            fence = mark[1];

            return hide(line);
        }

        if (/^ {0,3}>/.test(line)) {
            return hide(line);
        }

        // A run of backticks closes at an equally long run (or stays literal to the end of this line).
        return line.replace(/(?<!`)(`+)(?!`)(?:.*?(?<!`)\1(?!`)|.*)/g, hide);
    });
}

/** The current slash word, to replace without changing the rest of the draft. */
export function skillTokenAt(text, caret) {
    const match = /(?:^|\s)(\/[\w:-]*)$/.exec(text.slice(0, caret));

    if (!match) {
        return null;
    }

    const start = caret - match[1].length;
    const end = caret + /^[\w:-]*/.exec(text.slice(caret))[0].length;

    if (!/^(?:$|\s|[,;.!?](?=$|\s))/.test(text.slice(end)) || skillText(text)[start] !== "/") {
        return null;
    }

    return { start, end, prefix: match[1] };
}

/** The prepended skill blocks (also in older messages) and the request after them. */
export function splitSkillBlocks(text) {
    const block = /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n|$)/;
    const skills = [];
    let request = text;
    let match;

    while ((match = block.exec(request))) {
        skills.push({ name: match[1], path: match[2], body: match[3] });
        request = request.slice(match[0].length);
    }

    return { skills, request };
}
