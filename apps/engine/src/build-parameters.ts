import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";
import {
  Problem,
  type BuildField,
  type JobDetails,
} from "../../../packages/protocol/src";

type Element = DefaultTreeAdapterTypes.Element;
/** 按页面顺序遍历静态元素，不执行 Jenkins 或插件脚本。 */
function elements(
  root: DefaultTreeAdapterTypes.ParentNode,
  tag: string,
  name?: string,
) {
  const found: Element[] = [];
  const stack = [...root.childNodes].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (!("tagName" in node)) continue;
    if (node.tagName === tag && (!name || attr(node, "name") === name))
      found.push(node);
    for (let i = node.childNodes.length - 1; i >= 0; i--)
      stack.push(node.childNodes[i]);
  }
  return found;
}
/** 读取解码后的 HTML 属性，保留布尔属性与缺失属性的区别。 */
function attr(el: Element, key: string) {
  return el.attrs.find((a) => a.name === key)?.value;
}

export const parameter = z.object({
  name: z.string().min(1),
  _class: z.string(),
  choices: z.array(z.string()).optional(),
  allValueItems: z
    .object({
      errors: z.array(z.unknown()),
      values: z.array(z.object({ value: z.string() })),
    })
    .nullish(),
});
export const sensitiveName =
  /token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|access[_-]?key|authorization|cookie|密钥|密码|令牌|凭据/i;

type Definition = z.infer<typeof parameter>;
const password = "hudson.model.PasswordParameterDefinition";
const active = "org.biouno.unochoice.ChoiceParameter";
const extended =
  "com.cwctravel.hudson.plugins.extended_choice_parameter.ExtendedChoiceParameterDefinition";
const choice = "hudson.model.ChoiceParameterDefinition";
const git =
  "net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition";

/** 仅显示字段名和类型，不把选项、默认值或远端页面写进错误。 */
function unsupported(p: Definition, reason: string): never {
  throw new Problem(
    p.name +
      "（" +
      p._class.split(".").at(-1) +
      "）" +
      reason +
      "，请在 Jenkins 中核对",
  );
}

/** 预检全部定义，无法支持的插件不再请求参数页。 */
function needsForm(p: Definition) {
  if (
    p.name.length > 256 ||
    /[\x00-\x1f\x7f]/.test(p.name) ||
    /^(?:__proto__|constructor|prototype|delay|json|submit|name|value)$/i.test(
      p.name,
    )
  )
    unsupported(p, "参数名称不可用");
  if (p._class === password) return true;
  if (sensitiveName.test(p.name)) unsupported(p, "可能包含敏感信息");
  switch (p._class) {
    case git:
      if (p.allValueItems?.errors.length) unsupported(p, "Git 选项读取失败");
      return !p.allValueItems?.values.length;
    case choice:
      return !p.choices?.length;
    case active:
    case extended:
      return true;
    case "hudson.model.BooleanParameterDefinition":
    case "hudson.model.StringParameterDefinition":
      return false;
    default:
      unsupported(p, "暂不支持此参数类型");
  }
}

/** 只信任构建表单中的同名参数块，拒绝登录页、字段增减和重复定义。 */
function parameterBlocks(html: string, defs: Definition[]) {
  const forms = elements(parse(html), "form").filter(
    (el) =>
      attr(el, "method")?.toLowerCase() === "post" &&
      /^build(?:\?delay=0sec)?$/.test(attr(el, "action") ?? ""),
  );
  if (forms.length !== 1) throw new Problem("无法识别 Jenkins 参数页");
  const blocks = new Map<string, Element>();
  for (const block of elements(forms[0], "div", "parameter")) {
    const keys = elements(block, "input", "name");
    const key = keys.length === 1 && attr(keys[0], "value");
    if (!key || blocks.has(key) || attr(keys[0], "disabled") !== undefined)
      throw new Problem("Jenkins 参数页的字段名称缺失或重复");
    blocks.set(key, block);
  }
  for (const p of defs) {
    if (!blocks.has(p.name)) unsupported(p, "参数页与定义不一致，参数已变化");
  }
  if (blocks.size !== defs.length)
    throw new Problem("Jenkins 参数页的参数已变化，请重新读取");
  return blocks;
}

/** 排除控件本身以及上层选项组、字段组禁用的值。 */
function disabled(el: Element) {
  for (
    let node: DefaultTreeAdapterTypes.ParentNode | null = el;
    node && "tagName" in node;
    node = node.parentNode
  )
    if (attr(node, "disabled") !== undefined) return true;
  return false;
}

