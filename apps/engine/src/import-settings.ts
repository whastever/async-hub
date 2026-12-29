import { draftChoices, desktopPreferences, type Prefs } from "../../../packages/protocol/src";

// 只认会改变本机显示效果的字段，排除授权、命令、自动化、通信和账号配置。
const display = [
  "interfaceSize",
  "pageSize",
  "accent",
  "zoom",
  "density",
  "uiStyle",
  "codeStyle",
  "contentStyle",
  "diffMarkers",
  "motion",
  "contrastMode",
  "pointerCursors",
  "fullWidth",
  "smartPunctuation",
  "contextUsage",
  "collapseTestFiles",
  "confetti",
  "editorTips",
  "plainText",
] as const;
type Key = (typeof display)[number] | "language";
const aliases = new Map<string, Key>([
  ...display.map((name): [string, Key] => [name.toLowerCase(), name]),
  ["language", "language"],
  ["locale", "language"],
  ["uilanguage", "language"],
  ["fontsize", "interfaceSize"],
  ["interfacefontsize", "interfaceSize"],
  ["uifontsize", "interfaceSize"],
  ["pagefontsize", "pageSize"],
  ["accentcolor", "accent"],
  ["zoomlevel", "zoom"],
  ["uidensity", "density"],
  ["reducemotion", "motion"],
  ["showcontextusage", "contextUsage"],
]);
const languages: Record<string, string> = {
  auto: "跟随系统",
  system: "跟随系统",
  zh: "简体中文",
  "zh-cn": "简体中文",
  "zh-hans": "简体中文",
  "zh-tw": "繁體中文",
  "zh-hant": "繁體中文",
  "zh-hk": "繁體中文",
  en: "English",
  ja: "日本語",
  ko: "한국어",
  de: "Deutsch",
  es: "Español",
  fr: "Français",
  it: "Italiano",
  pt: "Português",
  ru: "Русский",
};

/** 逐项通过 Orbit 现有协议的枚举和范围校验，不透传外部对象或任意字符串。 */
function compatible(key: Key, value: unknown) {
  if (key === "language" && typeof value === "string") {
    const code = value.toLowerCase().replaceAll("_", "-");
    const name = languages[code] ?? languages[code.split("-")[0]] ?? value;
    return (draftChoices.language as readonly string[]).includes(name) ? name : undefined;
  }
  if (key === "language") return;
  if (key === "motion" && typeof value === "boolean") value = value ? "reduce" : "system";
  if (key === "zoom" && (typeof value === "number" || typeof value === "string"))
    value = String(value).replace(/%$/, "");
  if (
    (key === "interfaceSize" || key === "pageSize") &&
    typeof value === "string" &&
    /^\d{1,2}$/.test(value)
  )
    value = Number(value);
  const result = desktopPreferences[key].safeParse(value);
  if (result.success) return result.data;
}

/** 对外只报告数量和公开映射，未知分组作为一项跳过，绝不展示其名称或原值。 */
export function mapSettings(raw: Record<string, unknown>) {
  const mapped: Partial<Record<Key, string | number | boolean>> = {};
  let invalid = 0,
    unsupported = 0;
  const entries = Object.entries(raw).flatMap(([name, v]) =>
    /^(?:ui|appearance|display)$/i.test(name) && v && typeof v === "object" && !Array.isArray(v)
      ? Object.entries(v as Record<string, unknown>)
      : [[name, v] as [string, unknown]],
  );
  for (const [name, value] of entries) {
    const key = aliases.get(name.toLowerCase().replace(/[-_]/g, ""));
    if (!key) {
      unsupported++;
      continue;
    }
    const result = compatible(key, value);
    if (result === undefined || Object.hasOwn(mapped, key)) {
      invalid++;
      continue;
    }
    mapped[key] = result;
  }
  const count = Object.keys(mapped).length;
  const report =
    "可补充 " +
    count +
    " 项，跳过 " +
    (invalid + unsupported) +
    " 项（值无效或重复 " +
    invalid +
    " 项，未知或敏感项 " +
    unsupported +
    " 项）";
  return { mapped, report, count };
}

/** 确认后重新校验旧数据库中的映射，只补充当前没有的条目，显式 false 和历史草稿都保留。 */
export function missingSettings(raw: Record<string, unknown>, prev: Prefs) {
  const { mapped, count } = mapSettings(raw);
  const patch: Partial<Prefs> = {};
  let applied = 0;
  for (const key of display) {
    if (mapped[key] !== undefined && prev[key] === undefined) {
      Object.assign(patch, { [key]: mapped[key] });
      applied++;
    }
  }
  if (mapped.language && !prev.appliedPreferences?.language && !prev.preferenceDrafts?.language) {
    patch.preferenceDrafts = { language: String(mapped.language) };
    applied++;
  }
  return { patch, applied, skipped: count - applied };
}
