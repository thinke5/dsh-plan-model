import assert from "node:assert/strict";
import { test } from "node:test";
import { Catalog } from "../src/catalog.ts";
import type { ModelOption } from "../src/contract.ts";

type MockLlm = {
  listProviders: () => { id: string; name?: string }[];
  listModels: (provider: string) => Promise<{ id: string; name?: string }[]>;
  resolveModelInfo: (
    provider: string,
    model: string,
  ) => Promise<{ reasoning?: { efforts: { id: string }[] } }>;
};

function mockLlms(): { llm: MockLlm; calls: { provider: number; model: number } } {
  const calls = { provider: 0, model: 0 };
  const llm: MockLlm = {
    listProviders() {
      calls.provider++;
      return [
        { id: "mock-a", name: "A" },
        { id: "mock-b", name: "B" },
      ];
    },
    async listModels(provider) {
      calls.model++;
      if (provider === "mock-a") return [{ id: "base", name: "Base" }, { id: "same-provider" }];
      if (provider === "mock-b")
        return [
          { id: "planner", name: "Planner" },
          { id: "alternate", name: "Alternate" },
        ];
      return [];
    },
    async resolveModelInfo(provider, model) {
      return { reasoning: { efforts: ["low", "medium", "high"].map((id) => ({ id })) } };
    },
  };
  return { llm, calls };
}

test("list 只返回可用供应商、显示名和去重后的强度", async () => {
  const { llm, calls } = mockLlms();
  const options = await new Catalog(llm).list();
  assert.deepEqual(options, [
    { provider: "mock-a", model: "base", label: "Base", efforts: ["low", "medium", "high"] },
    {
      provider: "mock-a",
      model: "same-provider",
      label: "same-provider",
      efforts: ["low", "medium", "high"],
    },
    { provider: "mock-b", model: "planner", label: "Planner", efforts: ["low", "medium", "high"] },
    {
      provider: "mock-b",
      model: "alternate",
      label: "Alternate",
      efforts: ["low", "medium", "high"],
    },
  ] satisfies ModelOption[]);
  assert.deepEqual(calls, { provider: 1, model: 2 });
});

test("异常提供商不拖垮其他供应商目录", async () => {
  const llm: MockLlm = {
    listProviders: () => [{ id: "broken" }, { id: "mock-a" }],
    async listModels(provider) {
      if (provider === "broken") throw new Error("list failed");
      return [{ id: "base", name: "Base" }];
    },
    async resolveModelInfo() {
      return { reasoning: { efforts: [{ id: "high" }] } };
    },
  };
  const options = await new Catalog(llm).list();
  assert.deepEqual(options, [
    { provider: "mock-a", model: "base", label: "Base", efforts: ["high"] },
  ]);
});

test("单个模型元数据解析失败仍保留其目录项，强度视为未知", async () => {
  const llm: MockLlm = {
    listProviders: () => [{ id: "mock-a" }],
    async listModels() {
      return [
        { id: "broken", name: "Broken" },
        { id: "ok", name: "OK" },
      ];
    },
    async resolveModelInfo(_provider, model) {
      if (model === "broken") throw new Error("resolve failed");
      return { reasoning: { efforts: [{ id: "medium" }, { id: "medium" }] } };
    },
  };
  const options = await new Catalog(llm).list();
  assert.deepEqual(options, [
    { provider: "mock-a", model: "broken", label: "Broken", efforts: [] },
    { provider: "mock-a", model: "ok", label: "OK", efforts: ["medium"] },
  ]);
});

test("目录按 provider/model 去重，保留首次出现顺序", async () => {
  const llm: MockLlm = {
    listProviders: () => [{ id: "mock-a" }, { id: "mock-a" }],
    async listModels() {
      return [
        { id: "base", name: "Base" },
        { id: "base", name: "Duplicate" },
      ];
    },
    async resolveModelInfo() {
      return { reasoning: { efforts: [{ id: "low" }] } };
    },
  };
  const options = await new Catalog(llm).list();
  assert.deepEqual(options, [
    { provider: "mock-a", model: "base", label: "Base", efforts: ["low"] },
  ]);
});

