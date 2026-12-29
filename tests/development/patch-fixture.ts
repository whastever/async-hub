import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import type { Store } from "../../apps/engine/src/store";

/** 在空白临时目录生成确定的最小 Git 格式样本。绝不接触开发仓库或执行写入型 Git 命令。 */
export function patchFixture(db: Store, root: string) {
  const repo = randomUUID();
  const dir = join(root, ".git");
  mkdirSync(join(dir, "refs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  /** 生成仅供只读 Git 元数据查询使用的固定对象。 */
  function object(kind: string, data: Buffer) {
    const raw = Buffer.concat([
      Buffer.from(kind + " " + data.length + "\0"),
      data,
    ]);
    const oid = createHash("sha1").update(raw).digest();
    const key = oid.toString("hex");
    mkdirSync(join(dir, "objects", key.slice(0, 2)), { recursive: true });
    writeFileSync(
      join(dir, "objects", key.slice(0, 2), key.slice(2)),
      deflateSync(raw),
    );
    return oid;
  }
  const blob = object("blob", Buffer.from("old\n"));
  const tree = object(
    "tree",
    Buffer.concat([Buffer.from("100644 main.txt\0"), blob]),
  );
  const head = object(
    "commit",
    Buffer.from(
      "tree " +
        tree.toString("hex") +
        "\nauthor Fixture <fixture@example.invalid> 1 +0000\ncommitter Fixture <fixture@example.invalid> 1 +0000\n\nsample\n",
    ),
  );
  writeFileSync(join(dir, "HEAD"), head.toString("hex") + "\n");
  const index = Buffer.alloc(12 + 72);
  index.write("DIRC");
  index.writeUInt32BE(2, 4);
  index.writeUInt32BE(1, 8);
  index.writeUInt32BE(0o100644, 36);
  object("blob", Buffer.from("staged\n")).copy(index, 52);
  index.writeUInt16BE(8, 72);
  index.write("main.txt", 74);
  writeFileSync(
    join(dir, "index"),
    Buffer.concat([index, createHash("sha1").update(index).digest()]),
  );
  writeFileSync(join(root, "main.txt"), "staged\ncurrent\n");
  writeFileSync(join(root, "src/new.txt"), "local");
  writeFileSync(join(root, "lock.txt"), "dep-1");
  db.putRecord("repo", repo, { id: repo, name: "合成补丁项目", path: root });
  return repo;
}