/** 多选在预设中以逗号分隔，不能无损往返的值不开放提交。 */
function choices(
  p: Definition,
  kind: BuildField["kind"],
  options: string[],
): BuildField {
  const list = options.filter((v) => v.trim() && !/^请选择/.test(v.trim()));
  if (
    !list.length ||
    list.some(
      (v) =>
        /[\x00-\x1f\x7f]/.test(v) ||
        v.length > 2048 ||
        (kind === "多选" && v.includes(",")),
    ) ||
    new Set(list).size !== list.length
  )
    unsupported(p, "候选项为空、重复或格式不受支持");
  return { name: p.name, kind, options: list };
}

/** 仅解析能静态确定提交方式的控件。密码只有默认占位标记时可省略。 */
function field(p: Definition, block?: Element): BuildField | null {
  const name = p.name;
  const inputs = block
    ? elements(block, "input").filter((el) =>
        ["value", name + ".value"].includes(attr(el, "name") ?? ""),
      )
    : [];
  const selects = block ? elements(block, "select", "value") : [];
  const input =
    inputs.length === 1 &&
    !selects.length &&
    !disabled(inputs[0]) &&
    attr(inputs[0], "name") === "value"
      ? inputs[0]
      : undefined;
  const type = input && (attr(input, "type") ?? "text").toLowerCase();
  switch (p._class) {
    case password:
      if (
        !input ||
        type !== "hidden" ||
        attr(input, "value") !== "<DEFAULT>" ||
        elements(block!, "input").some(
          (el) => attr(el, "type")?.toLowerCase() === "password",
        )
      )
        unsupported(p, "参数页未确认可用的默认凭据标记");
      return null;
    case extended:
      if (
        selects.length ||
        !inputs.length ||
        inputs.some(
          (el) =>
            disabled(el) ||
            attr(el, "name") !== name + ".value" ||
            attr(el, "type") !== "checkbox" ||
            !attr(el, "value")?.trim(),
        )
      )
        unsupported(p, "参数页仅支持可识别的复选框组");
      return choices(
        p,
        "多选",
        inputs.map((el) => attr(el, "value")!),
      );
    case "hudson.model.BooleanParameterDefinition":
      if (block && type !== "checkbox") unsupported(p, "参数页缺少布尔开关");
      return { name, kind: "布尔", options: ["true", "false"] };
    case "hudson.model.StringParameterDefinition":
      if (block && type !== "text") unsupported(p, "参数页缺少普通文本框");
      return { name, kind: "文本", options: [] };
    default: {
      const kind = p._class === git ? "Git" : "选项";
      if (kind === "Git" && p.allValueItems?.values.length)
        return choices(p, kind, [
          ...new Set(p.allValueItems.values.map((v) => v.value)),
        ]);
      if (p._class === choice && p.choices?.length && !block)
        return choices(p, kind, p.choices);
      if (
        selects.length !== 1 ||
        inputs.length ||
        disabled(selects[0]) ||
        attr(selects[0], "multiple") !== undefined
      )
        unsupported(p, "参数页缺少可直接读取的单选列表");
      const list = elements(selects[0], "option")
        .filter((el) => !disabled(el))
        .map(
          (el) =>
            attr(el, "value") ??
            el.childNodes
              .map((n) =>
                n.nodeName === "#text" && "value" in n ? n.value : "",
              )
              .join("")
              .trim(),
        );
      const result = choices(p, kind, list);
      if (
        p._class === choice &&
        p.choices?.length &&
        result.options.some((o) => !p.choices!.includes(o))
      )
        unsupported(p, "参数页候选与定义不一致");
      return result;
    }
  }
}

/** 同一轮读取最多补查一次表单，任意字段无法确认时整单停用。 */
export async function resolveParameters(
  defs: Definition[],
  loadForm: () => Promise<string>,
): Promise<JobDetails> {
  try {
    const names = new Set<string>();
    let needForm = false;
    for (const p of defs) {
      if (names.has(p.name)) unsupported(p, "参数名重复");
      names.add(p.name);
      if (needsForm(p)) needForm = true;
    }
    const blocks = needForm
      ? parameterBlocks(await loadForm(), defs)
      : undefined;
    const fields: BuildField[] = [];
    for (const p of defs) {
      const item = field(p, blocks?.get(p.name));
      if (item) fields.push(item);
    }
    return fields.length === defs.length
      ? { fields }
      : { fields, usesDefaultPassword: true };
  } catch (e) {
    if (!(e instanceof Problem)) throw e;
    return { fields: [], blocked: e.message };
  }
}
