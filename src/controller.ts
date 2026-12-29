import { randomUUID } from "node:crypto";
import {
  effective,
  same,
  target,
  type Action,
  type Cycle,
  type Preferences,
  type Reply,
  type Route,
} from "./contract.ts";
import { Store, parseRoute, parseChoice } from "./store.ts";
import type { Catalog } from "./catalog.ts";

export interface Agent {
  session: { id: string; header: { origin?: string } };
  status: string;
  model: { current(): Route | undefined; select(r: Route): void };
}
export interface Plan {
  get(a: Agent): { active: boolean; pending?: boolean };
  set(a: Agent, active: boolean): string;
}
export interface Bridge {
  agent(id: string): Agent | undefined;
  plan(a: Agent): Plan | undefined;
  stopped: AbortSignal;
}
type Ticket = {
  key: string;
  expires: number;
  planned: ReturnType<typeof effective>;
  base?: Route;
  cycle?: string;
  command?: string;
  verified?: boolean;
  claimed?: boolean;
};
export class Problem extends Error {}
const changed = "会话状态已变化，已停止。请核对当前模式与模型。";
const uncertain =
  "审批已中断或结果不明。请先核对原计划及执行记录，再选择继续审阅或明确退出。不会重发。";
function ensure(ok: unknown, message = changed): asserts ok {
  if (!ok) throw new Problem(message);
}
export const main = (a?: Agent): a is Agent => !!a && a.session.header.origin !== "subagent";
const current = (a: Agent) => {
  const r = a.model.current();
  ensure(r, "请先选择会话模型。");
  return parseRoute(r);
};
const running = (a?: Agent) => !!a && a.status !== "idle";
export const explain = (e: unknown) =>
  e instanceof Problem ? e.message : "无法读取或保存计划模型状态，请检查插件数据目录后再试。";

/** Synchronous transitions run before model capture. Never await between the
 * durable intent and model.select. Re-check the cycle after each async gate. */
