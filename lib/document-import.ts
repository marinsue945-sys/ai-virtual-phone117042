/** 智能文档：小卷与剧情共用的本地导入及分块流程。 */
import type {
  SmartDocumentScope, SmartDocumentRecord, SmartDocumentBinding,
  SmartDocumentReference,
} from "./document-types";
import {
  parseSmartDocument, type SmartDocumentParseOptions,
  type SmartDocumentHeading,
} from "./document-parser";
import {
  chunkSmartDocument, type SmartDocumentChunkOptions,
} from "./document-chunker";
import {
  createDocumentScopeKey, saveSmartDocument, saveSmartDocumentChunks,
  getSmartDocumentRecord, getSmartDocumentSource,
  listSmartDocumentBindings, markSmartDocumentIndexingFailed,
} from "./document-storage";

export interface SmartDocumentImportProgress {
  stage: "parsing" | "saving" | "chunking" | "ready";
  bindingId?: string;
  processedChars?: number;
  totalChars?: number;
}

export interface SmartDocumentImportOptions {
  signal?: AbortSignal;
  parse?: Omit<SmartDocumentParseOptions, "signal">;
  chunk?: Omit<SmartDocumentChunkOptions, "signal" | "onProgress">;
  onProgress?: (progress: SmartDocumentImportProgress) => void;
}

// 原文已经写入后失败，保留关联编号，供界面恢复原任务。
export class SmartDocumentImportError extends Error {
  constructor(message: string, readonly bindingId: string, cause: unknown) {
    super(message, { cause });
    this.name = "SmartDocumentImportError";
  }
}

function requireScope(scope: SmartDocumentScope): void {
  if (scope.app !== "mascot" && scope.app !== "story") {
    throw new Error("长文档导入仅用于小卷与剧情。");
  }
  createDocumentScopeKey(scope);
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("已停止文档导入。", "AbortError");
}

function report(options: SmartDocumentImportOptions, progress: SmartDocumentImportProgress): void {
  try { options.onProgress?.(progress); } catch { /* 界面回调不影响导入 */ }
}

function reference(record: SmartDocumentRecord, binding: SmartDocumentBinding): SmartDocumentReference {
  if (record.status !== "ready" || record.chunkCount < 1 || record.id !== binding.documentId) {
    throw new Error("文档分块尚未准备就绪。");
  }
  return {
    version: 1, documentId: record.id, revision: record.revision,
    bindingId: binding.id, name: record.name, format: record.format,
    sizeBytes: record.sizeBytes, charCount: record.charCount,
    chunkCount: record.chunkCount, mode: binding.mode,
  };
}

async function finishImport(
  scope: SmartDocumentScope, record: SmartDocumentRecord,
  binding: SmartDocumentBinding, sourceText: string,
  headings: SmartDocumentHeading[], options: SmartDocumentImportOptions,
): Promise<SmartDocumentReference> {
  try {
    checkAbort(options.signal);
    report(options, { stage: "chunking", bindingId: binding.id, processedChars: 0, totalChars: sourceText.length });
    const chunks = await chunkSmartDocument({
      documentId: record.id, revision: record.revision,
      format: record.format, parseMode: record.parseMode, sourceText, headings,
    }, {
      ...options.chunk, signal: options.signal,
      onProgress(processedChars, totalChars) {
        report(options, { stage: "chunking", bindingId: binding.id, processedChars, totalChars });
      },
    });
    checkAbort(options.signal);
    const saved = await saveSmartDocumentChunks(scope, binding.id, chunks, options.signal);
    const result = reference(saved, binding);
    report(options, { stage: "ready", bindingId: binding.id, processedChars: saved.charCount, totalChars: saved.charCount });
    return result;
  } catch (error) {
    const message = options.signal?.aborted
      ? "文档处理已停止，原文已保存，可以重新分块。"
      : error instanceof Error ? error.message : "文档分块失败，请重试。";
    try { await markSmartDocumentIndexingFailed(scope, binding.id, message); }
    catch { /* 保留原始异常，不把保存状态误报为完成 */ }
    throw new SmartDocumentImportError(message, binding.id, error);
  }
}

export async function importSmartDocument(
  scope: SmartDocumentScope, file: File, options: SmartDocumentImportOptions = {},
): Promise<SmartDocumentReference> {
  scope = { ...scope };
  requireScope(scope);
  checkAbort(options.signal);
  report(options, { stage: "parsing" });
  const parsed = await parseSmartDocument(file, { ...options.parse, signal: options.signal });
  checkAbort(options.signal);
  report(options, { stage: "saving", totalChars: parsed.sourceText.length });
  checkAbort(options.signal);
  const { record, binding } = await saveSmartDocument({
    file: parsed.file, name: parsed.name, format: parsed.format,
    sourceText: parsed.sourceText, parseMode: parsed.parseMode,
    warnings: parsed.warnings, scope, mode: "auto",
  });
  // 保存事务结束后先告知界面编号，即使此时取消也能找到原文。
  report(options, { stage: "saving", bindingId: binding.id, totalChars: record.charCount });
  return finishImport(scope, record, binding, parsed.sourceText, parsed.headings, options);
}

// 复用已保存原文，不重复导入同一份文件。
export async function resumeSmartDocumentImport(
  scope: SmartDocumentScope, bindingId: string, options: SmartDocumentImportOptions = {},
): Promise<SmartDocumentReference> {
  scope = { ...scope };
  requireScope(scope);
  checkAbort(options.signal);
  const binding = (await listSmartDocumentBindings(scope)).find(item => item.id === bindingId);
  if (!binding) throw new Error("当前会话没有启用这份文档。");
  const record = await getSmartDocumentRecord(scope, bindingId);
  if (record.status === "ready") {
    const result = reference(record, binding);
    report(options, { stage: "ready", bindingId, processedChars: record.charCount, totalChars: record.charCount });
    return result;
  }
  const source = await getSmartDocumentSource(scope, bindingId);
  checkAbort(options.signal);
  let headings: SmartDocumentHeading[] = [];
  if (record.format === "docx") {
    report(options, { stage: "parsing", bindingId });
    const original = new File([source.originalFile], record.name, { type: record.mimeType });
    const parsed = await parseSmartDocument(original, { ...options.parse, signal: options.signal });
    if (parsed.sourceText !== source.sourceText) {
      throw new Error("Word 重新解析结果与已保存原文不同，已停止恢复，原文仍保留。");
    }
    headings = parsed.headings;
  }
  return finishImport(scope, record, binding, source.sourceText, headings, options);
}
