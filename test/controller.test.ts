import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Catalog } from "../src/catalog.ts";
import {
  Controller,
  explain,
  main,
  type Agent,
  type Bridge,
  type Plan,
} from "../src/controller.ts";
import { same, type Action, type Choice, type Route, type View } from "../src/contract.ts";
import { Store } from "../src/store.ts";

const baseRoute: Route = { provider: "mock-a", model: "base", reasoningEffort: "medium" };
const baseNoEffort: Route = { provider: "mock-a", model: "base" };
const plannerRoute: Route = { provider: "mock-b", model: "planner", reasoningEffort: "high" };
const alternateRoute: Route = { provider: "mock-b", model: "alternate", reasoningEffort: "low" };

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "controller-test-"));
}

type Llm = {
  listProviders(): { id: string }[];
  listModels(
    provider: string,
  ): Promise<{ id: string; name: string; reasoning?: { efforts: { id: string }[] } }[]>;
  resolveModelInfo(
    provider: string,
    model: string,
  ): Promise<{ reasoning?: { efforts: { id: string }[] } }>;
};

function makeLlm(): Llm {
  return {
    listProviders: () => [{ id: "mock-a" }, { id: "mock-b" }],
    async listModels(provider: string) {
      if (provider === "mock-a")
        return [
          {
            id: "base",
            name: "Base",
            reasoning: { efforts: [{ id: "medium" }, { id: "high" }, { id: "low" }] },
          },
        ];
      if (provider === "mock-b")
        return [
          {
            id: "planner",
            name: "Planner",
            reasoning: { efforts: [{ id: "high" }, { id: "low" }] },
          },
          {
            id: "alternate",
            name: "Alternate",
            reasoning: { efforts: [{ id: "low" }, { id: "medium" }] },
          },
        ];
      return [];
    },
    async resolveModelInfo() {
      return { reasoning: { efforts: [{ id: "high" }, { id: "low" }, { id: "medium" }] } };
    },
  };
}

type FakePlan = Plan & {
  active: boolean;
  pending?: boolean;
  setCalls: { active: boolean; seq: number }[];
};

type FakeAgent = Agent & {
  model: Agent["model"] & { events: { route: Route | undefined; seq: number }[] };
};

type Env = {
  dir: string;
  store: Store;
  controller: Controller;
  bridge: Bridge;
  agents: Map<string, Agent>;
  plans: Map<Agent, FakePlan>;
  writeSeq: number;
  stop(): void;
  plan(a: Agent): FakePlan;
  agent(id?: string, route?: Route, origin?: string): FakeAgent;
  event(a: Agent, type: string, data: Record<string, unknown>): void;
  microtask(): Promise<void>;
  clean(): void;
};