export class Controller {
  private bridge: Bridge;
  private db: Store;
  private catalog: Catalog;
  private tickets = new Map<string, Ticket>();
  private writing = new WeakSet<Agent>();
  private fresh = new WeakSet<Agent>();
  private damaged = new Map<string, string>();
  private busy = new Set<string>();
  private admitted = new WeakMap<AbortSignal, { a: Agent; active: boolean; route: Route }>();
  constructor(bridge: Bridge, store: Store, catalog: Catalog) {
    this.bridge = bridge;
    this.db = store;
    this.catalog = catalog;
  }
  private mode(a: Agent) {
    const plan = this.bridge.plan(a);
    ensure(plan, "当前预设没有原生计划模式。");
    return plan.get(a);
  }
  private live(a: Agent) {
    ensure(!this.bridge.stopped.aborted && this.bridge.agent(a.session.id) === a);
  }
  private async validate(r: Route) {
    try {
      await this.catalog.validate(r);
    } catch (e) {
      throw new Problem(e instanceof Error ? e.message : "模型不可用。");
    }
  }
  private select(a: Agent, r: Route) {
    if (same(current(a), r)) return;
    this.writing.add(a);
    try {
      a.model.select(r);
      ensure(same(current(a), r));
    } finally {
      this.writing.delete(a);
    }
  }
  private fail(a: Agent, reason: string, direction?: "enter" | "exit") {
    const id = a.session.id;
    try {
      const c = this.db.read(id);
      if (c) {
        if (c.phase !== "blocked")
          this.db.write(id, {
            ...c,
            phase: "blocked",
            direction: direction ?? (c.callId || c.phase === "restoring" ? "exit" : "enter"),
            reason,
          });
        return;
      }
    } catch {
      /* keep corrupt evidence untouched */
    }
    if (!this.damaged.has(id)) this.damaged.set(id, randomUUID());
  }
  private read(a: Agent) {
    const id = a.session.id;
    ensure(!this.damaged.has(id), "恢复记录缺失或损坏，请明确选择执行模型。");
    return this.db.read(id);
  }
  private confirmed(p: Preferences) {
    const v = effective(p);
    ensure(v.choice.kind === "current" || p.confirmed, "请先确认模型切换的数据提示。");
    return v;
  }
  private restore(a: Agent, c: Cycle) {
    const id = a.session.id;
    ensure(same(current(a), c.plan) || same(current(a), c.base));
    if (c.phase !== "restoring") this.db.write(id, { ...c, phase: "restoring", direction: "exit" });
    this.select(a, c.base);
  }
  private reconcile(a: Agent) {
    const id = a.session.id,
      c = this.read(a);
    if (!c && !this.bridge.plan(a)) return;
    const m = this.mode(a);
    const on = m.pending ?? m.active;
    ensure(c?.phase !== "blocked" && c?.phase !== "entering");
    if (!on) {
      if (!c) return;
      ensure(!c.callId || c.phase === "restoring", uncertain);
      this.restore(a, c);
      // Retain proof through the first execution capture, including manual /plan off.
      return;
    }
    if (c && c.phase !== "restoring") {
      ensure(!c.callId && same(current(a), c.plan), c.callId ? uncertain : changed);
      return;
    }
    if (c) {
      ensure(!c.callId, uncertain);
      if (!this.fresh.has(a) && m.active) {
        ensure(same(current(a), c.base));
        this.select(a, c.plan);
        this.db.write(id, { ...c, phase: "planning", direction: "enter" });
        return;
      }
      ensure(same(current(a), c.base));
    }
    ensure(this.fresh.has(a) || m.pending === true, "未找到进入前的选择，不能猜测执行模型。");
    const base = current(a),
      t = this.tickets.get(id);
    const p = this.confirmed(this.db.prefs(id));
    const plan = target(base, p.choice);
    const cycle: Cycle = { id: randomUUID(), phase: "entering", base, plan, source: p.source };
    this.db.write(id, cycle);
    if (t && t.command && !t.cycle) {
      t.cycle = cycle.id;
      ensure(
        (!t.base || same(t.base, base)) &&
          same(target(base, t.planned.choice), plan) &&
          t.planned.source === p.source,
      );
    }
    this.select(a, plan);
    this.db.write(id, { ...cycle, phase: "planning" });
  }
  private sync(a: Agent) {
    try {
      this.live(a);
      this.reconcile(a);
    } catch (e) {
      this.fail(a, explain(e));
    }
  }
  private consume(a: Agent, c: Cycle) {
    if (c.source !== "temporary") return;
    const id = a.session.id;
    const choice = this.db.prefs(id).temporary;
    if (choice && same(target(c.base, choice), c.plan)) this.db.consume(id);
  }
  /** Reload does not replay an in-flight tool. A call id is an intent, not approval. */
  attach(a: Agent) {
    if (!main(a)) return;
    const id = a.session.id;
    try {
      const c = this.read(a);
      if (!c && !this.bridge.plan(a)) return;
      if (c?.phase === "blocked") return;
      if (c?.callId && this.mode(a).active) {
        this.fail(a, uncertain, "exit");
        return;
      }
      if (!c && this.mode(a).active) {
        this.fail(a, changed);
        return;
      }
      this.reconcile(a);
    } catch (e) {
      this.fail(a, explain(e));
    }
  }
  dispose(a: Agent) {
    if (main(a)) {
      this.tickets.delete(a.session.id);
      this.db.consume(a.session.id);
    }
  }
  event(
    a: Agent,
    type: string,
    data: { active?: boolean; name?: string; commandId?: string; args?: string },
  ) {
    if (!main(a)) return;
    const id = a.session.id,
      t = this.tickets.get(id);
    if (
      type === "command/run" &&
      data.name === "plan" &&
      t &&
      !t.command &&
      !data.args?.trim() &&
      t.expires > Date.now()
    )
      t.command = data.commandId ?? "plan";
    if (type === "model/selection" && !this.writing.has(a)) {
      try {
        const c = this.read(a);
        if (!c) return;
        if (c.phase === "planning" && this.mode(a).active && !c.callId) {
          this.db.write(id, { ...c, plan: parseRoute(data) });
          return;
        }
        if (c.phase === "restoring" && !this.mode(a).active) {
          this.db.remove(id);
          return;
        }
        if (c.phase !== "blocked") this.fail(a, changed);
      } catch (e) {
        this.fail(a, explain(e));
      }
    }
    if (type !== "plan/mode") return;
    if (data.active) this.fresh.add(a);
    else this.fresh.delete(a);
    // Never append a model event while session/event itself is publishing.
    queueMicrotask(() => {
      if (this.bridge.stopped.aborted || this.bridge.agent(id) !== a) return;
      this.sync(a);
      this.fresh.delete(a);
      try {
        const c = this.read(a);
        if (
          c?.phase === "planning" &&
          this.tickets.get(id)?.cycle !== c.id &&
          this.mode(a).active
        ) {
          // Empty native /plan has no step: validate before consuming a temporary override.
          void this.validate(c.plan)
            .then(
              () => {
                if (this.still(a, c)) this.consume(a, c);
              },
              (e) => {
                if (this.still(a, c)) this.fail(a, explain(e));
              },
            )
            .catch(() => this.fail(a, changed));
        }
      } catch (e) {
        this.fail(a, explain(e));
      }
    });
  }
  private still(a: Agent, c: Cycle) {
    if (this.bridge.stopped.aborted || this.bridge.agent(a.session.id) !== a) return false;
    const now = this.read(a);
    return (
      now?.id === c.id && now.phase === c.phase && same(now.plan, c.plan) && now.callId === c.callId
    );
  }
  claim(a: Agent) {
    const t = this.tickets.get(a.session.id);
    if (t?.cycle) t.claimed = true;
    this.sync(a);
  }
  async before(a: Agent, route: Route, signal: AbortSignal) {
    this.admitted.delete(signal); // a previous step can share this turn signal
    try {
      this.live(a);
      const c = this.read(a);
      if (!c && !this.bridge.plan(a)) return true;
      const m = this.mode(a),
        active = m.pending ?? m.active;
      if (!c && !active) return true;
      ensure(c && c.phase !== "blocked");
      ensure(
        active
          ? c.phase === "planning" && !c.callId && same(c.plan, route)
          : c.phase === "restoring" && same(c.base, route),
      );
      await this.validate(route);
      if (signal.aborted) return false;
      ensure(this.still(a, c) && same(current(a), route));
      const after = this.mode(a);
      ensure((after.pending ?? after.active) === active);
      this.admitted.set(signal, { a, active, route });
      if (active) this.consume(a, c);
      return true;
    } catch (e) {
      this.fail(a, explain(e));
      return false;
    }
  }
  // The same turn signal reaches the main adapter. Independent consultations have no admission.
  stream(
    o: Route & {
      sessionId?: string;
      signal?: AbortSignal;
      purpose?: string;
      toolHistory?: unknown;
    },
  ) {
    if (!o.signal || o.purpose || !o.sessionId || !o.toolHistory) return;
    const permit = this.admitted.get(o.signal);
    if (!permit || permit.a.session.id !== o.sessionId) return;
    const { a, active, route } = permit;
    try {
      this.live(a);
      // DSH resolves an omitted effort in prepareCall, after the exact selection
      // was checked in before(). Never store that effective default in the cycle.
      ensure(
        this.mode(a).active === active && route.provider === o.provider && route.model === o.model,
      );
      ensure(route.reasoningEffort === undefined || route.reasoningEffort === o.reasoningEffort);
      const c = this.read(a);
      if (!active && c?.phase === "restoring" && same(c.base, route)) this.db.remove(a.session.id);
    } catch (e) {
      this.fail(a, explain(e));
      throw new Problem(changed);
    }
  }

