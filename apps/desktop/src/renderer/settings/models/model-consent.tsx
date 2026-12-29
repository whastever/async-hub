import { useEffect, useState } from "react";
import {
  redact,
  modelDestination,
  type ModelProvider,
  type ChatChoice,
} from "@orbit/protocol";
import { Sheet } from "../../shared/components";
import { reason } from "../../connections/auth";
import { defaultModel, ModelSelect, usable } from "./model-settings";
const { call } = window.hub;
/** 逐次展示完整消息与真实接收方，切换选择撤销确认，不携带旧历史。 */
export function ModelConsent({
  text,
  close,
  send,
  locked,
}: {
  text: string;
  close: () => void;
  send: (choice: ChatChoice, text: string) => Promise<void>;
  locked?: ChatChoice;
}) {
  const [list, set] = useState<ModelProvider[]>([]),
    [choice, select] = useState<ChatChoice | undefined>(locked),
    [checked, check] = useState(false),
    [sending, busy] = useState(false),
    [error, fail] = useState("");
  useEffect(() => {
    void call({ op: "chatProviders" }).then(
      (p) => {
        set(p);
        select(locked ?? defaultModel(p));
      },
      (e) => fail(reason(e)),
    );
  }, [locked]);
  useEffect(() => check(false), [choice, text]);
  const provider = usable(list, choice),
    price = provider?.modelOptions?.find((x) => x.id === choice?.model);
  const clean = redact(text);
  /** 提交精确预览文本，异步失败停留在原确认页。 */
  async function deliver() {
    if (!checked || !provider || !choice || sending) return;
    busy(true);
    fail("");
    check(false);
    try {
      await send(choice, clean);
      close();
    } catch (e) {
      fail(reason(e));
    } finally {
      busy(false);
    }
  }
  return (
    <Sheet
      title="核对模型与外发材料"
      wide
      close={() => {
        if (!sending) close();
      }}
      foot={
        <button
          className="btn primary"
          disabled={
            !checked ||
            !provider ||
            sending ||
            !text.trim() ||
            clean.length > 100000
          }
          onClick={deliver}
        >
          确认发送
        </button>
      }
    >
      <div className="desk-form dev-form flow-fields">
        <ModelSelect
          label="接收模型"
          providers={list}
          choice={choice}
          select={select}
          disabled={!!locked || sending}
        />
        <p>
          {provider && choice
            ? provider.name +
              " · " +
              modelDestination(choice.host) +
              (choice.protocol === "codex"
                ? "（" + (provider.codexAuthName ?? "本机登录") + "，发送至 OpenAI）"
                : "") +
              " · " +
              choice.model +
              " · " +
              choice.protocol
            : "暂无可用模型，请在设置中配置。可以关闭预览并使用本地草稿。"}
        </p>
        <p>
          {price?.inputPrice != null && price.outputPrice != null
            ? "每百万 tokens 输入 $" +
              price.inputPrice +
              "，输出 $" +
              price.outputPrice +
              "，实际费用取决于用量。"
            : "费用未知，可能产生模型费用。"}{" "}
          本次新对话只含以下文字，不含历史、附件、工具或其他账号授权。
        </p>
        <p>
          已应用敏感片段过滤 · {clean.length}{" "}
          字符。自动过滤可能遗漏，请人工核对。
          {clean.includes("已隐藏") && "已隐藏疑似凭据。"}
          {clean.length > 100000 && "字数超限，请减少材料。"}
        </p>
        <textarea rows={15} readOnly aria-label="实际发送内容" value={clean} />
        <label>
          <input
            type="checkbox"
            disabled={!provider || sending}
            checked={checked}
            onChange={(e) => check(e.target.checked)}
          />
          我已核对本次材料、接收方与费用
        </label>
        {error && <div className="warn">{error}</div>}
      </div>
    </Sheet>
  );
}