function makeEnv(existingStore?: Store, existingDir?: string): Env {
  const dir = existingDir ?? tempDir();
  const store = existingStore ?? new Store(dir);
  const agents = new Map<string, Agent>();
  const plans = new Map<Agent, FakePlan>();
  const lifetime = new AbortController();
  let writeSeq = 0;

  function agent(id = "s1", route: Route = copy(baseRoute), origin = "ordinary"): FakeAgent {
    const state: { current: Route | undefined; status: string } = {
      current: copy(route),
      status: "idle",
    };
    const events: { route: Route | undefined; seq: number }[] = [];
    const a = {
      session: { id, header: { origin } },
      get status(): string {
        return state.status;
      },
      set status(value: string) {
        state.status = value;
      },
      model: {
        events,
        current: () => copy(state.current),
        select(next: Route): void {
          state.current = copy(next);
          events.push({ route: copy(next), seq: ++writeSeq });
        },
      },
    } as unknown as FakeAgent;
    agents.set(id, a);
    plans.set(a, {
      active: false,
      pending: undefined,
      setCalls: [],
      get(this: FakePlan) {
        const out: { active: boolean; pending?: boolean } = { active: this.active };
        if (this.pending !== undefined) out.pending = this.pending;
        return out;
      },
      set(this: FakePlan, _agent: Agent, active: boolean): string {
        this.setCalls.push({ active, seq: ++writeSeq });
        if (_agent.status !== "idle") {
          this.pending = active;
          return "queued";
        }
        this.pending = undefined;
        if (this.active === active) return "noop";
        this.active = active;
        return "committed";
      },
    } as unknown as FakePlan);
    return a;
  }

  const bridge: Bridge = {
    agent: (id) => agents.get(id),
    plan: (a) => plans.get(a),
    stopped: lifetime.signal,
  };
  const controller = new Controller(bridge, store, new Catalog(makeLlm()));
  return {
    dir,
    store,
    controller,
    bridge,
    agents,
    plans,
    get writeSeq() {
      return writeSeq;
    },
    stop: () => lifetime.abort(),
    plan: (a) => plans.get(a) as FakePlan,
    agent,
    event: (a, type, data) => controller.event(a, type, data),
    microtask: async () => {
      await Promise.resolve();
      await Promise.resolve();
    },
    clean: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function rejectsProblem(
  fn: () => unknown | Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  await assert.rejects(
    Promise.resolve().then(fn),
    (error: unknown) => error instanceof Error && pattern.test(error.message),
  );
}

const choice: Choice = {
  kind: "custom",
  provider: "mock-b",
  model: "planner",
  reasoningEffort: "high",
};

async function startConversation(env: Env, route: Route = baseRoute): Promise<FakeAgent> {
  const a = env.agent("s1", route);
  await env.controller.request("s1", { action: "save", scope: "temporary", choice, confirm: true });
  return a;
}

async function enterPlan(env: Env, a: FakeAgent): Promise<View> {
  env.plan(a).pending = undefined;
  env.plan(a).active = true;
  env.event(a, "plan/mode", { active: true });
  await env.microtask();
  return env.controller.request(a.session.id, { action: "state" });
}

test("进入：首次进入前必须先确认；未确认保存被拒绝", async () => {
  const env = makeEnv();
  const a = env.agent("s1");
  try {
    await rejectsProblem(
      () =>
        env.controller.request("s1", {
          action: "save",
          scope: "temporary",
          choice: { kind: "custom", provider: "mock-b", model: "planner" },
        }),
      /确认/,
    );
    await rejectsProblem(
      () =>
        env.controller.request("", {
          action: "save",
          scope: "session",
          choice: { kind: "custom", provider: "mock-b", model: "planner" },
        }),
      /确认|会话/,
    );
    const saved = await env.controller.request("s1", {
      action: "save",
      scope: "temporary",
      choice,
      confirm: true,
    });
    assert.equal(saved.confirmed, true);
    assert.ok(saved.temporary);
    const view = await env.controller.request("s1", { action: "state" });
    assert.equal(view.temporary?.kind, "custom");
    assert.equal(view.current?.provider, "mock-a");
    const entered = await enterPlan(env, a);
    assert.equal(entered.cycle?.phase, "planning");
    assert.ok(same(entered.cycle?.base, baseRoute));
    assert.ok(same(entered.cycle?.plan, plannerRoute));
    assert.ok(same(a.model.current(), plannerRoute));
  } finally {
    env.clean();
  }
});

test("进入：plan/mode 在微任务后写 planning；事件处理同步阶段不追加模型事件", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    const before = a.model.events.length;
    env.plan(a).pending = true;
    env.event(a, "plan/mode", { active: true });
    assert.equal(env.store.read("s1"), undefined);
    assert.equal(a.model.events.length, before);
    await env.microtask();
    assert.equal(env.store.read("s1")?.phase, "planning");
    assert.ok(same(a.model.current(), plannerRoute));
    assert.equal(a.model.events.length, before + 1);
  } finally {
    env.clean();
  }
});

test("进入：无 pending/active 时阻塞，不猜测计划模型", async () => {
  const env = makeEnv();
  const a = env.agent("s1");
  try {
    await rejectsProblem(
      () =>
        env.controller.request("s1", {
          action: "save",
          scope: "temporary",
          choice: { kind: "custom", provider: "mock-b", model: "planner" },
        }),
      /确认/,
    );
    env.plan(a).pending = true;
    env.event(a, "plan/mode", { active: true });
    env.plan(a).pending = undefined;
    env.plan(a).active = false;
    await env.microtask();
    await rejectsProblem(
      () => env.controller.request("s1", { action: "enter" } as unknown as Action),
      /确认|当前|失效/,
    );
    assert.equal(a.model.current()?.provider, "mock-a");
    assert.ok(same(a.model.current(), baseRoute));
  } finally {
    env.clean();
  }
});