test("没有推理元数据时 strengths 为空且校验不要求强度", async () => {
  const llm: MockLlm = {
    listProviders: () => [{ id: "plain", name: "Plain" }],
    async listModels() {
      return [{ id: "m", name: "M" }];
    },
    async resolveModelInfo() {
      return {};
    },
  };
  const catalog = new Catalog(llm);
  assert.deepEqual(await catalog.list(), [
    { provider: "plain", model: "m", label: "M", efforts: [] },
  ]);
  await assert.doesNotReject(() => catalog.validate({ provider: "plain", model: "m" }));
});

test("validate 接受可用目录和受支持强度", async () => {
  const { llm, calls } = mockLlms();
  const catalog = new Catalog(llm);
  await assert.doesNotReject(() =>
    catalog.validate({ provider: "mock-b", model: "planner", reasoningEffort: "high" }),
  );
  await assert.doesNotReject(() => catalog.validate({ provider: "mock-b", model: "planner" }));
  // 每次校验只查目标供应商的目录，不枚举全部供应商、不解析全部模型。
  assert.equal(calls.provider, 2);
  assert.equal(calls.model, 2);
});

test("validate 拒绝缺失模型、未知模型和不支持强度", async () => {
  const { llm } = mockLlms();
  const catalog = new Catalog(llm);
  await assert.rejects(() => catalog.validate({ provider: "missing", model: "x" }), /当前不可用/);
  await assert.rejects(
    () => catalog.validate({ provider: "mock-a", model: "removed" }),
    /当前不可用/,
  );
  await assert.rejects(
    () =>
      catalog.validate({ provider: "mock-b", model: "planner", reasoningEffort: "unsupported" }),
    /不支持推理强度/,
  );
  await assert.rejects(
    () => catalog.validate({ provider: "mock-b", model: "planner", reasoningEffort: "" }),
    /不支持推理强度/,
  );
});

test("validate 在供应商目录失败时给出中文错误且不抛出英文异常", async () => {
  const llm: MockLlm = {
    listProviders: () => [{ id: "mock-a" }],
    async listModels() {
      throw new Error("boom");
    },
    async resolveModelInfo() {
      throw new Error("should not resolve");
    },
  };
  await assert.rejects(
    () => new Catalog(llm).validate({ provider: "mock-a", model: "base" }),
    (error: unknown) =>
      error instanceof Error && /当前不可用/.test(error.message) && !/boom/.test(error.message),
  );
});

test("validate 缺少 provider/model 时直接给出中文错误", async () => {
  const { llm, calls } = mockLlms();
  const catalog = new Catalog(llm);
  await assert.rejects(() => catalog.validate({ provider: "", model: "x" }), /请选择供应商和模型/);
  await assert.rejects(
    () => catalog.validate({ provider: "mock-a", model: "" }),
    /请选择供应商和模型/,
  );
  assert.deepEqual(calls, { provider: 0, model: 0 });
});

test("list 和 validate 不调用任何推理或流式接口", async () => {
  let forbidden = 0;
  const { llm } = mockLlms();
  (llm as any).stream = () => {
    forbidden++;
  };
  (llm as any).generate = () => {
    forbidden++;
  };
  (llm as any).prepareCall = () => {
    forbidden++;
  };
  (llm as any).resolveCallConfig = () => {
    forbidden++;
  };
  const catalog = new Catalog(llm);
  await catalog.list();
  await catalog.validate({ provider: "mock-a", model: "base", reasoningEffort: "medium" });
  assert.equal(forbidden, 0);
});

test("validate 只查询目标供应商目录，不枚举其他供应商或解析全部模型", async () => {
  const touched: string[] = [];
  let resolved = 0;
  const llm: MockLlm = {
    listProviders: () => [{ id: "mock-a" }, { id: "mock-b" }, { id: "mock-c" }],
    async listModels(provider) {
      touched.push(provider);
      return provider === "mock-b" ? [{ id: "planner", name: "Planner" }] : [];
    },
    async resolveModelInfo() {
      resolved++;
      return { reasoning: { efforts: [{ id: "high" }] } };
    },
  };
  const catalog = new Catalog(llm);
  await catalog.validate({ provider: "mock-b", model: "planner", reasoningEffort: "high" });
  assert.deepEqual(touched, ["mock-b"]);
  assert.equal(resolved, 1);
});

