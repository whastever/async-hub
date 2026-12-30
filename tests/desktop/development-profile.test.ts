import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { defaults, jenkins, type ChatThread, type Request } from "@orbit/protocol";
import {
  checkDailyPath,
  checkDevelopmentFile,
  developmentPaths,
  prepareDevelopment,
  verifyDevelopment,
} from "@orbit/protocol/data/development-profile";
import {
  configureDevelopment,
  developmentEnvironment,
  developmentVault,
} from "../../apps/desktop/src/main/app/development";
import { Dws } from "../../apps/engine/src/connections/dws";
import { CodexAccounts } from "../../apps/engine/src/codex/codex-accounts";
import { DevelopmentProfileError } from "../../apps/engine/src/data/development-store";
import { Engine } from "../../apps/engine/src/engine";
import { Store } from "../../apps/engine/src/store";

/** 只操作本次临时创建的两个兄弟目录，不依赖当前用户实际数据和系统凭据。 */
function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "orbit-01a-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const daily = join(base, "async-hub");
  mkdirSync(daily);
  return { base, daily, file: join(daily, "hub.sqlite"), paths: developmentPaths(base) };
}

test("独立开发 · 有效身份可重启，复制标记、目录失联重建和其他代际均不认领", (t) => {
  const { base } = fixture(t);
  const dev = prepareDevelopment(base, []);
  assert.deepEqual(prepareDevelopment(base, []), dev);
  assert.throws(() => verifyDevelopment(dev.root, randomUUID()));
  const old = dev.files + "-old";
  renameSync(dev.files, old);
  mkdirSync(dev.files);
  mkdirSync(dev.downloads);
  assert.throws(() => prepareDevelopment(base, []));
  assert.throws(() => checkDevelopmentFile(dev, dev.files));
  assert.deepEqual(readdirSync(dev.files), ["Downloads"]);
});

test("独立开发 · CLI、未标记内容、日用根和本机登录的真实别名在写入前被拒绝", (t) => {
  const { base, daily, paths } = fixture(t);
  for (const option of ["user-data-dir", "disk-cache-dir", "log-file", "crash-dumps-dir"]) {
    const app = {
      getPath: () => base,
      commandLine: { hasSwitch: (key: string) => key === option },
    } as unknown as Electron.App;
    assert.throws(() => configureDevelopment(app), /不接受外部/);
  }
  assert.throws(() => prepareDevelopment(base, [join(paths.root, "home", ".codex")]));
  assert.equal(existsSync(paths.root), false);
  writeFileSync(join(daily, "daily"), "保留");
  symlinkSync(daily, paths.root, "junction");
  assert.throws(() => prepareDevelopment(base, []));
  assert.deepEqual(readdirSync(daily), ["daily"]);
  renameSync(paths.root, paths.root + "-alias");
  mkdirSync(paths.root);
  writeFileSync(join(paths.root, "old"), "保留");
  assert.throws(() => prepareDevelopment(base, []));
  assert.deepEqual(readdirSync(paths.root), ["old"]);
});

test("独立开发 · 只允许 files 下真实目录，拒绝两向目录别名、越界和链接文件", (t) => {
  const { base, daily } = fixture(t);
  const dev = prepareDevelopment(base, []);
  const parent = join(dev.files, "样例");
  mkdirSync(parent);
  checkDevelopmentFile(dev, join(parent, "未创建"));
  const alias = join(dev.files, "alias");
  symlinkSync(daily, alias, "junction");
  const target = join(daily, "daily");
  writeFileSync(target, "保留");
  linkSync(target, join(parent, "hard"));
  for (const path of [
    daily,
    dev.files + "-other",
    dev.profile,
    join(parent, "hard"),
    parent + sep + ".." + sep + "other",
    join(alias, "child"),
  ])
    assert.throws(() => checkDevelopmentFile(dev, path));
  const back = join(base, "back");
  symlinkSync(parent, back, "junction");
  assert.throws(() => checkDailyPath(base, join(back, "child")));
  assert.throws(() => checkDailyPath(base, dev.profile));
  checkDailyPath(base, daily);
  const db = new Store(dev.database, dev);
  try {
    assert.throws(() => db.chatStorage("pick", daily));
    assert.throws(() => db.chatStorage("pick", alias));
    symlinkSync(daily, join(parent, "Orbit Sessions"), "junction");
    assert.throws(() => db.chatStorage("pick", parent));
  } finally {
    db.close();
  }
  assert.deepEqual(readdirSync(daily), ["daily"]);
  assert.equal(readFileSync(target, "utf8"), "保留");
});

