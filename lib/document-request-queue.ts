/** 智能文档系统：非流式内部阅读请求的顺序调度。 */
import { fetchLlmPayload } from "./llm-http";
import type { LlmRequestPayload } from "./llm-provider-adapter";
import { assertSmartDocumentBudget } from "./document-token-budget";
import type { SmartDocumentBudget, SmartDocumentLimits } from "./document-token-budget";

export type SmartDocumentRequestErrorKind =
  | "context" | "rate-limit" | "quota" | "auth" | "http"
  | "network" | "timeout" | "invalid-response";

export class SmartDocumentRequestError extends Error {
  constructor(
    public readonly kind: SmartDocumentRequestErrorKind,
    message: string,
    public readonly status?: number,
    public readonly retryAt?: number,
  ) {
    super(message);
    this.name = "SmartDocumentRequestError";
  }
}

export type SmartDocumentQueueEvent =
  | { type: "waiting"; reason: "local-limit" | "retry"; delayMs: number }
  | { type: "attempt"; attempt: number };

export interface SmartDocumentQueueOptions {
  signal?: AbortSignal;
  maxRetries?: number;
  maxAutomaticWaitMs?: number;
  timeoutMs?: number;
  onEvent?: (event: SmartDocumentQueueEvent) => void;
}

export interface SmartDocumentRequestResult {
  data: unknown;
  attempts: number;
  budget: SmartDocumentBudget;
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("已取消文档阅读。", "AbortError");
}

function setting(value: number | undefined, fallback: number, min: number, max: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) throw new Error("文档请求调度参数无效。");
  return result;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(new DOMException("已取消文档阅读。", "AbortError"));
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function waitTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    function abort() {
      signal.removeEventListener("abort", abort);
      reject(new DOMException("已取消文档阅读。", "AbortError"));
    }
    signal.addEventListener("abort", abort, { once: true });
    previous.then(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    });
  });
}

// 服务商可能返回秒数或 HTTP 日期。过长等待也不能提前重试。
export function readSmartDocumentRetryAfter(headers: Headers, now = Date.now()): number {
  const raw = headers.get("Retry-After")?.trim();
  if (!raw) return 0;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    return Math.min(Number.MAX_SAFE_INTEGER - now, Math.ceil(Number(raw) * 1000));
  }
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

// 只读取少量错误正文用于分类，不向界面输出服务商原始报错。
async function readErrorSnippet(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remaining = 8192;
  let text = "";
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, remaining);
      text += decoder.decode(part, { stream: true });
      remaining -= part.byteLength;
    }
    return (text + decoder.decode()).toLowerCase();
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function classifyHttp(status: number, text: string): SmartDocumentRequestErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "quota";
  if (status === 413 || ([400, 422, 429].includes(status) &&
    /context[_ -]length[_ -]exceeded|maximum context length|context (window|length|limit)|too many (input )?tokens|input (is )?too long|request too large|token limit per request|prompt is too long|reduce (the |your )?(message|prompt|input|request) size|上下文.*超|请求.*过大/.test(text))) return "context";
  if ([400, 429].includes(status) &&
    /insufficient_quota|billing_hard_limit|insufficient (balance|credits)|credit balance|quota exhausted|daily (quota|limit)|per day|余额不足|每日.*限额/.test(text)) return "quota";
  return status === 429 ? "rate-limit" : "http";
}

interface RateEntry { at: number; input: number; output: number }

// 每个实例对应一个共享限流范围；后续调用者必须复用实例。
// 不保存 API Key，不将请求、响应写入聊天历史或日志。
export class SmartDocumentRequestQueue {
  private tail: Promise<void> = Promise.resolve();
  private recent: RateEntry[] = [];
  private cooldownUntil = 0;

  private capacityAt(budget: SmartDocumentBudget, limits: SmartDocumentLimits): number {
    const now = Date.now();
    this.recent = this.recent.filter(entry => entry.at + 60000 > now);
    const last = this.recent[this.recent.length - 1];
    const earliest = Math.max(now, this.cooldownUntil, last ? last.at + 500 : 0);
    let input = this.recent.reduce((sum, e) => sum + e.input, budget.estimatedInputTokens);
    let output = this.recent.reduce((sum, e) => sum + e.output, budget.reservedOutputTokens!);
    let count = this.recent.length + 1;
    const fits = () => input + output <= (limits.tokensPerMinute ?? Infinity)
      && input <= (limits.inputTokensPerMinute ?? Infinity)
      && output <= (limits.outputTokensPerMinute ?? Infinity)
      && count <= (limits.requestsPerMinute ?? Infinity);
    if (fits()) return earliest;
    for (const entry of this.recent) {
      input -= entry.input;
      output -= entry.output;
      count--;
      if (fits()) return Math.max(earliest, entry.at + 60000);
    }
    throw new SmartDocumentRequestError("context", "单次请求已超过配置的限流容量，请调整阅读批次。");
  }

