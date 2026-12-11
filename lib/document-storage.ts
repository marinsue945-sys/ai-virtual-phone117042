/**
 * 智能文档系统：独立本地数据库
 *
 * 使用浏览器 IndexedDB 保存原始文件、完整正文、
 * 文档片段、会话关联及阅读任务。
 *
 * 不修改原有小手机数据库，不调用外部 API。
 */

import Dexie from "dexie";

import type {
  SmartDocumentFormat,
  SmartDocumentMode,
  SmartDocumentParseMode,
  SmartDocumentScope,
  SmartDocumentRecord,
  SmartDocumentSource,
  SmartDocumentChunk,
  SmartDocumentBinding,
  SmartDocumentReadingJob,
} from "./document-types";

// 数据库名称及版本
export const SMART_DOCUMENT_DB_NAME = "AiPhoneDocumentDB";
export const SMART_DOCUMENT_DB_VERSION = 2;

// 带有会话索引的内部关联记录
interface StoredDocumentBinding extends SmartDocumentBinding {
  scopeKey: string;
}

// 保存新文档时需要提供的数据
export interface SaveSmartDocumentInput {
  file: Blob;
  name: string;
  format: SmartDocumentFormat;
  sourceText: string;
  parseMode: SmartDocumentParseMode;
  scope: SmartDocumentScope;
  mode?: SmartDocumentMode;
  warnings?: string[];
}

// 智能文档专用数据库
class SmartDocumentDatabase extends Dexie {
  documents!: Dexie.Table<SmartDocumentRecord, string>;

  sources!: Dexie.Table<
    SmartDocumentSource,
    [string, number]
  >;

  chunks!: Dexie.Table<SmartDocumentChunk, string>;

  bindings!: Dexie.Table<StoredDocumentBinding, string>;

  readingJobs!: Dexie.Table<
    SmartDocumentReadingJob,
    string
  >;

  constructor() {
    super(SMART_DOCUMENT_DB_NAME);

        this.version(1).stores({
      documents: "id, status, format, updatedAt",

      sources: "[documentId+revision]",

      chunks:
        "id, documentId, [documentId+revision], &[documentId+revision+index]",

      bindings:
        "id, documentId, scopeKey, &[scopeKey+documentId]",

      readingJobs:
        "id, documentId, bindingId, status, updatedAt",
    });

    this.version(2).stores({
      analysisResults: "[jobId+key], jobId",
    });
  }
}

// 仅在浏览器中按需创建数据库实例
let documentDb: SmartDocumentDatabase | null = null;

function getDocumentDatabase(): SmartDocumentDatabase {
  if (
    typeof window === "undefined" ||
    typeof indexedDB === "undefined"
  ) {
    throw new Error(
      "当前环境不支持本地文档数据库。"
    );
  }

  if (!documentDb) {
    documentDb = new SmartDocumentDatabase();
  }

  return documentDb;
}

// 生成独立且不重复使用的记录编号
function createDocumentId(prefix: string): string {
  if (typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }

  const bytes = crypto.getRandomValues(
    new Uint8Array(16)
  );

  const randomId = Array.from(bytes)
    .map((value) =>
      value.toString(16).padStart(2, "0")
    )
    .join("");

  return `${prefix}-${randomId}`;
}

// 生成会话隔离索引
// 使用数组序列化避免普通字符串拼接产生冲突
export function createDocumentScopeKey(
  scope: SmartDocumentScope
): string {
  const supportedApps = [
    "online",
    "offline",
    "story",
    "mascot",
  ];

  if (
    !supportedApps.includes(scope.app) ||
    typeof scope.conversationId !== "string" ||
    !scope.conversationId.trim()
  ) {
    throw new Error(
      "文档缺少有效的会话归属。"
    );
  }

  if (
    scope.characterId !== null &&
    (
      typeof scope.characterId !== "string" ||
      !scope.characterId.trim()
    )
  ) {
    throw new Error(
      "文档角色归属无效。"
    );
  }

  return JSON.stringify([
    scope.app,
    scope.conversationId,
    scope.characterId,
  ]);
}

