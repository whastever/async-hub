import type { Prefs } from "../../../../packages/protocol/src";
/** 音频设备不可用时回退系统默认，不改系统路由。 */
export async function routeAudio(audio: HTMLMediaElement, device?: string) {
  if (!audio.setSinkId) return;
  try {
    await audio.setSinkId(device || "");
  } catch {
    await audio.setSinkId("").catch(() => {});
  }
}
/** 用户主动保存的音频独立于偏好表，仅在本机 Chromium 数据库保存一份。 */
export function audioStore<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
  name: "orbit-notice" | "orbit-recordings" = "orbit-notice",
) {
  return new Promise<T>((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("audio");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("audio", mode);
      const job = action(tx.objectStore("audio"));
      tx.oncomplete = () => {
        db.close();
        resolve(job.result);
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}
/** 等待文件副本提交成功后才写偏好；写入失败时回收候选副本。 */
export async function saveTone(
  file: File | undefined,
  prefs: Prefs,
  change: (data: Partial<Prefs>) => Promise<boolean>,
) {
  const id = crypto.randomUUID();
  if (file) await audioStore("readwrite", (s) => s.put(file.slice(), id));
  const ok = await change({
    noticeAudio: file ? { id, name: file.name } : null,
    useNoticeAudio: !!file,
  });
  if (!ok) {
    if (file) await audioStore("readwrite", (s) => s.delete(id));
    throw Error("写入失败");
  }
  if (prefs.noticeAudio) await audioStore("readwrite", (s) => s.delete(prefs.noticeAudio!.id));
}
/** 从选择开始到播放完毕均可取消；换页、停止或解码失败都释放副本地址。 */
export function customTone(prefs: Prefs, complete: (failed: boolean) => void) {
  let ended = false,
    url = "",
    player: HTMLAudioElement | undefined;
  const timeout = setTimeout(() => stop(true), 31000);
  /** 对取消、播放完毕与设备切换竞争只通知一次。 */
  function stop(error = false) {
    if (ended) return;
    ended = true;
    clearTimeout(timeout);
    player?.pause();
    if (url) URL.revokeObjectURL(url);
    complete(error);
  }
  /** 只读取当前已确认的音频副本，禁止迟到结果唤起播放。 */
  async function start() {
    const id = prefs.noticeAudio?.id;
    if (!id) return stop(true);
    const blob = await audioStore<Blob>("readonly", (s) => s.get(id));
    if (ended) return;
    if (!(blob instanceof Blob) || blob.size > 10 * 1024 * 1024) return stop(true);
    url = URL.createObjectURL(blob);
    player = new Audio(url);
    player.onended = () => stop();
    player.onerror = () => stop(true);
    await routeAudio(player, prefs.audioOutput);
    if (!ended) await player.play();
  }
  void start().catch(() => stop(true));
  return () => stop();
}
