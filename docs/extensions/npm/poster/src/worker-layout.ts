export {};

self.onmessage = async ({ data: [r, g, b] }: MessageEvent<number[]>) => {
    const palette = await fetch(new URL("./palette.json", import.meta.url)).then((r) => r.json());
    const [red, green, blue] = [r, g, b].map((v) =>
        v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4,
    );
    const luminance = red * 0.2126 + green * 0.7152 + blue * 0.0722;

    self.postMessage({
        color: luminance > 0.179 ? palette.dark : palette.light,
        background: "rgb(" + [r, g, b] + ")",
    });
};