test("独立开发 · 拒绝同库、跨根、复制日用库及 SQLite 旁文件、账号和浏览配置链接", (t) => {
  const { base, daily, file } = fixture(t);
  const dev = prepareDevelopment(base, []);
  const db = new Store(file);
  db.putRecord("sample", "daily", "仅日用");
  db.close();
  const bytes = readFileSync(file);
  assert.throws(() => new Store(file, dev), DevelopmentProfileError);
  copyFileSync(file, dev.database);
  assert.throws(() => new Store(dev.database, dev), DevelopmentProfileError);
  assert.ok(readFileSync(dev.database).equals(bytes));
  assert.equal(existsSync(dev.database + "-wal") || existsSync(dev.database + "-shm"), false);
  for (const path of [
    dev.database + "-wal",
    join(dev.profile, "orbit-browser.bin"),
    join(dev.profile, "window-size.json"),
    join(dev.sessionData, "Cookies"),
    join(dev.codex, "auth.json"),
  ]) {
    linkSync(file, path);
    assert.throws(() => verifyDevelopment(dev.root, dev.id));
    rmSync(path);
  }
  symlinkSync(daily, join(dev.accounts, randomUUID()), "junction");
  assert.throws(() => verifyDevelopment(dev.root, dev.id));
  assert.ok(readFileSync(file).equals(bytes));
  assert.deepEqual(readdirSync(daily), ["hub.sqlite"]);
});

test("独立开发 · 危险的镜像、待清理、项目外和工作树位置先于迁移与清理被拒绝", (t) => {
  const { base, daily } = fixture(t);
  const dev = prepareDevelopment(base, []);
  new Store(dev.database, dev).close();
  const file = join(daily, "daily");
  writeFileSync(file, "保留");
  const changes = [
    "INSERT INTO chat_storage VALUES (1, ?, 'old')",
    "INSERT INTO chat_storage_cleanup VALUES ('id','1970-01-01',?,'old')",
    ...["standalone-root", "standalone-session", "treePolicy"].map(
      (kind) =>
        "INSERT INTO orbit_records(kind,id,data) VALUES('" +
        kind +
        "','home',json_object('path', ?))",
    ),
  ];
  for (const change of changes) {
    const raw = new DatabaseSync(dev.database);
    try {
      raw.exec(
        "DROP TABLE IF EXISTS chat_session_files; DELETE FROM chat_storage; DELETE FROM chat_storage_cleanup; DELETE FROM orbit_records WHERE kind!='development'",
      );
      raw.prepare(change).run(daily);
    } finally {
      raw.close();
    }
    assert.throws(() => new Store(dev.database, dev), DevelopmentProfileError);
    assert.equal(
      readdirSync(dev.profile).some((n) => n.startsWith("hub.sqlite.backup-")),
      false,
    );
    assert.equal(readFileSync(file, "utf8"), "保留");
  }
});

test("独立开发 · 自选镜像同路径换盘也要在库升级前中止", (t) => {
  const { base } = fixture(t);
  const dev = prepareDevelopment(base, []);
  const db = new Store(dev.database, dev);
  const mirror = join(dev.files, "Orbit Sessions");
  try {
    db.chatStorage("pick", dev.files);
  } finally {
    db.close();
  }
  new Store(dev.database, dev).close();
  renameSync(mirror, mirror + "-old");
  mkdirSync(mirror);
  const raw = new DatabaseSync(dev.database);
  raw.exec("DROP TABLE chat_session_files");
  raw.close();
  const bytes = readFileSync(dev.database);
  assert.throws(() => new Store(dev.database, dev), DevelopmentProfileError);
  assert.ok(readFileSync(dev.database).equals(bytes));
  assert.deepEqual(readdirSync(mirror), []);
  assert.equal(
    readdirSync(dev.profile).some((n) => n.includes(".backup-")),
    false,
  );
});