  async run(
    payload: LlmRequestPayload,
    limits: SmartDocumentLimits,
    options: SmartDocumentQueueOptions = {},
  ): Promise<SmartDocumentRequestResult> {
    const maxRetries = setting(options.maxRetries, 2, 0, 3);
    const maxWait = setting(options.maxAutomaticWaitMs, 120000, 0, 120000);
    const timeout = setting(options.timeoutMs, 90000, 1000, 300000);
    if (payload.body.stream === true) throw new Error("文档内部阅读必须使用非流式请求。");
    const policy = { ...limits };
    const budget = assertSmartDocumentBudget(payload.body, policy);
    // 排队期间不允许外部配置变化改变已检查的请求。
    const request: LlmRequestPayload = {
      ...payload,
      headers: { ...payload.headers },
      body: JSON.parse(JSON.stringify(payload.body)) as Record<string, unknown>,
    };
    const controller = new AbortController();
    const signal = controller.signal;
    const abort = () => controller.abort();
    const external = options.signal;
    if (external?.aborted) abort();
    external?.addEventListener("abort", abort, { once: true });
    if (typeof window !== "undefined") window.addEventListener("pagehide", abort);
    const previous = this.tail;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    this.tail = previous.then(() => gate);
    const notify = (event: SmartDocumentQueueEvent) => {
      try { options.onEvent?.(event); } catch { /* 界面回调不得破坏队列。 */ }
    };
    try {
      await waitTurn(previous, signal);
      for (let attempt = 1; ; attempt++) {
        checkAbort(signal);
        let delay: number;
        while ((delay = this.capacityAt(budget, policy) - Date.now()) > 0) {
          if (delay > maxWait) throw new SmartDocumentRequestError("rate-limit", "API 等待时间较长，请稍后恢复阅读。", undefined, Date.now() + delay);
          notify({ type: "waiting", reason: "local-limit", delayMs: delay });
          await sleep(delay, signal);
        }
        checkAbort(signal);
        notify({ type: "attempt", attempt });
        checkAbort(signal);
        this.recent.push({ at: Date.now(), input: budget.estimatedInputTokens, output: budget.reservedOutputTokens! });
        const active = new AbortController();
        const cancelActive = () => active.abort();
        signal.addEventListener("abort", cancelActive, { once: true });
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; active.abort(); }, timeout);
        let retryDelay = 0;
        try {
          const response = await fetchLlmPayload(request, { signal: active.signal });
          checkAbort(signal);
          if (timedOut) throw new SmartDocumentRequestError("timeout", "API 请求超时，已停止阅读。");
          if (response.ok) {
            let data: unknown;
            try { data = await response.json(); }
            catch { throw new SmartDocumentRequestError("invalid-response", "API 未返回有效的 JSON 阅读结果。", response.status); }
            checkAbort(signal);
            if (timedOut) throw new SmartDocumentRequestError("timeout", "API 请求超时，已停止阅读。");
            return { data, attempts: attempt, budget };
          }
          const receivedAt = Date.now();
          const retryAfter = readSmartDocumentRetryAfter(response.headers, receivedAt);
          const errorText = await readErrorSnippet(response);
          checkAbort(signal);
          const kind = classifyHttp(response.status, errorText);
          if (kind === "context") throw new SmartDocumentRequestError(kind, "API 拒绝了过长的请求，需要缩小阅读批次。", response.status);
          if (kind === "quota") throw new SmartDocumentRequestError(kind, "API 余额或配额不足，请检查当前服务商账户。", response.status);
          if (kind === "auth") throw new SmartDocumentRequestError(kind, "API 认证失败或没有访问权限，请检查原有 API 设置。", response.status);
          if (kind !== "rate-limit") throw new SmartDocumentRequestError(kind, `API 请求失败（HTTP ${response.status}），请检查服务状态后恢复阅读。`, response.status);
          retryDelay = Math.max(1000 * 2 ** (attempt - 1), receivedAt + retryAfter - Date.now());
          this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + retryDelay);
          if (attempt > maxRetries || retryDelay > maxWait) {
            throw new SmartDocumentRequestError("rate-limit", "API 限流，已停止自动重试，请稍后恢复阅读。", 429, this.cooldownUntil);
          }
        } catch (error) {
          checkAbort(signal);
          if (timedOut) throw new SmartDocumentRequestError("timeout", "API 请求超时，已停止阅读；服务商可能已处理本次请求。");
          if (error instanceof SmartDocumentRequestError) throw error;
          // 网络错误可能发生在服务商已接受请求之后，不默认自动重复扣费。
          throw new SmartDocumentRequestError("network", "API 网络连接中断或请求失败，请检查网络后恢复阅读。");
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancelActive);
          active.abort();
        }
        notify({ type: "waiting", reason: "retry", delayMs: retryDelay });
        await sleep(retryDelay, signal);
      }
    } finally {
      external?.removeEventListener("abort", abort);
      if (typeof window !== "undefined") window.removeEventListener("pagehide", abort);
      release();
    }
  }
}

// 默认共享队列；后续可按服务商账户的实际限流范围复用其他实例。
export const smartDocumentRequestQueue = new SmartDocumentRequestQueue();
