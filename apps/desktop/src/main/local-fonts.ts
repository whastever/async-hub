import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  localFontName,
  Problem,
  type LocalFont,
} from "../../../../packages/protocol/src";

const execute = promisify(execFile);
// 固定系统命令仅枚举字体族。搜索词留在界面，不向命令传入任何用户输入。
const macFamilies = `
  ObjC.import("AppKit");
  const manager = $.NSFontManager.sharedFontManager;
  JSON.stringify(ObjC.deepUnwrap(manager.availableFontFamilies).map(family => ({
    family, label: ObjC.unwrap(manager.localizedNameForFamilyFace(family, $())),
    styles: (ObjC.deepUnwrap(manager.availableMembersOfFontFamily(family)) || []).map(face =>
      (face[3] & 1) ? "italic" : face[2] >= 9 ? "bold" : face[2] >= 6 ? "medium" : "regular")
  })));
`;
// 兼容 Windows PowerShell 默认控制台编码，优先用通用族名保存、中文名展示。
const windowsFamilies = `
  $ErrorActionPreference = 'Stop'
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  Add-Type -AssemblyName PresentationCore
  $en = [System.Windows.Markup.XmlLanguage]::GetLanguage('en-us')
  $zh = [System.Windows.Markup.XmlLanguage]::GetLanguage('zh-cn')
  $families = foreach ($font in [System.Windows.Media.Fonts]::SystemFontFamilies) {
    $name = $font.FamilyNames[$en]
    if (!$name) { $name = $font.Source }
    $styles = foreach ($face in $font.GetTypefaces()) {
      if ($face.Style.ToString() -ne "Normal") { "italic" }
      elseif ($face.Weight.ToOpenTypeWeight() -ge 700) { "bold" }
      elseif ($face.Weight.ToOpenTypeWeight() -ge 500) { "medium" }
      else { "regular" }
    }
    [PSCustomObject]@{ family = $name; label = $font.FamilyNames[$zh]; styles = @($styles) }
  }
  ConvertTo-Json -InputObject @($families) -Compress
`;

/** 同一字体不同字重只列一次，过滤不可作为字体族名的条目。 */
export function normalizeFonts(items: unknown): LocalFont[] {
  const families = new Map<string, LocalFont>();
  if (!Array.isArray(items)) return [];
  for (const item of items) {
    const name = localFontName.safeParse(item?.family);
    if (!name.success) continue;
    const family = name.data;
    const key = family.toLowerCase();
    if (families.has(key)) continue;
    const label = localFontName.safeParse(item.label);
    const styles = Array.isArray(item.styles)
      ? (["regular", "medium", "bold", "italic"] as const).filter((style) =>
          item.styles.includes(style),
        )
      : [];
    families.set(key, {
      family,
      label: label.success ? label.data : family,
      ...(styles.length && { styles }),
    });
  }
  const order = new Intl.Collator("zh-CN", { numeric: true });
  return [...families.values()].sort((a, b) => order.compare(a.label, b.label));
}

/** 每次打开外观页按需读取，不缓存字体清单，命令失败时不回传系统输出。 */
export async function listLocalFonts(): Promise<LocalFont[]> {
  const limits = {
    timeout: 8000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  };
  try {
    if (process.platform === "darwin") {
      const { stdout } = await execute(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", macFamilies],
        limits,
      );
      return normalizeFonts(JSON.parse(stdout));
    }
    if (process.platform === "win32" && process.env.SystemRoot) {
      const shell = join(
        process.env.SystemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      const { stdout } = await execute(
        shell,
        ["-NoProfile", "-NonInteractive", "-Command", windowsFamilies],
        limits,
      );
      return normalizeFonts(JSON.parse(stdout));
    }
    if (process.platform === "linux") {
      const { stdout } = await execute(
        "/usr/bin/fc-list",
        ["--format=%{family[0]}\\n"],
        limits,
      );
      return normalizeFonts(stdout.split("\n").map((family) => ({ family })));
    }
  } catch {
    throw new Problem("读取本机字体失败");
  }
  return [];
}
