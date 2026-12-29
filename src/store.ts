import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Choice, Cycle, Phase, Preferences, Route, Source } from "./contract.ts";

export type { Choice, Cycle, Phase, Preferences, Route, Source } from "./contract.ts";
export type Scope = "global" | "session" | "temporary";

type StoredPreferences = { version: 1; confirmed: boolean; global: Choice };
type StoredSession = { version: 1; sessionId: string; choice: Choice | null };

const SCOPES = new Set<Scope>(["global", "session", "temporary"]);
const CHOICE_KINDS = new Set<string>(["current", "custom"]);
const PHASES = new Set<Phase>(["entering", "planning", "restoring", "blocked"]);
const SOURCES = new Set<Source>(["temporary", "session", "global", "current"]);
const DIRECTIONS = new Set<string>(["enter", "exit"]);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_ID_LENGTH = 128;
const MAX_FIELD_LENGTH = 256;
const MAX_CALL_ID_LENGTH = 512;
const MAX_REASON_LENGTH = 2000;
const MAX_FILE_BYTES = 16 * 1024;
const SESSION_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/;
const CYCLE_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.cycle\.json$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): boolean {
  const keys = Reflect.ownKeys(record);
  for (const key of keys) {
    if (typeof key !== "string" || RESERVED_KEYS.has(key)) return false;
    if (!required.includes(key) && !optional.includes(key)) return false;
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) return false;
  }
  return true;
}

function isSafeText(value: unknown, maxLength: number, required: boolean): value is string {
  if (value === undefined) return !required;
  if (typeof value !== "string") return false;
  if (value.length > maxLength) return false;
  if (required && value.length === 0) return false;
  if (value.trim().length === 0) return false;
  return !/[\u0000-\u001f\u007f]/.test(value);
}

function requireSafeText(
  value: unknown,
  label: string,
  maxLength: number,
): asserts value is string {
  if (!isSafeText(value, maxLength, true)) throw new Error(`invalid ${label}`);
}

function validateRoute(value: unknown, label: string): asserts value is Route {
  if (!isRecord(value)) throw new Error(`invalid ${label} route`);
  if (!hasExactKeys(value, ["provider", "model"], ["reasoningEffort"])) {
    throw new Error(`invalid ${label} route fields`);
  }
  requireSafeText(value.provider, `${label} provider`, MAX_FIELD_LENGTH);
  requireSafeText(value.model, `${label} model`, MAX_FIELD_LENGTH);
  if (value.reasoningEffort !== undefined) {
    requireSafeText(value.reasoningEffort, `${label} reasoningEffort`, MAX_FIELD_LENGTH);
  }
}

function validateChoice(value: unknown): asserts value is Choice {
  if (!isRecord(value)) throw new Error("invalid choice");
  if (typeof value.kind !== "string" || !CHOICE_KINDS.has(value.kind)) {
    throw new Error("invalid choice kind");
  }
  if (value.kind === "current") {
    if (!hasExactKeys(value, ["kind"], [])) throw new Error("invalid choice fields");
    return;
  }
  if (!hasExactKeys(value, ["kind"], ["provider", "model", "reasoningEffort"])) {
    throw new Error("invalid custom choice fields");
  }
  if (value.provider !== undefined) {
    requireSafeText(value.provider, "choice provider", MAX_FIELD_LENGTH);
  }
  if (value.model !== undefined) {
    requireSafeText(value.model, "choice model", MAX_FIELD_LENGTH);
  }
  if (value.reasoningEffort !== undefined) {
    requireSafeText(value.reasoningEffort, "choice reasoningEffort", MAX_FIELD_LENGTH);
  }
}

function copyRoute(route: Route): Route {
  const copy: Route = { provider: route.provider, model: route.model };
  if (route.reasoningEffort !== undefined) copy.reasoningEffort = route.reasoningEffort;
  return copy;
}

function copyChoice(choice: Choice): Choice {
  if (choice.kind === "current") return { kind: "current" };
  const copy: Choice = { kind: "custom" };
  if (choice.provider !== undefined) copy.provider = choice.provider;
  if (choice.model !== undefined) copy.model = choice.model;
  if (choice.reasoningEffort !== undefined) copy.reasoningEffort = choice.reasoningEffort;
  return copy;
}

function validateChoiceId(id: unknown, allowEmpty: boolean): asserts id is string {
  if (typeof id !== "string") throw new Error("invalid session id");
  if (id.length === 0) {
    if (allowEmpty) return;
    throw new Error("invalid session id");
  }
  if (id.length > MAX_ID_LENGTH || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new Error("invalid session id");
  }
}

function validateSessionId(id: unknown): asserts id is string {
  validateChoiceId(id, false);
}

function validateCycleId(id: unknown): asserts id is string {
  requireSafeText(id, "cycle id", MAX_CALL_ID_LENGTH);
}