test("审阅：callId 先写盘；拒绝时只清除 callId，留在 planning", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    assert.equal(env.controller.review(a, "call-keep"), true);
    const reviewing = env.store.read("s1");
    assert.equal(reviewing?.phase, "planning");
    assert.equal(reviewing?.callId, "call-keep");
    const before = env.store.read("s1");
    assert.equal(
      await env.controller.reviewed(
        a,
        "call-keep",
        false,
        new AbortController().signal,
        async () => false,
      ),
      true,
    );
    const after = env.store.read("s1");
    assert.equal(after?.callId, undefined);
    assert.equal(after?.phase, "planning");
    assert.ok(same(a.model.current(), plannerRoute));
    assert.ok(same(before?.plan, after?.plan));
  } finally {
    env.clean();
  }
});

test("审阅：批准只接受匹配 callId；未置 pending=false 时进入 blocked", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    assert.equal(env.controller.review(a, "call-approve"), true);
    assert.equal(
      await env.controller.reviewed(
        a,
        "wrong-call",
        true,
        new AbortController().signal,
        async () => false,
      ),
      false,
    );
    assert.equal(env.store.read("s1")?.phase, "blocked");
    assert.equal(env.store.read("s1")?.callId, "call-approve");
    assert.ok(same(a.model.current(), plannerRoute));
    const view = await env.controller.request("s1", { action: "state" });
    assert.equal(view.cycle?.phase, "blocked");
    assert.equal(view.problem, env.store.read("s1")?.reason);
    assert.equal(await env.controller.before(a, plannerRoute, new AbortController().signal), false);
  } finally {
    env.clean();
  }
});

test("审阅：重启发现 planning 仍带 callId 时进入 blocked，不能把审批意图当批准", async () => {
  const dir = tempDir();
  const old = makeEnv(undefined, dir);
  try {
    const a = await startConversation(old);
    await enterPlan(old, a);
    assert.equal(old.controller.review(a, "call-restart"), true);
    const restarted = makeEnv(new Store(dir), dir);
    const resumed = restarted.agent("s1", plannerRoute);
    const plan = restarted.plans.get(resumed)!;
    plan.active = true;
    restarted.controller.attach(resumed);
    const blocked = restarted.store.read("s1");
    assert.equal(blocked?.phase, "blocked");
    assert.equal(blocked?.callId, "call-restart");
    assert.ok(same(resumed.model.current(), plannerRoute));
    assert.equal(restarted.controller.review(resumed, "call-restart-2"), false);
    assert.equal(
      await restarted.controller.reviewed(
        resumed,
        "call-restart",
        true,
        new AbortController().signal,
        async () => true,
      ),
      false,
    );
    assert.ok(same(resumed.model.current(), plannerRoute));
    assert.equal(plan.active, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审阅：批准后未进入退出态就恢复，仍以 blocked 保留证据且不切执行模型", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    assert.equal(env.controller.review(a, "call-not-leaving"), true);
    assert.equal(
      await env.controller.reviewed(
        a,
        "call-not-leaving",
        true,
        new AbortController().signal,
        async () => true,
      ),
      false,
    );
    const blocked = env.store.read("s1");
    assert.equal(blocked?.phase, "blocked");
    assert.equal(blocked?.direction, "exit");
    assert.equal(blocked?.callId, "call-not-leaving");
    assert.ok(same(a.model.current(), plannerRoute));
    assert.equal(env.plan(a).active, true);
  } finally {
    env.clean();
  }
});

test("审阅：批准后在 pending=false 且原模型校验失败时阻塞，retry 返回 false 不恢复", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    assert.equal(env.controller.review(a, "call-validate"), true);
    env.plan(a).pending = false;
    (env.controller as any).catalog.validate = async (r: Route) => {
      if (r.provider === baseRoute.provider && r.model === baseRoute.model)
        throw new Error("base unavailable");
    };
    let retry = 0;
    assert.equal(
      await env.controller.reviewed(
        a,
        "call-validate",
        true,
        new AbortController().signal,
        async () => {
          retry++;
          return false;
        },
      ),
      false,
    );
    assert.equal(retry, 1);
    assert.equal(env.store.read("s1")?.phase, "blocked");
    assert.ok(same(a.model.current(), plannerRoute));
    assert.equal(env.plan(a).active, true);
  } finally {
    env.clean();
  }
});

