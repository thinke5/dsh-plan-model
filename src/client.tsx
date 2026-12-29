import * as React from "react";
import type { Action, View } from "./contract.ts";
import { createSessionChannel, start } from "./input.ts";
import type { SessionChannel } from "./input.ts";
import { PlanButton, Settings } from "./ui/index.tsx";

export const name = "dsh-plan-model";
export const inject = [
  "slots",
  "sessions",
  "conversation",
  "remote",
  "remote:commands",
  "inputTriggers",
];

type Snapshot = {
  draft: string;
  draftRev: number;
  attachmentIds: readonly string[];
  phase: string;
};
type Input = { state: { getSnapshot(): Snapshot }; submit(): void };
type SessionLike = {
  getSnapshot(): { running: boolean } | undefined;
  subscribe(listener: () => void): () => void;
};
type Binding = {
  sessionId: string;
  session: SessionLike;
  ctx: { effect(setup: () => () => void): unknown };
  eventSource?: { subscribe(fn: () => void): () => void };
};
type Props = { id: string; input?: Input; session?: SessionLike };

const noop = (): void => {};

/** Per-session controller; its snapshot keeps a stable reference between changes. */
function createController(
  id: string,
  input: Input,
  session: SessionLike,
  ctx: any,
  isCurrent: () => boolean,
) {
  let channel: SessionChannel | undefined;
  let state: { view: View | undefined; error: string; busy: boolean } = {
    view: undefined,
    error: "",
    busy: false,
  };
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const sync = (busy = state.busy): void => {
    const local = channel?.getSnapshot();
    const next = { view: local?.view, error: local?.error ?? "", busy };
    if (next.view === state.view && next.error === state.error && next.busy === state.busy) return;
    state = next;
    notify();
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attach(): SessionChannel {
      if (!channel) {
        channel = createSessionChannel({ id });
        channel.subscribe(() => sync());
      }
      return channel;
    },
    async refresh(): Promise<void> {
      if (!channel) return;
      await channel.refresh();
      sync();
    },
    async action(action: Action): Promise<boolean> {
      if (!channel) return false;
      const ok = await channel.apply(action);
      sync();
      return ok;
    },
    async loadCatalog(): Promise<void> {
      if (!channel) return;
      await channel.loadCatalog();
      sync();
    },
    async start(): Promise<void> {
      if (!channel || state.busy) return;
      sync(true);
      channel.report("");
      try {
        await start({
          id,
          input: {
            getSnapshot: () => {
              const snap = input.state.getSnapshot();
              return {
                plain: snap.phase === "plain",
                draftRev: snap.draftRev,
                draft: snap.draft,
                attachmentIds: snap.attachmentIds,
              };
            },
            submit: () => input.submit(),
          },
          session: { getSnapshot: () => session.getSnapshot() },
          commands: {
            execute: (sessionId, line, attachments) =>
              ctx.remote.commands.execute(sessionId, line, attachments),
          },
          action: (action, signal) => channel!.call(action, signal),
          isCurrent,
          isBusy: () => false,
        });
      } catch (err) {
        channel.report(err);
      } finally {
        sync(false);
      }
      // Refresh after both success and failure so a failed enter never leaves
      // the button on a stale busy/entering view.
      await channel.refresh().catch(() => {});
    },
  };
}

/** Settings has no session: the same controller runs with an empty id. */
function createSettingsController(ctx: any) {
  const emptyInput: Input = {
    state: { getSnapshot: () => ({ draft: "", draftRev: 0, attachmentIds: [], phase: "plain" }) },
    submit: noop,
  };
  const idleSession: SessionLike = {
    getSnapshot: () => ({ running: false }),
    subscribe: () => noop,
  };
  return createController("", emptyInput, idleSession, ctx, () => true);
}

