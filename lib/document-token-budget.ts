/** 智能文档系统：单次 API 请求预算。 */
import { estimateSmartDocumentTokens } from "./document-chunker";

export interface SmartDocumentLimitOptions {
  preset?: {
    openai_max_context?: number;
    openai_max_tokens?: number;
  } | null;
  modelContextTokens?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  tokensPerMinute?: number;
  inputTokensPerMinute?: number;
  outputTokensPerMinute?: number;
  requestsPerMinute?: number;
}

export interface SmartDocumentLimits {
  contextTokens: number;
  contextIsFallback: boolean;
  preferredOutputTokens: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  tokensPerMinute?: number;
  inputTokensPerMinute?: number;
  outputTokensPerMinute?: number;
  requestsPerMinute?: number;
}

const DEFAULT_CONTEXT = 8192;
const DEFAULT_OUTPUT = 1024;

function optionalLimit(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label}必须是正整数。`);
  }
  return value;
}

function presetLimit(value: unknown, label: string): number | undefined {
  // 原有预设中的 0 表示未指定，不能当成实际模型容量。
  return value === 0 ? undefined : optionalLimit(value, label);
}

export function resolveSmartDocumentLimits(options: SmartDocumentLimitOptions = {}): SmartDocumentLimits {
  const presetContext = presetLimit(options.preset?.openai_max_context, "预设上下文容量");
  const modelContext = optionalLimit(options.modelContextTokens, "模型上下文容量");
  const contextTokens = presetContext !== undefined && modelContext !== undefined
    ? Math.min(presetContext, modelContext)
    : presetContext ?? modelContext ?? DEFAULT_CONTEXT;
  return {
    contextTokens,
    contextIsFallback: presetContext === undefined && modelContext === undefined,
    preferredOutputTokens: presetLimit(options.preset?.openai_max_tokens, "预设输出容量") ?? DEFAULT_OUTPUT,
    maxInputTokens: optionalLimit(options.maxInputTokens, "单次输入上限"),
    maxOutputTokens: optionalLimit(options.maxOutputTokens, "单次输出上限"),
    tokensPerMinute: optionalLimit(options.tokensPerMinute, "TPM"),
    inputTokensPerMinute: optionalLimit(options.inputTokensPerMinute, "输入 TPM"),
    outputTokensPerMinute: optionalLimit(options.outputTokensPerMinute, "输出 TPM"),
    requestsPerMinute: optionalLimit(options.requestsPerMinute, "RPM"),
  };
}

// 仅为文档内部分析请求建议输出容量，不修改原有聊天预设。
export function suggestSmartDocumentOutputTokens(limits: SmartDocumentLimits, requested?: number): number {
  const preferred = optionalLimit(requested, "请求输出容量") ?? limits.preferredOutputTokens;
  const result = Math.min(
    preferred,
    limits.contextTokens - 1,
    limits.maxOutputTokens ?? Infinity,
    limits.outputTokensPerMinute ?? Infinity,
    limits.tokensPerMinute === undefined ? Infinity : limits.tokensPerMinute - 1,
  );
  if (result <= 0) throw new Error("当前模型或限流配置没有可用的输出空间。");
  return result;
}

// 从服务商适配完成的请求体读取实际输出上限。
function readOutputTokens(body: Record<string, unknown>): number | null {
  const config = body.generationConfig as Record<string, unknown> | undefined;
  const fields = [body.max_tokens, body.max_completion_tokens, body.max_output_tokens, config?.maxOutputTokens];
  const values = fields.map(value => optionalLimit(value, "API 请求输出上限"));
  const present = values.filter((value): value is number => value !== undefined);
  return present.length ? Math.max(...present) : null;
}

export interface SmartDocumentBudget {
  estimatedInputTokens: number;
  reservedOutputTokens: number | null;
  estimatedTotalTokens: number | null;
  safetyMarginTokens: number;
  safeInputLimit: number;
  availableDocumentTokens: number;
  canSend: boolean;
  reasons: string[];
}

export interface SmartDocumentBudgetOptions {
  // 由调用方为图片、额外协议开销等提供的保守预留。
  additionalInputTokens?: number;
}

// body 必须是最终将发送给模型的请求体，而不是仅文档正文。
// 不接收 API Key、请求头或 URL，不记录正文，不发送网络请求。
export function calculateSmartDocumentBudget(
  body: Record<string, unknown>,
  limits: SmartDocumentLimits,
  options: SmartDocumentBudgetOptions = {},
): SmartDocumentBudget {
  const extra = options.additionalInputTokens ?? 0;
  if (!Number.isSafeInteger(extra) || extra < 0) throw new Error("额外输入预算无效。");
  const output = readOutputTokens(body);
  const serialized = JSON.stringify(body);
  if (typeof serialized !== "string") throw new Error("无法计算 API 请求体预算。");
  const messageCount = (Array.isArray(body.messages) ? body.messages.length : 0)
    + (Array.isArray(body.contents) ? body.contents.length : 0);
  const input = estimateSmartDocumentTokens(serialized) + 64 + messageCount * 16 + extra;
  const reasons: string[] = [];
  if (output === null) reasons.push("请求没有明确的输出 Token 上限，无法安全计算文档预算。");
  const reserve = output ?? 0;
  if (limits.maxOutputTokens !== undefined && reserve > limits.maxOutputTokens) {
    reasons.push("请求输出容量超过模型输出上限。");
  }
  if (limits.outputTokensPerMinute !== undefined && reserve > limits.outputTokensPerMinute) {
    reasons.push("请求输出容量超过每分钟输出 Token 限额。");
  }
  const ceiling = Math.max(0, Math.min(
    limits.contextTokens - reserve,
    limits.maxInputTokens ?? Infinity,
    limits.tokensPerMinute === undefined ? Infinity : limits.tokensPerMinute - reserve,
    limits.inputTokensPerMinute ?? Infinity,
  ));
  // 在最严格的输入预算上预留安全余量，兼顾上下文和单次限流容量。
  const margin = Math.min(ceiling, Math.max(128, Math.ceil(ceiling * 0.1)));
  const safeInputLimit = ceiling - margin;
  if (input > safeInputLimit) reasons.push("请求输入、输出预留及安全余量超出可用预算，请减少本次参考资料或缩小分块。");
  const canSend = reasons.length === 0;
  return {
    estimatedInputTokens: input,
    reservedOutputTokens: output,
    estimatedTotalTokens: output === null ? null : input + output,
    safetyMarginTokens: margin,
    safeInputLimit,
    availableDocumentTokens: canSend ? Math.max(0, safeInputLimit - input) : 0,
    canSend,
    reasons,
  };
}

export class SmartDocumentBudgetError extends Error {
  readonly code = "DOCUMENT_TOKEN_BUDGET";
  constructor(public readonly budget: SmartDocumentBudget) {
    super(budget.reasons.join(" "));
    this.name = "SmartDocumentBudgetError";
  }
}

// 加入文档片段后必须再次检查，不能直接依赖正文估算值。
export function assertSmartDocumentBudget(
  body: Record<string, unknown>,
  limits: SmartDocumentLimits,
  options: SmartDocumentBudgetOptions = {},
): SmartDocumentBudget {
  const budget = calculateSmartDocumentBudget(body, limits, options);
  if (!budget.canSend) throw new SmartDocumentBudgetError(budget);
  return budget;
}