// 检查是否属于当前会话
function isBindingInScope(
  binding: StoredDocumentBinding,
  scope: SmartDocumentScope
): boolean {
  const expectedKey = createDocumentScopeKey(scope);

  return (
    binding.scopeKey === expectedKey &&
    createDocumentScopeKey(binding.scope) === expectedKey
  );
}

// 将存储异常转换为明确的用户提示
function normalizeDocumentStorageError(
  error: unknown
): Error {
  const detail = error as {
    name?: string;
    inner?: {
      name?: string;
    };
  } | null;

  if (
    detail?.name === "QuotaExceededError" ||
    detail?.inner?.name === "QuotaExceededError"
  ) {
    return new Error(
      "浏览器本地存储空间不足，无法完整保存文档。本次保存未成功，请释放存储空间后重试。",
      { cause: error }
    );
  }

  if (
    detail?.name === "SecurityError" ||
    detail?.name === "MissingAPIError"
  ) {
    return new Error(
      "浏览器当前不允许使用本地文档数据库，请检查浏览器设置。",
      { cause: error }
    );
  }

  if (error instanceof Error) {
    return error;
  }

  return new Error(
    "本地文档保存或读取失败。",
    { cause: error }
  );
}

// 检查本地文档数据库是否可用
export async function initializeSmartDocumentStorage():
  Promise<void> {
  try {
    await getDocumentDatabase().open();
  } catch (error) {
    throw normalizeDocumentStorageError(error);
  }
}

// 获取当前网站的存储使用情况
// 注意：这是整个网站的存储估算，并非文档专用配额
export async function getSmartDocumentStorageEstimate():
  Promise<{
    usageBytes: number | null;
    quotaBytes: number | null;
    availableBytes: number | null;
  }> {
  if (
    typeof navigator === "undefined" ||
    !navigator.storage ||
    typeof navigator.storage.estimate !== "function"
  ) {
    return {
      usageBytes: null,
      quotaBytes: null,
      availableBytes: null,
    };
  }

  try {
    const estimate = await navigator.storage.estimate();

    const usage = estimate.usage ?? null;
    const quota = estimate.quota ?? null;

    return {
      usageBytes: usage,
      quotaBytes: quota,
      availableBytes:
        usage !== null && quota !== null
          ? Math.max(0, quota - usage)
          : null,
    };
  } catch {
    return {
      usageBytes: null,
      quotaBytes: null,
      availableBytes: null,
    };
  }
}

// 完整保存新文档
// 使用同一个数据库事务，避免只保存了部分数据
export async function saveSmartDocument(
  input: SaveSmartDocumentInput
): Promise<{
  record: SmartDocumentRecord;
  binding: SmartDocumentBinding;
}> {
  if (!input.name.trim()) {
    throw new Error("文档名称不能为空。");
  }

  if (
    !(input.file instanceof Blob) ||
    input.file.size === 0
  ) {
    throw new Error("不能保存空文件。");
  }

  if (
    typeof input.sourceText !== "string" ||
    !/\S/u.test(input.sourceText)
  ) {
    throw new Error("文档中没有可读取的正文。");
  }

  const supportedFormats = [
    "txt",
    "md",
    "docx",
    "json",
  ];

  if (!supportedFormats.includes(input.format)) {
    throw new Error("不支持的文档格式。");
  }

  const scopeKey = createDocumentScopeKey(input.scope);
  const now = Date.now();

  const record: SmartDocumentRecord = {
    id: createDocumentId("doc"),
    schemaVersion: 1,
    revision: 1,
    name: input.name,
    format: input.format,
    mimeType:
      input.file.type || "application/octet-stream",
    sizeBytes: input.file.size,
    charCount: input.sourceText.length,
    chunkCount: 0,
    status: "indexing",
    parseMode: input.parseMode,
    warnings: [...(input.warnings ?? [])],
    createdAt: now,
    updatedAt: now,
  };

  const source: SmartDocumentSource = {
    documentId: record.id,
    revision: record.revision,
    originalFile: input.file,
    sourceText: input.sourceText,
  };

  const binding: StoredDocumentBinding = {
    id: createDocumentId("binding"),
    documentId: record.id,
    scope: { ...input.scope },
    scopeKey,
    mode: input.mode ?? "auto",
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const db = getDocumentDatabase();

    await db.transaction(
      "rw",
      [db.documents, db.sources, db.bindings],
      async () => {
        // 使用 add 而非 put，防止覆盖原始文档
        await db.documents.add(record);
        await db.sources.add(source);
        await db.bindings.add(binding);
      }
    );

    return {
      record,
      binding,
    };
  } catch (error) {
    throw normalizeDocumentStorageError(error);
  }
}

