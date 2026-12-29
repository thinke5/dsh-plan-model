import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store, parseChoice, parseRoute } from "../src/store.ts";
import type { Choice, Cycle } from "../src/contract.ts";

function makeTemp(): string {
  return mkdtempSync(join(tmpdir(), "store-test-"));
}

const custom: Choice = {
  kind: "custom",
  provider: "anthropic",
  model: "claude",
  reasoningEffort: "high",
};
const invalidModelChoice: Choice = { kind: "custom", provider: "p\n" };
const sessionChoice: Choice = { kind: "custom", model: "gpt-5", reasoningEffort: "low" };
const current: Choice = { kind: "current" };

const cycle: Cycle = {
  id: "cycle-uuid-1",
  phase: "planning",
  base: { provider: "openai", model: "gpt-5" },
  plan: { provider: "anthropic", model: "claude", reasoningEffort: "high" },
  source: "session",
  callId: "call-1",
  reason: "manual",
  direction: "enter",
};

test("空配置默认 global=current 且未确认", () => {
  const dir = makeTemp();
  try {
    const store = new Store(dir);
    assert.deepEqual(store.prefs("s1"), { confirmed: false, global: { kind: "current" } });
    assert.deepEqual(store.prefs(""), { confirmed: false, global: { kind: "current" } });
    store.save("", "global", custom, true);
    const global = store.prefs("");
    assert.equal(global.confirmed, true);
    assert.deepEqual(global.global, custom);
    const session = store.prefs("s1");
    assert.equal(session.confirmed, true);
    assert.deepEqual(session.global, custom);
    assert.equal(session.session, undefined);
    assert.equal(session.temporary, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("已确认前保存 global/session/temporary custom 必须显式确认，确认后可幂等重复 true 且能写回 current", () => {
  const dir = makeTemp();
  try {
    const store = new Store(dir);
    assert.throws(() => store.save("", "global", custom, false), /confirmation required/);
    assert.equal(existsSync(join(dir, "preferences.json")), false);
    assert.throws(() => store.save("s1", "temporary", custom, false), /confirmation required/);
    store.save("s1", "temporary", custom, true);
    let prefs = store.prefs("s1");
    assert.equal(prefs.confirmed, true);
    assert.deepEqual(prefs.global, current);
    assert.equal(prefs.session, undefined);
    assert.deepEqual(prefs.temporary, custom);
    const persisted = new Store(dir).prefs("s2");
    assert.equal(persisted.confirmed, true);
    assert.deepEqual(persisted.global, current);
    assert.equal(persisted.temporary, undefined);
    store.save("", "global", custom, true);
    store.save("s1", "temporary", custom);
    prefs = store.prefs("s1");
    assert.equal(prefs.confirmed, true);
    assert.deepEqual(prefs.global, custom);
    assert.deepEqual(prefs.temporary, custom);
    store.save("s1", "session", custom);
    store.save("", "global", current);
    const after = store.prefs("");
    assert.equal(after.confirmed, true);
    assert.deepEqual(after.global, current);

    const unconfirmedDir = makeTemp();
    try {
      const unconfirmed = new Store(unconfirmedDir);
      unconfirmed.save("", "global", current);
      assert.equal(unconfirmed.prefs("").confirmed, false);
      assert.throws(() => unconfirmed.save("s1", "session", custom), /confirmation required/);
      assert.throws(() => unconfirmed.save("s1", "temporary", custom), /confirmation required/);
      store.save("", "global", custom, true);
      store.save("s1", "temporary", custom, true);
    } finally {
      rmSync(unconfirmedDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("首次 session 确认会持久化全局 confirmed 且不改变全局 choice", () => {
  const dir = makeTemp();
  try {
    const store = new Store(dir);
    store.save("s1", "session", custom, true);
    assert.equal(store.prefs("s1").confirmed, true);
    assert.deepEqual(store.prefs("s1").global, current);
    assert.deepEqual(store.prefs("s1").session, custom);
    assert.equal(new Store(dir).prefs("s2").confirmed, true);
    assert.deepEqual(new Store(dir).prefs("s2").global, current);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session 与 temporary 分层、清除与一次性 consume 语义", () => {
  const dir = makeTemp();
  try {
    const store = new Store(dir);
    store.save("", "global", custom, true);
    store.save("s1", "session", sessionChoice);
    store.save("s1", "temporary", { kind: "custom", reasoningEffort: "medium" }, true);
    store.save("s2", "temporary", { kind: "custom", model: "other" }, true);

    const p1 = store.prefs("s1");
    assert.deepEqual(p1.session, sessionChoice);
    assert.deepEqual(p1.temporary, { kind: "custom", reasoningEffort: "medium" });
    assert.deepEqual(p1.global, custom);
    const p2 = store.prefs("s2");
    assert.equal(p2.session, undefined);
    assert.deepEqual(p2.temporary, { kind: "custom", model: "other" });

    store.consume("s1");
    const consumed = store.prefs("s1");
    assert.equal(consumed.temporary, undefined);
    assert.deepEqual(consumed.session, sessionChoice);
    assert.deepEqual(store.prefs("s2").temporary, { kind: "custom", model: "other" });

    store.save("s1", "session", null);
    const cleared = store.prefs("s1");
    assert.equal(cleared.session, undefined);
    assert.deepEqual(cleared.global, custom);
    store.save("s1", "temporary", null, false);
    store.consume("");
    assert.ok(existsSync(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("持久状态在新 Store 实例中恢复，temporary 仅内存", () => {
  const dir = makeTemp();
  try {
    const first = new Store(dir);
    first.save("", "global", custom, true);
    first.save("s1", "session", sessionChoice);
    first.save("s1", "temporary", current, true);
    const second = new Store(dir);
    const p = second.prefs("s1");
    assert.equal(p.confirmed, true);
    assert.deepEqual(p.global, custom);
    assert.deepEqual(p.session, sessionChoice);
    assert.equal(p.temporary, undefined);
    assert.equal(second.prefs("s2").session, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cycle 缺失、读写往返、深拷贝和移除", () => {
  const dir = makeTemp();
  try {
    const store = new Store(dir);
    assert.equal(store.read("s1"), undefined);
    store.write("s1", cycle);
    const loaded = store.read("s1");
    assert.deepEqual(loaded, cycle);
    assert.notEqual(loaded?.id, "s1");
    assert.notEqual(loaded, cycle);
    assert.notEqual(loaded?.base, cycle.base);
    assert.notEqual(loaded?.plan, cycle.plan);
    store.remove("s1");
    assert.equal(store.read("s1"), undefined);
    store.remove("s1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cycle 与 session 写入原子且不留 tmp 文件", () => {
  const dir = makeTemp();
  try {
    const store = new Store(dir);
    store.write("s1", cycle);
    store.save("", "global", custom, true);
    store.save("s1", "session", sessionChoice);
    const files = readdirSync(dir);
    assert.ok(files.length >= 3);
    assert.equal(
      files.some((f) => f.endsWith(".tmp")),
      false,
    );
    store.write("s1", { ...cycle, phase: "restoring" });
    assert.equal(store.read("s1")?.phase, "restoring");
    assert.equal(readFileSync(join(dir, "s1.cycle.json"), "utf8").includes("tmp"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cycle 文件由 sessionId 绑定，跨会话拷贝拒绝且周期 id 不等于会话键", () => {
  const dir = makeTemp();
  try {
    const store = new Store(dir);
    store.write("session-a", cycle);
    const raw = readFileSync(join(dir, "session-a.cycle.json"), "utf8");
    writeFileSync(join(dir, "session-b.cycle.json"), raw);
    assert.throws(() => store.read("session-b"), /cycle session mismatch/);
    assert.equal(store.read("session-a")?.id, "cycle-uuid-1");
    assert.notEqual(store.read("session-a")?.id, "session-a");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseChoice 与 parseRoute 返回独立副本", () => {
  const parsed = parseChoice({
    kind: "custom",
    provider: "p",
    model: "m",
    reasoningEffort: "high",
  });
  assert.deepEqual(parsed, { kind: "custom", provider: "p", model: "m", reasoningEffort: "high" });
  parsed.kind = "current";
  assert.equal(parsed.kind, "current");
  assert.deepEqual(parseChoice({ kind: "current" }), { kind: "current" });
  const route = parseRoute({ provider: "p", model: "m", reasoningEffort: "high" });
  assert.deepEqual(route, { provider: "p", model: "m", reasoningEffort: "high" });
  route.model = "changed";
  assert.equal(route.model, "changed");
});

test("非法 choice、route、scope、confirm 均拒绝且不产生副作用", () => {
  const dir = makeTemp();
  try {
    const store = new Store(dir);
    const badChoices: unknown[] = [
      null,
      undefined,
      1,
      [],
      {},
      { kind: "other" },
      { kind: "current", model: "x" },
      { kind: "custom", extra: 1 },
      { kind: "custom", provider: "" },
      invalidModelChoice,
      { kind: "custom", reasoningEffort: "a\u0000b" },
      JSON.parse('{"kind":"current","__proto__":{"x":1}}'),
    ];
    const { kind: _ignored, ...invalidShape } = { kind: "custom", extra: 1 };
    const invalidChoices: unknown[] = badChoices.map((bad) =>
      bad && typeof bad === "object" && "kind" in bad && bad.kind === "custom" && "extra" in bad
        ? invalidShape
        : bad,
    );
    invalidChoices.push(invalidShape);
    for (const bad of invalidChoices) {
      assert.throws(() => parseChoice(bad));
    }
    for (const bad of invalidChoices) {
      if (bad === null) {
        assert.doesNotThrow(() => store.save("", "global", null, true));
        assert.doesNotThrow(() => store.save("s1", "session", null, true));
        assert.doesNotThrow(() => store.save("s1", "temporary", null, true));
        continue;
      }
      assert.throws(() => store.save("", "global", bad as Choice, true));
      assert.throws(() => store.save("s1", "session", bad as Choice, true));
      assert.throws(() => store.save("s1", "temporary", bad as Choice, true));
    }
    assert.throws(
      () => store.save("", "global", custom, "yes" as unknown as boolean),
      /invalid confirm/,
    );
    assert.throws(() => store.save("", "other" as "global", current));
    assert.deepEqual(store.prefs("s1"), { confirmed: false, global: { kind: "current" } });
    assert.deepEqual(readdirSync(dir), ["preferences.json"]);

    const unconfirmedDir = makeTemp();
    try {
      const unconfirmed = new Store(unconfirmedDir);
      assert.throws(() => unconfirmed.save("s1", "session", custom), /confirmation required/);
      assert.throws(() => unconfirmed.save("s1", "temporary", custom), /confirmation required/);
    } finally {
      rmSync(unconfirmedDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("越界 session id 与路径穿越被拒绝", () => {
  const dir = makeTemp();
  try {
    const store = new Store(dir);
    for (const id of [".", "..", "../escape", "a/b", "a\\b", "/abs", "x%2f", "nil\u0000"]) {
      assert.throws(() => store.read(id));
      assert.throws(() => store.write(id, cycle));
      assert.throws(() => store.remove(id));
      assert.throws(() => store.prefs(id));
      assert.throws(() => store.save(id, "session", current));
      assert.throws(() => store.save(id, "temporary", current));
      assert.throws(() => store.consume(id));
    }
    assert.throws(() => store.read(""));
    assert.throws(() => store.write("", cycle));
    assert.throws(() => store.remove(""));
    assert.doesNotThrow(() => store.prefs(""));
    assert.throws(() => store.save("", "session", current));
    assert.throws(() => store.save("", "temporary", current));
    assert.doesNotThrow(() => store.consume(""));
    assert.equal(store.read("s1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("坏文件、结构字段错误与字段污染均抛错", () => {
  const dir = makeTemp();
  try {
    const store = new Store(dir);
    writeFileSync(join(dir, "bad.cycle.json"), "{not json");
    assert.throws(() => store.read("bad"), /corrupt cycle entry/);
    writeFileSync(
      join(dir, "other.cycle.json"),
      JSON.stringify({ version: 1, sessionId: "wrong", cycle }),
    );
    assert.throws(() => store.read("other"), /mismatch/);
    writeFileSync(
      join(dir, "shape.cycle.json"),
      JSON.stringify({
        version: 1,
        sessionId: "shape",
        cycle: { ...cycle, id: "shape", phase: "unknown" },
      }),
    );
    assert.throws(() => store.read("shape"), /phase/);
    const polluted = { ...cycle, id: "polluted", ["__proto__"]: { polluted: true } };
    writeFileSync(
      join(dir, "polluted.cycle.json"),
      JSON.stringify({ version: 1, sessionId: "polluted", cycle: polluted }),
    );
    assert.throws(() => store.read("polluted"), /fields/);
    writeFileSync(
      join(dir, "session-bad.json"),
      JSON.stringify({ version: 1, sessionId: "bad", choice: { kind: "bad" } }),
    );
    assert.throws(() => store.prefs("bad"), /invalid choice/);
    writeFileSync(join(dir, "preferences.json"), "{bad");
    assert.throws(() => store.prefs("s1"), /corrupt preferences/);
    assert.throws(() => store.save("s1", "temporary", current), /corrupt preferences/);
    const badCycle: unknown = { ...cycle, extra: true };
    assert.throws(() => store.write("s1", badCycle as Cycle), /invalid cycle fields/);
    assert.throws(() => parseRoute({ provider: "p", model: "m", extra: 1 }));
    assert.throws(() => parseRoute({ provider: "p" }));
    assert.throws(() => parseRoute({ provider: "p", model: "" }));
    assert.throws(() => parseRoute({ provider: "p", model: "m\n" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("两个 Store 目录互相隔离且可更新彼此不干扰", () => {
  const dirA = makeTemp();
  const dirB = makeTemp();
  try {
    const a = new Store(dirA);
    const b = new Store(dirB);
    a.write("same", { ...cycle, id: "same" });
    assert.equal(b.read("same"), undefined);
    b.write("same", { ...cycle, id: "same", phase: "blocked" });
    assert.equal(a.read("same")?.phase, "planning");
    assert.equal(b.read("same")?.phase, "blocked");
    a.save("", "global", custom, true);
    assert.equal(b.prefs("").confirmed, false);
    assert.deepEqual(b.prefs("").global, { kind: "current" });
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});
