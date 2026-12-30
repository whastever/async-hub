import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { Engine, type Host } from "../../apps/engine/src/engine";
import { Store } from "../../apps/engine/src/store";
import {
  sampleCheckouts,
  deliverySetup,
  deliveryProofs,
} from "../workspace/delivery-fixture";
import type {
  DeliveryCheck,
  DeliveryEdition,
} from "../../packages/protocol/src";
import {
  jenkins,
  request,
  type BuildPreset,
  type BuildRun,
  type RemoteBuild,
  type JobDetails,
  type JobView,
} from "../../packages/protocol/src";

const host = "https://ci.example.test/jenkins";
const authId = randomUUID();
const user = "dev";
const target = { authId, user, job: ["FE", "TEST-FE：PIM"] };
const values = { base_version: "main", app_version: "feature/5635" };
const preset = { ...target, name: "PIM 联调", group: "5635", values };
const git =
  "net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition";
const definitions = Object.keys(values).map((name) => ({
  _class: git,
  name,
  allValueItems: {
    errors: [],
    values: ["main", "feature/5635"].map((value) => ({ value })),
  },
}));
const last = {
  number: 19,
  building: false,
  result: "SUCCESS",
  timestamp: 200,
  duration: 900,
  queueId: 24,
};
const job = {
  name: target.job[1],
  _class: "hudson.model.FreeStyleProject",
  buildable: true,
  inQueue: false,
  lastBuild: last,
};
const mergeJob = "FE_Repository_Branch-Merge";
const mergeParams = [
  { name: "choice_project", _class: "org.biouno.unochoice.ChoiceParameter" },
  { name: "taregt_version", _class: "hudson.model.StringParameterDefinition" },
  {
    name: "choice_branch",
    _class:
      "com.cwctravel.hudson.plugins.extended_choice_parameter.ExtendedChoiceParameterDefinition",
  },
  {
    name: "gitlab_api_token",
    _class: "hudson.model.PasswordParameterDefinition",
  },
];
// 仅模拟参数页的控件结构，不保存实际项目或远端响应。
const mergeForm = `<form method="post" action="build?delay=0sec">
<div name="parameter"><input name="name" value="choice_project">
<select name="value"><option value="请选择项目">请选择项目</option>
<option value="A&amp;B">A&amp;B</option><option disabled value="old">old</option></select></div>
<div name="parameter"><input name="name" value="taregt_version"><input type="text" name="value"></div>
<div name="parameter"><input name="name" value="choice_branch">
<input type="checkbox" name="choice_branch.value" value="develop">
<input type="checkbox" name="choice_branch.value" value="master/main"></div>
<div name="parameter"><input name="name" value="gitlab_api_token">
<input type="hidden" name="value" value="&lt;DEFAULT&gt;"></div></form>`;
const createJob = "FE_Repository_Branch-Create";
const createParams = [
  mergeParams[0],
  {
    name: "choice_version_type",
    _class: "hudson.model.ChoiceParameterDefinition",
    choices: ["patch", "minor", "major"],
  },
  {
    name: "choice_branch",
    _class: "hudson.model.ChoiceParameterDefinition",
    choices: ["develop", "master"],
  },
  mergeParams[3],
  {
    name: "allow_developers_push_merge",
    _class: "hudson.model.BooleanParameterDefinition",
  },
];
// Jenkins 默认勾选权限，Orbit 必须要求显式传值，不能把缺失当成 false。
const createForm = `<form method="post" action="build?delay=0sec">
<div name="parameter"><input name="name" value="choice_project">
<select name="value"><option value="请选择项目">请选择项目</option><option value="demo">demo</option></select></div>
<div name="parameter"><input name="name" value="choice_version_type">
<select name="value"><option>patch</option><option>minor</option><option>major</option></select></div>
<div name="parameter"><input name="name" value="choice_branch">
<select name="value"><option>develop</option><option>master</option></select></div>
<div name="parameter"><input name="name" value="gitlab_api_token"><input type="hidden" name="value" value="&lt;DEFAULT&gt;"></div>
<div name="parameter"><input name="name" value="allow_developers_push_merge"><input type="checkbox" name="value" checked></div></form>`;
/** 构造独立的假 Jenkins、账号和可控队列，测试进程不访问实际网络。 */
function setup(t: import("node:test").TestContext, path = ":memory:") {
  const seen: string[] = [],
    forms: string[] = [],
    notifications: string[] = [],
    links: string[] = [];
  const simulation = {
    feedback: {} as Record<string, unknown>,
    jobName: job.name,
    form: mergeForm,
    formStatus: 405,
    jobs: [job],
    views: [
      { name: "测试", jobs: [job] },
      { name: "前端", jobs: [job] },
    ] as
      { name: string; _class?: string; jobs: { name: string }[] }[] | undefined,
    params: definitions as unknown[],
    queueMissing: false,
    offline: false,
    lostResponse: false,
    status: 201,
    location: host + "/queue/item/24/",
    actor: user,
  };
  // 隔离系统密钥库，模拟密文绑定提交编号，重启测试复用同一份临时凭据服务。
  const inputs = new Map<string, string>();
  const bridge: Host = {
    buildVault: async (action, id, value) => {
      if (action === "seal") {
        const key = randomUUID();
        inputs.set(id + key, value);
        return key;
      }
      const data = inputs.get(id + value);
      if (!data) throw new Error();
      return data;
    },
    seal: async () => randomUUID(),
    unlock: async () => randomUUID(),
    refresh: () => {},
    open: (v) => links.push(v),
    notify: (_, text) => notifications.push(text),
  };
  const db = new Store(path);
  db.putAuth({
    name: "模拟",
    s: jenkins,
    id: authId,
    uid: user,
    user,
    host,
    tested: 1,
    cipher: randomUUID(),
  });
  db.setPrefs({ ...db.settings(), alerts: true, pause: true });
  const engine = new Engine(db, bridge);
  t.after(() => engine.close());
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const u = new URL(url);
    assert.equal(u.origin, "https://ci.example.test");
    assert.ok(u.pathname.startsWith("/jenkins/"));
    assert.equal(init.redirect, "manual");
    assert.ok(new Headers(init.headers).has("Authorization"));
    const route = decodeURIComponent(u.pathname.slice("/jenkins".length));
    seen.push(route);
    if (init.method === "POST") {
      forms.push(String(init.body));
      if (simulation.lostResponse) throw new Error("已收件但连接中断");
      return new Response(null, {
        status: simulation.status,
        headers: { Location: simulation.location },
      });
    }
    assert.equal(init.method, "GET");
    if (route.endsWith("/build")) {
      assert.equal(u.search, "?delay=0sec");
      return new Response(simulation.form, {
        status: simulation.formStatus,
        headers: { "content-type": "text/html;charset=utf-8" },
      });
    }
    if (route === "/whoAmI/api/json")
      return Response.json({
        authenticated: true,
        anonymous: false,
        name: simulation.actor,
      });
    if (route === "/api/json")
      return Response.json({
        jobs: simulation.jobs,
        views: simulation.views,
      });
    if (route === "/queue/item/24/api/json") {
      if (simulation.offline) return new Response(null, { status: 503 });
      if (simulation.queueMissing) return new Response(null, { status: 404 });
      return Response.json({ id: 24, executable: { number: 19 } });
    }
    if (route.endsWith("/19/api/json"))
      return Response.json({ ...last, ...simulation.feedback });
    if (u.searchParams.get("tree")?.startsWith("builds["))
      return Response.json({
        builds: [
          { ...last, number: 20, queueId: 25 },
          { ...last, ...simulation.feedback },
        ],
      });
    return Response.json({
      ...job,
      name: simulation.jobName,
      property: [{ parameterDefinitions: simulation.params }],
      actions: [{ parameterDefinitions: simulation.params }],
    });
  });
  return { engine, db, simulation, seen, forms, notifications, links, bridge };
}
/** 每次显式提交生成本地防重标识。 */
function submit() {
  return {
    op: "ciSubmit",
    ...target,
    values,
    id: randomUUID(),
    production: false,
  } as const;
}
test("Jenkins 目录视图、独立候选与异常参数隔离", async (t) => {
  const { engine, simulation, forms, links } = setup(t);
  const list = (await engine.handle({
    op: "ciCatalog",
    authId,
    user,
    folder: [],
  })) as JobView[];
  assert.deepEqual(
    list.map((v) => [v.name, v.jobs[0].name]),
    [
      ["测试", job.name],
      ["前端", job.name],
    ],
  );
  assert.equal(list[0].jobs[0].last?.status, "成功");
  const detail = { op: "ciDetails", ...target } as const;
  const fields = ((await engine.handle(detail)) as JobDetails).fields;
  assert.deepEqual(
    fields.map((f) => f.name),
    Object.keys(values),
  );
  assert.deepEqual(fields[1].options, ["main", "feature/5635"]);
  await engine.handle({ op: "ciOpen", ...target, number: 19 });
  assert.equal(
    decodeURIComponent(links[0]),
    host + "/job/FE/job/TEST-FE：PIM/19/",
  );
  for (const name of ["..", "bad/name", "%2e%2e", "/job/", "a?b", "a#b"]) {
    assert.equal(request.safeParse({ ...detail, job: [name] }).success, false);
  }
  for (const def of [
    { _class: "hudson.model.PasswordParameterDefinition", name: "pass" },
    {
      _class: "hudson.model.StringParameterDefinition",
      name: "NPM_PROD_TOKEN",
    },
    { _class: "org.biouno.unochoice.ChoiceParameter", name: "dynamic" },
    {
      ...definitions[0],
      allValueItems: { values: [{ value: "main" }], errors: ["redacted"] },
    },
  ]) {
    simulation.params = [def];
    const info = (await engine.handle(detail)) as JobDetails;
    assert.ok(info.blocked);
    assert.deepEqual(info.fields, []);
    await assert.rejects(engine.handle({ op: "ciSave", data: preset }));
    await assert.rejects(engine.handle(submit()));
  }
  assert.equal(forms.length, 0);
});
test("Jenkins 分支合并使用动态候选、重复目标键和服务端默认密码", async (t) => {
  const { engine, simulation, forms, seen, db } = setup(t);
  simulation.jobName = mergeJob;
  simulation.params = mergeParams;
  const info = (await engine.handle({
    op: "ciDetails",
    authId,
    user,
    job: [mergeJob],
  })) as JobDetails;
  assert.deepEqual(
    info.fields.map((f) => [f.name, f.options]),
    [
      ["choice_project", ["A&B"]],
      ["taregt_version", []],
      ["choice_branch", ["develop", "master/main"]],
    ],
  );
  const inputs = {
    choice_project: "A&B",
    taregt_version: "origin/release/v1",
    choice_branch: "develop,master/main",
  };
  const data = { ...preset, job: [mergeJob], values: inputs };
  const saved = (await engine.handle({ op: "ciSave", data })) as BuildPreset;
  assert.deepEqual(saved.values, inputs);
  assert.doesNotMatch(
    JSON.stringify([info, db.buildPresets()]),
    /gitlab_api_token|DEFAULT/,
  );
  assert.equal(forms.length, 0);
  simulation.formStatus = 200;
  const run = (await engine.handle({
    ...submit(),
    job: [mergeJob],
    values: inputs,
    presetId: saved.id,
  })) as BuildRun;
  assert.equal(run.queue, 24);
  assert.deepEqual(await engine.handle({ op: "ciRunInputs", id: run.id }), {
    source: "本机提交",
    values: inputs,
  });
  assert.equal(forms.length, 1);
  assert.equal(
    seen.filter((s) => s === "/job/" + mergeJob + "/build").length,
    3,
  );
  assert.ok(seen.includes("/job/" + mergeJob + "/buildWithParameters"));
  assert.deepEqual(
    [...new URLSearchParams(forms[0])],
    [
      ["choice_project", "A&B"],
      ["taregt_version", "origin/release/v1"],
      ["choice_branch", "develop"],
      ["choice_branch", "master/main"],
    ],
  );
});
test("Jenkins 分支合并拒绝过期候选、额外密码、变更的参数和非预期表单", async (t) => {
  const { engine, simulation, forms, seen } = setup(t);
  simulation.jobName = mergeJob;
  simulation.params = mergeParams;
  const inputs = {
    choice_project: "A&B",
    taregt_version: "release/v1",
    choice_branch: "develop",
  };
  const cmd = { ...submit(), job: [mergeJob], values: inputs };
  const nested = (await engine.handle({
    op: "ciDetails",
    authId,
    user,
    job: ["other", mergeJob],
  })) as JobDetails;
  assert.equal(nested.blocked, undefined);
  assert.equal(nested.fields[2].kind, "多选");
  simulation.params = [
    ...mergeParams,
    { name: "extra", _class: "hudson.model.StringParameterDefinition" },
  ];
  await assert.rejects(engine.handle(cmd), /参数已变化/);
  assert.equal(seen.filter((s) => s.endsWith("/build")).length, 2);
  simulation.params = mergeParams;
  const invalid: Record<string, string>[] = [
    { choice_project: "请选择项目" },
    { choice_project: "old" },
    { choice_branch: "" },
    { choice_branch: "develop,develop" },
    { choice_branch: "master" },
    { gitlab_api_token: "override" },
  ];
  for (const patch of invalid) {
    await assert.rejects(
      engine.handle({ ...cmd, values: { ...inputs, ...patch } }),
      /参数缺失/,
    );
  }
  for (const status of [302, 403, 500]) {
    simulation.formStatus = status;
    await assert.rejects(engine.handle(cmd), /构建权限/);
  }
  simulation.formStatus = 405;
  for (const form of [
    "<html>login</html>",
    mergeForm.replace("develop", "another,branch"),
    mergeForm.replace('type="checkbox"', 'type="radio"'),
    mergeForm.replace('select name="value"', 'select multiple name="value"'),
    mergeForm.replace('type="hidden"', 'type="password"'),
    mergeForm.replace('type="hidden"', 'disabled type="hidden"'),
    mergeForm.replace('value="taregt_version"', 'value="choice_branch"'),
    mergeForm.replace("&lt;DEFAULT&gt;", "unexpected"),
  ]) {
    simulation.form = form;
    await assert.rejects(engine.handle(cmd), /参数页|默认凭据|候选项/);
  }
  simulation.form = mergeForm.replace('value="develop"', 'value="new"');
  await assert.rejects(engine.handle(cmd), /参数缺失/);
  simulation.form = mergeForm.replaceAll("A&amp;B", "new");
  await assert.rejects(engine.handle(cmd), /参数缺失/);
  assert.equal(forms.length, 0);
  simulation.form = mergeForm;
  await engine.handle(cmd);
  assert.deepEqual(new URLSearchParams(forms[0]).getAll("choice_branch"), [
    "develop",
  ]);
});
test("Jenkins 分支创建支持动态项目、版本、基准分支和显式权限，不传默认密码", async (t) => {
  const { engine, simulation, forms, seen, db } = setup(t);
  Object.assign(simulation, {
    jobName: createJob,
    params: createParams,
    form: createForm,
  });
  const job = [createJob];
  const info = (await engine.handle({
    op: "ciDetails",
    authId,
    user,
    job,
  })) as JobDetails;
  assert.equal(info.usesDefaultPassword, true);
  assert.deepEqual(
    info.fields.map((f) => [f.name, f.kind, f.options]),
    [
      ["choice_project", "选项", ["demo"]],
      ["choice_version_type", "选项", ["patch", "minor", "major"]],
      ["choice_branch", "选项", ["develop", "master"]],
      ["allow_developers_push_merge", "布尔", ["true", "false"]],
    ],
  );
  assert.equal(seen.filter((s) => s.endsWith("/build")).length, 1);
  const base = {
    choice_project: "demo",
    choice_version_type: "minor",
    choice_branch: "master",
  };
  const inputs = { ...base, allow_developers_push_merge: "false" };
  for (const invalid of [
    base,
    { ...inputs, allow_developers_push_merge: "on" },
    { ...inputs, choice_version_type: "new" },
    { ...inputs, choice_branch: "main" },
    { ...inputs, gitlab_api_token: "override" },
  ]) {
    await assert.rejects(
      engine.handle({ ...submit(), job, values: invalid }),
      /参数缺失/,
    );
  }
  const saved = (await engine.handle({
    op: "ciSave",
    data: { ...preset, job, values: inputs },
  })) as BuildPreset;
  assert.deepEqual(saved.values, inputs);
  assert.doesNotMatch(
    JSON.stringify([info, db.buildPresets()]),
    /gitlab_api_token|DEFAULT/,
  );
  assert.equal(forms.length, 0);
  const run = (await engine.handle({
    ...submit(),
    job,
    values: inputs,
    presetId: saved.id,
  })) as BuildRun;
  assert.deepEqual(await engine.handle({ op: "ciRunInputs", id: run.id }), {
    source: "本机提交",
    values: inputs,
  });
  assert.deepEqual([...new URLSearchParams(forms[0])], Object.entries(inputs));
  assert.ok(seen.includes("/job/" + createJob + "/buildWithParameters"));
  assert.equal(forms.length, 1);
});
test("Jenkins 快捷构建按参数类型支持任意目录、字段名和多选候选", async (t) => {
  const { engine, simulation, forms, seen } = setup(t);
  const keys = ["component", "revision", "targets", "pass"];
  simulation.params = mergeParams.map((p, i) => ({ ...p, name: keys[i] }));
  simulation.form = mergeParams
    .reduce((s, p, i) => s.replaceAll(p.name, keys[i]), mergeForm)
    .replace("master/main", "staging");
  const inputs = {
    component: "A&B",
    revision: "v2",
    targets: "develop,staging",
  };
  await engine.handle({ ...submit(), values: inputs });
  assert.deepEqual(
    [...new URLSearchParams(forms[0])],
    [
      ["component", "A&B"],
      ["revision", "v2"],
      ["targets", "develop"],
      ["targets", "staging"],
    ],
  );
  assert.equal(seen.filter((s) => s.endsWith("/build")).length, 1);
});
test("Jenkins 快捷构建仅按需取表单，拒绝联动、重复、敏感和不可确认的字段", async (t) => {
  const { engine, simulation, seen, forms } = setup(t);
  const detail = { op: "ciDetails", ...target } as const;
  const item = {
    name: "track",
    _class: "hudson.model.ChoiceParameterDefinition",
  };
  simulation.params = [{ ...item, choices: ["one", "two"] }];
  assert.deepEqual(
    ((await engine.handle(detail)) as JobDetails).fields[0].options,
    ["one", "two"],
  );
  simulation.params = [
    { ...item, _class: "org.biouno.unochoice.CascadeChoiceParameter" },
  ];
  const info = (await engine.handle(detail)) as JobDetails;
  assert.match(info.blocked!, /track.*CascadeChoiceParameter/);
  assert.ok(!seen.some((s) => s.endsWith("/build")));
  simulation.form =
    '<form action="build" method="POST"><div name="parameter"><input name="name" value="track"><select name="value"><optgroup disabled><option>disabled</option></optgroup><option value="actual">显示名称</option></select></div></form>';
  for (const def of [item, { ...item, _class: git }]) {
    simulation.params = [def];
    assert.deepEqual(
      ((await engine.handle(detail)) as JobDetails).fields[0].options,
      ["actual"],
    );
  }
  for (const params of [
    [item, item],
    [{ ...item, name: "access_token" }],
    [{ ...item, _class: "hudson.model.PasswordParameterDefinition" }],
  ]) {
    simulation.params = params;
    assert.ok(((await engine.handle(detail)) as JobDetails).blocked);
    await assert.rejects(
      engine.handle({ ...submit(), values: { track: "actual" } }),
    );
  }
  assert.equal(forms.length, 0);
});
test("Jenkins 快捷构建只有默认密码时仍走参数接口，默认标记消失后禁止提交", async (t) => {
  const { engine, simulation, seen, forms } = setup(t);
  simulation.params = [mergeParams[3]];
  const html =
    '<form action="build" method="post"><div name="parameter"><input name="name" value="gitlab_api_token"><input type="hidden" name="value" value="&lt;DEFAULT&gt;"></div></form>';
  simulation.form = html;
  const info = (await engine.handle({
    op: "ciDetails",
    ...target,
  })) as JobDetails;
  assert.deepEqual(info, { fields: [], usesDefaultPassword: true });
  simulation.form = html.replace("&lt;DEFAULT&gt;", "");
  await assert.rejects(engine.handle({ ...submit(), values: {} }), /默认凭据/);
  assert.equal(forms.length, 0);
  simulation.form = html;
  await engine.handle({ ...submit(), values: {} });
  assert.ok(seen.some((s) => s.endsWith("/buildWithParameters")));
  assert.deepEqual(forms, [""]);
});
test("Jenkins 原生视图保留顺序和空组，刷新更新成员，缺少视图时仍能进入子目录", async (t) => {
  const { engine, simulation, forms, seen } = setup(t);
  const other = { ...job, name: "TEST-H5" };
  const folder = {
    ...job,
    name: "前端",
    _class: "com.cloudbees.hudson.plugins.folder.Folder",
  };
  simulation.jobs = [folder, job, other];
  simulation.views = [
    { name: "空视图", jobs: [] },
    { name: "联调", jobs: [other, job, job, { name: "不在当前目录" }] },
    {
      name: "全部",
      _class: "hudson.model.AllView",
      jobs: [folder, job, other],
    },
  ];
  /** 每次刷新都读取当前目录，不复用之前的分组。 */
  const read = async () =>
    (await engine.handle({
      op: "ciCatalog",
      authId,
      user,
      folder: [],
    })) as JobView[];
  const first = await read();
  assert.deepEqual(
    first.map((v) => [v.name, v.all, v.jobs.map((j) => j.name)]),
    [
      ["空视图", false, []],
      ["联调", false, [other.name, job.name]],
      ["全部", true, [folder.name, job.name, other.name]],
    ],
  );
  simulation.views = [{ name: "新组", jobs: [job] }];
  assert.deepEqual(
    (await read()).map((v) => [v.name, v.jobs.map((j) => j.name)]),
    [
      ["新组", [job.name]],
      [null, [folder.name, other.name]],
    ],
  );
  simulation.views = undefined;
  const fallback = await read();
  assert.equal(fallback.length, 1);
  assert.ok(fallback[0].jobs[0].folder);
  assert.equal(seen.filter((p) => p === "/api/json").length, 3);
  assert.equal(forms.length, 0);
});
test("Jenkins 收藏只记录本机任务，按账号和完整路径去重，独立于预设", async (t) => {
  const { engine, db, seen, forms } = setup(t);
  const add = { op: "ciFavorite", ...target, value: true } as const;
  const remove = { ...add, value: false };
  const second = { ...target, authId: randomUUID() };
  db.putAuth({ ...db.auth(authId), id: second.authId, name: "模拟二" });
  const other = { ...target, job: ["另一目录", job.name] };
  assert.equal(request.safeParse({ ...add, values }).success, false);
  assert.equal(request.safeParse({ ...add, job: [".."] }).success, false);
  await assert.rejects(
    engine.handle({ ...add, user: "其他账号" }),
    /服务已变化/,
  );
  await engine.handle(add);
  await engine.handle(add);
  await engine.handle({ ...add, ...second });
  await engine.handle({ ...add, ...other });
  assert.deepEqual(db.snapshot().buildFavorites, [other, second, target]);
  assert.deepEqual(db.buildPresets(), []);
  assert.ok(!JSON.stringify(engine.export()).includes(job.name));
  await assert.rejects(engine.handle({ op: "removeAuth", id: authId }), /收藏/);
  await engine.handle(remove);
  await engine.handle(remove);
  assert.deepEqual(db.buildFavorites(), [other, second]);
  assert.deepEqual(seen, []);
  const saved = (await engine.handle({
    op: "ciSave",
    data: preset,
  })) as BuildPreset;
  assert.deepEqual(db.buildFavorites(), [other, second]);
  await engine.handle(add);
  await engine.handle(remove);
  assert.deepEqual(db.buildPresets(), [saved]);
  await engine.handle(add);
  await engine.handle({ op: "ciRemove", id: saved.id });
  assert.deepEqual(db.buildFavorites(), [target, other, second]);
  assert.deepEqual(forms, []);
});
test("Jenkins 收藏升级只继承一次旧星标，保留多套预设且取消后重启不恢复", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-favorites-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.sqlite");
  const raw = new DatabaseSync(path);
  // 模拟旧 v3 已具备其余服务表，只缺少收藏表。
  raw.exec(`PRAGMA user_version=3;
    CREATE TABLE ci_presets(id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE ci_runs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE telegram_bot(slot INTEGER PRIMARY KEY, id TEXT, cipher TEXT);
    CREATE TABLE dws_receipts(auth TEXT, digest TEXT, acknowledged INTEGER);`);
  const originals = [preset, { ...preset, name: "另一套" }].map((p) => ({
    ...p,
    id: randomUUID(),
  }));
  for (const p of originals)
    raw
      .prepare("INSERT INTO ci_presets VALUES(?,?)")
      .run(p.id, JSON.stringify(p));
  raw.close();
  const db = new Store(path);
  try {
    assert.deepEqual(db.buildFavorites(), [target]);
    assert.deepEqual(db.buildPresets(), originals);
    db.setBuildFavorite(target, false);
    db.setBuildFavorite({ ...target, job: [mergeJob] }, true);
  } finally {
    db.close();
  }
  const reopened = new Store(path);
  try {
    assert.deepEqual(reopened.buildFavorites(), [
      { ...target, job: [mergeJob] },
    ]);
    assert.deepEqual(reopened.buildPresets(), originals);
    assert.equal(
      readdirSync(dir).filter((f) => f.includes(".backup-")).length,
      1,
    );
  } finally {
    reopened.close();
  }
});
test("Jenkins 场景预设重名、分组重命名、跨实例归组与临时参数隔离", async (t) => {
  const { engine, db, forms } = setup(t);
  const a = (await engine.handle({
    op: "ciSave",
    data: preset,
  })) as BuildPreset;
  await assert.rejects(engine.handle({ op: "ciSave", data: preset }), /重复/);
  const second = randomUUID();
  db.putAuth({ ...db.auth(authId), id: second, name: "模拟二" });
  const b = (await engine.handle({
    op: "ciSave",
    data: { ...preset, authId: second, name: "另一项目" },
  })) as BuildPreset;
  await engine.handle({ op: "ciRename", group: "5635", name: "需求联调" });
  assert.deepEqual(
    db.buildPresets().map((p) => p.group),
    ["需求联调", "需求联调"],
  );
  await assert.rejects(engine.handle({ op: "removeAuth", id: authId }), /预设/);
  await engine.handle({
    op: "ciSave",
    id: b.id,
    data: { ...preset, authId: second, group: "临时" },
  });
  assert.equal(db.buildPresets().find((p) => p.id === b.id)?.group, "临时");
  assert.doesNotMatch(
    JSON.stringify(engine.export()),
    /5635|临时|base_version/,
  );
  assert.equal(forms.length, 0);
  await engine.handle({
    ...submit(),
    presetId: a.id,
    values: { ...values, app_version: "main" },
  });
  assert.equal(db.builds()[0].presetId, undefined);
  assert.equal(
    db.buildPresets().find((p) => p.id === a.id)?.values.app_version,
    "feature/5635",
  );
  assert.doesNotMatch(JSON.stringify(db.builds()), /app_version|feature/);
  await engine.handle({ op: "ciRemove", id: a.id });
  assert.equal(db.buildPresets().length, 1);
});
test("桌面偏好 · 关闭 Jenkins 基础通知仍记录一次失败事件，自动化不误判为已合并", async (t) => {
  const { engine, db, simulation, notifications } = setup(t);
  await engine.handle({
    op: "pref",
    data: { buildAlerts: false, hooks: { build: "record" } },
  });
  const run = (await engine.handle(submit())) as BuildRun;
  simulation.feedback = { result: "FAILURE" };
  for (let i = 0; i < 3; i++) {
    engine.tick();
    await turn();
  }
  assert.equal(db.build(run.id).status, "失败");
  assert.deepEqual(notifications, []);
  assert.deepEqual(
    db.records<{ merged: boolean }>("sample").map((e) => e.merged),
    [false],
  );
  const log = (await engine.handle({ op: "hookLog" })) as { event: string }[];
  assert.deepEqual(
    log.map((e) => e.event),
    ["build"],
  );
});