function PlanSeat({ id, input, session }: { id: string; input: Input; session: SessionLike }) {
  const ctx = React.useContext(Ctx);
  const running = React.useSyncExternalStore(
    (fn) => session.subscribe(fn),
    () => !!session.getSnapshot()?.running,
  );
  const isCurrent = React.useCallback(() => {
    const binding: Binding | undefined = ctx.sessions.binding(id);
    return !!binding && binding.session === session;
  }, [ctx, id, session]);
  const controller = React.useMemo(
    () => createController(id, input, session, ctx, isCurrent),
    [id, input, session, ctx, isCurrent],
  );
  const local = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  React.useEffect(() => {
    const binding = ctx.sessions.binding(id) as Binding | undefined;
    if (!binding || !isCurrent()) return;
    const channel = controller.attach();
    if (!bound.has(binding.ctx)) {
      bound.add(binding.ctx);
      binding.ctx.effect(() => () => {
        bound.delete(binding.ctx);
        void channel.call({ action: "save", scope: "temporary", choice: null }).catch(noop);
      });
    }
    // React can remount the input without closing the underlying session.
    let disposed = false;
    let scheduled = false;
    let last: string | undefined;
    const invalidate = () => {
      if (disposed || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (disposed || !isCurrent()) return;
        const s = session.getSnapshot() as any;
        const key = JSON.stringify([
          s?.running,
          s?.pendingInteraction?.id,
          s?.projections?.values?.modelSelection,
          s?.projections?.values?.plan,
        ]);
        if (s?.running && key === last) return;
        last = key;
        void controller.refresh();
      });
    };
    invalidate();
    const off = session.subscribe(invalidate);
    const offEvents = binding.eventSource?.subscribe?.(invalidate);
    return () => {
      disposed = true;
      off();
      offEvents?.();
    };
  }, [controller, ctx, id, isCurrent, session]);

  if (!local.view)
    return local.error ? (
      <span role="alert">
        {local.error}{" "}
        <button type="button" onClick={() => void controller.refresh()}>
          重试读取
        </button>
      </span>
    ) : null;
  return (
    <PlanButton
      state={local.view}
      busy={local.busy || running || !!local.view.running}
      error={local.error}
      onStart={() => void controller.start()}
      onAction={(action) => controller.action(action)}
      onCatalog={() => void controller.loadCatalog()}
    />
  );
}

const bound = new WeakSet<object>();
type CtxValue = any;
const Ctx = React.createContext<CtxValue>(undefined);

export function apply(ctx: any): void {
  ctx.slots.inject("conversation.input.right", () =>
    ctx.slots.register(
      {
        name: "conversation.input.right",
        id: "plan-model",
        inject: (id: string) => {
          const binding: Binding | undefined = ctx.sessions.binding(id);
          if (!binding || ctx.sessions.subagentAddress(id)) return {};
          return { id, input: ctx.conversation.input.for(binding.ctx), session: binding.session };
        },
      },
      (p: Props) =>
        p.input && p.session && p.id ? (
          <Ctx.Provider value={ctx}>
            <PlanSeat key={p.id} id={p.id} input={p.input} session={p.session} />
          </Ctx.Provider>
        ) : null,
    ),
  );

  ctx.slots.inject("settings.section", () =>
    ctx.slots.register(
      {
        name: "settings.section",
        id: "plan-model",
        order: 40,
        label: () => "规划模型",
      },
      () => (
        <Ctx.Provider value={ctx}>
          <SettingsSeat />
        </Ctx.Provider>
      ),
    ),
  );
}

function SettingsSeat() {
  const ctx = React.useContext(Ctx);
  const controller = React.useMemo(() => createSettingsController(ctx), [ctx]);
  const local = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  React.useEffect(() => {
    controller.attach();
    void controller.refresh();
    void controller.loadCatalog();
  }, [controller]);
  if (!local.view)
    return local.error ? (
      <span role="alert">
        {local.error}{" "}
        <button type="button" onClick={() => void controller.refresh()}>
          重试读取
        </button>
      </span>
    ) : null;
  return (
    <Settings
      state={local.view}
      busy={local.busy}
      error={local.error}
      onStart={() => {
        // Global settings have no session to enter; a global save is an action.
      }}
      onAction={(action) => controller.action(action)}
      onCatalog={() => void controller.loadCatalog()}
    />
  );
}