// 根据会话及关联编号检查文档访问范围
async function requireDocumentBinding(
  db: SmartDocumentDatabase,
  scope: SmartDocumentScope,
  bindingId: string
): Promise<StoredDocumentBinding> {
  const binding = await db.bindings.get(bindingId);

  if (
    !binding ||
    !isBindingInScope(binding, scope)
  ) {
    throw new Error(
      "当前会话没有关联这份文档。"
    );
  }

  return binding;
}

// 查询当前会话已经启用的参考文档
export async function listSmartDocumentBindings(
  scope: SmartDocumentScope
): Promise<SmartDocumentBinding[]> {
  const db = getDocumentDatabase();
  const scopeKey = createDocumentScopeKey(scope);

  return db.bindings
    .where("scopeKey")
    .equals(scopeKey)
    .filter(
      (binding) =>
        binding.enabled &&
        isBindingInScope(binding, scope)
    )
    .toArray();
}

// 仅读取文档基本信息，不加载完整原文
export async function getSmartDocumentRecord(
  scope: SmartDocumentScope,
  bindingId: string
): Promise<SmartDocumentRecord> {
  const db = getDocumentDatabase();

  return db.transaction(
    "r",
    [db.bindings, db.documents],
    async () => {
      const binding = await requireDocumentBinding(
        db,
        scope,
        bindingId
      );

      const record = await db.documents.get(
        binding.documentId
      );

      if (!record) {
        throw new Error(
          "本地文档记录不存在或已经丢失。"
        );
      }

      return record;
    }
  );
}

// 读取完整原始文件及正文
// 用于用户主动查看原文及后续分块处理
export async function getSmartDocumentSource(
  scope: SmartDocumentScope,
  bindingId: string
): Promise<SmartDocumentSource> {
  const db = getDocumentDatabase();

  return db.transaction(
    "r",
    [db.bindings, db.documents, db.sources],
    async () => {
      const binding = await requireDocumentBinding(
        db,
        scope,
        bindingId
      );

      const record = await db.documents.get(
        binding.documentId
      );

      if (!record) {
        throw new Error(
          "本地文档记录不存在或已经丢失。"
        );
      }

      const source = await db.sources.get([
        record.id,
        record.revision,
      ]);

      if (!source) {
        throw new Error(
          "完整原文不存在，可能需要重新导入文档。"
        );
      }

      return source;
    }
  );
}
// ===== 智能文档：分块保存与按页读取 =====

function checkDocumentStorageAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("已取消文档分块保存。", "AbortError");
  }
}

// 此辅助函数必须在包含 bindings 和 documents 的事务内调用。
async function requireActiveSmartDocument(
  db: SmartDocumentDatabase,
  scope: SmartDocumentScope,
  bindingId: string,
): Promise<SmartDocumentRecord> {
  const binding = await requireDocumentBinding(db, scope, bindingId);
  if (!binding.enabled) {
    throw new Error("这份文档已停止作为当前会话的参考资料。");
  }
  const record = await db.documents.get(binding.documentId);
  if (!record) throw new Error("本地文档记录不存在。");
  return record;
}

