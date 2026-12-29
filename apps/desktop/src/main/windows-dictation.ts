import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { VoiceResult } from "../../../../packages/protocol/src";
import type { SpeechBridge } from "./dictation";

// 固定的系统本机识别入口。脚本不拼接用户输入、音频或文字，唯一参数来自协议中的语言枚举。
// 通过系统事件取回最终短句和候选结果。进程脱离主窗口保护时也只能运行一分钟。
const program = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "Add-Type -AssemblyName System.Speech",
  "$culture = [System.Globalization.CultureInfo]::GetCultureInfo($env:ORBIT_DICTATION_LANGUAGE)",
  "$speech = [System.Speech.Recognition.SpeechRecognitionEngine]::new($culture)",
  "try {",
  "  $speech.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())",
  "  $terms = [Console]::ReadLine()",
  "  if ($terms) {",
  "    $words = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($terms)) | ConvertFrom-Json",
  "    if ($words.Count) {",
  "      $choices = [System.Speech.Recognition.Choices]::new([string[]]@($words))",
  "      $grammar = [System.Speech.Recognition.GrammarBuilder]::new()",
  "      $grammar.Culture = $culture",
  "      $grammar.Append($choices)",
  "      $speech.LoadGrammar([System.Speech.Recognition.Grammar]::new($grammar))",
  "    }",
  "  }",
  "  $speech.SetInputToDefaultAudioDevice()",
  "  Register-ObjectEvent -InputObject $speech -EventName SpeechRecognized -SourceIdentifier Final | Out-Null",
  "  Register-ObjectEvent -InputObject $speech -EventName SpeechHypothesized -SourceIdentifier Partial | Out-Null",
  "  Register-ObjectEvent -InputObject $speech -EventName RecognizeCompleted -SourceIdentifier End | Out-Null",
  "  $speech.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)",
  "  [Console]::WriteLine('Ready')",
  "  $clock = [System.Diagnostics.Stopwatch]::StartNew()",
  "  while ($clock.Elapsed.TotalSeconds -lt 60) {",
  "    foreach ($eventItem in @(Get-Event)) {",
  "      Remove-Event -EventIdentifier $eventItem.EventIdentifier",
  "      if ($eventItem.SourceIdentifier -eq 'End') { return }",
  "      [Console]::WriteLine($eventItem.SourceIdentifier + ' ' + $eventItem.SourceEventArgs.Result.Text)",
  "    }",
  "    Start-Sleep -Milliseconds 70",
  "  }",
  "} finally { $speech.Dispose() }",
].join("\n");

/** Windows 使用已安装的本机语言包，未安装时明确报错，不代为开启在线语音。 */
export class WindowsDictation implements SpeechBridge {
  private process?: ChildProcess;
  private value: VoiceResult = { state: "idle", text: "" };
  /** 只启动固定系统路径的识别进程。识别结果限长，不将标准错误传给页面或写日志。 */
  private start(language: string,options?:string) {
    this.end("idle");
    const root = process.env.SystemRoot ?? "C:\\Windows";
    const bin = join(root, "System32", "WindowsPowerShell", "v1.0");
    const child = spawn(
      join(bin, "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", program],
      {
        cwd: bin,
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "ignore"],
        env: {
          SystemRoot: root,
          WINDIR: root,
          PATH: bin + ";" + join(root, "System32"),
          ORBIT_DICTATION_LANGUAGE: language,
        },
      },
    );
    this.process = child;
    // 词语经标准输入作为数据传递，不加入脚本、命令行或环境。
    child.stdin.on("error",()=>{});
    child.stdin.end(Buffer.from(JSON.stringify(options?JSON.parse(options).words:[])).toString("base64")+"\n");
    this.value = { state: "starting", text: "" };
    let final = "";
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (child !== this.process) return;
      if (line === "Ready") this.value = { state: "listening", text: "" };
      if (line.startsWith("Final ") || line.startsWith("Partial ")) {
        const text = (final + line.slice(line.indexOf(" ") + 1)).slice(0, 16000);
        if (line.startsWith("Final ")) final = text + " ";
        this.value = { state: "listening", text };
      }
    });
    child.once("error", () => {
      if (child === this.process) this.end("unavailable");
    });
    child.once("close", () => {
      lines.close();
      if (child === this.process)
        this.end(
          this.value.state === "starting" ? "unavailable" : this.value.text ? "done" : "empty",
        );
    });
  }
  /** 先移除引用再关闭，阻止前一轮迟到的转写进入新草稿。 */
  private end(state: VoiceResult["state"]) {
    const child = this.process;
    this.process = undefined;
    if (child?.pid && child.exitCode === null) child.kill();
    this.value = { state, text: state === "done" ? this.value.text : "" };
  }
  /** 查询状态和打开设置时均不创建进程。 */
  run(action: string, language = "zh-CN",options?:string) {
    if (action === "start") this.start(language,options);
    if (action === "cancel") this.end("idle");
    if (action === "stop") this.end(this.value.text ? "done" : "empty");
    return { ...this.value, permission: "windows" as const };
  }
}
