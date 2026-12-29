import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request, type NavigationAction } from "../../packages/protocol/src";
import { Store } from "../../apps/engine/src/store";
import { identity } from "../../apps/engine/src/development/project-folders";
import { CodeNavigation } from "../../apps/engine/src/development/code-navigation";
import {
  languageRequest,
  serverSupported,
} from "../../apps/engine/src/development/navigation-lsp";

// 仅标准输入输出的隔离替身。初始化时要求客户端拒绝 workspace/applyEdit，查询时夹带越界 URI。
const script = String.raw`#!/usr/bin/env node
let pending=Buffer.alloc(0),document,handshake;
if(process.argv.includes("--stdio")){
  // 真隔离用例只能看到所选程序，连同级临时测试目录中的合成源码也不能自行读取。
  const fs=require("node:fs");
  try{fs.readFileSync(__dirname+"/project/src.ts");process.exit(4);}
  catch(error){if(!["EPERM","EACCES"].includes(error.code))process.exit(5);}
}
/** 刻意拆分协议帧，模拟分段写入。 */
function send(item){
  const text=JSON.stringify({jsonrpc:"2.0",...item});
  process.stdout.write("Content-Length: "+Buffer.byteLength(text)+"\r\n\r\n");
  process.stdout.write(text);
}
process.stdin.on("data",chunk=>{
  pending=Buffer.concat([pending,chunk]);
  for(;;){
    const n=pending.indexOf("\r\n\r\n");
    if(n<0)break;
    const length=Number(pending.subarray(16,n).toString());
    if(pending.length<n+4+length)break;
    const msg=JSON.parse(pending.subarray(n+4,n+4+length).toString());
    pending=pending.subarray(n+4+length);
    if(msg.method==="initialize"){
      handshake=msg.id;
      send({id:"edit",method:"workspace/applyEdit",params:{edit:{}}});
    }else if(msg.id==="edit"&&msg.result?.applied===false){
      send({id:handshake,result:{capabilities:{definitionProvider:true,referencesProvider:true},serverInfo:{name:"本机测试",version:"2.0"}}});
    }else if(msg.method==="textDocument/didOpen"){
      const ext=msg.params.textDocument.uri.split(".").at(-1);
      const language={js:"javascript",ts:"typescript",kt:"kotlin",java:"java",py:"python",rs:"rust",tex:"latex",swift:"swift"}[ext];
      if(!msg.params.textDocument.uri.endsWith("/src."+ext)||language!==msg.params.textDocument.languageId)process.exit(3);
      document=msg.params.textDocument;
    }else if(msg.method==="textDocument/definition"||msg.method==="textDocument/references"){
      if(msg.params.textDocument.uri!==document.uri||!document.text.includes("Preview"))process.exit(2);
      const range={start:msg.method.endsWith("definition")?{line:0,character:6}:{line:1,character:0}};
      send({id:msg.id,result:[{uri:document.uri,range},{uri:"file:///not-allowed",range},{uri:"https://invalid.test",range}]});
    }
  }
});
`;
/** 项目、语言服务脚本和数据库均使用合成资料。真实进程隔离检查需单独执行。 */
function fixture(t: TestContext, platform = false) {
  const parent = realpathSync.native(
      mkdtempSync(join(tmpdir(), "orbit-navigation-")),
    ),
    path = join(parent, "project"),
    profile = join(parent, "profile"),
    selected = join(parent, "server.cjs");
  mkdirSync(path);
  mkdirSync(profile);
  writeFileSync(selected, script, { mode: 0o700 });
  symlinkSync(process.execPath, join(parent, "node"));
  for (const ext of ["js", "ts", "kt", "java", "py", "rs", "tex", "swift"])
    writeFileSync(join(path, "src." + ext), "class Preview {}\nPreview();\n");
  writeFileSync(join(path, "secrets.ts"), "class Preview {}");
  const db = new Store(join(profile, "data.sqlite")),
    project = randomUUID(),
    folder = randomUUID();
  db.putChatProject({
    id: project,
    name: "本机项目",
    pinned: false,
    folders: [{ id: folder, path, identity: identity(path) }],
  });
  db.setPrefs({ ...db.settings(), appliedPreferences: { navigation: true } });
  const nav = new CodeNavigation(
    db,
    platform
      ? languageRequest
      : (program, lang, signal, docs, q) =>
          languageRequest(program, lang, signal, docs, q, () =>
            spawn(process.execPath, [selected], { cwd: parent, env: {} }),
          ),
  );
  t.after(() => {
    nav.cancel();
    db.close();
    rmSync(parent, { force: true, recursive: true });
  });
  const target = { project, folder, language: "TypeScript" as const };
  /** 只模拟原生确认后传入的票据。 */
  async function approve(action: NavigationAction) {
    const pre = await nav.handle(
      action,
      action.kind === "bindServer" ? "preview-lsp:" + selected : "preview",
    );
    assert(pre.confirmation && pre.confirmation.detail.includes(selected));
    return nav.handle(action, pre.confirmation.token);
  }
  return { nav, target, selected, approve };
}