test("审阅：批准且验证通过后恢复原模型、清除周期并退出计划模式", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    assert.equal(env.controller.review(a, "call-restore"), true);
    env.plan(a).pending = false;
    assert.equal(
      await env.controller.reviewed(
        a,
        "call-restore",
        true,
        new AbortController().signal,
        async () => true,
      ),
      true,
    );
    assert.ok(same(a.model.current(), baseRoute));
    assert.equal(env.store.read("s1")?.phase, "restoring");
    env.plan(a).pending = undefined;
    env.plan(a).active = false;
    env.event(a, "plan/mode", { active: false });
    await env.microtask();
    const sig = new AbortController().signal;
    assert.equal(await env.controller.before(a, baseRoute, sig), true);
    env.controller.stream({ ...baseRoute, sessionId: "s1", signal: sig, toolHistory: true });
    assert.equal(env.store.read("s1"), undefined);
    assert.equal(env.plan(a).active, false);
    assert.equal(env.plan(a).pending, undefined);
  } finally {
    env.clean();
  }
});

test("审阅：取消信号或停止信号不会把批准判为成功，保留 blocked 证据", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    assert.equal(env.controller.review(a, "call-cancel"), true);
    env.plan(a).pending = false;
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(
      await env.controller.reviewed(a, "call-cancel", true, aborted.signal, async () => true),
      false,
    );
    const blocked = env.store.read("s1");
    assert.equal(blocked?.phase, "blocked");
    assert.equal(blocked?.callId, "call-cancel");
    assert.ok(same(a.model.current(), plannerRoute));
    env.stop();
    assert.equal(
      await env.controller.reviewed(
        a,
        "call-cancel",
        true,
        new AbortController().signal,
        async () => true,
      ),
      false,
    );
    assert.equal(env.store.read("s1")?.phase, "blocked");
  } finally {
    env.clean();
  }
});

test("恢复：正常重启恢复计划模型和计划状态，不丢失周期", async () => {
  const dir = tempDir();
  const old = makeEnv(undefined, dir);
  try {
    const a = await startConversation(old);
    await enterPlan(old, a);
    assert.equal(old.store.read("s1")?.phase, "planning");
    const restarted = makeEnv(new Store(dir), dir);
    const resumed = restarted.agent("s1", plannerRoute);
    const plan = restarted.plans.get(resumed)!;
    plan.active = true;
    plan.pending = true;
    restarted.controller.attach(resumed);
    assert.ok(same(resumed.model.current(), plannerRoute));
    assert.equal(restarted.store.read("s1")?.phase, "planning");
    assert.ok(same(restarted.store.read("s1")?.base, baseRoute));
    assert.ok(same(restarted.store.read("s1")?.plan, plannerRoute));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("恢复：缺失周期文件的计划中会话不推断模型，下一次准入必须 blocked", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    rmSync(join(env.dir, "s1.cycle.json"));
    // A missing record is not a fresh plan/mode event. Do not fabricate one.
    assert.equal(await env.controller.before(a, plannerRoute, new AbortController().signal), false);
    const view = await env.controller.request("s1", { action: "state" });
    assert.equal(view.cycle?.phase, "blocked");
    assert.match(view.problem ?? "", /恢复记录缺失或损坏/);
    assert.equal(env.store.read("s1"), undefined);
    assert.ok(same(a.model.current(), plannerRoute));
    assert.equal(await env.controller.before(a, plannerRoute, new AbortController().signal), false);
  } finally {
    env.clean();
  }
});

test("恢复：损坏周期 JSON 被标 blocked，后续操作拒绝并保留损坏证据", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    const path = join(env.dir, "s1.cycle.json");
    writeFileSync(path, "{broken", "utf8");
    const view = await env.controller.request("s1", { action: "state" });
    assert.equal(view.cycle?.phase, "blocked");
    assert.match(view.problem ?? "", /恢复记录缺失或损坏|无法读取或保存/);
    assert.equal(await env.controller.before(a, plannerRoute, new AbortController().signal), false);
    assert.equal(env.controller.review(a, "call-after-corrupt"), false);
    assert.equal(readFileSync(path, "utf8"), "{broken");
    assert.ok(same(a.model.current(), plannerRoute));
  } finally {
    env.clean();
  }
});

