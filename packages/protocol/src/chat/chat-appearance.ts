import { z } from "zod";

// 设置控件和 IPC 使用同一组边界，像素取整，行高按倍数调整。
export const chatTypeScale = {
  size: { min: 12, max: 24, step: 1 },
  line: { min: 1.25, max: 2.25, step: 0.05 },
  code: { min: 10, max: 22, step: 1 },
} as const;

/** 从控件刻度生成校验规则，拒绝越界及不在刻度上的值。 */
function measure({
  min,
  max,
  step,
}: {
  min: number;
  max: number;
  step: number;
}) {
  return z.number().min(min).max(max).multipleOf(step);
}

// 自定义项只接受本机字体族名，不接受字体文件路径、网址或 CSS 声明。
export const localFontName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._&'()+,-]*$/u);

// 本机字体只传名称，family 用于排版与保存，label 用于显示本地化名称。
export type LocalFont = {
  family: string;
  label: string;
  styles?: import("../settings/interface-theme").FontStyle[];
};

export const chatAppearance = z.strictObject({
  font: z.union([
    z.enum(["system", "serif", "kai", "mono"]),
    z.strictObject({ local: localFontName }),
  ]),
  size: measure(chatTypeScale.size),
  lineHeight: measure(chatTypeScale.line),
  inputSize: measure(chatTypeScale.size),
  inputLineHeight: measure(chatTypeScale.line),
  codeSize: measure(chatTypeScale.code),
  spacing: z.enum(["compact", "normal", "relaxed"]),
});
export type ChatAppearance = z.infer<typeof chatAppearance>;

// 旧偏好没有排版字段，按原对话页的尺寸展示，不在启动时回写配置。
export const defaultChatAppearance: ChatAppearance = {
  font: "system",
  size: 15,
  lineHeight: 1.75,
  inputSize: 15,
  inputLineHeight: 1.6,
  codeSize: 13,
  spacing: "normal",
};