/** 核对标准握手、双向位置、越界响应、取消授权及解绑。 */
async function exercise(t: TestContext, platform = false) {
  const { nav, target, selected, approve } = fixture(t, platform);
  await nav.handle({ kind: "install", language: target.language });
  await nav.handle({
    kind: "enable",
    language: target.language,
    project: target.project,
    enabled: true,
  });
  const bind = { kind: "bindServer" as const, ...target, stdio: true };
  await assert.rejects(nav.handle(bind));
  assert(
    !request.safeParse({
      op: "codeNavigation",
      action: { ...bind, program: selected },
    }).success,
  );
  const service = (await approve(bind)).services.find(
    (s) => s.language === target.language,
  )!;
  assert.equal(service.servers?.[0].version, "2.0");
  assert.equal(service.servers?.[0].name, "本机测试");
  const query = {
    kind: "resolveSymbol" as const,
    ...target,
    symbol: "Preview",
    path: "src.ts",
    line: 2,
    column: 1,
    definition: true,
  };
  assert(
    !request.safeParse({
      op: "codeNavigation",
      action: { ...query, path: "../src.ts" },
    }).success,
  );
  await assert.rejects(nav.handle(query));
  for (const definition of [true, false]) {
    const { hits } = await approve({ ...query, definition });
    assert(hits && hits.length === 1);
    assert.equal(hits[0].path, "src.ts");
    assert.equal(hits[0].line, definition ? 1 : 2);
    assert.equal(hits[0].column, definition ? 7 : 1);
  }
  if (!platform) {
    for (const [language, ext] of [
      ["JavaScript", "js"],
      ["Java", "java"],
      ["Kotlin", "kt"],
      ["Python", "py"],
      ["Rust", "rs"],
      ["Swift", "swift"],
      ["LaTeX", "tex"],
    ] as const) {
      await nav.handle({ kind: "install", language });
      await nav.handle({
        kind: "enable",
        language,
        project: target.project,
        enabled: true,
      });
      await approve({ ...bind, language });
      const result = await approve({ ...query, language, path: "src." + ext });
      assert.equal(result.hits?.[0].language, language);
      const removed = await nav.handle({ kind: "remove", language }, "preview");
      const clean = await nav.handle(
        { kind: "remove", language },
        removed.confirmation!.token,
      );
      assert.equal(
        clean.services.find((s) => s.language === language)?.servers?.length,
        0,
      );
    }
  }
  const previous = await nav.handle(query, "preview");
  nav.cancel();
  await assert.rejects(nav.handle(query, previous.confirmation!.token));
  await approve({ kind: "probeServer", ...target });
  writeFileSync(selected, script + "\n");
  await assert.rejects(nav.handle(query, "preview"), /失效/);
  await approve({ kind: "unbindServer", ...target });
  await assert.rejects(nav.handle(query, "preview"), /失效/);
}
test(
  "24 LSP · 本机标准输入输出、拒绝写入、绑定与重检、选中位置查询和越界响应",
  { skip: !serverSupported() },
  (t) => exercise(t),
);
test(
  "24 LSP · macOS 进程隔离与本机替身握手",
  { skip: !serverSupported() || process.env.ORBIT_LSP_FIXTURE !== "1" },
  (t) => exercise(t, true),
);