test("恢复：blocked 记录的 retry 在 running 时拒绝；exit 方向不允许 cancel", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    assert.equal(env.controller.review(a, "call-block"), true);
    assert.equal(
      await env.controller.reviewed(
        a,
        "call-block",
        true,
        new AbortController().signal,
        async () => false,
      ),
      false,
    );
    const blocked = await env.controller.request("s1", { action: "state" });
    const id = blocked.cycle!.id;
    a.status = "running";
    await rejectsProblem(
      () => env.controller.request("s1", { action: "recover", operation: "retry", cycleId: id }),
      /状态已变化|当前操作|running/,
    );
    a.status = "idle";
    await rejectsProblem(
      () => env.controller.request("s1", { action: "recover", operation: "cancel", cycleId: id }),
      /状态已变化/,
    );
  } finally {
    env.clean();
  }
});

test("手动模型：planning 中外部选择更新计划模型；active 必须同时跟随 plan 选择", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    a.model.select(alternateRoute);
    env.event(a, "model/selection", alternateRoute);
    const view = await env.controller.request("s1", { action: "state" });
    assert.equal(view.cycle?.phase, "planning");
    assert.ok(same(view.cycle?.plan, alternateRoute));
    assert.ok(same(a.model.current(), alternateRoute));
    assert.ok(same(view.cycle?.base, baseRoute));
  } finally {
    env.clean();
  }
});

test("手动模型：离开计划模式时同步恢复 base；保留恢复证据到第一次执行实收前", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    env.plan(a).pending = undefined;
    env.plan(a).active = false;
    env.event(a, "plan/mode", { active: false });
    await env.microtask();
    assert.ok(same(a.model.current(), baseRoute));
    const view = await env.controller.request("s1", { action: "state" });
    assert.equal(view.cycle?.phase, "restoring");
    const signal = new AbortController().signal;
    assert.equal(await env.controller.before(a, baseRoute, signal), true);
    env.controller.stream({ ...baseRoute, sessionId: "s1", signal, toolHistory: true });
    assert.equal(env.store.read("s1"), undefined);
    assert.equal(view.active, false);
  } finally {
    env.clean();
  }
});

test("手动模型：restoring 完成后外部选择删除记录，而不是把错误选择当计划编辑", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    env.plan(a).pending = undefined;
    env.plan(a).active = false;
    env.event(a, "plan/mode", { active: false });
    await env.microtask();
    a.model.select(alternateRoute);
    env.event(a, "model/selection", alternateRoute);
    assert.equal(env.store.read("s1"), undefined);
    assert.deepEqual(a.model.current(), alternateRoute);
  } finally {
    env.clean();
  }
});

test("票据：check 在空闲且未计划时出票；verify/commit 校验原周期，旧票失效", async () => {
  const env = makeEnv();
  const a = env.agent("s1");
  try {
    await env.controller.request("s1", { action: "save", scope: "global", choice, confirm: true });
    const ticket = await env.controller.request("s1", { action: "check" });
    assert.ok(ticket.ticket);
    assert.equal(ticket.active, false);
    assert.equal(ticket.cycle, undefined);
    env.event(a, "command/run", { name: "plan", args: "", commandId: "cmd-1" });
    await rejectsProblem(
      () => env.controller.request("s1", { action: "verify", ticket: ticket.ticket! }),
      /已失效|状态已变化/,
    );
    await rejectsProblem(
      () => env.controller.request("s1", { action: "commit", ticket: ticket.ticket! }),
      /已失效|状态已变化/,
    );
  } finally {
    env.clean();
  }
});

test("票据：一次 check 只能对应一次命令；自然 /plan 触发 entering/planning，verify 通过后可 commit", async () => {
  const env = makeEnv();
  const a = env.agent("s1");
  try {
    await env.controller.request("s1", { action: "save", scope: "global", choice, confirm: true });
    const checked = await env.controller.request("s1", { action: "check" });
    assert.ok(checked.ticket);
    env.event(a, "command/run", { name: "plan", args: "", commandId: "cmd-plan" });
    env.plan(a).active = true;
    env.event(a, "plan/mode", { active: true });
    await env.microtask();
    const cycle = env.store.read("s1");
    assert.equal(cycle?.phase, "planning");
    assert.ok(same(cycle?.plan, plannerRoute));
    const verified = await env.controller.request("s1", {
      action: "verify",
      ticket: checked.ticket!,
    });
    assert.equal(verified.cycle?.phase, "planning");
    const committed = await env.controller.request("s1", {
      action: "commit",
      ticket: checked.ticket!,
    });
    assert.equal(committed.cycle?.phase, "planning");
    await rejectsProblem(
      () => env.controller.request("s1", { action: "commit", ticket: checked.ticket! }),
      /已失效/,
    );
  } finally {
    env.clean();
  }
});

