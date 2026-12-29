import type { ModelOption, Route } from "./contract.ts";

/** 宿主模型目录的最小公开接口：ctx.llm 的实际实现见 DSH LlmRuntime。 */
type EffortInfo = { id: string };
type ModelInfo = {
  id: string;
  name?: string;
  reasoning?: { efforts?: readonly EffortInfo[] };
};
type Llm = {
  listProviders?: () => readonly { id: string; name?: string }[];
  listModels?: (provider: string) => Promise<readonly ModelInfo[]>;
  resolveModelInfo?: (
    provider: string,
    model: string,
    signal?: AbortSignal,
  ) => Promise<{
    reasoning?: { efforts?: readonly EffortInfo[] };
  }>;
};

/** 目录读取的上限：单个供应商目录最多等待这么久，超时视为该供应商本轮不可用。 */
export const LIST_TIMEOUT_MS = 6000;

function dedupeEfforts(efforts: readonly EffortInfo[] | undefined): string[] {
  if (!Array.isArray(efforts)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const effort of efforts) {
    const id = effort && typeof effort.id === "string" ? effort.id : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** 规划模型选择器的目录投影。只读宿主公开接口，不发起模型请求。 */
export class Catalog {
  private readonly llm: Llm;
  private readonly timeoutMs: number;
  constructor(llm: Llm, timeoutMs: number = LIST_TIMEOUT_MS) {
    this.llm = llm;
    this.timeoutMs = timeoutMs;
  }

  /**
   * 列出当前已注册供应商中可用的模型。
   * 供应商或单个模型查询失败只跳过该提供商/模型，不拖垮整个目录。
   * 单个供应商目录超过 timeoutMs 会被跳过，避免一个慢供应商阻塞整份列表。
   * 保持宿主返回顺序，按 provider/model 去重；目录项已携带的推理强度直接复用。
   */
  async list(): Promise<ModelOption[]> {
    const llm = this.llm;
    if (!llm || typeof llm.listProviders !== "function" || typeof llm.listModels !== "function")
      return [];
    try {
      const providers = llm.listProviders() ?? [];
      const groups = await Promise.all(
        providers.map((provider) => this.providerOptions(provider.id)),
      );
      const seen = new Set<string>();
      const result: ModelOption[] = [];
      for (const option of groups.flat()) {
        if (typeof option.provider !== "string" || option.provider.length === 0) continue;
        if (typeof option.model !== "string" || option.model.length === 0) continue;
        const key = `${option.provider}\u0000${option.model}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(option);
      }
      return result;
    } catch {
      return [];
    }
  }

  /** 单个供应商的目录项；超时、异常或无可用模型时返回空数组。 */
  private async providerOptions(provider: string): Promise<ModelOption[]> {
    const llm = this.llm;
    try {
      const models = await this.withTimeout(
        Promise.resolve().then(() => llm.listModels!(provider)),
      );
      if (models === TIMED_OUT || !Array.isArray(models)) return [];
      const options = await Promise.all(models.map((model) => this.modelOption(provider, model)));
      return options.filter((option): option is ModelOption => option !== undefined);
    } catch {
      return [];
    }
  }

  /** 单个目录项；目录已给出 reasoning 时直接复用，缺失时才按需解析。 */
  private async modelOption(provider: string, model: ModelInfo): Promise<ModelOption | undefined> {
    try {
      const id = model && typeof model.id === "string" ? model.id : "";
      if (!id) return undefined;
      const name = model.name;
      const label = typeof name === "string" && name.length > 0 ? name : id;
      const efforts =
        model.reasoning !== undefined
          ? dedupeEfforts(model.reasoning?.efforts)
          : await this.efforts(provider, id);
      return { provider, model: id, label, efforts };
    } catch {
      return undefined;
    }
  }

  /**
   * 校验目标路由是否在当前可用目录中，且显式指定的强度受该模型支持。
   * 先确认供应商已注册，再只查询 route.provider 的目录，绝不枚举其他供应商或解析全部模型。
   * 目录项自带 reasoning 时复用；只有显式指定了强度且目录未给出元数据时才解析该模型。
   * 任何失败都抛简体中文错误；不修改目录、不发送任何模型请求。
   */
  async validate(route: Route): Promise<void> {
    const { provider, model, reasoningEffort } = route;
    const label = `${provider}/${model}`;
    if (!provider || !model) throw new Error("请选择供应商和模型。");
    const llm = this.llm;
    if (!llm || typeof llm.listProviders !== "function" || typeof llm.listModels !== "function") {
      throw new Error(`模型 ${label} 当前不可用，请重新选择。`);
    }
    let registered = false;
    try {
      const providers = llm.listProviders() ?? [];
      registered = providers.some((item) => item && item.id === provider);
    } catch {
      registered = false;
    }
    if (!registered) throw new Error(`模型 ${label} 当前不可用，请重新选择。`);
    let models: readonly ModelInfo[] | typeof TIMED_OUT;
    try {
      models = await this.withTimeout(Promise.resolve().then(() => llm.listModels!(provider)));
    } catch {
      models = TIMED_OUT;
    }
    if (models === TIMED_OUT || !Array.isArray(models)) {
      throw new Error(`模型 ${label} 当前不可用，请重新选择。`);
    }
    const entry = models.find((item) => item && item.id === model);
    if (!entry) throw new Error(`模型 ${label} 当前不可用，请重新选择。`);
    if (reasoningEffort === undefined) return;
    const reject = () => {
      throw new Error(`${label} 不支持推理强度“${reasoningEffort}”，请重新选择。`);
    };
    if (reasoningEffort.length === 0) reject();
    const efforts =
      entry.reasoning !== undefined
        ? dedupeEfforts(entry.reasoning?.efforts)
        : await this.efforts(provider, model);
    if (!efforts.includes(reasoningEffort)) reject();
  }

  /** 给一次宿主调用加上上限，并清理定时器；超时返回 TIMED_OUT，由调用方决定使用空值还是中文错误。 */
  private async withTimeout<T>(work: Promise<T>): Promise<T | typeof TIMED_OUT> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) return;
      timer = setTimeout(() => resolve(TIMED_OUT), this.timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 读取一个模型当前公开的强度列表；解析失败时返回空列表。 */
  private async efforts(provider: string, model: string): Promise<string[]> {
    const llm = this.llm;
    if (!llm || typeof llm.resolveModelInfo !== "function") return [];
    try {
      const info = await this.withTimeout(
        Promise.resolve().then(() => llm.resolveModelInfo!(provider, model)),
      );
      if (info === TIMED_OUT || !info) return [];
      return dedupeEfforts(info.reasoning?.efforts);
    } catch {
      return [];
    }
  }
}

const TIMED_OUT = Symbol("catalog.timed-out");