test("独立开发 · 两库独立迁移，升级前副本和会话附件只属于各自的目录", async (t) => {
  const { base, daily, file } = fixture(t);
  const dev = prepareDevelopment(base, []);
  const id = randomUUID();
  const choice: ChatThread["choice"] = {
    providerId: randomUUID(),
    protocol: "chat",
    host: "https://example.invalid",
    model: "demo",
    mode: "chat",
    effort: "auto",
  };
  for (const [name, path] of [
    ["日用", file],
    ["开发", dev.database],
  ]) {
    const db = new Store(path, name === "开发" ? dev : undefined);
    try {
      db.putChatThread({ id, choice, title: name, updated: 1, archived: false, pinned: false });
      db.putChatTurn(id, {
        id: randomUUID(),
        choice,
        status: "已完成",
        time: 1,
        reply: name,
        providerName: name,
        input: { text: name, files: [{ name: "材料.txt", type: "text", data: name }] },
      });
      await setImmediate();
    } finally {
      db.close();
    }
  }
  const dailyBytes = readFileSync(file);
  const raw = new DatabaseSync(dev.database);
  raw.exec("DROP TABLE chat_session_files");
  raw.close();
  for (let n = 0; n < 2; n++) {
    const db = new Store(dev.database, dev);
    try {
      assert.equal(db.chatTurns(id)[0].reply, "开发");
      await setImmediate();
    } finally {
      db.close();
    }
  }
  assert.ok(readFileSync(file).equals(dailyBytes));
  assert.equal(
    readdirSync(daily).some((n) => n.includes(".backup-")),
    false,
  );
  const copies = readdirSync(dev.profile).filter((n) => n.includes(".backup-"));
  assert.equal(copies.length, 1);
  const copy = new DatabaseSync(join(dev.profile, copies[0]), { readOnly: true });
  try {
    assert.equal(
      copy.prepare("SELECT data FROM orbit_records WHERE kind='development'").get()?.data,
      JSON.stringify(dev.id),
    );
    assert.equal(
      copy.prepare("SELECT name FROM sqlite_master WHERE name='chat_session_files'").get(),
      undefined,
    );
  } finally {
    copy.close();
  }
  for (const [name, path] of [
    ["日用", daily],
    ["开发", dev.profile],
  ]) {
    const folder = join(path, "sessions", "1970", "01", "01", id);
    const line = JSON.parse(
      readFileSync(join(folder, "conversation.jsonl"), "utf8").split("\n")[0],
    );
    assert.equal(line.content, name);
    assert.equal(readFileSync(join(folder, line.attachments[0].path), "utf8"), name);
  }
});

test("独立开发 · 异常退出后按 WAL 最新事务拦截冲突，不改原库和旁文件", (t) => {
  const { base, daily } = fixture(t);
  const dev = prepareDevelopment(base, []);
  new Store(dev.database, dev).close();
  const writer = new DatabaseSync(dev.database);
  try {
    writer.exec("PRAGMA wal_autocheckpoint=0");
    writer.prepare("INSERT INTO chat_storage VALUES(1, ?, 'test')").run(daily);
    const originals = [dev.database, dev.database + "-wal", dev.database + "-shm"];
    const bytes = originals.map((path) => readFileSync(path));
    assert.throws(() => new Store(dev.database, dev), DevelopmentProfileError);
    assert.ok(originals.every((path, index) => readFileSync(path).equals(bytes[index])));
    assert.deepEqual(readdirSync(dev.temp), []);
  } finally {
    writer.close();
  }
});

test("独立开发 · 异常退出后有效 WAL 可重放，缺失共享内存也保留最新开发记录", (t) => {
  const { base, daily } = fixture(t);
  const dev = prepareDevelopment(base, []);
  new Store(dev.database, dev).close();
  const writer = new DatabaseSync(dev.database);
  // 取已提交、尚未检查点落盘的文件对，模拟进程中断。避免真的中断桌面或依赖残留锁。
  const files = [dev.database, dev.database + "-wal"];
  try {
    writer.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0");
    writer
      .prepare("INSERT INTO orbit_records(kind,id,data) VALUES('sample','last',?)")
      .run(JSON.stringify("最后一条"));
    const pair = files.map((path) => readFileSync(path));
    assert.ok(pair[1].length > 0);
    writer.close();
    files.forEach((path, i) => writeFileSync(path, pair[i]));
  } finally {
    if (writer.isOpen) writer.close();
  }
  assert.equal(existsSync(dev.database + "-shm"), false);
  const recovered = new Store(dev.database, dev);
  try {
    assert.equal(recovered.record("sample", "last"), "最后一条");
    assert.deepEqual(readdirSync(dev.temp), []);
    assert.deepEqual(readdirSync(daily), []);
  } finally {
    recovered.close();
  }
});

