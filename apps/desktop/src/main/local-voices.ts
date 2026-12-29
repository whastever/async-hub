import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Problem, type LocalVoice } from "../../../../packages/protocol/src";

const run = promisify(execFile);
const limits = { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true };
const init = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "Add-Type -AssemblyName System.Speech",
  "$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer",
];
const enumerate = [
  ...init,
  "$voices = foreach ($item in $speaker.GetInstalledVoices()) {",
  " if ($item.Enabled) { [PSCustomObject]@{name=$item.VoiceInfo.Name;lang=$item.VoiceInfo.Culture.Name} }",
  "}",
  "$speaker.Dispose()",
  "ConvertTo-Json -InputObject @($voices) -Compress",
].join("\n");
// 只通过环境传递主进程核准的语音名、固定例句和输出位置，不把参数拼接为脚本。
const example = [
  ...init,
  "try {",
  " $speaker.SelectVoice($env:ORBIT_SAMPLE_VOICE)",
  " $speaker.SetOutputToWaveFile($env:ORBIT_SAMPLE_FILE)",
  " $speaker.Speak($env:ORBIT_SAMPLE_TEXT)",
  "} finally { $speaker.Dispose() }",
].join("\n");

/** 拒绝异常目录项，同名同语言只展示一次。保留包含本地化后缀的完整系统音色名。 */
export function voiceCatalog(rows: unknown): LocalVoice[] {
  if (!Array.isArray(rows)) return [];
  const found = new Map<string, LocalVoice>();
  for (const item of rows) {
    if (typeof item?.name !== "string" || typeof item.lang !== "string") continue;
    const name = item.name.trim(),
      lang = item.lang.replaceAll("_", "-");
    if (!name || /^[-?]|[\x00-\x1f]/.test(name) || !/^[a-z]{2,3}(?:-[\w]{2,8})*$/i.test(lang))
      continue;
    const id = lang + ":" + name;
    if (id.length <= 512) found.set(id, { id, lang, name });
  }
  return [...found.values()].sort(
    (a, b) =>
      Number(b.lang.startsWith("zh")) - Number(a.lang.startsWith("zh")) ||
      a.lang.localeCompare(b.lang) ||
      a.name.localeCompare(b.name),
  );
}

/** 只采集系统已列出的音色和语言，不读取自带的例句或请求麦克风。 */
export function macVoices(output: string) {
  return voiceCatalog(
    output.split(/\r?\n/).map((line) => {
      const row = line.match(/^(.+?)\s+([a-z]{2,3}(?:[_-]\w{2,8})+)\s+#/i);
      return row ? { name: row[1], lang: row[2] } : undefined;
    }),
  );
}

/** Windows 仅调用系统自带的语音合成组件，禁用交互和用户启动脚本。 */
function windows(script: string, env?: NodeJS.ProcessEnv) {
  const shell = join(
    process.env.SystemRoot!,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], { ...limits, env });
}

/** 使用独立的本机目录，避免 Electron 没有安装浏览器语音服务时误报无可用音色。 */
export async function localVoices(): Promise<LocalVoice[]> {
  try {
    if (process.platform === "darwin")
      return macVoices((await run("/usr/bin/say", ["-v", "?"], limits)).stdout);
    if (process.platform === "win32" && process.env.SystemRoot)
      return voiceCatalog(JSON.parse((await windows(enumerate)).stdout));
    return [];
  } catch {
    throw new Problem("无法读取本机音色，请检查系统语音包。");
  }
}

/** 再次核对系统目录，只将固定样例写入独立临时目录，读取后立即清理。 */
export async function voiceExample(id: string) {
  const selected = (await localVoices()).find((item) => item.id === id);
  if (!selected) throw new Problem("音色不可用，请重新选择。");
  const text = selected.lang.startsWith("zh")
    ? "你好，这里是 Orbit。这是你选择的语音，随时可以暂停试听。"
    : "Welcome to Orbit. This is a short preview of the selected voice. You can pause at any time.";
  const dir = await mkdtemp(join(tmpdir(), "orbit-voice-"));
  const path = join(dir, "preview.wav");
  try {
    if (process.platform === "darwin")
      await run(
        "/usr/bin/say",
        ["-o", path, "--file-format=WAVE", "--data-format=LEI16@22050", "-v", selected.name, text],
        limits,
      );
    else if (process.platform === "win32")
      await windows(example, {
        ...process.env,
        ORBIT_SAMPLE_VOICE: selected.name,
        ORBIT_SAMPLE_FILE: path,
        ORBIT_SAMPLE_TEXT: text,
      });
    const { size } = await stat(path);
    if (size <= 4096 || size > 4 * 1024 * 1024) throw new Error();
    const wave = await readFile(path);
    if (wave.toString("ascii", 0, 4) !== "RIFF" || wave.toString("ascii", 8, 12) !== "WAVE")
      throw new Error();
    return wave.toString("base64");
  } catch {
    throw new Problem("本机语音合成失败，请切换音色后重试。");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}
