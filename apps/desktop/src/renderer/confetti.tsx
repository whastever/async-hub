import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Prefs } from "../../../../packages/protocol/src";

/** 仅响应设置按钮或本地显式命令，切换页面和降低动效时清理。 */
export function useConfetti(prefs: Prefs) {
  const [burst, fire] = useState(0);
  const seq = useRef(0);
  const [system, set] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const reduced = prefs.motion === "reduce" || (prefs.motion !== "allow" && system);
  const on = !!prefs.confetti;
  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => set(media.matches);
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    if (!on || reduced) fire(0);
    if (!burst) return;
    const timer = window.setTimeout(() => fire(0), 1800);
    return () => clearTimeout(timer);
  }, [burst, on, reduced]);
  const play = on && !reduced ? () => fire(++seq.current) : undefined;
  return {
    play,
    reduced,
    layer:
      play &&
      burst > 0 &&
      createPortal(
        <div className="celebration" key={burst} aria-hidden="true">
          {Array.from({ length: 48 }, (_, i) => (
            <i
              key={i}
              style={{
                left: ((i * 37) % 100) + "%",
                animationDelay: ((i * 11) % 40) / 100 + "s",
                backgroundColor: ["var(--accent)", "var(--orange)", "var(--good)", "var(--violet)"][
                  i % 4
                ],
              }}
            />
          ))}
        </div>,
        document.body,
      ),
  };
}
