import assert from "node:assert/strict";
import { test } from "node:test";
import type { Action, Reply, Route, View } from "../src/contract.ts";
import {
  api,
  createSessionChannel,
  draftUnchanged,
  isBlankDraft,
  recoverAction,
  recoveryActions,
  start,
} from "../src/input.ts";
import type { TransactionDeps } from "../src/input.ts";

const base: View = {
  active: false,
  running: false,
  confirmed: true,
  global: { kind: "current" },
};

function reply(overrides: Partial<Reply> = {}): Reply {
  return { ...base, ...overrides };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type Call = { url: string; init: RequestInit };
type Handler = (action: string, payload: Record<string, unknown>) => Response | Promise<Response>;

function harness(handler: Handler) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
    return handler(String(payload.action), payload);
  };
  return { calls, fetchImpl };
}

function makeInput(
  overrides: Partial<{
    draft: string;
    draftRev: number;
    attachmentIds: readonly string[];
    phase: string;
  }> = {},
) {
  const state = {
    draft: "",
    draftRev: 1,
    attachmentIds: [] as readonly string[],
    phase: "plain",
    ...overrides,
  };
  let submits = 0;
  return {
    state,
    input: {
      state: { getSnapshot: () => ({ ...state }) },
      submit: () => {
        submits++;
      },
    },
    get submits() {
      return submits;
    },
  };
}

function deps(
  handler: Handler,
  overrides: Partial<TransactionDeps> = {},
  inputOverrides: Parameters<typeof makeInput>[0] = {},
) {
  const calls: Call[] = [];
  const { calls: fetchCalls, fetchImpl } = harness(handler);
  const source = makeInput(inputOverrides);
  const commands: string[] = [];
  const baseDeps: TransactionDeps = {
    id: "s1",
    input: {
      getSnapshot: () => {
        const snap = source.input.state.getSnapshot();
        return {
          plain: snap.phase === "plain",
          draftRev: snap.draftRev,
          draft: snap.draft,
          attachmentIds: snap.attachmentIds,
        };
      },
      submit: () => source.input.submit(),
    },
    session: { getSnapshot: () => ({ running: false }) },
    commands: {
      execute: async (id, line, attachments) => {
        commands.push(line);
        return { ok: true, value: { matched: true } };
      },
    },
    action: (action) => api("s1", action, fetchImpl),
    isCurrent: () => true,
    ...overrides,
  };
  const track = (fetchImpl2: typeof fetchImpl) => {
    const wrapped: typeof baseDeps.action = (action, signal) => {
      calls.push({ url: "/api/plan-model/v1", init: { body: JSON.stringify(action) } });
      return api("s1", action, fetchImpl2, signal);
    };
    return wrapped;
  };
  baseDeps.action = overrides.action
    ? (action, signal) => {
        calls.push({ url: "/api/plan-model/v1", init: { body: JSON.stringify(action) } });
        return overrides.action!(action, signal);
      }
    : track(fetchImpl);
  return { deps: baseDeps, source, commands, calls, fetchCalls };
}

const okSeed: Handler = (action) => {
  if (action === "check") return json(reply({ ticket: "t1", active: false }));
  if (action === "verify") return json(reply({ ticket: "t1", active: true }));
  return json(reply({ ticket: "t1", active: true }));
};

test("api 发送 endpoint、x-plan-model 头和 {id,...action}", async () => {
  const { calls, fetchImpl } = harness(() => json(reply()));
  await api("s1", { action: "save", scope: "temporary", choice: { kind: "current" } }, fetchImpl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "/api/plan-model/v1");
  assert.equal(calls[0]!.init.method, "POST");
  assert.deepEqual(calls[0]!.init.headers, {
    "content-type": "application/json",
    "x-plan-model": "1",
  });
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    id: "s1",
    action: "save",
    scope: "temporary",
    choice: { kind: "current" },
  });
});

test("api 非 2xx 以 {error} 文本拒绝", async () => {
  const { fetchImpl } = harness(() => json({ error: "会话忙" }, 409));
  await assert.rejects(api("s1", { action: "check" }, fetchImpl), /会话忙/);
  assert.equal(
    await createSessionChannel({ id: "s1", fetchImpl }).apply({ action: "check" }),
    false,
  );
});

