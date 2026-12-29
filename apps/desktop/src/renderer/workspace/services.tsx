import { Trash2 } from "lucide-react";
import { useEffect } from "react";
import {
  jenkins,
  label,
  providers,
  serviceNames,
  type Snapshot,
  type Task,
} from "@orbit/protocol";
import { DwsCard } from "../connections/auth";
import { Badge, Empty, Icon, KV, ServiceRow } from "../shared/components";
import { usePagination, useRowFocus } from "../shared/pagination";
import { TelegramCard } from "../connections/telegram";
import { CodexAuthRow } from "../settings/models/codex-account-settings";

type ServiceListProps = {
  state: Snapshot;
  active: Task[];
  now: number;
  navigation: number;
  focus?: string;
  sync: () => Promise<void>;
  show: (
    kind: "connect" | "delete" | "deleteAuth" | "task" | "auth",
    id?: string,
    extras?: { s: number; reuse?: string },
  ) => void;
  testAuth: (id: string, isJenkins: boolean) => void;
};

/** 在设置中统一展示待绑定连接和第三方认证，保留各服务独立的管理操作。 */
export function ServiceList({
  state,
  active,
  now,
  navigation,
  focus,
  sync,
  show,
  testAuth,
}: ServiceListProps) {
  const {
    conns,
    auths,
    telegramBots,
    dwsAuths,
    codexAccounts = [],
    prefs: { alerts },
  } = state;
  // 模型编辑不会刷新整个工作台。进入认证管理时复核供应商引用及删除权限。
  useEffect(() => {
    if (codexAccounts.length) void sync();
  }, []);
  // 分页和最近执行定位共用相同的分段顺序，已绑定的连接归入对应认证行。
  const unboundConnections = conns.filter((c) => !c.active);
  const botOffset = unboundConnections.length;
  const dwsOffset = botOffset + telegramBots.length;
  const authOffset = dwsOffset + dwsAuths.length;
  const codexOffset = authOffset + auths.length;
  const total = codexOffset + codexAccounts.length;
  const target = focus
    ? [...unboundConnections, ...telegramBots, ...dwsAuths, ...auths, ...codexAccounts].findIndex(
        (a) => a.id === focus,
      )
    : -1;
  const services = usePagination(total, navigation, target);
  useRowFocus(target >= 0 ? "service-" + focus : undefined);

  if (!total)
    return (
      <Empty title="添加 GitLab、禅道、本机 DWS、Jenkins、Telegram Bot 或 Codex 服务" />
    );
  return (
    <>
      <div className="service-list">
        <div className="service-grid service-columns" aria-hidden="true">
          <span>服务名称</span>
          <span>账号</span>
          <span>使用情况</span>
          <span>状态</span>
        </div>
        {services.slice(unboundConnections).map((c) => (
          <ServiceRow
            key={c.id}
            id={c.id}
            service={c.s}
            name={c.name}
            account="—"
            usage={active.filter((t) => t.conn === c.id).length + " 个关联任务"}
            status={<Badge tone="orange">待绑定</Badge>}
          >
            <KV
              data={[
                ["服务类型", providers[c.s]],
                ["服务地址", c.host],
                [
                  "关联任务",
                  active.filter((t) => t.conn === c.id).length + " 个",
                ],
              ]}
            />
            <div className="line">
              <button
                className="btn"
                onClick={() => show("connect", c.id, { s: c.s })}
              >
                绑定认证
              </button>
              <Icon
                i={Trash2}
                label="删除连接"
                onClick={() => show("delete", c.id)}
              />
            </div>
          </ServiceRow>
        ))}
        {services.slice(telegramBots, botOffset).map((bot) => (
          <TelegramCard
            key={bot.id}
            bot={bot}
            accounts={dwsAuths}
            sync={sync}
          />
        ))}
        {services.slice(dwsAuths, dwsOffset).map((a) => (
          <DwsCard
            key={a.id}
            auth={a}
            status={state.dwsStatus[a.id]}
            alerts={alerts}
            now={now}
            remove={() => show("deleteAuth", a.id)}
            sync={sync}
          />
        ))}
        {services.slice(auths, authOffset).map((a) => {
          const isJenkins = a.s === jenkins;
          const refs = conns.filter((c) => c.authId === a.id);
          const ids = new Set(refs.map((c) => c.id));
          const used = active.filter((t) => ids.has(t.conn));
          return (
            <ServiceRow
              key={a.id}
              id={a.id}
              service={a.s}
              name={refs.length === 1 ? refs[0].name : a.name}
              account={a.user}
              usage={
                isJenkins
                  ? state.buildFavorites.filter((t) => t.authId === a.id)
                      .length +
                    " 个收藏 · " +
                    state.buildPresets.filter((p) => p.authId === a.id).length +
                    " 个构建预设"
                  : refs.length + " 个连接 · " + used.length + " 个任务"
              }
              status={
                <Badge tone={isJenkins || refs.length ? "green" : ""}>
                  {isJenkins
                    ? "身份已验证"
                    : refs.length
                      ? "已验证"
                      : "未关联连接"}
                </Badge>
              }
            >
              <KV
                data={[
                  ["服务类型", serviceNames[a.s]],
                  ["服务地址", a.host],
                  ["验证账号", a.user],
                  ...(refs.length === 1 && refs[0].name !== a.name
                    ? [["认证名称", a.name] as [string, string]]
                    : []),
                  ["上次验证", label(a.tested)],
                  isJenkins
                    ? ["认证方式", "用户名 + API Token"]
                    : [
                        "引用情况",
                        refs.length +
                          " 个连接 · " +
                          used.length +
                          " 个未归档任务",
                      ],
                ]}
              />
              {!!refs.length && (
                <section className="service-options auth-refs">
                  <h3>管理连接与任务</h3>
                  {refs.map((c) => (
                    <div key={c.id}>
                      <button
                        className="link"
                        onClick={() => show("connect", c.id, { s: c.s })}
                      >
                        {c.name}
                      </button>
                      <button
                        className="link danger"
                        onClick={() => show("delete", c.id)}
                      >
                        删除连接
                      </button>
                      {used
                        .filter((t) => t.conn === c.id)
                        .map((t) => (
                          <button
                            className="link"
                            key={t.id}
                            onClick={() => show("task", t.id)}
                          >
                            {t.name}
                          </button>
                        ))}
                    </div>
                  ))}
                </section>
              )}
              <div className="line">
                <button
                  className="btn"
                  onClick={() => testAuth(a.id, isJenkins)}
                >
                  测试认证
                </button>
                <button className="btn" onClick={() => show("auth", a.id)}>
                  更新认证
                </button>
                {!isJenkins && (
                  <button
                    className="btn"
                    onClick={() =>
                      show("connect", undefined, {
                        s: a.s,
                        reuse: a.id,
                      })
                    }
                  >
                    {refs.length ? "复用认证" : "创建连接"}
                  </button>
                )}
                <Icon
                  i={Trash2}
                  label="删除认证"
                  disabled={!!refs.length}
                  title={
                    refs.length ? "请先更换或删除引用此认证的连接" : "删除认证"
                  }
                  onClick={() => show("deleteAuth", a.id)}
                />
              </div>
            </ServiceRow>
          );
        })}
        {services.slice(codexAccounts, codexOffset).map(account=>(
          <CodexAuthRow key={account.id} account={account} sync={sync}/>
        ))}
      </div>
      {services.bar}
    </>
  );
}