function validateScope(scope: unknown): asserts scope is Scope {
  if (typeof scope !== "string" || !SCOPES.has(scope as Scope)) {
    throw new Error("invalid scope");
  }
}

function validateStoredPreferences(value: unknown): asserts value is StoredPreferences {
  if (!isRecord(value)) throw new Error("corrupt preferences");
  if (!hasExactKeys(value, ["version", "confirmed", "global"], [])) {
    throw new Error("corrupt preferences");
  }
  if (value.version !== 1) throw new Error("unsupported preferences version");
  if (typeof value.confirmed !== "boolean") throw new Error("corrupt preferences confirmed");
  validateChoice(value.global);
}

function validateStoredSession(value: unknown, id: string): asserts value is StoredSession {
  if (!isRecord(value)) throw new Error("corrupt session preferences");
  if (!hasExactKeys(value, ["version", "sessionId", "choice"], [])) {
    throw new Error("corrupt session preferences");
  }
  if (value.version !== 1) throw new Error("unsupported session preferences version");
  if (value.sessionId !== id) throw new Error("session preferences mismatch");
  if (value.choice !== null) validateChoice(value.choice);
}

function validateCycle(value: unknown): asserts value is Cycle {
  if (!isRecord(value)) throw new Error("invalid cycle");
  if (
    !hasExactKeys(
      value,
      ["id", "phase", "base", "plan", "source"],
      ["callId", "reason", "direction"],
    )
  ) {
    throw new Error("invalid cycle fields");
  }
  validateCycleId(value.id);
  if (typeof value.phase !== "string" || !PHASES.has(value.phase as Phase)) {
    throw new Error("invalid cycle phase");
  }
  validateRoute(value.base, "base");
  validateRoute(value.plan, "plan");
  if (typeof value.source !== "string" || !SOURCES.has(value.source as Source)) {
    throw new Error("invalid cycle source");
  }
  if (value.callId !== undefined) requireSafeText(value.callId, "cycle callId", MAX_CALL_ID_LENGTH);
  if (value.reason !== undefined) requireSafeText(value.reason, "cycle reason", MAX_REASON_LENGTH);
  if (
    value.direction !== undefined &&
    (typeof value.direction !== "string" || !DIRECTIONS.has(value.direction))
  ) {
    throw new Error("invalid cycle direction");
  }
}

function copyCycle(cycle: Cycle): Cycle {
  const copy: Cycle = {
    id: cycle.id,
    phase: cycle.phase,
    base: copyRoute(cycle.base),
    plan: copyRoute(cycle.plan),
    source: cycle.source,
  };
  if (cycle.callId !== undefined) copy.callId = cycle.callId;
  if (cycle.reason !== undefined) copy.reason = cycle.reason;
  if (cycle.direction !== undefined) copy.direction = cycle.direction;
  return copy;
}

function copyStoredPreferences(value: StoredPreferences): StoredPreferences {
  return { version: 1, confirmed: value.confirmed, global: copyChoice(value.global) };
}

export function parseChoice(value: unknown): Choice {
  validateChoice(value);
  return copyChoice(value);
}

export function parseRoute(value: unknown): Route {
  validateRoute(value, "route");
  return copyRoute(value);
}

export class Store {
  private readonly directory: string;
  private readonly root: string;
  private readonly preferences: string;
  private readonly preferencesBase: StoredPreferences;
  private temporary = new Map<string, Choice>();

