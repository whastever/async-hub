import {
  exchange,
  type ExchangeKey,
} from "../../../packages/protocol/src/blocks";
/** 试跑、正式交接和再次派发都按共享字段字典校验，空白不得被转换成零。 */
export function validField(key: ExchangeKey, value?: string) {
  if (!value?.trim()) return false;
  const type = exchange[key][1];
  if (type === "数量") return Number.isFinite(Number(value));
  if (type === "是非") return ["是", "否", "true", "false"].includes(value);
  if (type === "列表") {
    try {
      return Array.isArray(JSON.parse(value));
    } catch {
      return false;
    }
  }
  return true;
}
