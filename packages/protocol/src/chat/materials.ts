/** 清单只供本机核对，正文按原始发送逻辑重建，不把渲染层返回的条目作为模型输入。 */
export type MaterialRow = {
  title: string;
  scope: string;
  version: string;
  state: "新增发送" | "按需读取" | "线程可能已有" | "不发送" | "待核实";
  reason: string;
  bytes?: number;
  excerpt?: string;
  file?: number;
  validUntil?: number | null;
};
export type ChatMaterials = {
  recipient: string;
  project?: string;
  mode: string;
  rows: MaterialRow[];
  issues: string[];
  // 文字不包括未知系统提示、图像编码、工具输出。窗口只引用同一连接和模型上次实际报告。
  budget: {
    textTokens: number;
    window?: number;
    prior?: number;
    snapshot: number;
    encoded?: number;
    count: number;
  };
  stamp?: string;
};

/** 草稿沿用原有的中英文粗估方式，逐字符计数避免生成等长字符串副本。 */
export function materialTokens(text: string) {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 4 + text.length - ascii);
}