  // Store the review identity BEFORE asking. A crash in the dialog cannot look like approval.
  review(a: Agent, callId: string) {
    try {
      const c = this.read(a);
      ensure(
        c?.phase === "planning" && !c.callId && this.mode(a).active && same(current(a), c.plan),
      );
      this.db.write(a.session.id, { ...c, callId });
      return true;
    } catch (e) {
      this.fail(a, explain(e), "exit");
      return false;
    }
  }
  async reviewed(
    a: Agent,
    callId: string,
    approved: boolean,
    signal: AbortSignal,
    retry: () => Promise<boolean>,
  ) {
    try {
      const c = this.read(a);
      ensure(c?.phase === "planning" && c.callId === callId, uncertain);
      const { callId: _, ...planning } = c;
      const id = a.session.id;
      if (!approved) {
        ensure(!signal.aborted && this.mode(a).pending !== false, uncertain);
        this.db.write(id, planning);
        return true;
      }
      const assertApproval = () => {
        this.live(a);
        ensure(
          !signal.aborted &&
            this.still(a, c) &&
            this.mode(a).pending === false &&
            same(current(a), c.plan),
          uncertain,
        );
      };
      assertApproval();
      try {
        await this.validate(c.base);
      } catch {
        assertApproval();
        ensure(await retry(), "尚未执行。请核对审批记录并选择执行模型。");
        assertApproval();
        await this.validate(c.base);
      }
      assertApproval();
      this.restore(a, c);
      return true;
    } catch (e) {
      if (!this.bridge.stopped.aborted)
        this.fail(a, signal.aborted ? uncertain : explain(e), "exit");
      return false;
    }
  }

