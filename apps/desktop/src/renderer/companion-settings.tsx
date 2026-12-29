import { useEffect, useState } from "react";
import { RefreshCw, RotateCcw } from "lucide-react";
import type { PreferenceProps } from "./desktop-preferences";
import type { DesktopPulse } from "../../../../packages/protocol/src";
import { NativeSelect, Option } from "./components";

const pets = { sprout: "豆芽", comet: "小行星", custom: "自定义伙伴" };
type Pet = keyof typeof pets;

/** 固定包内资源，迷你窗只接收枚举和尺寸，绝不解析文件路径。 */
function artwork(id: Pet, image?: string) {
  if (id === "custom") return image;
  return id === "sprout" ? "./companions/sprout.svg" : "./companions/comet.svg";
}

/** 在迷你窗显示已选择的伙伴，失效时隐藏图片，保留所有状态按钮。 */
export function MiniPet({ pet }: { pet: DesktopPulse["pet"] }) {
  const [missing, fail] = useState<string>();
  if (!pet || (pet.id === "custom" && !pet.image) || missing === pet.id) return null;
  return (
    <aside className="mini-companion">
      <img
        alt={pets[pet.id]}
        width={pet.size}
        height={pet.size}
        src={artwork(pet.id, pet.image)}
        onError={() => fail(pet.id)}
      />
    </aside>
  );
}

/** 重新探测随包伙伴，旧响应不得清空新选择。滑动仅预览，松开或键盘操作后再保存。 */
export function CompanionSettings({ prefs, change }: PreferenceProps) {
  const [revision, reload] = useState(0);
  const [available, set] = useState<Pet[]>();
  const [draft, resize] = useState<number>();
  const [message, say] = useState("");
  const saved = prefs.miniPet ?? "none";
  const size = draft ?? prefs.petSize ?? 60;
  const selected = saved !== "none" && available?.includes(saved) ? saved : "none";
  useEffect(() => {
    let live = true;
    // 保留刷新前的可用项，避免键入或拖动过程中卸载滑块、丢失松开事件。
    void Promise.all(
      (Object.keys(pets) as Pet[]).map(async (id) => {
        const img = new Image();
        if (id === "custom" && !prefs.customPet) return undefined;
        img.src = id === "custom" ? prefs.customPet! : artwork(id) + "?rev=" + revision;
        try {
          await img.decode();
          return id;
        } catch {
          return undefined;
        }
      }),
    ).then(async (result) => {
      if (!live) return;
      const next = result.filter((item): item is Pet => !!item);
      set(next);
      if (next.length) say("");
      if (saved !== "none" && !next.includes(saved)) {
        resize(undefined);
        const ok = await change({ miniPet: "none" });
        if (live)
          say(ok ? "已选择的伙伴不可用，已切换为无伙伴。" : "伙伴资源失效，未能保存回退选择。");
      }
    });
    return () => {
      live = false;
    };
  }, [revision, saved, prefs.customPet]);
  /** 只写入变化后的尺寸，失败仍以已保存偏好为准。 */
  async function save(n: number) {
    if (n !== (prefs.petSize ?? 60)) await change({ petSize: n });
    resize(undefined);
  }
  return (
    <section className="pref-section" aria-label="我的智能伙伴">
      <Option title="我的智能伙伴" hint="内置伙伴或你在本机导入的静态图片。">
        <NativeSelect
          aria-label="选择智能伙伴"
          value={selected}
          disabled={!available}
          onChange={(e) => {
            resize(undefined);
            void change({ miniPet: e.target.value as typeof saved });
          }}
        >
          <option value="none">无伙伴</option>
          {available?.map((id) => (
            <option key={id} value={id}>
              {pets[id]}
            </option>
          ))}
        </NativeSelect>
        <button className="btn" disabled={!available} onClick={() => reload((n) => n + 1)}>
          <RefreshCw size={14} />
          刷新伙伴
        </button>
      </Option>
      {message && <p role="status">{message}</p>}
      {available?.length === 0 && <p role="status">暂无可用伙伴，请刷新重试。</p>}
      {selected !== "none" && (
        <>
          <div className="pet-preview">
            <img
              alt={pets[selected]}
              width={size}
              height={size}
              src={artwork(selected, prefs.customPet)}
            />
          </div>
          <Option title="伙伴大小" hint={size + " px"}>
            <input
              className="pet-size"
              type="range"
              aria-label="伙伴大小"
              min={32}
              max={96}
              value={size}
              onChange={(e) => resize(e.target.valueAsNumber)}
              onPointerUp={(e) => void save(e.currentTarget.valueAsNumber)}
              onPointerCancel={() => resize(undefined)}
              onKeyUp={(e) => void save(e.currentTarget.valueAsNumber)}
              onBlur={(e) => {
                if (draft !== undefined) void save(e.target.valueAsNumber);
              }}
            />
            <button className="btn" onClick={() => void save(60)}>
              <RotateCcw size={14} />
              重置大小
            </button>
          </Option>
        </>
      )}
    </section>
  );
}