// 按照原文位置逐片核对，不能只比较总字符数。
function validateSmartDocumentChunks(
  record: SmartDocumentRecord,
  source: SmartDocumentSource,
  chunks: readonly SmartDocumentChunk[],
  signal?: AbortSignal,
): void {
  const text = source.sourceText;
  if (
    source.documentId !== record.id ||
    source.revision !== record.revision ||
    source.originalFile.size !== record.sizeBytes ||
    text.length !== record.charCount ||
    !chunks.length
  ) {
    throw new Error("文档原文或分块信息不完整。");
  }

  let covered = 0;
  for (let i = 0; i < chunks.length; i++) {
    checkDocumentStorageAbort(signal);
    const chunk = chunks[i];
    const range = chunk.sourceRanges[0];
    if (
      chunk.documentId !== record.id ||
      chunk.revision !== record.revision ||
      chunk.index !== i ||
      chunk.id !== `${record.id}:${record.revision}:${i}` ||
      chunk.sourceRanges.length !== 1 ||
      !range ||
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 0 ||
      range.start > covered ||
      range.end <= covered ||
      range.end > text.length ||
      chunk.overlapChars !== covered - range.start ||
      chunk.text !== text.slice(range.start, range.end) ||
      !Number.isSafeInteger(chunk.estimatedTokens) ||
      chunk.estimatedTokens <= 0
    ) {
      throw new Error(`第 ${i + 1} 个文档片段未通过完整性检查，未保存分块。`);
    }
    covered = range.end;
  }
  if (covered !== text.length) {
    throw new Error("分块没有覆盖完整正文，未保存分块。");
  }
}

// 分批写入，但整个保存过程使用同一事务。
// 已就绪的分块版本保持不变，后续阅读时可再拆分请求。
export async function saveSmartDocumentChunks(
  scope: SmartDocumentScope,
  bindingId: string,
  chunks: readonly SmartDocumentChunk[],
  signal?: AbortSignal,
): Promise<SmartDocumentRecord> {
  try {
    checkDocumentStorageAbort(signal);
    const db = getDocumentDatabase();
    return await db.transaction(
      "rw",
      [db.bindings, db.documents, db.sources, db.chunks],
      async () => {
        const record = await requireActiveSmartDocument(db, scope, bindingId);
        if (record.status === "ready") {
          throw new Error("文档分块已经保存，请直接读取已有分块。");
        }
        const source = await db.sources.get([record.id, record.revision]);
        if (!source) throw new Error("完整原文不存在，请重新导入文档。");
        validateSmartDocumentChunks(record, source, chunks, signal);

        // 只处理当前尚未就绪的文档版本，不修改原始文件。
        await db.chunks.where("[documentId+revision]")
          .equals([record.id, record.revision]).delete();

        const batchSize = 32;
        for (let i = 0; i < chunks.length; i += batchSize) {
          checkDocumentStorageAbort(signal);
          await db.chunks.bulkAdd(chunks.slice(i, i + batchSize));
        }
        checkDocumentStorageAbort(signal);
        const updated: SmartDocumentRecord = {
          ...record,
          status: "ready",
          chunkCount: chunks.length,
          updatedAt: Date.now(),
        };
        delete updated.error;
        await db.documents.put(updated);
        checkDocumentStorageAbort(signal);
        return updated;
      },
    );
  } catch (error) {
    throw normalizeDocumentStorageError(error);
  }
}