test("草稿判定：正文、附件或 draftRev 变化都视为变化", () => {
  const a = { plain: true, draftRev: 1, draft: "hi", attachmentIds: ["x"] };
  assert.equal(draftUnchanged(a, { ...a }), true);
  assert.equal(draftUnchanged(a, { ...a, draft: "hi " }), false);
  assert.equal(draftUnchanged(a, { ...a, draftRev: 2 }), false);
  assert.equal(draftUnchanged(a, { ...a, attachmentIds: [] }), false);
  assert.equal(draftUnchanged(a, { ...a, plain: false }), false);
  assert.equal(isBlankDraft({ ...a, draft: "  ", attachmentIds: [] }), true);
  assert.equal(isBlankDraft({ ...a, draft: "  " }), false);
});

test("start 正常路径：check→空/plan→verify→原生 submit 一次→commit", async () => {
  const { deps: d, source, commands, calls } = deps(okSeed, {}, { draft: "hello" });
  const result = await start(d);
  assert.equal(result, true);
  assert.deepEqual(commands, ["/plan"]);
  assert.equal(source.submits, 1);
  const actions = calls.map((call) => JSON.parse(String(call.init.body)).action);
  assert.deepEqual(actions, ["check", "verify", "commit"]);
  const commit = JSON.parse(String(calls[2]!.init.body));
  assert.equal(commit.ticket, "t1");
});

test("start 空草稿不调用原生 submit，但仍 commit(ticket)", async () => {
  const { deps: d, source, calls } = deps(okSeed, {}, { draft: "   ", attachmentIds: [] });
  assert.equal(await start(d), true);
  assert.equal(source.submits, 0);
  const actions = calls.map((call) => JSON.parse(String(call.init.body)).action);
  assert.deepEqual(actions, ["check", "verify", "commit"]);
});

test("start 进入前已知失败会 rollback(ticket)，且不再继续", async () => {
  const {
    deps: d,
    source,
    commands,
    calls,
  } = deps((action) => {
    if (action === "check") return json(reply({ ticket: "t1" }));
    if (action === "verify") return json({ error: "模型不可用" }, 409);
    return json(reply({ ticket: "t1" }));
  });
  await assert.rejects(start(d), /模型不可用/);
  assert.equal(source.submits, 0);
  assert.deepEqual(commands, ["/plan"]);
  const actions = calls.map((call) => JSON.parse(String(call.init.body)).action);
  assert.deepEqual(actions, ["check", "verify", "rollback"]);
});

test("start 草稿在 check 后变化时不执行原生 submit，也不调用 verify", async () => {
  const source = makeInput({ draft: "hello" });
  const seen: string[] = [];
  let first = true;
  const { deps: d } = deps(okSeed, {
    input: {
      getSnapshot: () => ({
        plain: source.state.phase === "plain",
        draftRev: source.state.draftRev,
        draft: source.state.draft,
        attachmentIds: source.state.attachmentIds,
      }),
      submit: () => source.input.submit(),
    },
    action: async (action) => {
      seen.push(action.action);
      if (action.action === "check") {
        if (first) {
          first = false;
          source.state.draft = "changed";
          source.state.draftRev = 2;
        }
        return reply({ ticket: "t1" });
      }
      return reply({ ticket: "t1", active: true });
    },
  });
  await assert.rejects(start(d), /输入已变化/);
  assert.deepEqual(seen, ["check", "rollback"]);
  assert.equal(source.submits, 0);
});

test("start 提交后 commit 失败视为结果未知，绝不重发第二条", async () => {
  const source = makeInput({ draft: "hello" });
  const { deps: d } = deps(
    (action) => {
      if (action === "check") return json(reply({ ticket: "t1" }));
      if (action === "verify") return json(reply({ ticket: "t1", active: true }));
      return json({ error: "确认丢失" }, 502);
    },
    {
      input: {
        getSnapshot: () => ({
          plain: source.state.phase === "plain",
          draftRev: source.state.draftRev,
          draft: source.state.draft,
          attachmentIds: source.state.attachmentIds,
        }),
        submit: () => {
          source.input.submit();
        },
      },
      commands: { execute: async () => ({ ok: true }) },
    },
  );
  await assert.rejects(start(d), /结果未知/);
  assert.equal(source.submits, 1);
});

test("start 运行中或非 plain 输入直接拒绝", async () => {
  const runningDeps = deps(okSeed, { session: { getSnapshot: () => ({ running: true }) } });
  assert.equal(await start(runningDeps.deps), false);
  assert.equal(runningDeps.source.submits, 0);
  const commandDeps = deps(okSeed, {}, { phase: "claim" });
  assert.equal(await start(commandDeps.deps), false);
});