test("独立开发 · 相同账号编号分属两套受管登录目录，拒绝本机回退和跨目录链接", async (t) => {
  const { base, file } = fixture(t);
  const dev = prepareDevelopment(base, []);
  const id = randomUUID(),
    homeKey = randomUUID();
  const account = {
    id,
    homeKey,
    identityKey: randomUUID(),
    source: "managed" as const,
    name: "样例",
    status: "已登录" as const,
    displayEmail: "",
    plan: "",
    checkedAt: 1,
    createdAt: 1,
  };
  const db = new Store(file),
    other = new Store(dev.database, dev);
  const daily = new CodexAccounts(db),
    isolated = new CodexAccounts(other);
  const login = join(db.codexRoot(), homeKey),
    target = join(dev.accounts, homeKey);
  try {
    for (const store of [db, other]) {
      mkdirSync(join(store.codexRoot(), homeKey), { recursive: true });
      store.putCodexAccount(account);
    }
    assert.equal(daily.resolve(id).root, login);
    assert.equal(isolated.resolve(id).root, target);
    writeFileSync(join(login, "auth.json"), "日用样例");
    linkSync(join(login, "auth.json"), join(target, "auth.json"));
    assert.throws(() => isolated.resolve(id), /异常/);
    assert.equal(readFileSync(join(login, "auth.json"), "utf8"), "日用样例");
    rmSync(join(target, "auth.json"));
    linkSync(join(login, "auth.json"), join(target, "state_5.sqlite"));
    assert.throws(() => verifyDevelopment(dev.root));
    assert.throws(() => isolated.resolve(id), /异常链接/);
    rmSync(join(target, "state_5.sqlite"));
    other.putCodexAccount({ ...account, source: "local", homeKey: undefined });
  } finally {
    await daily.close();
    await isolated.close();
    db.close();
    other.close();
  }
  assert.throws(() => new Store(dev.database, dev), DevelopmentProfileError);
});

test("独立开发 · 凭据和浏览配置按代际隔离，即使底层系统密钥相同也不能串用", async (t) => {
  const { base, daily } = fixture(t);
  const dev = prepareDevelopment(base, []);
  // 使用同一可逆替身测试归属判断，不访问系统服务，不将内容写到日志。
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (bytes: Buffer) => ({ result: bytes.toString() }),
  } as unknown as Electron.SafeStorage;
  const vault = developmentVault(storage, dev);
  const other = developmentVault(storage, { ...dev, id: randomUUID() });
  const source = JSON.stringify(["example.invalid", "model", randomUUID()]);
  const data = await vault.encryptStringAsync(source);
  assert.ok((await vault.decryptStringAsync(data)).result === source);
  await assert.rejects(other.decryptStringAsync(data), /不属于/);
  await assert.rejects(
    vault.decryptStringAsync(await storage.encryptStringAsync(source)),
    /不属于/,
  );
  const changed = await other.encryptStringAsync(source);
  changed.copy(data, 0, 0, changed.indexOf(10) + 1);
  await assert.rejects(other.decryptStringAsync(data), /校验失败/);
  const browsing = await vault.encryptStringAsync(
    JSON.stringify(["orbit-browse-v1", { downloads: daily }]),
  );
  await assert.rejects(other.decryptStringAsync(browsing), /不属于/);
  const env = developmentEnvironment(dev, {
    PATH: "/usr/bin",
    CODEX_HOME: daily,
    HOME: daily,
    TMPDIR: daily,
    CODEX_SQLITE_HOME: daily,
    OPENAI_API_KEY: "fixture",
    DWS_PROFILE: "fixture",
    HTTP_PROXY: "fixture",
    AWS_PROFILE: "fixture",
    NODE_OPTIONS: "fixture",
  });
  assert.equal(env.HOME, dev.home);
  assert.equal(env.CODEX_HOME, dev.codex);
  assert.equal(env.TMPDIR, dev.temp);
  assert.ok(!Object.values(env).some((item) => item === daily || item === "fixture"));
});