// 导入流程失败时调用。保留原文，允许以后重新分块。
export async function markSmartDocumentIndexingFailed(
  scope: SmartDocumentScope,
  bindingId: string,
  message: string,
): Promise<void> {
  const db = getDocumentDatabase();
  await db.transaction("rw", [db.bindings, db.documents], async () => {
    const record = await requireActiveSmartDocument(db, scope, bindingId);
    if (record.status === "ready") return;
    await db.documents.update(record.id, {
      status: "failed",
      error: message || "文档分块处理失败。",
      updatedAt: Date.now(),
    });
  });
}

export interface SmartDocumentChunkPage {
  chunks: SmartDocumentChunk[];
  revision: number;
  totalChunks: number;
  nextIndex: number | null;
}

// 使用数据库索引按序读取，不加载完整原文或全部片段。
export async function getSmartDocumentChunksPage(
  scope: SmartDocumentScope,
  bindingId: string,
  options: { startIndex?: number; limit?: number; expectedRevision?: number } = {},
): Promise<SmartDocumentChunkPage> {
  const startIndex = options.startIndex ?? 0;
  const limit = options.limit ?? 32;
  if (!Number.isSafeInteger(startIndex) || startIndex < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 128) {
    throw new Error("文档片段分页参数无效。");
  }
  const db = getDocumentDatabase();
  return db.transaction("r", [db.bindings, db.documents, db.chunks], async () => {
    const record = await requireActiveSmartDocument(db, scope, bindingId);
    if (record.status !== "ready") throw new Error("文档分块尚未准备就绪。");
    if (options.expectedRevision !== undefined && options.expectedRevision !== record.revision) {
      throw new Error("文档版本已变化，请重新读取。");
    }
    if (startIndex > record.chunkCount) throw new Error("文档片段位置超出范围。");
    const endIndex = Math.min(startIndex + limit, record.chunkCount);
    const chunks = startIndex === endIndex ? [] : await db.chunks
      .where("[documentId+revision+index]")
      .between([record.id, record.revision, startIndex], [record.id, record.revision, endIndex], true, false)
      .toArray();
    if (chunks.length !== endIndex - startIndex || chunks.some((chunk, i) =>
      chunk.documentId !== record.id || chunk.revision !== record.revision || chunk.index !== startIndex + i
    )) {
      throw new Error("本地文档片段不完整，请重新处理文档。");
    }
    return {
      chunks,
      revision: record.revision,
      totalChunks: record.chunkCount,
      nextIndex: endIndex < record.chunkCount ? endIndex : null,
    };
  });
}


// ===== 智能文档：全文阅读任务与分析检查点 =====

export interface SmartDocumentFullReadingJob extends SmartDocumentReadingJob {
  profileKey: string;
  checkpointVersion: number;
}

export interface SmartDocumentAnalysisResult {
  jobId: string;
  key: string;
  text: string;
  createdAt: number;
}

function validReadingProfile(key: string): boolean {
  return /^[a-f0-9]{64}$/.test(key);
}

function analysisTable(db: SmartDocumentDatabase) {
  return db.table<SmartDocumentAnalysisResult, [string, string]>("analysisResults");
}

function isFullReadingJob(job: SmartDocumentReadingJob): job is SmartDocumentFullReadingJob {
  const value = job as SmartDocumentFullReadingJob;
  return job.strategy === "full" && validReadingProfile(value.profileKey) &&
    Number.isSafeInteger(value.checkpointVersion) && value.checkpointVersion >= 0;
}

function matchesReadingJob(
  job: SmartDocumentReadingJob,
  record: SmartDocumentRecord,
  scope: SmartDocumentScope,
  bindingId: string,
): job is SmartDocumentFullReadingJob {
  return isFullReadingJob(job) && job.bindingId === bindingId &&
    job.documentId === record.id && job.revision === record.revision &&
    job.totalChunks === record.chunkCount &&
    createDocumentScopeKey(job.scope) === createDocumentScopeKey(scope);
}