test("createSessionChannel 立即更新本地视图并清除错误，不轮询", async () => {
  let mode: "ok" | "fail" = "fail";
  const { calls, fetchImpl } = harness(() =>
    mode === "fail" ? json({ error: "bad" }, 500) : json(reply({ active: true })),
  );
  const channel = createSessionChannel({ id: "s1", fetchImpl });
  const initial = channel.getSnapshot();
  assert.deepEqual(initial, { view: undefined, error: "" });
  let notified = 0;
  const stop = channel.subscribe(() => {
    notified++;
  });
  assert.equal(
    await channel.apply({ action: "save", scope: "temporary", choice: { kind: "current" } }),
    false,
  );
  assert.equal(channel.getSnapshot().error, "bad");
  assert.equal(channel.getSnapshot().view, undefined);
  assert.notEqual(channel.getSnapshot(), initial);
  mode = "ok";
  assert.equal(
    await channel.apply({ action: "save", scope: "temporary", choice: { kind: "current" } }),
    true,
  );
  assert.equal(channel.getSnapshot().view?.active, true);
  assert.equal(channel.getSnapshot().error, "");
  assert.ok(notified >= 2);
  const stable = channel.getSnapshot();
  assert.equal(channel.getSnapshot(), stable);
  const before = calls.length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, before);
  stop();
});

test("createSessionChannel 刷新不丢 models，快照引用只在变化时更新", async () => {
  const models = [{ provider: "p", model: "m", label: "M", efforts: ["high"] }];
  let cataloged = false;
  const { fetchImpl } = harness((action) => {
    if (action === "catalog") {
      cataloged = true;
      return json({ ...reply(), models });
    }
    return json(reply({ active: true }));
  });
  const channel = createSessionChannel({ id: "s1", fetchImpl });
  await channel.loadCatalog();
  assert.equal(cataloged, true);
  assert.equal(channel.getSnapshot().view?.models?.length, 1);
  await channel.refresh();
  assert.deepEqual(channel.getSnapshot().view?.models, models);
  assert.equal(channel.getSnapshot().view?.active, true);
});

test("createSessionChannel failed state read keeps the previous view", async () => {
  let ok = true;
  const { fetchImpl } = harness(() =>
    ok ? json(reply({ active: true })) : json({ error: "读失败" }, 503),
  );
  const channel = createSessionChannel({ id: "s1", fetchImpl });
  await channel.apply({ action: "save", scope: "temporary", choice: { kind: "current" } });
  const before = channel.getSnapshot();
  ok = false;
  await channel.refresh();
  assert.equal(channel.getSnapshot().view?.active, true);
  assert.equal(channel.getSnapshot().error, "读失败");
});

test("recover 必须带 cycleId，方向 enter 可取消，active+callId 才能 review", () => {
  assert.throws(() => recoverAction("retry", undefined), /周期标识/);
  assert.deepEqual(recoverAction("retry", "c1"), {
    action: "recover",
    operation: "retry",
    cycleId: "c1",
  });
  const route: Route = { provider: "p", model: "m" };
  assert.deepEqual(recoverAction("choose", "c1", route, true), {
    action: "recover",
    operation: "choose",
    cycleId: "c1",
    route,
    confirm: true,
  });
  const enterBlocked: View = {
    ...base,
    active: false,
    cycle: {
      id: "c1",
      phase: "blocked",
      base: { provider: "p", model: "m" },
      plan: { provider: "q", model: "n" },
      source: "temporary",
      direction: "enter",
    },
  };
  assert.deepEqual(
    recoveryActions(enterBlocked).map((item) => item.operation),
    ["retry", "current", "choose", "cancel"],
  );
  const reviewBlocked: View = {
    ...base,
    active: true,
    cycle: {
      id: "c2",
      phase: "blocked",
      base: { provider: "p", model: "m" },
      plan: { provider: "q", model: "n" },
      source: "global",
      callId: "call-1",
      direction: "exit",
    },
  };
  assert.deepEqual(
    recoveryActions(reviewBlocked).map((item) => item.operation),
    ["retry", "current", "choose", "review"],
  );
  assert.deepEqual(
    recoveryActions({
      ...base,
      active: true,
      cycle: { ...enterBlocked.cycle!, phase: "planning" },
    }),
    [],
  );
});

test("失败提示不被后台状态和目录读取清除，成功操作后清除", async () => {
  const channel = createSessionChannel({
    id: "s",
    fetchImpl: async () => json(reply({ models: [] })),
  });
  channel.report(Error("模型不可用"));
  await channel.refresh();
  await channel.loadCatalog();
  assert.equal(channel.getSnapshot().error, "模型不可用");
  await channel.apply({ action: "save", scope: "temporary", choice: null });
  assert.equal(channel.getSnapshot().error, "");
});