test("票据：未认领且一致的进入可用 rollback 回滚 base", async () => {
  const env = makeEnv();
  const a = env.agent("s1");
  try {
    await env.controller.request("s1", { action: "save", scope: "global", choice, confirm: true });
    const checked = await env.controller.request("s1", { action: "check" });
    env.event(a, "command/run", { name: "plan", args: "", commandId: "cmd-rollback-ok" });
    env.plan(a).active = true;
    env.event(a, "plan/mode", { active: true });
    await env.microtask();
    assert.equal(env.store.read("s1")?.phase, "planning");
    const rolled = await env.controller.request("s1", {
      action: "rollback",
      ticket: checked.ticket!,
    });
    assert.equal(rolled.cycle, undefined);
    assert.ok(same(a.model.current(), baseRoute));
    assert.equal(env.plan(a).active, false);
  } finally {
    env.clean();
  }
});

test("票据：已认领的进入不允许 rollback", async () => {
  const env = makeEnv();
  const a = env.agent("s1");
  try {
    await env.controller.request("s1", { action: "save", scope: "global", choice, confirm: true });
    const checked = await env.controller.request("s1", { action: "check" });
    env.event(a, "command/run", { name: "plan", args: "", commandId: "cmd-rollback-claimed" });
    env.plan(a).active = true;
    env.event(a, "plan/mode", { active: true });
    await env.microtask();
    env.controller.claim(a);
    await rejectsProblem(
      () => env.controller.request("s1", { action: "rollback", ticket: checked.ticket! }),
      /状态已变化|已停止|当前模式/,
    );
    assert.ok(same(a.model.current(), plannerRoute));
  } finally {
    env.clean();
  }
});

test("票据：错误 ticket 或重复使用均拒绝且不影响当前周期", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    await rejectsProblem(
      () => env.controller.request("s1", { action: "verify", ticket: "not-a-ticket" }),
      /已失效/,
    );
    await rejectsProblem(
      () => env.controller.request("s1", { action: "commit", ticket: "not-a-ticket" }),
      /已失效/,
    );
    await rejectsProblem(
      () => env.controller.request("s1", { action: "rollback", ticket: "not-a-ticket" }),
      /已失效/,
    );
    assert.equal(env.store.read("s1")?.phase, "planning");
    assert.ok(same(a.model.current(), plannerRoute));
  } finally {
    env.clean();
  }
});

test("路由：错误 captured route 在 pre-step 拒步，绝不切换到另一个模型", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    assert.equal(
      await env.controller.before(a, alternateRoute, new AbortController().signal),
      false,
    );
    assert.ok(same(a.model.current(), plannerRoute));
    assert.equal(env.store.read("s1")?.phase, "blocked");
    assert.equal(await env.controller.before(a, plannerRoute, new AbortController().signal), false);
    const cycleId = env.store.read("s1")!.id;
    await env.controller.request("s1", { action: "recover", operation: "retry", cycleId });
    assert.equal(await env.controller.before(a, plannerRoute, new AbortController().signal), true);
  } finally {
    env.clean();
  }
});

test("路由：模型目录不可用或 reasoning 不匹配时拒步并阻塞", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    const sameModel: Route = { provider: "mock-b", model: "planner" };
    assert.equal(await env.controller.before(a, sameModel, new AbortController().signal), false);
    assert.ok(same(a.model.current(), plannerRoute));
    assert.equal(env.store.read("s1")?.phase, "blocked");
  } finally {
    env.clean();
  }
});

test("路由：子代理不参与 plan-model 主控制，事件不创建周期、不切换其模型", async () => {
  const env = makeEnv();
  try {
    const child = env.agent("sub", baseRoute, "subagent");
    assert.equal(main(child), false);
    env.plan(child).pending = true;
    env.controller.attach(child);
    if (main(child)) env.event(child, "plan/mode", { active: true });
    await env.microtask();
    assert.equal(env.store.read("sub"), undefined);
    assert.ok(same(child.model.current(), baseRoute));
    assert.equal(env.controller.review(child, "child-call"), false);
  } finally {
    env.clean();
  }
});

test("explain：路径错误转为中文数据目录提示，未知错误不泄露内部字段", () => {
  assert.equal(
    explain(new Error("boom")),
    "无法读取或保存计划模型状态，请检查插件数据目录后再试。",
  );
  assert.equal(explain("raw"), "无法读取或保存计划模型状态，请检查插件数据目录后再试。");
});

