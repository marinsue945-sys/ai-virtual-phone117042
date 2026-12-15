/** 智能文档：小卷与剧情共用的自动阅读调度。 */

import type { SmartDocumentScope } from "./document-types";
import {
  calculateSmartDocumentBudget,
  type SmartDocumentLimits,
} from "./document-token-budget";
import {
  prepareSmartDocumentFullReading,
  readSmartDocumentCoverage,
  withSmartDocumentReadingLock,
  type SmartDocumentReaderOptions,
} from "./document-reader";
import {
  summarizeSmartDocument,
  type SmartDocumentSummaryResult,
} from "./document-summary";

export interface SmartDocumentFlowOptions extends SmartDocumentReaderOptions {
  forceNew?: boolean;
  onStage?: (stage: "reading" | "summarizing") => void;
}

// 根据实际 API 请求预算选择阅读方式。
// 不使用固定字符数作为长短文档的判断依据。
export function chooseSmartDocumentReadingStrategy(
  directBody: Record<string, unknown> | null,
  limits: SmartDocumentLimits,
): "direct" | "full" {
  if (!directBody) return "full";
  return calculateSmartDocumentBudget(directBody, limits).canSend
    ? "direct"
    : "full";
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("已停止文档阅读。", "AbortError");
  }
}

// 针对小卷和剧情提供不同的阅读重点。
// 保留用户原始要求，内部分析阶段不执行实际工具。
function makeInstruction(
  scope: SmartDocumentScope,
  instruction: string,
): string {
  const task = instruction.trim();

  if (!task) {
    throw new Error("请输入需要阅读或分析文档的要求。");
  }

  if (scope.app !== "mascot" && scope.app !== "story") {
    throw new Error("长文档自动阅读仅用于小卷和剧情。");
  }

  const guidance = scope.app === "mascot"
    ? "根据用户任务整理完整文档的参考资料。若任务涉及创建或修改角色卡，重点保留指定人物的身份、外貌、性格、心理、价值观、成长背景、行为习惯、语言风格、典型对话、人物关系、重要经历及不同阶段的变化。区分原著事实与推测，保留重要出处。仅生成供小卷后续处理的资料，不直接调用工具或创建角色卡。"
    : "根据用户任务整理完整文档的参考资料。若任务涉及剧情创作，重点保留世界观、人物设定、人物关系、剧情时间线、重要事件、关键地点、故事规则、叙事风格和未解决的情节。区分原著事实与推测。仅生成供剧情引擎后续创作的资料，不在内部阅读阶段直接续写剧情。";

  return JSON.stringify({ task, guidance });
}

// 串联全文分批阅读及多层汇总。
// 已完成的分析可以复用，不自动执行角色卡工具。
export async function runSmartDocumentFullFlow(
  scope: SmartDocumentScope,
  bindingId: string,
  instruction: string,
  options: SmartDocumentFlowOptions,
): Promise<SmartDocumentSummaryResult> {
  scope = { ...scope };

  const task = makeInstruction(scope, instruction);
  const limit = options.requestLimit;

  if (
    limit !== undefined &&
    (!Number.isSafeInteger(limit) || limit < 1)
  ) {
    throw new Error("文档阅读请求次数预算无效。");
  }

  const opts: SmartDocumentReaderOptions = {
    ...options,
    config: { ...options.config },
    preset: options.preset
      ? JSON.parse(JSON.stringify(options.preset))
      : null,
    limits: { ...options.limits },
  };

  const forceNew = options.forceNew === true;
  const onStage = options.onStage;
  const controller = new AbortController();
  const abort = () => controller.abort();

  if (options.signal?.aborted) abort();

  options.signal?.addEventListener(
    "abort",
    abort,
    { once: true },
  );

  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", abort);
  }

  opts.signal = controller.signal;

  function stage(value: "reading" | "summarizing"): void {
    try {
      onStage?.(value);
    } catch {
      /* 界面回调不能影响阅读任务。 */
    }
  }

  try {
    checkAbort(opts.signal);

    return await withSmartDocumentReadingLock(
      `flow:${bindingId}`,
      async () => {
        checkAbort(opts.signal);

        // 优先恢复匹配的已有阅读任务。
        const job = await prepareSmartDocumentFullReading(
          scope,
          bindingId,
          task,
          opts,
          forceNew,
        );

        if (opts.signal?.aborted) {
          return { job, phase: "paused" };
        }

        stage("reading");

        if (opts.signal?.aborted) {
          return { job, phase: "paused" };
        }

        // 第一阶段：覆盖全部可读取的原文。
        const coverage = await readSmartDocumentCoverage(
          scope,
          bindingId,
          job.id,
          opts,
        );

        if (
          coverage.phase === "paused" ||
          opts.signal?.aborted
        ) {
          return {
            job: coverage.job,
            phase: "paused",
          };
        }

        // 阅读和汇总共同使用本轮请求次数预算。
        const used =
          coverage.job.requestCount - job.requestCount;

        if (!Number.isSafeInteger(used) || used < 0) {
          throw new Error("阅读请求计数异常。");
        }

        const remaining =
          limit === undefined ? undefined : limit - used;

        if (
          coverage.phase !== "completed" &&
          remaining !== undefined &&
          remaining <= 0
        ) {
          return {
            job: coverage.job,
            phase: "paused",
          };
        }

        stage("summarizing");

        if (opts.signal?.aborted) {
          return {
            job: coverage.job,
            phase: "paused",
          };
        }

        // 第二阶段：将全部分析结果进行多层汇总。
        const result = await summarizeSmartDocument(
          scope,
          bindingId,
          job.id,
          {
            ...opts,
            requestLimit:
              coverage.phase === "completed"
                ? limit
                : remaining,
          },
        );

        if (opts.signal?.aborted) {
          return {
            job: result.job,
            phase: "paused",
          };
        }

        return result;
      },
    );
  } finally {
    options.signal?.removeEventListener("abort", abort);

    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", abort);
    }
  }
}
