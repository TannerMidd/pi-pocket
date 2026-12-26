// kit.cheer(element): a small burst from the middle of `element`, for the one moment that earns it.
(() => {
    const COLORS = ["accent", "yellow", "green", "blue", "violet"];

    addEventListener("kit-cheer", ({ detail: element }) => {
        const box = (element ?? document.body).getBoundingClientRect();

        element?.animate([{ scale: 1 }, { scale: 1.06 }, { scale: 1 }], {
            duration: window.kit.still ? 0 : 420,
            easing: "cubic-bezier(0.3, 1.6, 0.6, 1)",
        });

        if (window.kit.still) {
            return;
        }

        const reach = Math.min(170, Math.max(70, Math.max(box.width, box.height) * 0.7));

        for (let at = 0; at < 30; at++) {
            const bit = document.createElement("i");
            const angle = (at / 30) * Math.PI * 2 + Math.random() * 0.3;
            const far = reach * (0.55 + Math.random() * 0.55);
            const x = Math.cos(angle) * far;
            const y = Math.sin(angle) * far;
            const size = 3 + Math.random() * 4;

            bit.style = `position:fixed;z-index:99;pointer-events:none;left:${box.left + box.width / 2}px;top:${box.top + box.height / 2}px;width:${size}px;height:${at % 3 ? size : size * 2.4}px;border-radius:${at % 3 ? "50%" : "2px"};background:var(--${COLORS[at % 5]})`;
            document.body.append(bit);
            bit.animate(
                [
                    { transform: "translate(-50%, -50%) scale(0)", opacity: 1 },
                    {
                        transform: `translate(${x}px, ${y}px) rotate(${angle * 120}deg) scale(1)`,
                        opacity: 1,
                        offset: 0.45,
                    },
                    {
                        transform: `translate(${x * 1.15}px, ${y * 1.15 + 34}px) rotate(${angle * 240}deg) scale(0.3)`,
                        opacity: 0,
                    },
                ],
                { duration: 800 + Math.random() * 500, easing: "cubic-bezier(0.15, 0.8, 0.4, 1)" },
            ).finished.finally(() => bit.remove());
        }
    });
})();
