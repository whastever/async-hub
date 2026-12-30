import {
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import type { Store } from "../../apps/engine/src/store";
import { selectRepositories } from "../../apps/engine/src/workspace/repositories";
import { seedMRs } from "../engine/iteration-fixture";
import type {
  DeliveryChoice,
  Request,
  Result,
} from "../../packages/protocol/src";
import { request } from "../../packages/protocol/src";
import { Engine } from "../../apps/engine/src/engine";
import { buildVersion } from "../../apps/engine/src/builds/build-version";
import { identity } from "../../apps/engine/src/development/project-folders";
import type { Grant } from "../../apps/engine/src/development/project-access";
import assert from "node:assert/strict";

/** 全新临时目录内放置最小 Git 格式样本，构造不同的只读现场。测试不调用 Git 写命令，也不接触用户项目。 */
export function sampleCheckouts() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orbit-versions-test-")));
  /** 仅在本次临时目录内放置合成文件，样本不接受调用方指定的任意路径。 */
  function put(path: string, data: Buffer | string) {
    const dest = join(dir, path);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, data);
  }
  /** 用两个预设快照模拟同一仓库下的不同检出和子模块指针。 */
  function fixture(name: string, links: Record<string, string> = {}) {
    const admin = name + "/.git/";
    mkdirSync(join(dir, admin, "objects"), { recursive: true });
    put(
      admin + "config",
      "[core]\n\trepositoryformatversion = 0\n\tbare = false\n" +
        '[remote "origin"]\n\turl = https://git.example.invalid/test\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "feature"]\n\tremote = origin\n\tmerge = refs/heads/feature\n',
    );
    /** 生成与 Git 读命令兼容的压缩对象文件。 */
    function object(type: string, value: Buffer | string) {
      const full = Buffer.concat([
        Buffer.from(type + " " + Buffer.byteLength(value) + "\0"),
        Buffer.from(value),
      ]);
      const id = createHash("sha1").update(full).digest("hex");
      put(
        admin + "objects/" + id.slice(0, 2) + "/" + id.slice(2),
        deflateSync(full),
      );
      return id;
    }
    const body = "测试材料 " + name + "\n";
    const entries = [
      { path: "readme.txt", id: object("blob", body), mode: "100644" },
      ...Object.entries(links).map(([path, id]) => ({
        path,
        mode: "160000",
        id,
      })),
    ];
    put(name + "/readme.txt", body);
    if (Object.keys(links).length) {
      const modules = Object.keys(links)
        .map(
          (x) =>
            '[submodule "' +
            x +
            '"]\n\tpath = ' +
            x +
            "\n\turl = ./" +
            x +
            "\n",
        )
        .join("");
      put(name + "/.gitmodules", modules);
      entries.push({
        path: ".gitmodules",
        id: object("blob", modules),
        mode: "100644",
      });
    }
    entries.sort((a, b) =>
      Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
    );
    const tree = object(
      "tree",
      Buffer.concat(
        entries.flatMap((e) => [
          Buffer.from(e.mode + " " + e.path + "\0"),
          Buffer.from(e.id, "hex"),
        ]),
      ),
    );
    const author = "Orbit Test <test@example.invalid> 1700000000 +0000\n";
    const base = object(
      "commit",
      "tree " +
        tree +
        "\nauthor " +
        author +
        "committer " +
        author +
        "\nbase " +
        name +
        "\n",
    );
    const head = object(
      "commit",
      "tree " +
        tree +
        "\nparent " +
        base +
        "\nauthor " +
        author +
        "committer " +
        author +
        "\nnext " +
        name +
        "\n",
    );
    put(admin + "HEAD", "ref: refs/heads/feature\n");
    put(admin + "refs/heads/main", base + "\n");
    put(admin + "refs/heads/feature", head + "\n");
    // 跟踪引用有意落后。读取时不得拉取或以此推论服务器当前状态。
    put(admin + "refs/remotes/origin/feature", base + "\n");
    const header = Buffer.alloc(12);
    header.write("DIRC");
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(entries.length, 8);
    const bodyIndex = Buffer.concat([
      header,
      ...entries.map((e) => {
        const bytes = Buffer.from(e.path);
        const row = Buffer.alloc(Math.ceil((63 + bytes.length) / 8) * 8);
        row.writeUInt32BE(parseInt(e.mode, 8), 24);
        Buffer.from(e.id, "hex").copy(row, 40);
        row.writeUInt16BE(bytes.length, 60);
        bytes.copy(row, 62);
        return row;
      }),
    ]);
    put(
      admin + "index",
      Buffer.concat([bodyIndex, createHash("sha1").update(bodyIndex).digest()]),
    );
    return {
      path: join(dir, name),
      base,
      head,
      /** 更换合成 HEAD 文件，模拟用户已经切换了检出后的磁盘状态。 */
      branch(value: "feature" | "main") {
        put(admin + "HEAD", "ref: refs/heads/" + value + "\n");
      },
    };
  }
  const a = fixture("web/A"),
    b = fixture("web/B"),
    web = fixture("web", { A: a.base, B: b.head }),
    h5 = fixture("h5");
  put("web/B/readme.txt", "子模块的本机未提交内容\n");
  return {
    dir,
    a,
    b,
    web,
    h5,
    /** 仅回收本函数独立创建的测试目录。 */
    close() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 从生产的仓库登记入口和任务快照生成候选，不创建正式账号或启动远端调用。 */
export async function deliverySetup(
  db: Store,
  sample: ReturnType<typeof sampleCheckouts>,
) {
  const seeded = seedMRs(db, true);
  const repos = await selectRepositories(db, sample.dir);
  const space = { ...seeded.space, roots: repos.map((r) => r.id) };
  const rows = seeded.rows.map((x, i) => ({
    ...x,
    repo: ["demo/web", "demo/A", "demo/h5"][i],
    sha: [sample.web, sample.a, sample.h5][i].head,
  }));
  db.replace(seeded.task.id, rows);
  const items = db.checklist();
  db.putRecord("workspace", space.id, { ...space, updated: 1 });
  db.setPrefs({ ...db.settings(), pause: true, alerts: false });
  const choices: DeliveryChoice[] = repos.map((r) => ({
    repo: r.id,
    target: "main",
    mr: items.find((x) => x.repo === "demo/" + r.name)?.identity,
  }));
  return { ...seeded, space, rows, choices, repos, id: space.id };
}

/** 以合成对话身份经过正式采集器产生 03a 证据，文件仅位于合成工作树。 */
export async function deliveryChat(db: Store, path: string) {
  const id = randomUUID(),
    turn = randomUUID(),
    projectId = randomUUID(),
    folderId = randomUUID();
  const choice = {
    providerId: randomUUID(),
    model: "local",
    protocol: "codex" as const,
    host: "codex://local",
    mode: "chat" as const,
    effort: "auto" as const,
  };
  const snapshot = {
    folderId,
    direct: "user" as const,
    name: "开发",
    captured: 1,
    files: 1,
    excluded: 0,
  };
  const root = { id: folderId, path, identity: identity(path) };
  db.putChatThread({
    id,
    projectId,
    snapshot,
    choice,
    title: "交付对话",
    updated: 0,
    pinned: false,
    archived: false,
  });
  db.putChatTurn(id, {
    id: turn,
    choice,
    time: 1,
    status: "已完成",
    input: { text: "不应进入清单", files: [] },
    reply: "检查过",
    providerName: "测试",
  });
  const grant = {
    choice,
    view: {
      ...snapshot,
      id,
      projectId,
      version: randomUUID(),
      account: "临时",
      providerId: choice.providerId,
    },
    plan: { root, account: { key: "1", fallback: [] } },
    source: root,
  } as unknown as Grant;
  const capture = db.changes.start(grant, path, id, turn, randomUUID())!;
  const signal = new AbortController().signal;
  await capture.begin(signal);
  await capture.seal(signal);
  db.changes.finish(capture.record, grant);
  return { id, turn };
}

/** 使用项目真实命令校验和引擎路由，禁止测试产生外部作用。 */
export function deliveryEngine(db: Store) {
  const engine = new Engine(db, {
    unlock: () => assert.fail("不得解密"),
    seal: () => assert.fail("不得保存密钥"),
    open: assert.fail,
    notify: assert.fail,
    refresh: () => {},
  });
  /** 通过共享协议检查所有参数。 */
  async function call<T extends Request>(m: T) {
    return (await engine.handle(request.parse(m))) as Result<T>;
  }
  return { call, engine };
}

/** 合成两次指定构建，一次仅有分支，一次由同编号的 Jenkins 字段提供完整提交。 */
export function deliveryProofs(
  db: Store,
  sample: ReturnType<typeof sampleCheckouts>,
) {
  const a = {
    id: randomUUID(),
    host: "https://ci.example.invalid",
    s: 3 as const,
    user: "tester",
    uid: "tester",
    name: "测试服务",
    tested: 1,
    cipher: "test",
  };
  db.putAuth(a);
  /** 为不同任务生成独立队列号和构建号，防止版本证据串用。 */
  const make = (job: string, n: number) => ({
    id: randomUUID(),
    authId: a.id,
    user: a.user,
    job: ["project", job],
    queue: n,
    number: n + 100,
    status: "成功" as const,
    environment: "TEST",
    time: 1,
  });
  const web = make("web", 7),
    h5 = make("h5", 8);
  db.putBuild({
    ...web,
    revision: buildVersion(web, 7, [{ branch: [{ name: "feature" }] }]),
  });
  db.putBuild({
    ...h5,
    revision: buildVersion(h5, 8, [{ SHA1: sample.h5.head }]),
  });
  return { web, h5 };
}
