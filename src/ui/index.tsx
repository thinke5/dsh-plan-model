import * as React from "react";
import {
  effective,
  type Action,
  type Choice,
  type ModelOption,
  type Recovery,
  type Route,
  type Source,
  type View,
} from "../contract.ts";

/** Props shared by the composer split button and the global settings page. */
export type PanelProps = {
  state: View;
  busy: boolean;
  error: string;
  onStart: () => void;
  onAction: (action: Action) => Promise<boolean>;
  onCatalog: () => void;
};

export type PanelScope = "global" | "session" | "temporary";

const CONSENT =
  "规划模型可能收到当前会话的历史消息、代码及工具结果。若使用其他模型服务，这些内容可能发送给该服务。请确认你信任所配置的服务。";

const EFFORT_NAMES: Record<string, string> = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
};

function isDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

function routeLabel(route?: Route): string {
  if (!route) return "当前模型";
  const model = route.provider + "/" + route.model;
  return route.reasoningEffort ? model + " · " + effortLabel(route.reasoningEffort) : model;
}

function effortLabel(effort: string): string {
  return EFFORT_NAMES[effort] ?? effort;
}

function choiceLabel(choice?: Choice): string {
  if (!choice) return "跟随上一优先级";
  if (choice.kind === "current") return "不切换（使用当前模型）";
  if (!choice.provider || !choice.model) {
    return choice.reasoningEffort
      ? "跟随当前模型 · 仅改强度为 " + effortLabel(choice.reasoningEffort)
      : "跟随当前模型（不固化模型）";
  }
  const base = choice.provider + "/" + choice.model;
  return choice.reasoningEffort ? base + " · " + effortLabel(choice.reasoningEffort) : base;
}

function uniqueEfforts(options: readonly ModelOption[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of options ?? []) {
    for (const effort of item.efforts ?? []) {
      if (seen.has(effort)) continue;
      seen.add(effort);
      result.push(effort);
    }
  }
  return result;
}

type ScopeChoice = "global" | "session" | "temporary";

function recoveryOptions(state: View): { operation: Recovery; label: string; hint: string }[] {
  const cycle = state.cycle;
  if (!cycle || cycle.phase !== "blocked") return [];
  const list: { operation: Recovery; label: string; hint: string }[] = [
    {
      operation: "retry",
      label: cycle.direction === "enter" ? "重试进入规划" : "恢复原模型并退出",
      hint: "只恢复模式与模型，不重发消息或执行工具",
    },
    { operation: "current", label: "使用当前模型", hint: "明确沿用当前模型，不再切换" },
    {
      operation: "choose",
      label: cycle.direction === "enter" ? "改选规划模型…" : "改选执行模型…",
      hint: "只调整本次恢复使用的模型",
    },
  ];
  if (cycle.direction === "enter") {
    list.push({
      operation: "cancel",
      label: "取消进入规划",
      hint: "不进入计划，核对已发生的部分切换",
    });
  }
  if (state.active && cycle.callId) {
    list.push({
      operation: "review",
      label: "继续审阅原计划",
      hint: "仅重新核对原计划，不重发消息或审批",
    });
  }
  return list;
}

