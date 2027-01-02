export {};

self.onmessage = async ({ data }: MessageEvent<string>) => {
    const { default: init, PhotonImage, invert } = await import("@silvia-odwyer/photon");

    await init();
    const rgb = data
        .slice(1)
        .match(/../g)!
        .map((s) => parseInt(s, 16));
    const pixel = new PhotonImage(Uint8Array.from([...rgb, 255]), 1, 1);

    try {
        invert(pixel);
        self.postMessage(Array.from(pixel.get_raw_pixels().slice(0, 3)));
    } finally {
        pixel.free();
    }
};