test("独立开发 · 启动、唤醒、过期任务与样例导入不恢复订阅、定时、构建或通知", async (t) => {
  const { base, daily } = fixture(t);
  const dev = prepareDevelopment(base, []);
  const db = new Store(dev.database, dev);
  const calls: string[] = [];
  const dws = new Dws(async () => {
    calls.push("DWS");
    throw Error();
  });
  t.mock.method(dws, "listen", async () => {
    calls.push("订阅");
  });
  t.mock.method(globalThis, "fetch", async () => {
    calls.push("网络");
    throw Error();
  });
  const engine = new Engine(
    db,
    {
      refresh: () => {},
      notify: () => calls.push("系统通知"),
      answerNotice: () => calls.push("待答提醒"),
      open: () => calls.push("外部链接"),
      seal: async () => {
        calls.push("创建认证");
        throw Error();
      },
      unlock: async () => {
        calls.push("读取认证");
        throw Error();
      },
      telegramVault: async () => {
        calls.push("Telegram");
        throw Error();
      },
    },
    Date.now,
    dws,
  );
  try {
    const id = randomUUID();
    const task = { ...defaults, name: "导入样例", conn: id, on: true, notify: true };
    await engine.handle({
      op: "import",
      commit: true,
      data: {
        version: 1,
        alerts: true,
        connections: [{ id, s: 0, host: "https://example.invalid", name: "样例" }],
        tasks: [task],
      },
    });
    const [saved] = db.tasks();
    assert.ok(saved && !saved.on && !saved.notify && saved.due === null);
    assert.equal(db.connections()[0].active, false);
    assert.equal(db.auths().length, 0);
    db.putDwsAuth({
      id,
      profile: "org:test",
      name: "样例",
      org: "组",
      user: "测试",
      authenticated: true,
      refreshable: true,
      expires: 1,
      refreshUntil: 2,
      tested: 1,
      inbox: { direct: true, mention: true, notify: true },
    });
    db.putTelegram(randomUUID(), "fixture");
    db.putRecord("rule", randomUUID(), { enabled: true });
    // 模拟调试过程直接遗留的已启用任务，验证调度入口本身也会拒绝执行。
    t.mock.method(db, "tasks", () => [{ ...saved, on: true, due: 1 }]);
    const trigger = t.mock.method(engine, "trigger", () => {
      calls.push("定时");
    });
    engine.start();
    engine.resume();
    engine.tick();
    await setImmediate();
    assert.equal(trigger.mock.callCount(), 0);
    assert.ok(db.settings().pause && !db.settings().alerts);
    const denied: Request[] = [
      { op: "dwsAccounts" },
      { op: "dwsHistory", id },
      { op: "telegramTest", id },
      {
        op: "authenticate",
        save: true,
        data: {
          s: jenkins,
          host: "https://example.invalid",
          user: "sample",
          name: "样例",
          token: randomUUID(),
        },
      },
      { op: "codexAccounts", action: { kind: "link", name: "本机" } },
      {
        op: "chatSaveProvider",
        data: {
          name: "本机",
          protocol: "codex",
          host: "codex://local",
          models: ["demo"],
          enabled: true,
        },
      },
      { op: "pref", data: { pause: false } },
      { op: "pref", data: { alerts: true } },
      { op: "save", data: task },
    ];
    for (const cmd of denied) await assert.rejects(engine.handle(cmd), /隔离开发版/);
    await assert.rejects(engine.handle({ op: "chatStorage", action: "pick" }, daily), /隔离开发版/);
    await assert.rejects(
      engine.handle({ op: "standaloneChat", action: "apply" }, JSON.stringify([daily, "fixture"])),
      /隔离开发版/,
    );
    assert.deepEqual(readdirSync(daily), []);
    assert.deepEqual(calls, []);
  } finally {
    await engine.shutdown(1000);
  }
});