test("catalog：保存前验证目录路由；目录缺失时拒绝保存且不改旧值", async () => {
  const env = makeEnv();
  const a = env.agent("s1");
  try {
    const initial = await env.controller.request("s1", {
      action: "save",
      scope: "global",
      choice: { kind: "current" },
    });
    assert.equal(initial.global.kind, "current");
    await rejectsProblem(
      () =>
        env.controller.request("s1", {
          action: "save",
          scope: "global",
          choice: { kind: "custom", provider: "mock-b", model: "missing" },
          confirm: true,
        }),
      /当前不可用/,
    );
    await rejectsProblem(
      () =>
        env.controller.request("s1", {
          action: "save",
          scope: "global",
          choice: {
            kind: "custom",
            provider: "mock-b",
            model: "planner",
            reasoningEffort: "ultra",
          },
          confirm: true,
        }),
      /不支持推理强度/,
    );
    assert.equal((await env.controller.request("s1", { action: "state" })).global.kind, "current");
    const listed = await env.controller.request("s1", { action: "catalog" });
    assert.deepEqual(
      listed.models?.map((m) => m.model),
      ["base", "planner", "alternate"],
    );
    assert.ok(same(a.model.current(), baseRoute));
  } finally {
    env.clean();
  }
});

test("restart：attach 不重放进入动作；计划选择一致时只保留周期与模型", async () => {
  const dir = tempDir();
  const first = makeEnv(undefined, dir);
  try {
    const a = await startConversation(first);
    await enterPlan(first, a);
    assert.equal(first.writeSeq, 1);
    const second = makeEnv(new Store(dir), dir);
    const b = second.agent("s1", plannerRoute);
    second.plans.get(b)!.active = true;
    second.controller.attach(b);
    assert.equal(second.writeSeq, 0);
    assert.equal(second.store.read("s1")?.phase, "planning");
    assert.ok(same(b.model.current(), plannerRoute));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restart：plan active 但周期记录缺失会被 attach 标 blocked，不重建猜测", async () => {
  const dir = tempDir();
  const first = makeEnv(undefined, dir);
  try {
    const a = await startConversation(first);
    await enterPlan(first, a);
    rmSync(join(dir, "s1.cycle.json"));
    const second = makeEnv(new Store(dir), dir);
    const b = second.agent("s1", plannerRoute);
    second.plans.get(b)!.active = true;
    second.controller.attach(b);
    const view = await second.controller.request("s1", { action: "state" });
    assert.equal(view.cycle?.phase, "blocked");
    assert.match(view.problem ?? "", /恢复记录缺失或损坏/);
    assert.equal(second.store.read("s1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("错误路由：已批准但当前模型不在恢复计划/原模型时，必须阻塞也不切错模型", async () => {
  const env = makeEnv();
  const a = await startConversation(env);
  try {
    await enterPlan(env, a);
    assert.equal(env.controller.review(a, "call-drift"), true);
    env.plan(a).pending = false;
    a.model.select(alternateRoute);
    assert.equal(
      await env.controller.reviewed(
        a,
        "call-drift",
        true,
        new AbortController().signal,
        async () => true,
      ),
      false,
    );
    assert.equal(env.store.read("s1")?.phase, "blocked");
    assert.ok(same(a.model.current(), alternateRoute));
    assert.equal(env.plan(a).active, true);
    assert.equal(env.plan(a).pending, false);
  } finally {
    env.clean();
  }
});

test("stream：审批恢复 base 未显式 effort 时收到宿主 medium 默认不误报，显式 medium 误为 low 仍拦截", async () => {
  const env = makeEnv();
  const a = await startConversation(env, baseNoEffort);
  try {
    await enterPlan(env, a);
    assert.equal(env.controller.review(a, "call-stream"), true);
    env.plan(a).pending = false;
    assert.equal(
      await env.controller.reviewed(
        a,
        "call-stream",
        true,
        new AbortController().signal,
        async () => true,
      ),
      true,
    );
    const signal = new AbortController().signal;
    assert.equal(await env.controller.before(a, baseNoEffort, signal), true);
    // DSH commits pending=false after an accepted pre-step, before stream.
    env.plan(a).active = false;
    env.plan(a).pending = undefined;
    assert.equal(env.plan(a).active, false);
    assert.equal(env.plan(a).pending, undefined);
    assert.ok(same(a.model.current(), baseNoEffort));
    assert.doesNotThrow(() =>
      env.controller.stream({
        ...baseNoEffort,
        reasoningEffort: "medium",
        sessionId: "s1",
        signal,
        toolHistory: true,
      }),
    );
    assert.equal(env.store.read("s1"), undefined);

    const env2 = makeEnv();
    const b = await startConversation(env2);
    try {
      await enterPlan(env2, b);
      assert.equal(env2.controller.review(b, "call-stream-bad"), true);
      env2.plan(b).pending = false;
      assert.equal(
        await env2.controller.reviewed(
          b,
          "call-stream-bad",
          true,
          new AbortController().signal,
          async () => true,
        ),
        true,
      );
      const signal2 = new AbortController().signal;
      assert.equal(await env2.controller.before(b, baseRoute, signal2), true);
      env2.plan(b).active = false;
      env2.plan(b).pending = undefined;
      assert.throws(
        () =>
          env2.controller.stream({
            ...baseRoute,
            reasoningEffort: "low",
            sessionId: "s1",
            signal: signal2,
            toolHistory: true,
          }),
        /会话状态已变化/,
      );
      assert.equal(env2.store.read("s1")?.phase, "blocked");
      assert.ok(same(b.model.current(), baseRoute));
    } finally {
      env2.clean();
    }
  } finally {
    env.clean();
  }
});

test("挂起的原生进入在领取前决定首步模型；撤回未消费的意图不切换", async () => {
  const env = makeEnv();
  try {
    const a = await startConversation(env);
    const plan = env.plan(a);
    plan.pending = true;
    plan.pending = undefined;
    env.controller.claim(a);
    assert.equal(a.model.events.length, 0);
    assert.equal(env.store.read("s1"), undefined);
    plan.pending = true;
    env.controller.claim(a);
    assert.deepEqual(a.model.current(), plannerRoute);
    const signal = new AbortController().signal;
    assert.equal(await env.controller.before(a, plannerRoute, signal), true);
    plan.pending = undefined;
    plan.active = true;
    env.controller.stream({ ...plannerRoute, signal, sessionId: "s1", toolHistory: true });
    assert.deepEqual(env.store.read("s1")?.base, baseRoute);
  } finally {
    env.clean();
  }
});

test("同值不重选、会话显式关闭覆盖全局；临时设置先于会话且配置更改不扰动规划", async () => {
  const env = makeEnv();
  try {
    const a = env.agent();
    const ctl = env.controller;
    await ctl.request("", { action: "save", scope: "global", choice, confirm: true });
    await ctl.request("s1", { action: "save", scope: "session", choice: { kind: "current" } });
    const first = await enterPlan(env, a);
    assert.equal(first.cycle?.source, "session");
    assert.equal(a.model.events.length, 0);
    await ctl.request("s1", {
      action: "save",
      scope: "temporary",
      choice: { kind: "custom", reasoningEffort: "high" },
    });
    assert.deepEqual(a.model.current(), baseRoute);
    env.plan(a).active = false;
    env.event(a, "plan/mode", { active: false });
    await env.microtask();
    const second = await enterPlan(env, a);
    assert.equal(second.cycle?.source, "temporary");
    assert.deepEqual(a.model.current(), { ...baseRoute, reasoningEffort: "high" });
    assert.equal(await ctl.before(a, a.model.current()!, new AbortController().signal), true);
    assert.equal(env.store.prefs("s1").temporary, undefined);
  } finally {
    env.clean();
  }
});

test("恢复记录丢失时必须确认改选；保存确认位但不更改全局模型", async () => {
  const env = makeEnv();
  try {
    const a = env.agent();
    env.plan(a).active = true;
    env.controller.attach(a);
    const state = await env.controller.request("s1", { action: "state" });
    const action = {
      action: "recover",
      operation: "choose",
      route: plannerRoute,
      cycleId: state.cycle!.id,
    } as const;
    await assert.rejects(env.controller.request("s1", action), /确认/);
    await env.controller.request("s1", { ...action, confirm: true });
    assert.deepEqual(new Store(env.dir).prefs(""), {
      confirmed: true,
      global: { kind: "current" },
    });
    assert.equal(env.plan(a).active, false);
    assert.deepEqual(a.model.current(), plannerRoute);
  } finally {
    env.clean();
  }
});
