import { join } from "node:path";
import { Catalog } from "./catalog.ts";
import { endpoint, type Route, type Action } from "./contract.ts";
import { Controller, explain, main, type Agent } from "./controller.ts";
import { Store } from "./store.ts";

export const name = "dsh-plan-model";
export const inject = ["profileContext", "agents", "llm", "tools", "agentPresets", "connection"];
type Exec = {
  agent?: Agent;
  name: string;
  callId: string;
  signal: AbortSignal;
  concludeTurn(): void;
};
type Next = () => Promise<unknown>;
type Step = { agent: Agent; modelSelection: Route; signal: AbortSignal };
type Result = { isError?: boolean; value?: { approved?: boolean } };

// Cordis resolves services at runtime. Keep all dynamic service access at this boundary.
export function apply(ctx: any) {
  const lifetime = new AbortController();
  const bridge = {
    agent: (id: string): Agent | undefined => ctx.agents.get(id),
    plan: (a: Agent) => ctx.agentPresets.serviceFor(a, "planMode"),
    stopped: lifetime.signal,
  };
  const controller = new Controller(
    bridge,
    new Store(join(ctx.profileContext.dir, "plan-model")),
    new Catalog(ctx.llm),
  );
  ctx.effect(() => () => lifetime.abort(), "plan model lifetime");
  ctx.on("agent/created", ({ agent }: Step) => controller.attach(agent));
  ctx.on("agent/disposed", ({ agent }: Step) => controller.dispose(agent));
  ctx.on(
    "session/event",
    (s: { id: string }, e: { type: string; data: Parameters<Controller["event"]>[2] }) => {
      if (e.type !== "model/selection" && e.type !== "plan/mode" && e.type !== "command/run")
        return;
      const a = bridge.agent(s.id);
      if (main(a) && a.session === s) controller.event(a, e.type, e.data);
    },
  );
  ctx.on("agent/inbox/claimed", ({ agent }: Step) => {
    if (main(agent)) controller.claim(agent);
  });
  ctx.on("agent/pre-step", async ({ agent, modelSelection, signal }: Step, next: Next) => {
    if (main(agent) && !(await controller.before(agent, modelSelection, signal)))
      return { kind: "reject" };
    return next();
  });
  ctx.on(
    "llm/stream",
    (options: Parameters<Controller["stream"]>[0], next: () => AsyncIterable<unknown>) => {
      controller.stream(options);
      return next();
    },
  );
  ctx.on("tools/execute", async (exec: Exec, next: Next) => {
    if (
      exec.name === "exit_plan_mode" &&
      main(exec.agent) &&
      !controller.review(exec.agent, exec.callId)
    ) {
      exec.concludeTurn();
      throw new Error("计划模型恢复记录不一致，已暂停。");
    }
    return next();
  });
  ctx.on("tools/post-execute", async (exec: Exec, result: Result, next: Next) => {
    const a = exec.agent;
    if (exec.name !== "exit_plan_mode" || !main(a)) return next();
    const signal = AbortSignal.any([lifetime.signal, exec.signal]);
    const ok = await controller.reviewed(
      a,
      exec.callId,
      !result.isError && result.value?.approved === true,
      signal,
      async () => {
        const service = ctx.get("userQuestions") ?? ctx.agentPresets.serviceFor(a, "userQuestions");
        if (!service) return false;
        const label = "重试恢复并继续";
        const answer = await service.ask({
          agent: a,
          signal,
          questions: [
            {
              id: "restore",
              question:
                "原执行模型不可用，任务尚未执行。修复配置后重试，或暂停并在计划菜单核对模型。",
              options: [{ label }, { label: "暂不执行" }],
            },
          ],
        });
        const choice = answer.answers[0];
        return (
          !signal.aborted &&
          choice?.id === "restore" &&
          choice.custom === undefined &&
          choice.selected.length === 1 &&
          choice.selected[0] === label
        );
      },
    );
    if (!ok) exec.concludeTurn();
    return next();
  });
  ctx.effect(
    () =>
      ctx.get("connection").fetch.register({
        path: endpoint,
        methods: ["POST"],
        requestBody: "buffered",
        async fetch(req: Request) {
          if (
            req.headers.get("content-type") !== "application/json" ||
            req.headers.get("x-plan-model") !== "1" ||
            req.headers.get("sec-fetch-site") === "cross-site"
          )
            return new Response(null, { status: 400 });
          try {
            const { id, ...action } = (await req.json()) as { id: string } & Action;
            return Response.json(await controller.request(id, action));
          } catch (e) {
            return Response.json({ error: explain(e) }, { status: 409 });
          }
        },
      }),
    "plan model web controls",
  );
  for (const a of ctx.agents.list()) controller.attach(a);
}
