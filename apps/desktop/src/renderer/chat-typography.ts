import { useLayoutEffect } from "react";
import {
  chatAppearance,
  defaultChatAppearance as defaults,
  type ChatAppearance,
} from "../../../../packages/protocol/src";

// 仅引用设备已有字体。缺字时沿用全局字体栈，代码仍用应用的等宽字体。
const families = {
  system: "var(--font)",
  serif: 'Georgia, "Songti SC", SimSun, "Noto Serif CJK SC", serif',
  kai: '"Kaiti SC", STKaiti, KaiTi, var(--font)',
  mono: "var(--mono)",
};

/** 旧版本没有此字段，损坏的记录也不能把非法值传给样式。 */
export function readChatAppearance(value?: ChatAppearance) {
  if (!value) return defaults;
  const parsed = chatAppearance.safeParse(value);
  return parsed.success ? parsed.data : defaults;
}

/** 预览和真实对话共用同一套变量。默认档保留原先紧凑面板的尺寸。 */
export function chatTypography(value: ChatAppearance) {
  const {
    font,
    size,
    lineHeight,
    inputSize,
    inputLineHeight,
    codeSize,
    spacing,
  } = value;
  const originalLine = lineHeight === defaults.lineHeight;
  return {
    "--chat-font":
      typeof font === "string"
        ? families[font]
        : '"' + font.local + '", var(--font)',
    "--chat-size": size + "px",
    "--chat-line": String(lineHeight),
    "--chat-question-line": String(originalLine ? 1.72 : lineHeight),
    "--chat-input-size": inputSize + "px",
    "--chat-input-line": String(inputLineHeight),
    "--chat-code-size": codeSize + "px",
    "--chat-gap": String({ compact: 0.65, normal: 1, relaxed: 1.45 }[spacing]),
    "--chat-compact-size": (size === defaults.size ? 14 : size) + "px",
    "--chat-compact-line": String(originalLine ? 1.65 : lineHeight),
    "--chat-compact-input-size":
      (inputSize === defaults.inputSize ? 14 : inputSize) + "px",
    "--chat-picture-line": String(
      inputLineHeight === defaults.inputLineHeight ? 1.5 : inputLineHeight,
    ),
  } satisfies Record<`--chat-${string}`, string>;
}

/** 图片预览通过 Portal 挂在 body 下，变量放在文档根部，仅由对话选择器使用。 */
export function useChatTypography(saved?: ChatAppearance) {
  useLayoutEffect(() => {
    const style = document.documentElement.style;
    const vars = chatTypography(readChatAppearance(saved));
    // 每次工作台刷新都会收到新的偏好对象，仅实际调整时更新根样式。
    for (const [key, value] of Object.entries(vars)) {
      if (style.getPropertyValue(key) !== value) style.setProperty(key, value);
    }
  }, [saved]);
}