async function requireFullReadingJob(
  db: SmartDocumentDatabase,
  scope: SmartDocumentScope,
  bindingId: string,
  jobId: string,
): Promise<SmartDocumentFullReadingJob> {
  const record = await requireActiveSmartDocument(db, scope, bindingId);
  const job = await db.readingJobs.get(jobId);
  if (record.status !== "ready" || !job || !matchesReadingJob(job, record, scope, bindingId)) {
    throw new Error("阅读任务不存在，或不属于当前会话及文档版本。");
  }
  return job;
}

// profileKey 由后续阅读引擎根据非密钥模型配置、预算和分析协议计算。
// 不保存 API Key、请求头或包含密钥的 URL。
export async function createSmartDocumentFullReadingJob(
  scope: SmartDocumentScope,
  bindingId: string,
  instruction: string,
  profileKey: string,
): Promise<SmartDocumentFullReadingJob> {
  if (!instruction.trim() || !validReadingProfile(profileKey)) {
    throw new Error("阅读指令或模型配置标识无效。");
  }
  const db = getDocumentDatabase();
  return db.transaction("rw", [db.bindings, db.documents, db.readingJobs], async () => {
    const record = await requireActiveSmartDocument(db, scope, bindingId);
    if (record.status !== "ready" || record.chunkCount < 1) {
      throw new Error("文档分块尚未准备就绪。");
    }
    const now = Date.now();
    const job: SmartDocumentFullReadingJob = {
      id: createDocumentId("reading"),
      documentId: record.id,
      revision: record.revision,
      bindingId,
      scope: { ...scope },
      instruction,
      strategy: "full",
      status: "pending",
      totalChunks: record.chunkCount,
      completedChunkIds: [],
      failedChunkIds: [],
      requestCount: 0,
      retryCount: 0,
      createdAt: now,
      updatedAt: now,
      profileKey,
      checkpointVersion: 0,
    };
    await db.readingJobs.add(job);
    return job;
  });
}

export async function listSmartDocumentFullReadingJobs(
  scope: SmartDocumentScope,
  bindingId: string,
): Promise<SmartDocumentFullReadingJob[]> {
  const db = getDocumentDatabase();
  return db.transaction("r", [db.bindings, db.documents, db.readingJobs], async () => {
    const record = await requireActiveSmartDocument(db, scope, bindingId);
    if (record.status !== "ready") return [];
    const jobs = await db.readingJobs.where("bindingId").equals(bindingId).toArray();
    return jobs.filter((job): job is SmartDocumentFullReadingJob =>
      matchesReadingJob(job, record, scope, bindingId)
    ).sort((a, b) => b.updatedAt - a.updatedAt);
  });
}

export async function getSmartDocumentFullReadingJob(
  scope: SmartDocumentScope,
  bindingId: string,
  jobId: string,
): Promise<SmartDocumentFullReadingJob> {
  const db = getDocumentDatabase();
  return db.transaction("r", [db.bindings, db.documents, db.readingJobs], () =>
    requireFullReadingJob(db, scope, bindingId, jobId)
  );
}

function checkAnalysisKey(key: string): void {
  if (typeof key !== "string" || !key.trim() || key.length > 512) {
    throw new Error("分析结果编号无效。");
  }
}

export async function getSmartDocumentAnalysisResult(
  scope: SmartDocumentScope,
  bindingId: string,
  jobId: string,
  key: string,
): Promise<SmartDocumentAnalysisResult | undefined> {
  checkAnalysisKey(key);
  const db = getDocumentDatabase();
  const results = analysisTable(db);
  return db.transaction("r", [db.bindings, db.documents, db.readingJobs, results], async () => {
    await requireFullReadingJob(db, scope, bindingId, jobId);
    return results.get([jobId, key]);
  });
}

export interface SmartDocumentReadingCheckpoint {
  expectedVersion: number;
  status?: SmartDocumentReadingJob["status"];
  // 已完整分析的连续原文片段数量，不包含仅部分完成的片段。
  completedThrough?: number;
  failedChunkIndex?: number;
  requestDelta?: number;
  retryDelta?: number;
  result?: { key: string; text: string };
  error?: string;
}

