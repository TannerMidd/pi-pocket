// A file viewer gets bytes only on request, through the ordinary download. The file can grow after the preview,
// and an intermediary can omit Content-Length: check the size again as the bytes come in.
const MAX_BYTES = 25 * 1024 * 1024;
const tooLarge = "This file is over 25 MB. Use Download instead.";

export async function fileBytes(url, size, signal) {
    signal.throwIfAborted();

    if (size > MAX_BYTES) {
        throw new Error(tooLarge);
    }

    const response = await fetch(url, { signal, mode: "same-origin", redirect: "error" });

    if (!response.ok || Number(response.headers.get("content-length")) > MAX_BYTES) {
        await response.body?.cancel();

        throw new Error(
            response.ok ? tooLarge : `Could not read the file (HTTP ${response.status}).`,
        );
    }

    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;

    for (;;) {
        const { value, done } = await reader.read();

        if (done) {
            break;
        }

        length += value.byteLength;

        if (length > MAX_BYTES) {
            await reader.cancel();

            throw new Error(tooLarge);
        }

        chunks.push(value);
    }

    signal.throwIfAborted();
    const result = new Uint8Array(length);
    let offset = 0;

    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return result.buffer;
}
