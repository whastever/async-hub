import { useState } from "react";
import { DraftKeys } from "./command-drafts";
import { DirectoryChoice, Group, usePreset } from "./preference-controls";

/** 只解码手选的静态图片供检查，既不注册按键也不执行伙伴目录里的代码。 */
export function CompanionDrafts() {
  const { change } = usePreset();
  const [choices, list] = useState<{ name: string; image: string }[]>([]);
  const [files, set] = useState<File[]>([]),
    [result, show] = useState<string[]>([]),
    [busy, wait] = useState(false);
  /** 重新检查文件是否可用，不缓存像素或读取旁边的清单内容。 */
  async function check(items: File[]) {
    set(items);
    wait(true);
    const notes: string[] = [];
    const next: typeof choices = [];
    if (items.length > 32) notes.push("仅检查前 32 个图片文件。");
    for (const file of items.slice(0, 32)) {
      try {
        if (file.size > 4 * 1024 * 1024) throw Error();
        const image = await createImageBitmap(file, { resizeWidth: 72, resizeHeight: 72 });
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 72;
        canvas.getContext("2d")?.drawImage(image, 0, 0);
        image.close();
        next.push({ name: file.name, image: canvas.toDataURL("image/png") });
        notes.push(file.name + " · 可读取");
      } catch {
        notes.push(file.name + " · 文件损坏、已移动或超过 4 MB");
      }
    }
    list(next);
    show(notes.length ? notes : ["目录里没有支持的 PNG 或 WebP 图片。"]);
    wait(false);
  }
  return (
    <>
      <Group
        title="全局唤起智能伙伴"
        note="独立于应用内的迷你窗快捷键。显式应用后可从其他应用切换迷你窗。"
      >
        <DraftKeys rows={[{ name: "桌面全局唤起" }]} />
      </Group>
      <Group
        title="自定义智能伙伴"
        note="选取目录并点击使用后，只在 Orbit 中保存所选静态图片的缩略图。不会加载脚本。"
      >
        <DirectoryChoice title="自定义伙伴目录" purpose="companions" />
        <div className="preference-actions">
          <label className="btn pref-file">
            打开目录
            <input
              aria-label="打开伙伴目录"
              type="file"
              {...{ webkitdirectory: "" }}
              multiple
              disabled={busy}
              onChange={(e) => {
                const items = Array.from(e.target.files ?? []);
                e.target.value = "";
                if (items.length) void check(items.filter((f) => /\.(png|webp)$/i.test(f.name)));
              }}
            />
          </label>
          <button
            className="btn"
            disabled={busy || !files.length}
            onClick={() => void check(files)}
          >
            重新加载图片
          </button>
        </div>
        <div className="preference-actions">
          {choices.map((item, i) => (
            <button
              type="button"
              key={i}
              className="btn"
              disabled={busy}
              onClick={() => void change({ customPet: item.image, miniPet: "custom" })}
            >
              <img alt="" src={item.image} width={22} height={22} />
              使用 {item.name}
            </button>
          ))}
        </div>
        <div role="status" className="preference-hint">
          {busy ? "检查中…" : result.map((r, i) => <div key={i}>{r}</div>)}
        </div>
      </Group>
    </>
  );
}