function checkedReadingCount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("阅读进度或请求计数无效。");
  return value;
}

// 保存分析结果和阅读进度的原子操作。不能先标记已读再保存分析。
export async function saveSmartDocumentReadingCheckpoint(
  scope: SmartDocumentScope,
  bindingId: string,
  jobId: string,
  checkpoint: SmartDocumentReadingCheckpoint,
): Promise<SmartDocumentFullReadingJob> {
  const db = getDocumentDatabase();
  const results = analysisTable(db);
  try {
    return await db.transaction("rw", [db.bindings, db.documents, db.readingJobs, results], async () => {
      const job = await requireFullReadingJob(db, scope, bindingId, jobId);
      if (job.checkpointVersion !== checkpoint.expectedVersion) {
        throw new Error("阅读进度已变化，请重新读取任务状态。");
      }
      if (job.status === "completed") throw new Error("全文阅读已经完成，不允许覆盖已有结果。");
      const oldCount = job.completedChunkIds.length;
      const nextCount = checkedReadingCount(checkpoint.completedThrough ?? oldCount);
      const status = checkpoint.status ?? job.status;
      const result = checkpoint.result;
      if (nextCount < oldCount || nextCount > job.totalChunks) throw new Error("阅读进度超出有效范围。");
      if (nextCount > oldCount && result?.key !== `coverage:${oldCount}:${nextCount}`) {
        throw new Error("缺少对应的片段分析结果，不能标记为已读。");
      }
      if (result?.key.startsWith("coverage:") && nextCount === oldCount) {
        throw new Error("原文覆盖结果必须与新增已读进度同时保存。");
      }
      if (status === "completed" && (oldCount !== job.totalChunks || nextCount !== oldCount || result?.key !== "final")) {
        throw new Error("尚未完成全部片段分析及最终汇总，不能标记全文阅读完成。");
      }
      if (result?.key === "final" && status !== "completed") throw new Error("最终结果必须与全文完成状态同时保存。");
      const completed = [...job.completedChunkIds];
      for (let i = oldCount; i < nextCount; i++) completed.push(`${job.documentId}:${job.revision}:${i}`);
      const failed = new Set(job.failedChunkIds);
      for (let i = oldCount; i < nextCount; i++) failed.delete(`${job.documentId}:${job.revision}:${i}`);
      if (checkpoint.failedChunkIndex !== undefined) {
        const index = checkedReadingCount(checkpoint.failedChunkIndex);
        if (index < nextCount || index >= job.totalChunks) throw new Error("失败片段位置无效。");
        failed.add(`${job.documentId}:${job.revision}:${index}`);
      }
      const requestCount = checkedReadingCount(job.requestCount + checkedReadingCount(checkpoint.requestDelta ?? 0));
      const retryCount = checkedReadingCount(job.retryCount + checkedReadingCount(checkpoint.retryDelta ?? 0));
      if (retryCount > requestCount) throw new Error("阅读重试计数无效。");
      const updated: SmartDocumentFullReadingJob = {
        ...job,
        status,
        completedChunkIds: completed,
        failedChunkIds: [...failed],
        requestCount,
        retryCount,
        checkpointVersion: job.checkpointVersion + 1,
        updatedAt: Date.now(),
      };
      if (checkpoint.error) updated.error = checkpoint.error;
      else delete updated.error;
      if (result) {
        checkAnalysisKey(result.key);
        if (typeof result.text !== "string" || !result.text.trim()) throw new Error("AI 分析结果为空，不能保存为已完成。");
        // add 不允许覆盖同一任务中已保存的分析结果。
        await results.add({ jobId, key: result.key, text: result.text, createdAt: updated.updatedAt });
      }
      await db.readingJobs.put(updated);
      return updated;
    });
  } catch (error) {
    throw normalizeDocumentStorageError(error);
  }
}