  private view(id: string): Reply {
    const p = this.db.prefs(id);
    const a = id ? this.bridge.agent(id) : undefined;
    ensure(!a || main(a), "子代理不受计划模型管理。");
    const state: Reply = {
      ...p,
      active: a ? !!this.bridge.plan(a)?.get(a).active : false,
      running: running(a),
      current: a?.model.current(),
    };
    if (!id) return state;
    try {
      state.cycle = this.db.read(id);
    } catch {
      if (a) this.fail(a, changed);
    }
    const lost = this.damaged.get(id);
    if (lost && a) {
      state.problem =
        "恢复记录缺失或损坏，无法确定原模型。请核对计划与执行记录，明确指定执行模型后退出。";
      // No original model is inferred. This display-only placeholder can only be
      // resolved by explicitly choosing the current route or another execution route.
      state.cycle = {
        id: lost,
        phase: "blocked",
        direction: "exit",
        reason: state.problem,
        source: "current",
        base: current(a),
        plan: current(a),
      };
    } else if (state.cycle?.phase === "blocked") state.problem = state.cycle.reason;
    return state;
  }
  private ticket(id: string, key: string) {
    const t = this.tickets.get(id);
    ensure(t && t.key === key, "计划操作已失效，请先核对会话状态。");
    return t;
  }
  private async check(id: string) {
    ensure(id);
    const old = this.tickets.get(id);
    ensure(!old || old.expires <= Date.now(), "上一次规划操作尚未结束，请先核对输入。");
    const state = this.view(id);
    ensure(!state.running && !state.active && !state.problem, "请先结束当前操作或处理恢复提示。");
    const planned = this.confirmed(state);
    const base = state.current;
    const choice = planned.choice;
    if (base) await this.validate(target(base, choice));
    else if (choice.kind === "custom" && choice.provider && choice.model)
      await this.validate({
        provider: choice.provider,
        model: choice.model,
        reasoningEffort: choice.reasoningEffort,
      });
    const now = this.view(id);
    ensure(!now.active && !now.running && !now.problem && (!base || same(base, now.current)));
    const key = randomUUID();
    this.tickets.set(id, { key, expires: Date.now() + 30000, planned, base });
    return { ...now, ticket: key };
  }
  private async verify(a: Agent, t: Ticket) {
    const check = () => {
      this.live(a);
      const c = this.read(a);
      ensure(
        !running(a) &&
          !t.claimed &&
          t.expires > Date.now() &&
          this.mode(a).active &&
          c?.id === t.cycle &&
          c?.phase === "planning" &&
          same(current(a), c.plan) &&
          same(c.plan, target(c.base, t.planned.choice)),
        c?.reason,
      );
      return c;
    };
    const c = check();
    await this.validate(c.plan);
    check();
    t.verified = true;
  }
  private exit(a: Agent, c: Cycle, route: Route) {
    const plan = this.bridge.plan(a);
    ensure(plan && !running(a));
    const next: Cycle = {
      id: c.id,
      base: route,
      plan: current(a),
      phase: "restoring",
      source: c.source,
      direction: "exit",
    };
    this.db.write(a.session.id, next);
    this.select(a, route);
    plan.set(a, false);
    const m = plan.get(a);
    ensure(!m.active && m.pending === undefined && same(current(a), route));
    this.db.remove(a.session.id);
    this.damaged.delete(a.session.id);
  }
  private rollback(a: Agent, t: Ticket) {
    if (!t.cycle) return;
    const c = this.read(a);
    try {
      ensure(
        c &&
          c.id === t.cycle &&
          !t.claimed &&
          !running(a) &&
          !c.callId &&
          this.mode(a).active &&
          same(current(a), c.plan) &&
          same(c.plan, target(c.base, t.planned.choice)),
      );
      this.exit(a, c, c.base);
    } catch (e) {
      if (c?.id === t.cycle && !t.claimed) this.fail(a, changed);
      throw e;
    }
  }
  private async recover(a: Agent, q: Extract<Action, { action: "recover" }>) {
    const id = a.session.id,
      view = this.view(id),
      c = view.cycle;
    const op = q.operation;
    ensure(!running(a) && c?.phase === "blocked" && q.cycleId === c.id);
    ensure(["retry", "current", "choose", "cancel", "review"].includes(op));
    ensure(
      !this.damaged.has(id) || op === "current" || op === "choose",
      "无法推断原选择。请明确选择执行模型。",
    );
    const enter = c.direction === "enter";
    if (op === "review") ensure(view.active && c.callId);
    if (op === "cancel") ensure(enter);
    const planning = op === "review" || (enter && op !== "cancel");
    const r =
      op === "choose"
        ? parseRoute(q.route)
        : op === "current"
          ? current(a)
          : planning
            ? c.plan
            : c.base;
    ensure(
      same(r, current(a)) || same(r, c.base) || view.confirmed || q.confirm === true,
      "请先确认模型切换的数据提示。",
    );
    await this.validate(r);
    this.live(a);
    const latest = this.view(id);
    ensure(
      latest.cycle?.id === c.id &&
        latest.cycle.phase === "blocked" &&
        same(view.current, latest.current) &&
        view.active === latest.active &&
        !running(a),
    );
    if (op === "choose" && q.confirm === true && !latest.confirmed) this.db.confirmNotice();
    try {
      if (!planning) {
        this.exit(a, c, r);
        return;
      }
      const plan = this.bridge.plan(a);
      ensure(plan && view.active, "已退出计划模式，请取消进入并重新规划。");
      this.select(a, r);
      plan.set(a, true);
      ensure(plan.get(a).active && plan.get(a).pending !== false);
      this.db.write(id, {
        id: randomUUID(),
        phase: "planning",
        source: c.source,
        base: c.base,
        plan: r,
      });
      this.consume(a, c);
    } catch (e) {
      this.fail(a, explain(e), planning ? "enter" : "exit");
      throw e;
    }
  }
  async request(id: string, q: Action): Promise<Reply> {
    ensure(typeof id === "string" && (!id || /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)));
    if (q.action === "state") return this.view(id);
    if (q.action === "catalog") {
      const models = await this.catalog.list();
      return { ...this.view(id), models };
    }
    ensure(!this.busy.has(id), "操作正在进行，请稍候。");
    this.busy.add(id);
    try {
      if (q.action === "save") {
        ensure(id || q.scope === "global");
        const choice = q.choice === null ? null : parseChoice(q.choice);
        if (choice?.kind === "custom") {
          ensure(this.db.prefs(id).confirmed || q.confirm === true, "请先确认模型切换的数据提示。");
          if (choice.provider && choice.model)
            await this.validate({
              provider: choice.provider,
              model: choice.model,
              reasoningEffort: choice.reasoningEffort,
            });
          else if (id && this.view(id).current)
            await this.validate(target(this.view(id).current!, choice));
        }
        ensure(!this.bridge.stopped.aborted);
        this.db.save(id, q.scope, choice, q.confirm);
        return this.view(id);
      }
      if (q.action === "check") return await this.check(id);
      ensure(id);
      const a = this.bridge.agent(id);
      if (q.action === "recover") {
        ensure(main(a));
        await this.recover(a, q);
        return this.view(id);
      }
      ensure(q.action === "verify" || q.action === "commit" || q.action === "rollback");
      const t = this.ticket(id, q.ticket);
      if (q.action === "verify") {
        ensure(main(a));
        await this.verify(a, t);
      } else {
        this.tickets.delete(id);
        if (q.action === "rollback") {
          if (main(a)) this.rollback(a, t);
        } else {
          ensure(t.verified);
          const c = this.db.read(id);
          if (main(a) && c && t.cycle === c.id && c.phase === "planning") this.consume(a, c);
        }
      }
      return this.view(id);
    } finally {
      this.busy.delete(id);
    }
  }
}
