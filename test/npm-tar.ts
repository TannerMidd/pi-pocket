import { gzipSync } from "node:zlib";

// Strict ustar, as npm pack writes it. The tests can also put rejected records in a package.
export function tar(files: Record<string, string | Buffer>, type = "0") {
    const chunks = [];

    for (const [path, text] of Object.entries(files)) {
        const bytes = Buffer.from(text);
        const header = Buffer.alloc(512);

        header.write(`package/${path}`);
        header.write(bytes.length.toString(8).padStart(11, "0"), 124);
        header.fill(32, 148, 156);
        header.write(type, 156);
        header.write("ustar\0", 257);
        const sum = header.reduce((a, b) => a + b, 0);

        header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
        chunks.push(header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
    }

    return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}
