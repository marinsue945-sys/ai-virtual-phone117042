/** 小卷：文档阅读准备与最终请求预算检查。 */

import type { MascotPageContext } from "./mascot-context";
import {
  buildMascotDocumentToolRequest,
  type MascotDocumentRequestOptions,
  type MascotMsg,
} from "./mascot-engine";
import type {
  SmartDocumentReference,
  SmartDocumentScope,
} from "./document-types";
import {
  getSmartDocumentRecord,
  getSmartDocumentSource,
  listSmartDocumentBindings,
} from "./document-storage";
import {
  chooseSmartDocumentReadingStrategy,
  runSmartDocumentFullFlow,
  type SmartDocumentFlowOptions,
} from "./document-flow";
import {
  assertSmartDocumentBudget,
} from "./document-token-budget";

export interface MascotDocumentPrepareOptions
  extends SmartDocumentFlowOptions {
  forceFull?: boolean;
}

export type MascotDocumentPreparation =
  | { phase: "paused" }
  | {
      phase: "ready";
      document: MascotDocumentRequestOptions;
    };

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException(
      "已停止文档阅读。",
      "AbortError",
    );
  }
}

export async function prepareMascotDocument(
  sessionId: string,
  reference: SmartDocumentReference,
  context: MascotPageContext,
  history: MascotMsg[],
  expandedPackageIds: string[],
  options: MascotDocumentPrepareOptions,
): Promise<MascotDocumentPreparation> {
  if (!sessionId.trim()) {
    throw new Error("请先打开小卷对话。");
  }

  const scope: SmartDocumentScope = {
    app: "mascot",
    conversationId: sessionId,
    characterId: null,
  };

  const ref = { ...reference };
  const recent = history.slice(-40);
  const user = recent[recent.length - 1];

  if (
    !user ||
    user.role !== "user" ||
    user.hidden ||
    !user.text.trim()
  ) {
    throw new Error("请先输入本次文档阅读要求。");
  }

  const opts: SmartDocumentFlowOptions = {
    ...options,
    config: { ...options.config },
    limits: { ...options.limits },
    preset: null,
  };

  const packages = [...expandedPackageIds];

  // 确认附件属于当前小卷会话，
  // 防止其他会话的文档被错误读取。
  async function verifyRecord() {
    checkAbort(opts.signal);

    const bindings = await listSmartDocumentBindings(scope);

    if (
      !bindings.some(
        binding =>
          binding.id === ref.bindingId &&
          binding.documentId === ref.documentId,
      )
    ) {
      throw new Error("当前会话没有启用这份文档。");
    }

    const record = await getSmartDocumentRecord(
      scope,
      ref.bindingId,
    );

    if (
      record.id !== ref.documentId ||
      record.revision !== ref.revision ||
      record.status !== "ready"
    ) {
      throw new Error(
        "当前文档版本不一致或尚未分块完成，请检查附件。",
      );
    }

    checkAbort(opts.signal);

    return record;
  }

  const record = await verifyRecord();

  function makeDocument(
    text: string,
    strategy: "direct" | "full",
  ): MascotDocumentRequestOptions {
    return {
      config: opts.config,
      limits: opts.limits,
      name: record.name,
      referenceText: text,
      strategy,
    };
  }

  // 构造真实请求结构用于预算计算，
  // 此过程不会发送 API 请求。
  async function buildRequest(
    document: MascotDocumentRequestOptions,
  ) {
    checkAbort(opts.signal);

    const { request } =
      await buildMascotDocumentToolRequest(
        context,
        recent,
        packages,
        document,
      );

    checkAbort(opts.signal);

    return request;
  }

  // 先判断原文是否有可能直接放入模型上下文。
  // 明显过长时，不必额外加载整份原文。
  if (
    !options.forceFull &&
    record.charCount <= opts.limits.contextTokens
  ) {
    const source = await getSmartDocumentSource(
      scope,
      ref.bindingId,
    );

    if (
      source.documentId !== ref.documentId ||
      source.revision !== ref.revision ||
      source.sourceText.length !== record.charCount
    ) {
      throw new Error(
        "本地原文与附件不一致，请重新检查文档。",
      );
    }

    const direct = makeDocument(
      source.sourceText,
      "direct",
    );

    const request = await buildRequest(direct);

    if (
      chooseSmartDocumentReadingStrategy(
        request.body,
        opts.limits,
      ) === "direct"
    ) {
      await verifyRecord();

      return {
        phase: "ready",
        document: direct,
      };
    }
  }

  // 原文超过请求预算时，自动进入全文分批阅读。
  const result = await runSmartDocumentFullFlow(
    scope,
    ref.bindingId,
    user.text,
    opts,
  );

  if (
    result.phase === "paused" ||
    opts.signal?.aborted
  ) {
    return { phase: "paused" };
  }

  await verifyRecord();

  const document = makeDocument(
    result.text,
    "full",
  );

  // 全文分析完成后再次检查最终工具请求。
  // 避免汇总资料、历史消息和工具定义合计超限。
  const request = await buildRequest(document);

  assertSmartDocumentBudget(
    request.body,
    opts.limits,
  );

  checkAbort(opts.signal);

  return {
    phase: "ready",
    document,
  };
}