function keyOf(provider: string, model: string) {
  return JSON.stringify([provider, model]);
}
const CSS_TEXT = `
.pm-root {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary, #202124);
}
.pm-root, .pm-root *, .pm-root *::before, .pm-root *::after { box-sizing: border-box; }
.pm-split {
  --pm-radius: var(--dsw-radius-sm, 8px);
  display: inline-flex;
  height: 28px;
  border-radius: var(--pm-radius);
  background: var(--dsw-alias-state-business-tertiary, #e8f0fd);
  color: var(--dsw-alias-state-business-primary, #245fc4);
  white-space: nowrap;
  max-width: 100%;
  min-width: 0;
}
/* Keep the two targets legible without outlining a second primary action. */
.pm-split[data-tone="plain"] {
  color: var(--dsw-alias-label-secondary, #42454a);
  background: color-mix(in srgb, currentColor 6%, transparent);
}
.pm-root[data-dark] .pm-split[data-tone="plain"] {
  color: var(--dsw-alias-label-secondary, #d1d3d7);
  background: color-mix(in srgb, currentColor 7%, transparent);
}
.pm-main, .pm-caret {
  appearance: none;
  border: 0;
  margin: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 100%;
}
.pm-main {
  gap: 4px;
  padding: 0 8px;
  font-weight: 400;
  min-width: 34px;
  border-radius: var(--pm-radius) 0 0 var(--pm-radius);
}
.pm-caret {
  flex: 0 0 24px;
  padding: 0;
  border-radius: 0 var(--pm-radius) var(--pm-radius) 0;
}
.pm-sep { flex: 0 0 1px; align-self: center; height: 12px; background: currentColor; opacity: 0.18; }
.pm-root button:focus-visible, .pm-menu button:focus-visible, .pm-menu input:focus-visible, .pm-menu select:focus-visible, .pm-static-btn:focus-visible, .pm-switch:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, #245fc4);
  outline-offset: 2px;
}
.pm-static-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(32, 33, 36, 0.06)); }
.pm-split { --pm-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent)); }
@media (hover: hover) {
  .pm-split button:hover:enabled { background: var(--pm-hover); }
}
.pm-caret[aria-expanded="true"] { background: var(--pm-hover); }
.pm-split button:active:enabled { background: color-mix(in srgb, currentColor 14%, transparent); }
.pm-split button:focus-visible { outline-offset: -2px; }
@media (forced-colors: active) { .pm-split { outline: 1px solid ButtonText; } }
.pm-root button:disabled { opacity: 0.55; cursor: default; }
.pm-split[data-tone="plan"] .pm-main { font-weight: 500; }
.pm-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; display: inline-block; flex: 0 0 auto; }
.pm-split[data-tone="plain"] .pm-chevron { color: var(--dsw-alias-label-caption, #7e828a); }
.pm-caret[aria-expanded="true"] .pm-chevron { transform: rotate(180deg); }
@media (prefers-reduced-motion: no-preference) {
  .pm-chevron { transition: transform 120ms ease; }
  .pm-split button { transition: background-color 120ms ease; }
}
.pm-error { margin: 0; color: var(--dsw-alias-state-error-primary, #b3261e); font-size: 12px; line-height: 18px; min-width: 0; overflow-wrap: anywhere; }
.pm-sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

.pm-menu {
  position: absolute;
  z-index: 1100;
  bottom: calc(100% + 8px);
  right: 0;
  width: min(340px, calc(100vw - 24px));
  max-height: min(72dvh, 560px);
  overflow: auto;
  padding: 6px;
  border: 1px solid var(--dsw-alias-border-l1, #d9dce1);
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-menu-surface-fill, #ffffff));
  color: var(--dsw-alias-label-primary, #202124);
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, 0.18));
  text-align: left;
  font-size: 13px;
  line-height: 20px;
}
.pm-menu[data-placement="below"] { bottom: auto; top: calc(100% + 8px); }
.pm-menu[data-compact="true"] { width: min(300px, calc(100vw - 24px)); }
.pm-menu-title { margin: 4px 8px 6px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #646973); font-weight: 500; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.pm-menu-group { display: flex; flex-direction: column; gap: 1px; margin: 0 0 4px; }
.pm-menu-sep { border: 0; border-top: 1px solid var(--dsw-alias-border-l2, #d9dce1); margin: 4px 6px; }
.pm-row {
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  width: 100%;
  min-height: 34px;
  padding: 5px 8px;
  border-radius: var(--dsw-radius-sm, 8px);
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}
.pm-row:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(32, 33, 36, 0.06)); }
.pm-row[aria-pressed="true"], .pm-row[aria-checked="true"] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #245fc4) 12%, transparent); color: var(--dsw-alias-state-business-primary, #245fc4); }
.pm-row:disabled { opacity: 0.55; cursor: default; }
.pm-row-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-row-hint { flex: 0 0 auto; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #646973); }
.pm-row-check { flex: 0 0 auto; width: 14px; text-align: center; color: currentColor; }
.pm-row[data-danger="true"] { color: var(--dsw-alias-state-error-primary, #b3261e); }

.pm-now { margin: 0 2px 6px; padding: 8px 10px; border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-interactive-bg-hover, #e8f0fd); }
.pm-now-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #646973); margin: 0 0 2px; }
.pm-now-value { margin: 0; font-weight: 500; overflow-wrap: anywhere; }
.pm-now-next { margin: 2px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary, #646973); overflow-wrap: anywhere; }
.pm-note { margin: 2px 8px 6px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #646973); overflow-wrap: anywhere; }
.pm-block { margin: 2px 2px 6px; padding: 8px 10px; border: 1px solid var(--dsw-alias-state-warn-primary, #c98a00); border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-state-warn-tertiary, #fff4d6); color: var(--dsw-alias-state-warn-label, #7a4d00); }
.pm-block strong { display: block; margin: 0 0 2px; font-size: 12px; line-height: 18px; font-weight: 600; }
.pm-block p { margin: 0; font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }

.pm-form { display: flex; flex-direction: column; gap: 8px; padding: 2px 2px 4px; }
.pm-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.pm-field > .pm-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary, #646973); text-align: left; }
.pm-field select, .pm-field input[type="text"] {
  width: 100%;
  min-height: 32px;
  padding: 4px 8px;
  border: 1px solid var(--dsw-alias-border-l2, #d9dce1);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-base, #ffffff);
  color: var(--dsw-alias-label-primary, #202124);
  font: inherit;
  text-align: left;
}
.pm-field select:disabled, .pm-field input:disabled { opacity: 0.55; }
.pm-inline { display: flex; flex-direction: row; align-items: center; gap: 6px; }
.pm-inline > span { flex: 0 0 auto; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary, #646973); }
.pm-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 2px 0 0; }
.pm-static-btn {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l2, #d9dce1);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-base, #ffffff);
  color: var(--dsw-alias-label-primary, #202124);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  min-height: 32px;
  padding: 5px 10px;
  cursor: pointer;
  text-align: left;
}
.pm-static-btn[data-tone="primary"] { background: var(--dsw-alias-state-business-primary, #245fc4); border-color: var(--dsw-alias-state-business-primary, #245fc4); color: var(--dsw-alias-label-primary-foreground, #ffffff); }
.pm-static-btn[data-tone="danger"] { color: var(--dsw-alias-state-error-primary, #b3261e); }
.pm-static-btn:disabled { opacity: 0.55; cursor: default; }
.pm-static-btn.pm-small { min-height: 28px; padding: 3px 8px; font-size: 12px; line-height: 18px; }

.pm-consent { padding: 6px 4px 4px; display: flex; flex-direction: column; gap: 8px; }
.pm-consent p { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary, inherit); overflow-wrap: anywhere; }
.pm-consent strong { font-weight: 600; }

.pm-settings {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  width: 100%;
  max-width: 640px;
  padding: 8px 0;
  font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary, #202124);
  text-align: left;
}
.pm-settings, .pm-settings *, .pm-settings *::before, .pm-settings *::after { box-sizing: border-box; }
.pm-settings h2 { margin: 0; font-size: 18px; line-height: 28px; font-weight: 500; text-align: left; }
.pm-settings h3 { margin: 0; font-size: 13px; line-height: 22px; font-weight: 500; color: var(--dsw-alias-label-primary, #202124); text-align: left; }
.pm-set-group { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.pm-set-card { min-width: 0; padding: 12px 14px; border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2, #d9dce1)); border-radius: var(--dsw-radius-lg, 16px); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #ffffff)); display: flex; flex-direction: column; gap: 12px; }
.pm-set-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-width: 0; flex-wrap: wrap; }
.pm-set-copy { flex: 1 1 180px; min-width: 0; }
.pm-set-copy p { margin: 2px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #646973); overflow-wrap: anywhere; text-align: left; }
.pm-switch { appearance: none; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3, #d9dce1); cursor: pointer; position: relative; }
.pm-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary, #245fc4); }
.pm-switch:disabled { opacity: 0.5; cursor: default; }
.pm-switch > span { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground, #ffffff); transition: transform 120ms ease; }
.pm-switch[aria-checked="true"] > span { transform: translateX(16px); }
.pm-set-fields { display: flex; flex-direction: column; gap: 10px; }
.pm-ok { margin: 0; padding: 6px 10px; border-radius: var(--dsw-radius-sm, 8px); background: var(--dsw-alias-state-business-tertiary, #e8f0fd); color: var(--dsw-alias-label-secondary, #646973); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.pm-set-footer { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.pm-empty { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #646973); overflow-wrap: anywhere; }

@media (prefers-color-scheme: dark) {
  .pm-menu, .pm-settings, .pm-root { color: var(--dsw-alias-label-primary, #f2f3f5); }
  .pm-menu { background: var(--dsw-alias-bg-layer-2, #2b2d32); border-color: var(--dsw-alias-border-l1, #3c3f46); }
  .pm-field > .pm-label, .pm-row-hint, .pm-note, .pm-now-label, .pm-now-next, .pm-menu-title, .pm-set-copy p, .pm-empty { color: var(--dsw-alias-label-tertiary, #a9adb8); }
  .pm-static-btn, .pm-field select, .pm-field input[type="text"] { background: var(--dsw-alias-bg-base, #1c1d20); border-color: var(--dsw-alias-border-l2, #3c3f46); }
}
@media (max-width: 560px) {
  .pm-menu { position: fixed; left: 12px; right: 12px; bottom: max(12px, env(safe-area-inset-bottom)); top: auto; width: auto; max-height: min(78dvh, 560px); }
  .pm-set-card { padding: 10px 12px; }
  .pm-actions .pm-static-btn, .pm-menu .pm-row { min-height: 36px; }
}
@media (prefers-reduced-motion: reduce) { .pm-switch > span { transition: none; } }

.pm-picker { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.pm-picker-row { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.pm-picker[data-disabled="true"] { opacity: 0.8; }
`;