test("validate 复用目录项自带的推理元数据，不调用 resolveModelInfo", async () => {
  let resolved = 0;
  const llm = {
    listProviders: () => [{ id: "mock-a" }, { id: "mock-b" }],
    async listModels(provider: string) {
      return provider === "mock-b"
        ? [{ id: "planner", name: "Planner", reasoning: { efforts: [{ id: "high" }] } }]
        : [{ id: "base", name: "Base" }];
    },
    async resolveModelInfo() {
      resolved++;
      return { reasoning: { efforts: [{ id: "low" }] } };
    },
  };
  const catalog = new Catalog(llm as any);
  await catalog.validate({ provider: "mock-b", model: "planner", reasoningEffort: "high" });
  await assert.rejects(
    () => catalog.validate({ provider: "mock-b", model: "planner", reasoningEffort: "low" }),
    /不支持推理强度/,
  );
  assert.equal(resolved, 0);
  assert.deepEqual(await catalog.list(), [
    { provider: "mock-a", model: "base", label: "Base", efforts: ["low"] },
    { provider: "mock-b", model: "planner", label: "Planner", efforts: ["high"] },
  ]);
});

test("无强度校验只查目录，不解析推理元数据", async () => {
  let resolved = 0;
  const llm: MockLlm = {
    listProviders: () => [{ id: "mock-a" }],
    async listModels() {
      return [{ id: "base", name: "Base" }];
    },
    async resolveModelInfo() {
      resolved++;
      return { reasoning: { efforts: [{ id: "high" }] } };
    },
  };
  const catalog = new Catalog(llm);
  await catalog.validate({ provider: "mock-a", model: "base" });
  assert.equal(resolved, 0);
});

test("validate 在供应商目录失败或超时时给出中文错误", async () => {
  const failing: MockLlm = {
    listProviders: () => [{ id: "mock-a" }],
    async listModels() {
      throw new Error("boom");
    },
    async resolveModelInfo() {
      throw new Error("should not resolve");
    },
  };
  await assert.rejects(
    () => new Catalog(failing).validate({ provider: "mock-a", model: "base" }),
    /当前不可用/,
  );
  const hanging: MockLlm = {
    listProviders: () => [{ id: "mock-a" }],
    listModels() {
      return new Promise(() => {});
    },
    async resolveModelInfo() {
      return {};
    },
  };
  await assert.rejects(
    () => new Catalog(hanging, 20).validate({ provider: "mock-a", model: "base" }),
    /当前不可用/,
  );
});

test("list 对慢供应商设超时并保留其他供应商", async () => {
  const llm: MockLlm = {
    listProviders: () => [{ id: "slow" }, { id: "fast" }],
    listModels(provider) {
      if (provider === "slow") return new Promise(() => {});
      return Promise.resolve([{ id: "base", name: "Base" }]);
    },
    async resolveModelInfo() {
      return { reasoning: { efforts: [{ id: "high" }] } };
    },
  };
  const started = Date.now();
  const options = await new Catalog(llm, 30).list();
  assert.deepEqual(options, [
    { provider: "fast", model: "base", label: "Base", efforts: ["high"] },
  ]);
  assert.ok(Date.now() - started < 500, `list 超时耗时 ${Date.now() - started}ms`);
});

test("list 对空输入和完全失败有界返回空目录", async () => {
  const empty = new Catalog({} as any);
  assert.deepEqual(await empty.list(), []);
  const throwing = new Catalog({
    listProviders() {
      throw new Error("registry unavailable");
    },
    async listModels() {
      throw new Error("unused");
    },
    async resolveModelInfo() {
      throw new Error("unused");
    },
  } as any);
  assert.deepEqual(await throwing.list(), []);
});
