import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";

// 公式插件按需加载。限制宏展开和尺寸，禁止公式创建外部资源或 HTML。
export const math = { remarkMath, rehypeKatex };
