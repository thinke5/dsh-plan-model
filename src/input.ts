import type { Action, Reply, Route, View } from "./contract.ts";
import { endpoint } from "./contract.ts";

/**
 * React-free Web binding for the plan-model host endpoint plus the native input
 * transaction. `client.tsx` only adapts these primitives to React and the Cordis
 * slot/binding runtime; every rule that must hold across a browser refresh lives
 * here so node tests can exercise it without a DOM or polling.
 */

const HEADER = { "content-type": "application/json", "x-plan-model": "1" } as const;
const INPUT_CHANGED = "输入已变化，未发送";
const NOT_READY = "计划模式未确认，请检查状态";
const UNKNOWN = "提交结果未知，请检查会话，不要重发";
const STATE_CHANGED = "会话状态已变化，请重新核对";

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return UNKNOWN;
}

/** Thin JSON transport. Only a 2xx JSON Reply resolves; everything else is an error string. */
export function api(
  id: string,
  action: Action,
  fetchImpl: Fetch = fetch as unknown as Fetch,
  signal?: AbortSignal,
): Promise<Reply> {
  return fetchImpl(endpoint, {
    method: "POST",
    headers: HEADER,
    body: JSON.stringify({ id, ...action }),
    ...(signal ? { signal } : {}),
  }).then(async (response) => {
    if (!response.ok) {
      let text = "";
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body?.error === "string") text = body.error;
      } catch {
        // Non-JSON failure bodies still count as a failure.
      }
      throw Error(text || "规划模型不可用或会话忙，请稍后重试");
    }
    return (await response.json()) as Reply;
  });
}

export interface TransactionInput {
  /** Whether the input is plain text (no claimed command chip). */
  plain: boolean;
  draftRev: number;
  draft: string;
  attachmentIds: readonly string[];
}

export interface SubmitTarget {
  getSnapshot(): TransactionInput;
  submit(): void;
}

export interface TransactionDeps {
  id: string;
  input: SubmitTarget;
  session: { getSnapshot(): { running: boolean } | undefined };
  commands: {
    execute(
      id: string,
      line: string,
      attachments: readonly unknown[],
    ): Promise<{ ok: boolean; value?: unknown }>;
  };
  action: (action: Action, signal?: AbortSignal) => Promise<Reply>;
  /** Optional applied-ticket hook: called once the host accepted a transaction. */
  isCurrent: () => boolean;
  isBusy?: () => boolean;
}

