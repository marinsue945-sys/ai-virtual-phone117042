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
export const SMART_DOCUMENT_DB_VERSION = 1;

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

    this.version(SMART_DOCUMENT_DB_VERSION).stores({
      documents: "id, status, format, updatedAt",

      sources: "[documentId+revision]",

      chunks:
        "id, documentId, [documentId+revision], &[documentId+revision+index]",

      bindings:
        "id, documentId, scopeKey, &[scopeKey+documentId]",

      readingJobs:
        "id, documentId, bindingId, status, updatedAt",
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
