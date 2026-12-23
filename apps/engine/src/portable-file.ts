import {
  randomBytes,
  randomUUID,
  scrypt,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import { statfs,open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Problem } from "../../../packages/protocol/src";

// 格式号决定密钥派生参数。固定头、盐和随机数参与认证，包内无明文业务清单。
const header = Buffer.from("ORBIT\x00\x01", "binary"),
  prefixSize = header.length + 16 + 12,
  tagSize = 16;
// 在读入前限制单包体积，给解密及 JSON 校验留下引擎内存空间。
export const maxPortableBytes = 64 * 1024 * 1024;
const tooLarge = "单包上限 64 MiB，请减少所选类别或分批备份";

/** 使用 Node 内置异步派生，避免等待用户口令计算时暂停引擎轮询。 */
function derive(password: string, salt: Buffer) {
  if (password.length < 10 || password.length > 256 || !password.trim())
    throw new Problem("备份口令需要 10 至 256 个字符");
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      password,
      salt,
      32,
      { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

/** 每次生成新的盐和随机数，即使相同内容也不复用上次的文件。 */
async function seal(value: unknown, password: string) {
  const plain = Buffer.from(JSON.stringify(value));
  if (plain.length > maxPortableBytes - prefixSize - tagSize)
    throw new Problem(tooLarge);
  const salt = randomBytes(16),
    nonce = randomBytes(12),
    prefix = Buffer.concat([header, salt, nonce]);
  const key = await derive(password, salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(prefix);
    return Buffer.concat([
      prefix,
      cipher.update(plain),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
  } finally {
    key.fill(0);
    plain.fill(0);
  }
}

/** 先认证整包，再将明文交给业务协议校验。 */
async function unpack(data: Buffer, password: string): Promise<unknown> {
  if (!data.subarray(0, header.length).equals(header))
    throw new Problem("非 Orbit 备份或文件格式版本不兼容");
  const key = await derive(
    password,
    data.subarray(header.length, header.length + 16),
  );
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      data.subarray(header.length + 16, prefixSize),
    );
    decipher.setAAD(data.subarray(0, prefixSize));
    decipher.setAuthTag(data.subarray(-tagSize));
    const clear = Buffer.concat([
      decipher.update(data.subarray(prefixSize, -tagSize)),
      decipher.final(),
    ]);
    try {
      return JSON.parse(clear.toString("utf8"));
    } finally {
      clear.fill(0);
    }
  } catch {
    throw new Problem("口令错误或备份文件不完整，请核对后重试");
  } finally {
    key.fill(0);
  }
}

/** 从同一已打开的普通文件读取精确长度，拒绝空文件、超大包和读取中改变的内容。 */
async function readExact(file: FileHandle) {
  const stat = await file.stat();
  if (!stat.isFile() || stat.size <= prefixSize + tagSize)
    throw new Problem("请选择完整的 Orbit 备份文件");
  if (stat.size > maxPortableBytes) throw new Problem(tooLarge);
  const data = Buffer.alloc(stat.size);
  let position = 0;
  while (position < data.length) {
    const { bytesRead } = await file.read(
      data,
      position,
      data.length - position,
      position,
    );
    if (!bytesRead) throw new Problem("备份读取不完整");
    position += bytesRead;
  }
  if ((await file.stat()).size !== stat.size)
    throw new Problem("备份读取期间文件发生变化");
  return data;
}

/** 文件路径由主进程的选取器单独传入，错误信息不回显本机地址。 */
export async function readPortable(path: string, password: string) {
  try {
    const file = await open(path, "r");
    try {
      return await unpack(await readExact(file), password);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof Problem) throw error;
    throw new Problem("无法读取备份，请检查文件权限和可用空间");
  }
}

/** 以私有权限创建同目录临时文件，落盘并回读认证成功后发布到唯一新文件。 */
export async function writePortable(
  directory: string,
  password: string,
  value: unknown,
) {
  const name =
    "Orbit-" +
    new Date().toISOString().replaceAll(/[:.]/g, "-") +
    "-" +
    randomUUID() +
    ".orbit";
  const end = join(directory, name),
    temp = end + ".part";
  let owned = false;
  try {
    const bytes = await seal(value, password);
    const disk=await statfs(directory,{bigint:true});
    ensureCapacity(disk.bavail*disk.bsize,bytes.length);
    const file = await open(temp, "wx+", 0o600);
    owned = true;
    try {
      await file.writeFile(bytes);
      await file.sync();
      const stored = await readExact(file);
      if (!stored.equals(bytes))
        throw new Problem("写入后校验失败，未生成备份");
      await unpack(stored, password);
    } finally {
      await file.close();
    }
    await rename(temp, end);
    owned = false;
    return { name, bytes: bytes.length };
  } catch (error) {
    if (error instanceof Problem) throw error;
    throw new Problem("备份未完成，请检查目录权限、可用空间和设备连接");
  } finally {
    if (owned) await unlink(temp).catch(() => {});
  }
}

/** 只用当前用户可分配块估计下限。并发写满仍由临时文件失败保护旧包。 */
export function ensureCapacity(available:bigint,bytes:number){
 if(available<BigInt(bytes))throw new Problem("可用空间不足，旧备份保留，请按类别分批备份或更换目录");
}