function sameAttachments(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sameInput(a: TransactionInput, b: TransactionInput): boolean {
  return (
    a.plain === b.plain &&
    a.draftRev === b.draftRev &&
    a.draft === b.draft &&
    sameAttachments(a.attachmentIds, b.attachmentIds)
  );
}

/** Draft identity plus literal body/attachments: any edit invalidates the ticket. */
export function draftUnchanged(before: TransactionInput, after: TransactionInput): boolean {
  return sameInput(before, after);
}

export function isBlankDraft(input: TransactionInput): boolean {
  return input.draft.trim().length === 0 && input.attachmentIds.length === 0;
}

function running(deps: TransactionDeps): boolean {
  return !!deps.session.getSnapshot()?.running;
}

function fresh(deps: TransactionDeps, before: TransactionInput): boolean {
  if (!deps.isCurrent()) return false;
  if (running(deps)) return false;
  const now = deps.input.getSnapshot();
  return now.plain && sameInput(before, now);
}

/**
 * One plugin-initiated enter transaction: check => ticket, verify unchanged
 * draft, native empty `/plan`, verify(ticket), exactly one native submit, then
 * commit(ticket). Known failures before submit roll the ticket back; unknown
 * outcomes after submit never resend.
 */
export async function start(deps: TransactionDeps, signal?: AbortSignal): Promise<boolean> {
  if (deps.isBusy?.() || running(deps)) return false;
  const before = deps.input.getSnapshot();
  if (!before.plain) return false;
  let ticket: string | undefined;
  let submitted = false;
  try {
    const checked = await deps.action({ action: "check" });
    ticket = checked.ticket;
    if (!fresh(deps, before)) throw Error(INPUT_CHANGED);
    if (!ticket) throw Error(STATE_CHANGED);
    if (!checked.active) {
      const result = await deps.commands.execute(deps.id, "/plan", []);
      if (!result.ok) throw Error(NOT_READY);
      if (!fresh(deps, before)) throw Error(INPUT_CHANGED);
    }
    const verified = await deps.action({ action: "verify", ticket });
    if (!verified.active) throw Error(NOT_READY);
    if (!fresh(deps, before)) throw Error(INPUT_CHANGED);
    if (!isBlankDraft(before)) {
      submitted = true;
      deps.input.submit();
    }
    await deps.action({ action: "commit", ticket });
    return true;
  } catch (error) {
    // Unknown outcome after the native submit was requested: never resend.
    if (submitted) throw Error(UNKNOWN);
    // Any check-issued ticket is rolled back on a known pre-submit failure,
    // including a draft change caught right after check.
    if (ticket) {
      try {
        await deps.action({ action: "rollback", ticket });
      } catch {
        // Keep the original failure; the host record stays as the recovery source.
      }
    }
    if (signal?.aborted) return false;
    throw error;
  }
}

/** Per-session state mirror over the host endpoint with immediate local updates. */
export type Listener = () => void;
export interface SessionChannel {
  report(error: unknown): void;
  /** Raw transport call; rejects with the host's error string on failure. */
  call(action: Action, signal?: AbortSignal): Promise<Reply>;
  /** Writes one Action and pushes the returned View to local listeners synchronously. */
  apply(action: Action): Promise<boolean>;
  /** Stable local snapshot; the same object is returned until a change occurs. */
  getSnapshot(): ChannelState;
  subscribe(listener: Listener): () => void;
  /** Read-only refresh: a successful state read preserves `models`. */
  refresh(): Promise<void>;
  /** Section ref: triggers `catalog` and mirrors the result. */
  loadCatalog(): Promise<void>;
}

export interface ChannelState {
  view: View | undefined;
  error: string;
}

export function createSessionChannel(options: {
  id: string;
  fetchImpl?: Fetch;
  onError?: (message: string) => void;
}): SessionChannel {
  let snapshot: ChannelState = { view: undefined, error: "" };
  const listeners = new Set<Listener>();

  function emit(): void {
    for (const listener of [...listeners]) listener();
  }
  function set(next: ChannelState): void {
    if (next.view === snapshot.view && next.error === snapshot.error) return;
    snapshot = next;
    emit();
  }
  let readRevision = 0;
  function push(next: Reply, error = ""): void {
    const { ticket: _ticket, ...rest } = next;
    set({ view: { ...rest, models: rest.models ?? snapshot.view?.models }, error });
  }
  function fail(err: unknown): never {
    const message = messageOf(err);
    set({ view: snapshot.view, error: message });
    options.onError?.(message);
    throw Error(message);
  }

  const channel: SessionChannel = {
    report(error) {
      set({ view: snapshot.view, error: error === "" ? "" : messageOf(error) });
    },
    async call(action: Action, signal?: AbortSignal): Promise<Reply> {
      try {
        return await api(options.id, action, options.fetchImpl, signal);
      } catch (err) {
        return fail(err);
      }
    },
    async apply(action: Action): Promise<boolean> {
      try {
        const reply = await channel.call(action);
        ++readRevision;
        push(reply);
        return true;
      } catch {
        return false;
      }
    },
    getSnapshot: () => snapshot,
    subscribe(listener: Listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async refresh(): Promise<void> {
      try {
        const revision = ++readRevision;
        const reply = await channel.call({ action: "state" });
        if (revision === readRevision) push(reply, snapshot.error);
      } catch {
        // keep the previous view; the error stays in the local snapshot.
      }
    },
    async loadCatalog(): Promise<void> {
      try {
        const reply = await channel.call({ action: "catalog" });
        if (reply.models)
          push({ ...(snapshot.view ?? reply), models: reply.models }, snapshot.error);
      } catch {
        // catalog failures are surfaced through error(); state stays intact.
      }
    },
  };
  // Nothing here polls: reads happen only on explicit calls.
  return channel;
}

/** Recovery actions are always scoped by cycle id so stale UI cannot hit a newer cycle. */
export function recoverAction(
  operation: "retry" | "current" | "choose" | "cancel" | "review",
  cycleId: string | undefined,
  route?: Route,
  confirm?: boolean,
): Action {
  if (!cycleId) throw Error("缺少周期标识");
  return {
    action: "recover",
    operation,
    cycleId,
    ...(route ? { route } : {}),
    ...(confirm === undefined ? {} : { confirm }),
  };
}

/**
 * Actions offered by a blocked cycle card. Direction `enter` may cancel; an
 * active cycle with an approval call id exposes review (never a resend).
 */
export function recoveryActions(
  view: View,
): Array<{ operation: "retry" | "current" | "choose" | "cancel" | "review"; label: string }> {
  const cycle = view.cycle;
  if (!cycle || cycle.phase !== "blocked") return [];
  const list: Array<{
    operation: "retry" | "current" | "choose" | "cancel" | "review";
    label: string;
  }> = [
    { operation: "retry", label: "重试恢复" },
    { operation: "current", label: "使用当前模型" },
    { operation: "choose", label: "改选模型" },
  ];
  if (cycle.direction === "enter") list.push({ operation: "cancel", label: "取消进入" });
  if (view.active && cycle.callId) list.push({ operation: "review", label: "核对审批" });
  return list;
}