function ErrorLine({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <p className="pm-error" role="alert">
      {message}
    </p>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="pm-field">
      <span className="pm-label">{label}</span>
      {children}
    </label>
  );
}

/** Fix dark-surface contrast tokens once the host variables resolve. */
function useDarkAttr(): boolean {
  const [dark, setDark] = React.useState<boolean>(() => isDark());
  React.useEffect(() => {
    if (typeof document === "undefined") return;
    const body = document.body;
    if (!body) return;
    const read = () => setDark(body.hasAttribute("data-ds-dark-theme") || isDark());
    read();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(read);
    observer.observe(body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

type ChoiceDraft = {
  mode: "follow" | "custom";
  provider: string;
  model: string;
  effort: string;
};

function draftFromChoice(state: View, preset: Choice | undefined): ChoiceDraft {
  if (preset && preset.kind === "custom") {
    if (preset.provider && preset.model) {
      return {
        mode: "custom",
        provider: preset.provider,
        model: preset.model,
        effort: preset.reasoningEffort ?? "",
      };
    }
    return { mode: "follow", provider: "", model: "", effort: preset.reasoningEffort ?? "" };
  }
  return { mode: "follow", provider: "", model: "", effort: "" };
}

function choiceFromDraft(_state: View, draft: ChoiceDraft): Choice {
  if (draft.mode === "follow") {
    return draft.effort ? { kind: "custom", reasoningEffort: draft.effort } : { kind: "current" };
  }
  return {
    kind: "custom",
    provider: draft.provider,
    model: draft.model,
    ...(draft.effort ? { reasoningEffort: draft.effort } : {}),
  };
}

type ChoicePickerProps = {
  state: View;
  busy: boolean;
  draft: ChoiceDraft;
  onChange: (next: ChoiceDraft) => void;
  onCatalog: () => void;
  recovery?: boolean;
};

// The directory is authoritative. Never silently substitute its first model.
function candidates(state: View, draft: ChoiceDraft) {
  const route = draft.mode === "follow" ? state.current : draft;
  const selected = state.models?.find(
    (m) => m.provider === route?.provider && m.model === route.model,
  );
  const efforts = selected?.efforts ?? (draft.mode === "follow" ? uniqueEfforts(state.models) : []);
  const valid =
    (draft.mode === "follow" || !!selected) && (!draft.effort || efforts.includes(draft.effort));
  return { selected, efforts, valid };
}
function ChoicePicker({
  state,
  busy,
  draft,
  onChange,
  onCatalog,
  recovery = false,
}: ChoicePickerProps) {
  const { selected, efforts } = candidates(state, draft);
  const follow = draft.mode === "follow";
  const key = follow ? "follow" : keyOf(draft.provider, draft.model);
  return (
    <div className="pm-picker">
      <Field label={recovery ? "恢复模型" : "规划模型"}>
        <select
          value={key}
          disabled={busy}
          onChange={(event) => {
            const model = state.models?.find(
              (m) => keyOf(m.provider, m.model) === event.target.value,
            );
            if (model)
              onChange({
                mode: "custom",
                provider: model.provider,
                model: model.model,
                effort: "",
              });
            else if (!recovery) onChange({ mode: "follow", provider: "", model: "", effort: "" });
          }}
        >
          {!recovery && <option value="follow">跟随当前模型 · 仅改强度</option>}
          {!follow && !selected && (
            <option disabled value={key}>
              {draft.model ? `${draft.provider}/${draft.model}（不可用）` : "请选择模型"}
            </option>
          )}
          {state.models?.map((m) => (
            <option key={keyOf(m.provider, m.model)} value={keyOf(m.provider, m.model)}>
              {m.label || m.model} · {m.provider}
            </option>
          ))}
        </select>
      </Field>
      {!state.models?.length && (
        <p className="pm-empty">
          {state.models ? "模型目录为空。" : "正在读取目录…"}{" "}
          <button
            type="button"
            className="pm-static-btn pm-small"
            disabled={busy}
            onClick={onCatalog}
          >
            刷新目录
          </button>
        </p>
      )}
      {(efforts.length > 0 || draft.effort || follow) && (
        <Field label="推理强度">
          <select
            value={draft.effort}
            disabled={busy || !efforts.length}
            onChange={(e) => onChange({ ...draft, effort: e.target.value })}
          >
            <option value="">{follow ? "选择要覆盖的强度" : "模型默认"}</option>
            {draft.effort && !efforts.includes(draft.effort) && (
              <option value={draft.effort} disabled>
                {draft.effort}（不可用）
              </option>
            )}
            {efforts.map((id) => (
              <option key={id} value={id}>
                {effortLabel(id)}
              </option>
            ))}
          </select>
        </Field>
      )}
      {follow && (
        <p className="pm-note">只调整推理强度，不切换模型。进入计划时会检查当前模型是否支持。</p>
      )}
    </div>
  );
}
type SheetProps = {
  state: View;
  busy: boolean;
  scope: ScopeChoice | "session-or-temp";
  action: "apply-temp" | "save";
  onClose: () => void;
  onDone: (choice: Choice) => void;
  onAction: (action: Action) => Promise<boolean>;
  onCatalog: () => void;
};

/** 选择/保存一层模型。首次实际覆盖前在本组件内就地告知一次。 */
function ScopeSheet({
  state,
  busy,
  scope,
  action,
  onClose,
  onDone,
  onAction,
  onCatalog,
}: SheetProps) {
  const preset =
    scope === "global"
      ? state.global
      : scope === "temporary"
        ? (state.temporary ?? state.session ?? state.global)
        : (state.session ?? state.global);
  const [draft, setDraft] = React.useState<ChoiceDraft>(() => draftFromChoice(state, preset));
  const [consent, setConsent] = React.useState(false);
  const [localError, setLocalError] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const choice = choiceFromDraft(state, draft);
  const custom = choice.kind === "custom";
  const needsConsent = custom && !state.confirmed;
  const hasIdentity = custom && candidates(state, draft).valid;
  const canSave = !busy && !saving && hasIdentity && (!needsConsent || consent);

  async function save() {
    if (!canSave) return;
    setLocalError("");
    setSaving(true);
    try {
      const scopeOut =
        action === "apply-temp" ? "temporary" : scope === "session-or-temp" ? "session" : scope;
      const ok = await onAction({
        action: "save",
        scope: scopeOut,
        choice,
        ...(custom ? { confirm: true } : {}),
      });
      if (!ok) {
        setLocalError("保存失败，请重试");
        return;
      }
      onDone(choice);
    } catch {
      setLocalError("保存失败，请检查后重试");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="pm-form" role="group" aria-label="选择规划模型">
      <ChoicePicker
        state={state}
        busy={busy || saving}
        draft={draft}
        onChange={setDraft}
        onCatalog={onCatalog}
      />
      {custom && !hasIdentity && <p className="pm-note">请选择目录中可用的模型和推理强度。</p>}
      {needsConsent && (
        <div className="pm-consent" role="group" aria-label="首次使用告知">
          <p>
            <strong>首次使用规划模型</strong>
          </p>
          <p>{CONSENT}</p>
          <label className="pm-inline">
            <input
              type="checkbox"
              checked={consent}
              disabled={busy || saving}
              onChange={(event) => setConsent(event.target.checked)}
            />
            <span>我已了解，继续</span>
          </label>
        </div>
      )}
      {localError && <ErrorLine message={localError} />}
      <div className="pm-actions">
        <button
          type="button"
          className="pm-static-btn"
          data-tone="primary"
          disabled={!canSave}
          onClick={() => void save()}
        >
          {saving ? "保存中…" : action === "apply-temp" ? "保存并使用" : "保存"}
        </button>
        <button type="button" className="pm-static-btn" disabled={saving} onClick={onClose}>
          取消
        </button>
      </div>
    </div>
  );
}
type ChooseRouteProps = {
  state: View;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onChoose: (route: Route) => Promise<boolean>;
  onCatalog: () => void;
};

/** 阻塞后为本次恢复改选执行模型：只填 route，随后由父组件提交 recover(choose, route, cycleId)。 */
function ChooseRoute({ state, busy, error, onCancel, onChoose, onCatalog }: ChooseRouteProps) {
  const base = state.cycle?.base ?? state.current;
  const [draft, setDraft] = React.useState<ChoiceDraft>({
    mode: "custom",
    provider: base?.provider ?? "",
    model: base?.model ?? "",
    effort: base?.reasoningEffort ?? "",
  });
  const [localError, setLocalError] = React.useState("");
  const [working, setWorking] = React.useState(false);
  const [consent, setConsent] = React.useState(false);
  const prepared: Route | undefined =
    (state.confirmed || consent) && candidates(state, draft).valid
      ? {
          provider: draft.provider,
          model: draft.model,
          ...(draft.effort ? { reasoningEffort: draft.effort } : {}),
        }
      : undefined;
  async function submit() {
    if (!prepared || busy || working) return;
    setLocalError("");
    setWorking(true);
    try {
      const ok = await onChoose(prepared);
      if (!ok) setLocalError("改选失败，请重试");
    } finally {
      setWorking(false);
    }
  }
  return (
    <div className="pm-form" role="group" aria-label="改选执行模型">
      <ChoicePicker
        recovery
        state={state}
        busy={busy || working}
        draft={draft}
        onChange={setDraft}
        onCatalog={onCatalog}
      />
      {!state.confirmed && (
        <div className="pm-consent">
          <p>{CONSENT}</p>
          <label className="pm-inline">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            我已了解，继续
          </label>
        </div>
      )}
      {(localError || error) && <ErrorLine message={localError || error} />}
      <div className="pm-actions">
        <button
          type="button"
          className="pm-static-btn pm-small"
          data-tone="primary"
          disabled={!prepared || busy || working}
          onClick={() => void submit()}
        >
          {working ? "处理中…" : "改选并恢复"}
        </button>
        <button
          type="button"
          className="pm-static-btn pm-small"
          disabled={working}
          onClick={onCancel}
        >
          返回
        </button>
      </div>
    </div>
  );
}
type BlockedNoticeProps = {
  state: View;
  busy: boolean;
  error: string;
  onAction: (action: Action) => Promise<boolean>;
  onCatalog: () => void;
};

/** 阻塞周期说明与核对后的处理选项；永远携带 cycleId，不重发消息。 */
function BlockedPanel({ state, busy, error, onAction, onCatalog }: BlockedNoticeProps) {
  const cycle = state.cycle;
  const [working, setWorking] = React.useState<Recovery | "">("");
  const [localError, setLocalError] = React.useState("");
  const [mode, setMode] = React.useState<"list" | "choose" | "review" | "cancel">("list");
  const options = recoveryOptions(state);
  if (!cycle) return null;
  const cycleId = cycle.id;
  async function recover(operation: Recovery, confirm?: boolean, route?: Route) {
    if (working || busy) return;
    setLocalError("");
    setWorking(operation);
    try {
      const action: Action = {
        action: "recover",
        operation,
        cycleId,
        ...(route ? { route } : {}),
        ...(confirm !== undefined ? { confirm } : {}),
      };
      const ok = await onAction(action);
      if (!ok) setLocalError("操作未成功，请重试");
    } catch (err) {
      setLocalError(err instanceof Error && err.message ? err.message : "操作未成功，请重试");
    } finally {
      setWorking("");
    }
  }
  const why = cycle.reason || state.problem || "";
  const heading =
    mode === "choose"
      ? cycle.direction === "enter"
        ? "改选规划模型"
        : "改选执行模型"
      : mode === "review"
        ? "重新核对原计划"
        : mode === "cancel"
          ? "取消进入规划"
          : "规划执行已暂停";
  return (
    <div className="pm-block" role="group" aria-label={heading}>
      <strong>{heading}</strong>
      <p>已暂停自动处理，不会重发消息或重复执行。</p>
      {why && <p className="pm-why">{why}</p>}
      {mode === "list" && (
        <>
          <p className="pm-why">请先核对当前会话的原计划、模型与审批状态，再选择下一步。</p>
          {options.length === 0 && <p>暂无可用的恢复操作，请查看会话状态。</p>}
          <div className="pm-actions">
            {options.map((item) => (
              <button
                key={item.operation}
                type="button"
                className="pm-static-btn pm-small"
                data-tone={item.operation === "cancel" ? "danger" : "default"}
                title={item.hint}
                disabled={busy || working !== ""}
                onClick={() => {
                  if (item.operation === "choose") {
                    setLocalError("");
                    setMode("choose");
                  } else if (item.operation === "review") {
                    setLocalError("");
                    setMode("review");
                  } else if (item.operation === "cancel") {
                    setLocalError("");
                    setMode("cancel");
                  } else {
                    void recover(item.operation);
                  }
                }}
              >
                {working === item.operation ? "处理中…" : item.label}
              </button>
            ))}
          </div>
          {(localError || error) && <ErrorLine message={localError || error} />}
        </>
      )}
      {mode === "choose" && (
        <ChooseRoute
          state={state}
          busy={busy || working !== ""}
          error={localError || error}
          onCancel={() => setMode("list")}
          onCatalog={onCatalog}
          onChoose={async (route) => {
            setLocalError("");
            setWorking("choose");
            try {
              const ok = await onAction({
                action: "recover",
                operation: "choose",
                cycleId,
                route,
                confirm: !state.confirmed,
              });
              if (!ok) setLocalError("改选失败，请重试");
              return ok;
            } catch {
              setLocalError("改选失败，请重试");
              return false;
            } finally {
              setWorking("");
            }
          }}
        />
      )}
      {mode === "review" && (
        <div className="pm-form">
          <p className="pm-note" style={{ margin: 0 }}>
            请核对已提交的计划。继续后会回到规划模式，不会重放审批、消息或工具；需要重新送审时请明确发起。
          </p>
          <div className="pm-actions">
            <button
              type="button"
              className="pm-static-btn pm-small"
              data-tone="primary"
              disabled={busy || working !== ""}
              onClick={() => void recover("review")}
            >
              {working === "review" ? "处理中…" : "继续审阅原计划"}
            </button>
            <button
              type="button"
              className="pm-static-btn pm-small"
              disabled={working !== ""}
              onClick={() => setMode("list")}
            >
              返回
            </button>
          </div>
          {(localError || error) && <ErrorLine message={localError || error} />}
        </div>
      )}
      {mode === "cancel" && (
        <div className="pm-form">
          <p className="pm-note" style={{ margin: 0 }}>
            取消进入规划只撤销本次尚未提交的进入操作，并核对此前的部分切换；不会改动会话中的计划内容。
          </p>
          <div className="pm-actions">
            <button
              type="button"
              className="pm-static-btn pm-small"
              data-tone="danger"
              disabled={busy || working !== ""}
              onClick={() => void recover("cancel")}
            >
              {working === "cancel" ? "处理中…" : "确认取消进入"}
            </button>
            <button
              type="button"
              className="pm-static-btn pm-small"
              disabled={working !== ""}
              onClick={() => setMode("list")}
            >
              保留规划
            </button>
          </div>
          {(localError || error) && <ErrorLine message={localError || error} />}
        </div>
      )}
    </div>
  );
}

function isRestoredIdle(state: View): boolean {
  return state.cycle?.phase === "restoring" && !state.active;
}

function isBlocked(state: View): boolean {
  return state.cycle?.phase === "blocked" && !isRestoredIdle(state);
}

function planStatus(state: View): { label: string; tone: "ok" | "warn" | "default" } {
  const cycle = state.cycle;
  if (isBlocked(state)) return { label: "已暂停", tone: "warn" };
  if (state.active) return { label: "计划中", tone: "ok" };
  if (cycle?.phase === "entering") return { label: "入口切换中", tone: "warn" };
  if (cycle?.phase === "restoring" && isRestoredIdle(state))
    return { label: "已恢复，可再次计划", tone: "default" };
  return { label: "计划模式未开启", tone: "default" };
}

function NowSummary({ state }: { state: View }) {
  const info = effective(state);
  const cycle = state.active ? state.cycle : undefined;
  const base = cycle?.base ?? state.current;
  return (
    <div className="pm-now">
      <p className="pm-now-label">{cycle ? "本轮规划" : "本次目标"}</p>
      <p className="pm-now-value">
        {cycle
          ? routeLabel(cycle.plan)
          : info.choice.kind === "current" && base
            ? routeLabel(base)
            : choiceLabel(info.choice)}
      </p>
      <p className="pm-now-next">
        {cycle ? "进入时配置" : "来源"}：{SCOPE_LABEL[cycle?.source ?? info.source]}
      </p>
      <p className="pm-now-next">退出后恢复：{base ? routeLabel(base) : "进入前的会话模型"}</p>
    </div>
  );
}

const SCOPE_LABEL: Record<Source, string> = {
  temporary: "本次临时",
  session: "会话默认",
  global: "全局默认",
  current: "当前模型",
};
type MenuMode = "menu" | "sheet" | "settings";

type PlanButtonProps = PanelProps;

/** 输入区右侧的紧凑分体入口：主按钮启动计划，下拉为主菜单。 */
export function PlanButton(props: PanelProps) {
  const { state, busy, error, onStart, onAction, onCatalog } = props;
  const [open, setOpen] = React.useState(false);
  const [mode, setMode] = React.useState<MenuMode>("menu");
  const [sheetScope, setSheetScope] = React.useState<ScopeChoice | "session-or-temp">(
    "session-or-temp",
  );
  const [placement, setPlacement] = React.useState<"above" | "below">("above");
  const [localError, setLocalError] = React.useState("");
  const rootRef = React.useRef<HTMLSpanElement>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);
  const caretRef = React.useRef<HTMLButtonElement>(null);
  const dark = useDarkAttr();
  const cycle = state.cycle;
  const blocked = isBlocked(state);
  const running = state.running;
  const restoredIdle = isRestoredIdle(state);
  const active = state.active && !restoredIdle;
  const starting = cycle?.phase === "entering";
  const restoring = cycle?.phase === "restoring" && state.active;
  const temporary = state.temporary;
  const mainLabel = blocked
    ? "需要核对"
    : active
      ? "计划中"
      : running
        ? "运行中"
        : temporary
          ? "计划 · " +
            (temporary.kind === "current" ? "当前" : (temporary.model ?? temporary.reasoningEffort))
          : "计划";
  const mainDisabled = busy || running || blocked || active || starting;
  const mainTitle = blocked
    ? "规划执行已暂停，请打开菜单核对后恢复"
    : active
      ? "计划模式已开启，继续使用原生审批或退出控件"
      : running
        ? "会话正在运行，暂不能进入计划模式"
        : "进入计划模式；有正文或附件时提交一次，空输入只进入";
  const ariaLabel = blocked ? "核实规划执行" : active ? "计划中" : "计划";

  const close = React.useCallback((restoreFocus?: boolean) => {
    setOpen(false);
    setMode("menu");
    setLocalError("");
    if (restoreFocus) {
      const el = caretRef.current;
      if (el && typeof el.focus === "function") el.focus();
    }
  }, []);

  const openMenu = React.useCallback(() => {
    setLocalError("");
    setPlacement("above");
    setMode("menu");
    setOpen(true);
    onCatalog();
  }, [onCatalog]);

  React.useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const onPointer = (event: Event) => {
      const root = rootRef.current;
      const menu = menuRef.current;
      const target = event.target as Node | null;
      if (!target) return;
      if (root?.contains(target) || menu?.contains(target)) return;
      close(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (mode !== "menu") {
        setMode("menu");
        setLocalError("");
      } else {
        close(true);
      }
    };
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, mode, close]);

  React.useLayoutEffect(() => {
    if (!open || mode !== "menu") return;
    const menu = menuRef.current;
    if (!menu) return;
    const viewport = typeof window !== "undefined" ? window.innerHeight : 0;
    if (viewport > 0) {
      const rect = menu.getBoundingClientRect();
      if (rect.top < 8) setPlacement("below");
    }
  }, [open, mode]);

  React.useEffect(() => {
    if (open && mode === "menu") {
      const menu = menuRef.current;
      const first = menu?.querySelector<HTMLElement>('[role="menuitem"], button');
      if (first) first.focus();
    }
  }, [open, mode]);

  async function saveAction(action: Action): Promise<boolean> {
    setLocalError("");
    try {
      const ok = await onAction(action);
      if (!ok) setLocalError("保存失败，请重试");
      return ok;
    } catch {
      setLocalError("保存失败，请重试");
      return false;
    }
  }

  function menuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (mode !== "menu" || event.target instanceof HTMLSelectElement) return;
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    )
      return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [role="menuitem"]:not([aria-disabled="true"])',
      ),
    );
    if (items.length === 0) return;
    event.preventDefault();
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const index = items.indexOf(activeEl as HTMLElement);
    let next = 0;
    if (event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % items.length;
    else if (event.key === "ArrowUp") next = index <= 0 ? items.length - 1 : index - 1;
    else if (event.key === "End") next = items.length - 1;
    items[next]?.focus();
  }

  async function setChoice(
    scope: "global" | "session" | "temporary",
    choice: Choice | null,
    closeAfter: boolean,
    confirm?: boolean,
  ): Promise<boolean> {
    const action: Action = {
      action: "save",
      scope,
      choice,
      ...(confirm ? { confirm: true } : {}),
    };
    const ok = await saveAction(action);
    if (ok && closeAfter) close(true);
    return ok;
  }

  function pickChoice(scope: "global" | "session" | "temporary", choice: Choice) {
    if (choice.kind === "custom" && !state.confirmed) return;
    void setChoice(scope, choice, true);
  }

  function openSheet(scope: ScopeChoice | "session-or-temp") {
    setSheetScope(scope);
    setLocalError("");
    setMode("sheet");
    onCatalog();
  }

  const scopeTemporary = state.temporary;
  const scopeSession = state.session;
  const scopeGlobal = state.global;
  const menuRole = mode === "menu" ? "menu" : "dialog";

  return (
    <span
      ref={rootRef}
      className="pm-root"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        minWidth: 0,
        maxWidth: "100%",
      }}
      data-dark={dark ? "true" : undefined}
    >
      <style>{CSS_TEXT}</style>
      <span
        className="pm-split"
        data-tone={active || blocked ? "plan" : "plain"}
        data-state={active ? "active" : undefined}
      >
        <button
          type="button"
          className="pm-main"
          aria-label={ariaLabel}
          title={mainTitle}
          disabled={mainDisabled}
          onClick={() => {
            if (mainDisabled) return;
            onStart();
          }}
        >
          {active && !blocked && <span className="pm-dot" aria-hidden="true" />}
          <span>{mainLabel}</span>
        </button>
        <span className="pm-sep" aria-hidden="true" />
        <button
          ref={caretRef}
          type="button"
          className="pm-caret"
          aria-label="计划模型与状态菜单"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? "pm-plan-menu" : undefined}
          onClick={() => {
            if (open) close(false);
            else openMenu();
          }}
        >
          <svg
            className="pm-chevron"
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="m2.25 4.25 3.75 3.75 3.75-3.75"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </span>
      {!open && error && (
        <span
          className="pm-error"
          role="status"
          aria-live="polite"
          style={{ maxWidth: 180, whiteSpace: "normal" }}
        >
          {error}
        </span>
      )}
      {!open && !error && active && !blocked && (
        <span role="status" aria-live="polite" className="pm-sr">
          计划中
        </span>
      )}
      {open && (
        <div
          id="pm-plan-menu"
          ref={menuRef}
          className="pm-menu"
          role={menuRole}
          aria-label={mode === "menu" ? "计划模型菜单" : undefined}
          data-placement={placement}
          data-compact={mode === "menu" ? "true" : undefined}
          onKeyDown={menuKeyDown}
        >
          {mode === "menu" && (
            <>
              <div className="pm-menu-title">
                <span>计划模型</span>
                <span aria-hidden="true">{planStatus(state).label}</span>
              </div>
              {blocked && (
                <BlockedPanel
                  state={state}
                  busy={busy}
                  error={error}
                  onAction={onAction}
                  onCatalog={onCatalog}
                />
              )}
              {!blocked && (
                <>
                  <NowSummary state={state} />
                  {cycle &&
                    cycle.phase !== "planning" &&
                    cycle.phase !== "blocked" &&
                    cycle.phase !== "restoring" &&
                    !restoredIdle && <p className="pm-note">正在进入计划模式…</p>}
                  {restoredIdle && (
                    <p className="pm-note">
                      已恢复进入前的模型，无待执行恢复操作；可以直接再次进入计划。
                    </p>
                  )}
                  {cycle?.phase === "planning" && state.active && (
                    <p className="pm-note">
                      计划中 · 原生审批与退出控件继续可用；退出后恢复 {routeLabel(cycle.base)}。
                    </p>
                  )}
                  {starting && <p className="pm-note">正在进入计划模式…</p>}
                  {restoring && (
                    <p className="pm-note">
                      已批准或已退出，正在恢复进入前的模型；核对完成前不会放行执行。
                    </p>
                  )}
                  {state.problem && !blocked && (
                    <p
                      className="pm-block"
                      role="status"
                      style={{ margin: "2px 2px 6px", padding: "6px 8px" }}
                    >
                      {state.problem}
                    </p>
                  )}
                  <div className="pm-menu-group" role="group" aria-label="会话默认">
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={!!scopeSession && scopeSession.kind === "current"}
                      className="pm-row"
                      disabled={busy}
                      onClick={() => pickChoice("session", { kind: "current" })}
                    >
                      <span className="pm-row-check" aria-hidden="true">
                        {scopeSession?.kind === "current" ? "✓" : ""}
                      </span>
                      <span className="pm-row-label">会话默认 · 不切换</span>
                      <span className="pm-row-hint">仅本会话</span>
                    </button>
                    {scopeSession?.kind === "custom" && (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked="true"
                        className="pm-row"
                        disabled={busy}
                        onClick={() => pickChoice("session", scopeSession)}
                      >
                        <span className="pm-row-check" aria-hidden="true">
                          ✓
                        </span>
                        <span className="pm-row-label">会话默认 · {choiceLabel(scopeSession)}</span>
                        <span className="pm-row-hint">调整</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className="pm-row"
                      disabled={busy}
                      onClick={() => openSheet("session")}
                    >
                      <span className="pm-row-check" aria-hidden="true" />
                      <span className="pm-row-label">设为本会话默认…</span>
                      <span className="pm-row-hint">
                        {scopeSession?.kind === "current" ? "继承当前" : "可自定义"}
                      </span>
                    </button>
                  </div>
                  <div className="pm-menu-group" role="group" aria-label="本次临时">
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={!!scopeTemporary && scopeTemporary.kind === "current"}
                      className="pm-row"
                      disabled={busy}
                      onClick={() => pickChoice("temporary", { kind: "current" })}
                    >
                      <span className="pm-row-check" aria-hidden="true">
                        {scopeTemporary?.kind === "current" ? "✓" : ""}
                      </span>
                      <span className="pm-row-label">本次临时 · 使用当前模型</span>
                      <span className="pm-row-hint">下次进入消耗</span>
                    </button>
                    {scopeTemporary?.kind === "custom" && (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked="true"
                        className="pm-row"
                        disabled={busy}
                        onClick={() => pickChoice("temporary", scopeTemporary)}
                      >
                        <span className="pm-row-check" aria-hidden="true">
                          ✓
                        </span>
                        <span className="pm-row-label">
                          本次临时 · {choiceLabel(scopeTemporary)}
                        </span>
                        <span className="pm-row-hint">调整</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className="pm-row"
                      disabled={busy}
                      onClick={() => openSheet("temporary")}
                    >
                      <span className="pm-row-check" aria-hidden="true" />
                      <span className="pm-row-label">本次临时自定义…</span>
                      <span className="pm-row-hint">不持久化</span>
                    </button>
                  </div>
                  <hr className="pm-menu-sep" />
                  <div className="pm-menu-group" role="group" aria-label="恢复与全局设置">
                    <button
                      type="button"
                      role="menuitem"
                      className="pm-row"
                      disabled={busy || (!scopeTemporary && !scopeSession)}
                      onClick={() => {
                        const run = async () => {
                          if (scopeTemporary) {
                            const ok = await saveAction({
                              action: "save",
                              scope: "temporary",
                              choice: null,
                            });
                            if (!ok) return;
                          }
                          if (scopeSession) {
                            const ok = await saveAction({
                              action: "save",
                              scope: "session",
                              choice: null,
                            });
                            if (!ok) return;
                          }
                          close(true);
                        };
                        void run();
                      }}
                    >
                      <span className="pm-row-check" aria-hidden="true" />
                      <span className="pm-row-label">恢复默认</span>
                      <span className="pm-row-hint">
                        {scopeGlobal ? "全局 " + choiceLabel(scopeGlobal) : ""}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="pm-row"
                      disabled={busy}
                      onClick={() => {
                        setLocalError("");
                        setMode("settings");
                        onCatalog();
                      }}
                    >
                      <span className="pm-row-check" aria-hidden="true" />
                      <span className="pm-row-label">全局设置…</span>
                      <span className="pm-row-hint">自动切换与默认</span>
                    </button>
                    {busy && <p className="pm-note">正在处理，请稍候…</p>}
                  </div>
                </>
              )}
              {(localError || (error && !blocked)) && <ErrorLine message={localError || error} />}
            </>
          )}
          {mode === "sheet" && (
            <>
              <div className="pm-menu-title">
                <span>
                  {sheetScope === "global"
                    ? "全局默认"
                    : sheetScope === "session" || sheetScope === "session-or-temp"
                      ? "设为会话默认"
                      : "本次临时选择"}
                </span>
                <span aria-hidden="true">{state.models === undefined ? "目录加载中" : ""}</span>
              </div>
              <ScopeSheet
                state={state}
                busy={busy}
                scope={sheetScope}
                action={sheetScope === "temporary" ? "apply-temp" : "save"}
                onClose={() => setMode("menu")}
                onDone={() => close(true)}
                onAction={onAction}
                onCatalog={onCatalog}
              />
              {error && <ErrorLine message={error} />}
            </>
          )}
          {mode === "settings" && (
            <>
              <div className="pm-actions" style={{ marginBottom: 6 }}>
                <button
                  type="button"
                  className="pm-static-btn pm-small"
                  onClick={() => setMode("menu")}
                >
                  返回菜单
                </button>
              </div>
              <Settings
                state={state}
                busy={busy}
                error={localError || error}
                onStart={onStart}
                onAction={onAction}
                onCatalog={onCatalog}
              />
            </>
          )}
        </div>
      )}
    </span>
  );
}
/** 全局设置页：仅全局自动切换开关、模型与强度选择；复用目录，不另收凭证。 */
export function Settings(props: PanelProps) {
  const { state, busy, error, onAction, onCatalog } = props;
  const globalChoice = state.global;
  const [draft, setDraft] = React.useState<ChoiceDraft>(() => draftFromChoice(state, globalChoice));
  const [consent, setConsent] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [localError, setLocalError] = React.useState("");
  const [savedNote, setSavedNote] = React.useState("");
  const dark = useDarkAttr();
  const choice = choiceFromDraft(state, draft);
  const custom = choice.kind === "custom";
  const [enabled, setEnabled] = React.useState(globalChoice.kind === "custom");
  const needsConsent = custom && !state.confirmed;
  const canSave =
    !busy && !saving && custom && candidates(state, draft).valid && (!needsConsent || consent);
  const canToggle = !busy && !saving;

  async function save(next: Choice) {
    setSaving(true);
    setLocalError("");
    setSavedNote("");
    try {
      const ok = await onAction({
        action: "save",
        scope: "global",
        choice: next,
        ...(next.kind === "custom" ? { confirm: true } : {}),
      });
      if (!ok) {
        setLocalError("保存失败，请重试");
        return;
      }
      setEnabled(next.kind === "custom");
      setSavedNote("已保存全局设置，将在下次进入计划时生效。");
    } catch {
      setLocalError("保存失败，请检查后重试");
    } finally {
      setSaving(false);
    }
  }

  function toggle(next: boolean) {
    setSavedNote("");
    if (!next && globalChoice.kind === "custom") void save({ kind: "current" });
    else setEnabled(next);
  }

  return (
    <div
      className={dark ? "pm-settings" : "pm-settings"}
      data-dark={dark ? "true" : undefined}
      style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0, width: "100%" }}
    >
      <style>{CSS_TEXT}</style>
      <h2>规划模型</h2>
      <section className="pm-set-group" aria-label="自动切换">
        <h3>全局默认</h3>
        <div className="pm-set-card">
          <div className="pm-set-row">
            <div className="pm-set-copy">
              <strong>自动切换规划模型</strong>
              <p>
                开启后，进入计划模式将切换到目录中选择的模型，或仅覆盖推理强度；关闭时默认沿用当前模型。会话临时覆盖仍可在计划菜单中设置。
              </p>
            </div>
            <button
              type="button"
              role="switch"
              className="pm-switch"
              aria-checked={enabled}
              aria-label="自动切换规划模型"
              disabled={!canToggle}
              onClick={() => toggle(!enabled)}
            >
              <span aria-hidden="true" />
            </button>
          </div>
          {enabled ? (
            <>
              <ChoicePicker
                state={state}
                busy={busy || saving}
                draft={draft}
                onChange={(next) => {
                  setSavedNote("");
                  setDraft(next);
                }}
                onCatalog={onCatalog}
              />
              {needsConsent && (
                <div className="pm-consent" role="group" aria-label="首次使用告知">
                  <p>
                    <strong>首次使用规划模型</strong>
                  </p>
                  <p>{CONSENT}</p>
                  <label className="pm-inline">
                    <input
                      type="checkbox"
                      checked={consent}
                      disabled={busy || saving}
                      onChange={(event) => setConsent(event.target.checked)}
                    />
                    <span>我已了解，继续</span>
                  </label>
                </div>
              )}
              <div className="pm-set-footer">
                <button
                  type="button"
                  className="pm-static-btn"
                  data-tone="primary"
                  disabled={!canSave}
                  onClick={() => void save(choice)}
                >
                  {saving ? "保存中…" : "保存"}
                </button>
                {savedNote && (
                  <span className="pm-ok" role="status">
                    {savedNote}
                  </span>
                )}
              </div>
            </>
          ) : (
            <>
              <p className="pm-empty">
                当前自动切换已关闭，进入计划时沿用当前模型；下拉菜单仍可选择临时或会话覆盖。
              </p>
              {savedNote && (
                <span className="pm-ok" role="status">
                  {savedNote}
                </span>
              )}
            </>
          )}
          {error && <ErrorLine message={error} />}
          {localError && <ErrorLine message={localError} />}
        </div>
      </section>
    </div>
  );
}