test("Jenkins 同一 Job 只关联所选预设，停止异常跟踪后迟到的响应不再覆盖记录", async (t) => {
  const { engine, db, forms, simulation } = setup(t);
  const a = (await engine.handle({
    op: "ciSave",
    data: preset,
  })) as BuildPreset;
  const b = (await engine.handle({
    op: "ciSave",
    data: { ...preset, group: "回归" },
  })) as BuildPreset;
  const r = (await engine.handle({ ...submit(), presetId: b.id })) as BuildRun;
  assert.equal(r.presetId, b.id);
  assert.equal(
    db.builds().some((item) => item.presetId === a.id),
    false,
  );
  const stop = { op: "ciStopTracking", id: r.id } as const;
  await assert.rejects(engine.handle(stop), /状态已变化/);
  simulation.offline = true;
  engine.tick();
  await turn();
  simulation.offline = false;
  engine.tick();
  await engine.handle(stop);
  await turn();
  assert.equal(db.build(r.id).status, "停止跟踪");
  assert.equal(db.builds(true).length, 0);
  assert.equal(forms.length, 1);
});
test("Jenkins 构建详情保留临时参数，跟踪及远端列表展示纯文本回填", async (t) => {
  const { engine, db, simulation, notifications, forms, seen } = setup(t);
  const saved = (await engine.handle({
    op: "ciSave",
    data: preset,
  })) as BuildPreset;
  const actual = { ...values, app_version: "main" };
  const run = (await engine.handle({
    ...submit(),
    presetId: saved.id,
    values: actual,
  })) as BuildRun;
  simulation.feedback = {
    displayName: "前端联调",
    description:
      "<b>demo</b> =&gt; release/v1<br>→ develop,master<script>discard</script>",
    actions: [{ causes: [{ userName: "测试账号" }] }],
  };
  engine.tick();
  await turn();
  engine.tick();
  await turn();
  const expected = {
    displayName: "前端联调",
    description: "demo => release/v1 → develop,master",
    actor: "测试账号",
    time: last.timestamp,
  };
  assert.deepEqual(db.build(run.id).feedback, expected);
  const rows = (await engine.handle({
    op: "ciHistory",
    ...target,
  })) as RemoteBuild[];
  assert.equal(rows[1].description, expected.description);
  assert.equal(rows[1].displayName, expected.displayName);
  assert.doesNotMatch(
    JSON.stringify(notifications),
    /app_version|联调|release/,
  );
  await engine.handle({ op: "ciRemove", id: saved.id });
  await engine.handle({ op: "removeAuth", id: authId });
  const count = seen.length;
  assert.deepEqual(await engine.handle({ op: "ciRunInputs", id: run.id }), {
    source: "本机提交",
    values: actual,
  });
  assert.equal(seen.length, count);
  assert.doesNotMatch(
    JSON.stringify(db.snapshot()),
    /app_version|base_version/,
  );
  assert.doesNotMatch(JSON.stringify(engine.export()), /前端联调|app_version/);
  assert.equal(forms.length, 1);
});
test("Jenkins 构建详情旧记录按原编号补查，隐藏敏感和未知参数，拒绝错误队列", async (t) => {
  const { engine, db, simulation, forms, notifications } = setup(t);
  const id = randomUUID();
  db.putBuild({
    ...target,
    id,
    job: [mergeJob],
    number: 19,
    queue: 24,
    time: 42,
    status: "成功",
  });
  const param = {
    _class: "hudson.model.StringParameterValue",
    name: "choice_project",
    value: "demo",
  };
  simulation.feedback = {
    displayName: "#19",
    description: "demo → main",
    actions: [
      {
        parameters: [
          param,
          { ...param, name: "choice_branch", value: "develop" },
          { ...param, name: "choice_branch", value: "master" },
          { ...param, name: "gitlab_api_token", value: "private" },
          {
            ...param,
            _class: "hudson.model.PasswordParameterValue",
            name: "taregt_version",
            value: "private",
          },
          {
            ...param,
            _class: "plugin.UnknownValue",
            name: "taregt_version",
            value: "private",
          },
          { ...param, name: "taregt_version", value: "token=private" },
        ],
      },
    ],
  };
  const cmd = { op: "ciRunInputs", id } as const;
  assert.equal(request.safeParse({ ...cmd, number: 20 }).success, false);
  await engine.handle({ op: "ciRunFeedback", id });
  assert.equal(db.build(id).feedback?.description, "demo → main");
  assert.equal(db.build(id).feedback?.displayName, undefined);
  assert.deepEqual(await engine.handle(cmd), {
    source: "Jenkins 回填",
    values: { choice_project: "demo", choice_branch: "develop,master" },
  });
  assert.doesNotMatch(JSON.stringify(db.builds()), /choice_project|private/);
  simulation.feedback = { queueId: 25, description: "其他人" };
  await assert.rejects(engine.handle(cmd), /编号不匹配/);
  assert.equal(db.build(id).feedback?.description, "demo → main");
  simulation.feedback = { description: "secret=private" };
  assert.equal(await engine.handle(cmd), null);
  assert.equal(db.build(id).feedback?.description, undefined);
  assert.equal(db.build(id).status, "成功");
  assert.deepEqual(forms, []);
  assert.deepEqual(notifications, []);
});
test("Jenkins 构建详情无参、敏感误填及密钥服务异常不泄露参数", async (t) => {
  const { engine, db, simulation, forms, bridge } = setup(t);
  simulation.params = [];
  simulation.status = 403;
  const empty = (await engine.handle({ ...submit(), values: {} })) as BuildRun;
  assert.deepEqual(await engine.handle({ op: "ciRunInputs", id: empty.id }), {
    source: "本机提交",
    values: {},
  });
  simulation.params = [
    { _class: "hudson.model.StringParameterDefinition", name: "note" },
  ];
  const hidden = (await engine.handle({
    ...submit(),
    values: { note: "token=private" },
  })) as BuildRun;
  assert.deepEqual(await engine.handle({ op: "ciRunInputs", id: hidden.id }), {
    source: "本机提交",
    values: { note: "已隐藏" },
  });
  assert.doesNotMatch(JSON.stringify(db.snapshot()), /private/);
  bridge.buildVault = async () => {
    throw Error("不可用");
  };
  await assert.rejects(
    engine.handle({ op: "ciRunInputs", id: hidden.id }),
    /无法解密/,
  );
  await assert.rejects(
    engine.handle({ ...submit(), values: { note: "demo" } }),
  );
  assert.equal(forms.length, 2);
});
test("Jenkins 构建详情升级保留旧记录，参数密文只保留近期及跟踪中的提交", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-inputs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.sqlite");
  const initial = new Store(path);
  const old: BuildRun = {
    ...target,
    id: randomUUID(),
    time: 1,
    status: "成功",
    number: 19,
    queue: 24,
  };
  initial.putBuild(old);
  initial.close();
  const legacy = new DatabaseSync(path);
  legacy.exec("DROP TABLE ci_inputs");
  legacy.close();
  const db = new Store(path);
  try {
    assert.equal(
      readdirSync(dir).filter((f) => f.includes(".backup-")).length,
      1,
    );
    assert.deepEqual(db.build(old.id), old);
    assert.equal(db.buildInputCipher(old.id), undefined);
    const active = { ...old, id: randomUUID(), status: "构建中" } as const;
    const completed = { ...old, id: randomUUID() };
    db.beginBuild(active, randomUUID());
    db.beginBuild(completed, randomUUID());
    for (let i = 0; i < 100; i++)
      db.beginBuild({ ...old, id: randomUUID() }, randomUUID());
    assert.equal(db.builds().length, 101);
    assert.ok(db.buildInputCipher(active.id));
    assert.equal(db.buildInputCipher(completed.id), undefined);
    assert.ok(db.buildInputCipher(db.builds()[0].id));
  } finally {
    db.close();
  }
});
test("Jenkins 生产确认、身份与选项复核，防止重复提交，跟踪失败不触发重发", async (t) => {
  const { engine, db, forms, simulation, seen, notifications } = setup(t);
  await assert.rejects(engine.handle({ ...submit(), job: ["PROD"] }), /生产/);
  await assert.rejects(
    engine.handle({
      ...submit(),
      values: { ...values, base_version: "expired" },
    }),
    /选项/,
  );
  simulation.actor = "other";
  await assert.rejects(engine.handle(submit()), /不一致/);
  simulation.actor = user;
  assert.equal(forms.length, 0);
  const cmd = submit();
  const wait = engine.handle(cmd);
  await assert.rejects(engine.handle(submit()), /已提交/);
  const r = (await wait) as BuildRun;
  assert.equal(r.status, "排队中");
  assert.equal(r.queue, 24);
  assert.ok(seen.includes("/job/FE/job/TEST-FE：PIM/buildWithParameters"));
  assert.deepEqual(Object.fromEntries(new URLSearchParams(forms[0])), values);
  simulation.offline = true;
  engine.tick();
  await turn();
  assert.ok(db.build(r.id).warning);
  simulation.offline = false;
  engine.tick();
  await turn();
  assert.equal(db.build(r.id).status, "构建中");
  engine.tick();
  await turn();
  engine.tick();
  await turn();
  assert.equal(db.build(r.id).status, "成功");
  assert.equal(notifications.length, 1);
  await assert.rejects(engine.handle(cmd), /已提交/);
  assert.equal(forms.length, 1);
});
test("Jenkins 非同源队列、重定向和拒绝均不重发，无参任务走 build", async (t) => {
  const { engine, forms, seen, simulation } = setup(t);
  simulation.location = "https://other.test/queue/item/4/";
  for (const status of [201, 302, 500, 403]) {
    simulation.status = status;
    const result = (await engine.handle(submit())) as BuildRun;
    assert.equal(result.status, status === 403 ? "已拒绝" : "提交未确认");
  }
  simulation.params = [];
  await engine.handle({ ...submit(), values: {} });
  assert.ok(seen.at(-1)?.endsWith("/build"));
  assert.equal(forms.length, 5);
});
test("Jenkins v3 增量备份与重启恢复，仅按队列号追踪，提交中断不重发", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-ci-"));
  const path = join(dir, "hub.sqlite");
  try {
    const raw = new DatabaseSync(path);
    raw.exec(
      "PRAGMA user_version=3; CREATE TABLE prefs(id INTEGER PRIMARY KEY,data TEXT NOT NULL); INSERT INTO prefs VALUES(1,'{}')",
    );
    raw.close();
    const { engine, db, bridge, forms, simulation } = setup(t, path);
    await engine.handle({ op: "ciSave", data: preset });
    const run = (await engine.handle(submit())) as BuildRun;
    const other = randomUUID();
    db.putBuild({ ...run, id: other, status: "提交中", queue: undefined });
    engine.close();
    simulation.queueMissing = true;
    const reopened = new Store(path);
    const resumed = new Engine(reopened, bridge);
    try {
      assert.equal(reopened.buildPresets().length, 1);
      assert.deepEqual(
        await resumed.handle({ op: "ciRunInputs", id: run.id }),
        { source: "本机提交", values },
      );
      assert.equal(reopened.build(other).status, "提交未确认");
      resumed.tick();
      await turn();
      assert.equal(reopened.build(run.id).number, 19);
      resumed.tick();
      await turn();
      assert.equal(reopened.build(run.id).status, "成功");
      assert.equal(forms.length, 1);
      assert.equal(
        readdirSync(dir).filter((f) => f.includes(".backup-")).length,
        1,
      );
    } finally {
      resumed.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("08b Jenkins 只认可原编号唯一完整提交，分支、短号、多份或队列缺证均不能冒充版本", async (t) => {
  const { engine, db, simulation, forms } = setup(t);
  const id = randomUUID();
  db.putBuild({
    ...target,
    id,
    number: 19,
    queue: 24,
    time: 1,
    status: "成功",
  });
  /** 用真实补查入口读取指定编号，禁止自动提交。 */
  async function version(actions: unknown[], queueId: number | undefined = 24) {
    simulation.feedback = { actions, queueId };
    await engine.handle({ op: "ciRunFeedback", id });
    return db.build(id).revision;
  }
  const sha = "bf".repeat(20);
  assert.equal(
    (await version([{ lastBuiltRevision: { SHA1: sha } }]))?.sha,
    sha,
  );
  assert.equal(
    (await version([{ lastBuiltRevision: { branch: [{ name: "feature" }] } }]))
      ?.reason,
    "未返回提交",
  );
  assert.equal(
    (await version([{ lastBuiltRevision: { SHA1: "abc" } }]))?.reason,
    "格式未知",
  );
  assert.equal(
    (
      await version([
        { lastBuiltRevision: { SHA1: sha } },
        { lastBuiltRevision: { SHA1: sha } },
      ])
    )?.reason,
    "多个版本",
  );
  simulation.feedback = {
    queueId: undefined,
    actions: [{ lastBuiltRevision: { SHA1: sha } }],
  };
  await engine.handle({ op: "ciRunFeedback", id });
  assert.equal(db.build(id).revision?.reason, "队列未核实");
  assert.deepEqual(forms, []);
});

/** 测试时所有构建都走同一个传输替身，落盘后再打开原清单检查防重。 */
async function releaseFixture(t: import("node:test").TestContext) {
  const sample = sampleCheckouts();
  t.after(() => sample.close());
  const file = join(sample.dir, "ci.sqlite");
  const f = setup(t, file);
  const { db, engine } = f;
  const { repos, space, choices, id } = await deliverySetup(db, sample);
  const { web } = deliveryProofs(db, sample);
  const p = { ...preset, id: randomUUID() };
  db.putPreset(p);
  const data = { ...space, presets: [p.id], runs: [web.id] };
  await engine.handle({ op: "workSave", data });
  const repo = repos.find((r) => r.name === "A")!.id;
  choices.find(
    (c) => c.repo === repos.find((r) => r.name === "web")!.id,
  )!.build = web.id;
  const preview = { op: "deliveryPreview" as const, id, choices };
  const edition = (await engine.handle(preview)) as DeliveryEdition;
  await engine.handle({ ...preview, op: "deliveryFreeze", key: edition.key });
  const link = { space: id, version: 1, repo, key: edition.key };
  const send = { ...submit(), presetId: p.id, delivery: link };
  const check = { op: "deliveryCheck" as const, id, version: 1 };
  return { ...f, send, check, edition, preview, file, sample, data };
}

test("08c 受理后只按队列和构建号补回 A 的证明，B 未提交、父仓指针与分支缺证不消失", async (t) => {
  const { db, engine, forms, simulation, send, check, edition, sample } =
    await releaseFixture(t);
  await assert.rejects(
    engine.handle({ ...send, presetId: randomUUID() }),
    /预设/,
  );
  await assert.rejects(
    engine.handle({
      ...send,
      delivery: { ...send.delivery, key: "0".repeat(64) },
    }),
    /交付版本/,
  );
  assert.equal(forms.length, 0);
  simulation.feedback = {
    actions: [{ lastBuiltRevision: { SHA1: sample.a.head } }],
  };
  const first = (await engine.handle(request.parse(send))) as BuildRun;
  assert.equal(first.queue, 24);
  assert.equal(first.presetId, send.presetId);
  assert(!forms[0].includes(send.delivery.key));
  const waiting = (await engine.handle(check)) as DeliveryCheck;
  assert.match(
    waiting.rows
      .find((r) => r.name === "A")!
      .checks.find((x) => x.name === "构建")!.next!,
    /等待原任务跟踪/,
  );
  assert.equal(forms.length, 1);
  engine.tick();
  await turn();
  engine.tick();
  await turn();
  const run = db.build(first.id);
  assert.equal(run.number, 19);
  assert.equal(run.status, "成功");
  assert.equal(run.revision?.sha, sample.a.head);
  const report = (await engine.handle(check)) as DeliveryCheck;
  const a = report.rows.find((r) => r.name === "A")!;
  assert.equal(a.build?.sha, sample.a.head);
  assert.equal(a.state, "一致");
  assert.equal(a.canBuild, false);
  assert.equal(report.summary?.run?.signed, undefined);
  assert(
    report.summary?.gaps.some(
      (g) =>
        g.includes("web") &&
        g.includes("子模块 A") &&
        g.includes("构建 缺少证据"),
    ),
  );
  assert(
    report.summary?.gaps.some((g) => g.includes("B") && g.includes("未提交")),
  );
  assert(
    report.summary?.evidence.some(
      (x) => x.includes("队列 24") && x.includes("#19"),
    ),
  );
  assert.equal(
    (
      (await engine.handle({
        op: "deliveryRead",
        id: check.id,
      })) as DeliveryEdition
    ).key,
    edition.key,
  );
  await assert.rejects(
    engine.handle({ ...send, id: randomUUID() }),
    /本版已关联/,
  );
  simulation.feedback = {
    actions: [
      {
        lastBuiltRevision: {
          SHA1: sample.a.base,
          branch: [{ name: "feature" }],
        },
      },
    ],
  };
  await engine.handle({ op: "ciRunFeedback", id: first.id });
  const drift = (await engine.handle(check)) as DeliveryCheck;
  assert.equal(drift.rows.find((r) => r.name === "A")?.state, "已变化");
  assert.equal(forms.length, 1);
});
test("08c 提交后连接中断、换编号、重启、查原任务历史和换版均不重发", async (t) => {
  const { engine, forms, simulation, send, check, file, bridge, preview } =
    await releaseFixture(t);
  simulation.lostResponse = true;
  const first = (await engine.handle({
    ...send,
    values: { ...values, app_version: "main" },
  })) as BuildRun;
  assert.equal(first.status, "提交未确认");
  assert.equal(first.presetId, undefined);
  engine.close();
  const next = new Engine(new Store(file), bridge);
  try {
    next.tick();
    await turn();
    const report = (await next.handle(check)) as DeliveryCheck;
    const a = report.rows.find((r) => r.name === "A")!;
    assert.equal(a.build?.id, first.id);
    assert.equal(a.build?.status, "提交未确认");
    assert.match(a.checks.find((x) => x.name === "构建")!.next!, /原任务核实/);
    assert.equal(a.canBuild, false);
    await next.handle({ op: "ciHistory", ...a.query! });
    await assert.rejects(next.handle({ ...send, id: randomUUID() }), /先查询/);
    const edited = (await next.handle(preview)) as DeliveryEdition;
    await next.handle({ ...preview, op: "deliveryFreeze", key: edited.key });
    await assert.rejects(
      next.handle({ ...send, id: randomUUID() }),
      /交付版本/,
    );
    const active = (await next.handle({
      ...check,
      version: 2,
    })) as DeliveryCheck;
    assert(!active.rows.find((r) => r.name === "A")!.build);
    assert.equal(
      ((await next.handle(check)) as DeliveryCheck).presets,
      undefined,
    );
    assert.equal(forms.length, 1);
  } finally {
    next.close();
  }
});
test("08c 凭据保护期间清单失效时禁止 POST，记录与密文入库一同回滚", async (t) => {
  const { engine, bridge, db, send, forms, data } = await releaseFixture(t);
  const seal = bridge.buildVault!;
  bridge.buildVault = async (...args) => {
    const cipher = await seal(...args);
    await engine.handle({ op: "workSave", data: { ...data, presets: [] } });
    return cipher;
  };
  await assert.rejects(engine.handle(send), /预设/);
  assert.equal(db.build(send.id), undefined);
  assert.equal(db.buildInputCipher(send.id), undefined);
  assert.equal(db.records("deliveryReceipt").length, 0);
  assert.equal(forms.length, 0);
});

test("08c 构建原生确认绑定实际凭据、环境、参数、提交编号和清单，变化时零联网", async (t) => {
  const { db, engine, seen, forms, send, edition } = await releaseFixture(t);
  const first = (await engine.handle(send, "preview")) as {
    prod: boolean;
    detail: string;
    stamp: string;
  };
  assert.equal(first.prod, false);
  assert.match(first.detail, /清单 v1/);
  assert(
    first.detail.includes(
      edition.trees.find((x) => x.id === send.delivery.repo)!.head!,
    ),
  );
  assert(!JSON.stringify(first).includes(db.auth(authId).cipher));
  await assert.rejects(
    engine.handle({ ...send, id: randomUUID() }, first.stamp),
    /确认期间/,
  );
  await assert.rejects(
    engine.handle(
      { ...send, values: { ...send.values, BRANCH: "new" } },
      first.stamp,
    ),
    /确认期间/,
  );
  db.putAuth({ ...db.auth(authId), cipher: randomUUID() });
  await assert.rejects(engine.handle(send, first.stamp), /确认期间/);
  const approved = (await engine.handle(send, "preview")) as typeof first;
  const mapping = {
    op: "ciMapping" as const,
    data: { ...target, defaultEnv: "UAT" as const, params: [] },
  };
  await engine.handle({ ...mapping, remove: false });
  await assert.rejects(engine.handle(send, approved.stamp), /确认期间/);
  await engine.handle({ ...mapping, remove: true });
  assert.deepEqual(seen, []);
  assert.deepEqual(forms, []);
  assert.equal(db.build(send.id), undefined);
  assert.equal(db.buildInputCipher(send.id), undefined);
  const renewed = (await engine.handle(send, "preview")) as typeof first;
  await engine.handle(send, renewed.stamp);
  assert.equal(forms.length, 1);
  await assert.rejects(engine.handle(send, renewed.stamp), /关联构建|已提交/);
  assert.equal(forms.length, 1);
});