  constructor(directory: string) {
    if (typeof directory !== "string" || directory.length === 0) {
      throw new Error("directory is required");
    }
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true });
    this.root = resolve(this.directory);
    this.preferences = join(this.root, "preferences.json");
    // Do not disable the guard at boot on a damaged settings file. Read it
    // inside each guarded operation instead, never fall back to a stale choice.
    this.preferencesBase = { version: 1, confirmed: false, global: { kind: "current" } };
  }

  prefs(id: string): Preferences {
    validateChoiceId(id, true);
    const stored = this.readPreferences();
    const global = stored ? stored.global : this.preferencesBase.global;
    const confirmed = stored ? stored.confirmed : this.preferencesBase.confirmed;
    const session = id.length === 0 ? undefined : this.readSessionChoice(id);
    const temporary = this.temporary.get(id);
    const result: Preferences = {
      confirmed,
      global: copyChoice(global),
    };
    if (session) result.session = copyChoice(session);
    if (temporary) result.temporary = copyChoice(temporary);
    return result;
  }

  confirmNotice(): void {
    const preferences = this.readPreferences() ?? this.preferencesBase;
    if (!preferences.confirmed)
      this.writeAtomic(this.preferences, JSON.stringify({ ...preferences, confirmed: true }));
  }

  save(
    id: string,
    scope: "global" | "session" | "temporary",
    choice: Choice | null,
    confirm?: boolean,
  ): void {
    validateScope(scope);
    validateChoiceId(id, scope === "global");
    if (choice !== null) validateChoice(choice);
    if (confirm !== undefined && typeof confirm !== "boolean") {
      throw new Error("invalid confirm");
    }
    const stored = this.readPreferences();
    const current = stored ?? this.preferencesBase;
    const isCustom = choice !== null && choice.kind === "custom";
    const confirmed = current.confirmed || (isCustom && confirm === true);
    if (scope === "global") {
      if (isCustom && !confirmed) throw new Error("confirmation required");
      const next: StoredPreferences = {
        version: 1,
        confirmed,
        global: choice === null ? { kind: "current" } : copyChoice(choice),
      };
      this.writeAtomic(this.preferences, JSON.stringify(next));
      return;
    }
    if (isCustom && !confirmed) throw new Error("confirmation required");
    if (choice !== null && confirm === true && !current.confirmed) {
      const next: StoredPreferences = {
        version: 1,
        confirmed: true,
        global: copyChoice(current.global),
      };
      this.writeAtomic(this.preferences, JSON.stringify(next));
    }
    if (scope === "session") {
      if (choice === null) this.removeSessionChoice(id);
      else {
        const record: StoredSession = { version: 1, sessionId: id, choice: copyChoice(choice) };
        this.writeAtomic(this.sessionFile(id), JSON.stringify(record));
      }
      return;
    }
    if (choice === null) this.temporary.delete(id);
    else this.temporary.set(id, copyChoice(choice));
  }

  consume(id: string): void {
    validateChoiceId(id, true);
    this.temporary.delete(id);
  }

  read(id: string): Cycle | undefined {
    validateSessionId(id);
    const file = this.cycleFile(id);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return this.parseCycleFile(text, id);
  }

  write(id: string, cycle: Cycle): void {
    validateSessionId(id);
    validateCycle(cycle);
    const stored = { version: 1, sessionId: id, cycle: copyCycle(cycle) };
    const data = JSON.stringify(stored);
    if (Buffer.byteLength(data, "utf8") > MAX_FILE_BYTES) {
      throw new Error("cycle entry too large");
    }
    this.writeAtomic(this.cycleFile(id), data);
  }

  remove(id: string): void {
    validateSessionId(id);
    const file = this.cycleFile(id);
    try {
      unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  private readPreferences(): StoredPreferences | undefined {
    let text: string;
    try {
      text = readFileSync(this.preferences, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return this.parsePreferencesText(text);
  }

  private parsePreferencesText(text: string): StoredPreferences {
    if (text.length > MAX_FILE_BYTES) throw new Error("preferences entry too large");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("corrupt preferences");
    }
    validateStoredPreferences(parsed);
    return copyStoredPreferences(parsed);
  }

  private parseCycleFile(text: string, id: string): Cycle {
    if (text.length > MAX_FILE_BYTES) throw new Error("cycle entry too large");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("corrupt cycle entry");
    }
    if (!isRecord(parsed)) throw new Error("corrupt cycle entry");
    if (!hasExactKeys(parsed, ["version", "sessionId", "cycle"], [])) {
      throw new Error("corrupt cycle entry");
    }
    if (parsed.version !== 1) throw new Error("unsupported cycle version");
    if (parsed.sessionId !== id) throw new Error("cycle session mismatch");
    validateCycle(parsed.cycle);
    return copyCycle(parsed.cycle);
  }

  private readSessionChoice(id: string): Choice | undefined {
    const file = this.sessionFile(id);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (text.length > MAX_FILE_BYTES) throw new Error("session preferences entry too large");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("corrupt session preferences");
    }
    validateStoredSession(parsed, id);
    return parsed.choice === null ? undefined : copyChoice(parsed.choice);
  }

  private removeSessionChoice(id: string): void {
    const file = this.sessionFile(id);
    try {
      unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  private sessionFile(id: string): string {
    validateChoiceId(id, false);
    const file = resolve(this.root, `session-${id}.json`);
    if (!file.startsWith(this.root + sep)) throw new Error("session path escapes store directory");
    if (!SESSION_FILE_PATTERN.test(file.slice(this.root.length + 1))) {
      throw new Error("invalid session file");
    }
    return file;
  }

  private cycleFile(id: string): string {
    validateSessionId(id);
    const name = `${id}.cycle.json`;
    const file = resolve(this.root, name);
    if (!file.startsWith(this.root + sep)) throw new Error("cycle path escapes store directory");
    if (!CYCLE_FILE_PATTERN.test(file.slice(this.root.length + 1))) {
      throw new Error("invalid cycle file");
    }
    return file;
  }

  private writeAtomic(file: string, data: string): void {
    mkdirSync(this.root, { recursive: true });
    const temp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      writeFileSync(temp, data, { encoding: "utf8", flag: "wx", mode: 0o600 });
      renameSync(temp, file);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // temp may already be renamed or absent
      }
      throw error;
    }
  }
}
