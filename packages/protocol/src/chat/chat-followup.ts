import {
  chatSuggestion,
  type ChatTurn,
} from "./chat";

/** 优先采用本轮预测，旧会话和没有预测的供应商只取回答里明确提出的下一步。 */
export function followUp(
  turn?: Pick<ChatTurn, "status" | "reply" | "prediction" | "awaitingReply">,
) {
  if (turn?.status !== "已完成" || turn.awaitingReply) return;
  const prediction = chatSuggestion(turn.prediction);
  if (prediction) return prediction;

  // 跳过引用和代码示例。单独的标题取紧接的第一项，多个标题优先采用最后一处。
  let fence = "";
  let heading = false;
  let suggestion: string | undefined;
  for (const [row] of turn.reply.matchAll(/[^\r\n]+/g)) {
    const line = row.trim();
    const marker = line.match(/^(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && marker === line) fence = "";
      continue;
    }
    if (!line) continue;
    if (marker || line.startsWith(">") || /^(?: {4}|\t)/.test(row)) {
      fence = marker ?? "";
      heading = false;
      continue;
    }
    const plain = line
      .replace(/^(?:(?:#{1,6}|[-*+])\s+|\d+[.)、]\s*)/u, "")
      .replace(/\*\*|`/g, "")
      .trim();
    const label = plain.match(
      /^(?:(?:建议|推荐)?下一步(?:建议|推荐|操作)?|建议追问|next steps?)\s*(?:[：:]\s*(.*))?$/iu,
    );
    if (label) {
      heading = !label[1];
      suggestion = chatSuggestion(label[1]);
    } else if (heading) {
      heading = false;
      suggestion = chatSuggestion(plain);
    } else if (!suggestion) {
      // “我可以看到图片”等能力陈述不构成续问，只转换有明确后续动作的提议。
      const offer = plain
        .replace(/^如果你?(?:愿意|需要)[，,]\s*/u, "")
        .match(
          /^(?:我?(?:下一步|接下来)[，,]?\s*我?(?:建议|可以)|我建议下一步|我?可以继续|我可以(?=帮你|为你))(.+)$/u,
        );
      if (offer)
        suggestion = chatSuggestion(
          offer[1].trim().replace(/^(?:直接)?(?:帮你|为你)/u, ""),
        );
    }
  }
  return suggestion;
}
