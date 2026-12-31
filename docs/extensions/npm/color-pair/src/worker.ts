// This module runs in a dedicated worker, not in the page's global scope.
export {};

async function negative(hex: string) {
    // Only a click loads the JS chunk and its module-relative WebAssembly file.
    const { default: init, PhotonImage, invert } = await import("@silvia-odwyer/photon");

    await init();
    const rgba = Uint8Array.from(hex.slice(1).match(/../g)!.concat("ff"), (s) => parseInt(s, 16));
    const pixel = new PhotonImage(rgba, 1, 1);

    try {
        invert(pixel);
        const rgb = pixel.get_raw_pixels().slice(0, 3);

        return "#" + Array.from(rgb, (n) => n.toString(16).padStart(2, "0")).join("");
    } finally {
        pixel.free();
    }
}

self.onmessage = async ({ data }: MessageEvent<string>) => {
    try {
        self.postMessage(await negative(data));
    } catch {
        self.postMessage(null);
    }
};
