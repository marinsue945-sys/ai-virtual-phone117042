/**
 * 智能文档系统：基础数据类型
 *
 * 原始文件、文档片段、会话关联和阅读任务独立管理。
 * 本模块仅定义数据结构，不执行存储或 API 请求。
 */

// 支持的文档格式
export type SmartDocumentFormat =
  | "txt"
  | "md"
  | "docx"
  | "json";

// 用户选择的阅读模式
export type SmartDocumentMode =
  | "auto"
  | "full"
  | "retrieval";

// 实际执行的阅读方式
export type SmartDocumentStrategy =
  | "direct"
  | "full"
  | "retrieval";

// 文档所属的应用场景
export type SmartDocumentApp =
  | "online"
  | "offline"
  | "story"
  | "mascot";

// 会话归属，用于防止不同会话之间的文档串档
export interface SmartDocumentScope {
  app: SmartDocumentApp;
  conversationId: string;
  characterId: string | null;
}

// 本地文档处理状态
export type SmartDocumentStatus =
  | "importing"
  | "indexing"
  | "ready"
  | "failed";

// 阅读任务状态
export type SmartDocumentJobStatus =
  | "pending"
  | "running"
  | "paused"
  | "retrying"
  | "completed"
  | "failed"
  | "cancelled";

// 文档解析方式
export type SmartDocumentParseMode =
  | "text"
  | "markdown"
  | "word"
  | "structured-json"
  | "json-text-fallback";

// 文档基础信息
export interface SmartDocumentRecord {
  id: string;
  schemaVersion: number;
  revision: number;
  name: string;
  format: SmartDocumentFormat;
  mimeType: string;
  sizeBytes: number;
  charCount: number;
  chunkCount: number;
  status: SmartDocumentStatus;
  parseMode: SmartDocumentParseMode;
  warnings: string[];
  createdAt: number;
  updatedAt: number;
  error?: string;
}

// 原始文件与完整解析正文
// 原始文件不得被分块或摘要覆盖
export interface SmartDocumentSource {
  documentId: string;
  revision: number;
  originalFile: Blob;
  sourceText: string;
}

// 文档正文位置
// 使用 JavaScript 字符串的 UTF-16 偏移量
// start 包含起始位置，end 不包含结束位置
export interface SmartDocumentRange {
  start: number;
  end: number;
}

// 自动拆分后的文档片段
export interface SmartDocumentChunk {
  id: string;
  documentId: string;
  revision: number;
  index: number;
  text: string;
  title: string | null;
  headingPath: string[];
  jsonPaths: string[];
  sourceRanges: SmartDocumentRange[];
  estimatedTokens: number;
  overlapChars: number;
}

// 文档与具体会话的关联
// 只有经过明确关联的文档才能参与该会话的检索
export interface SmartDocumentBinding {
  id: string;
  documentId: string;
  scope: SmartDocumentScope;
  mode: SmartDocumentMode;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

// 聊天消息中的轻量文档引用
// 不将完整长文档重复写入聊天历史
export interface SmartDocumentReference {
  version: 1;
  documentId: string;
  revision: number;
  bindingId: string;
  name: string;
  format: SmartDocumentFormat;
  sizeBytes: number;
  charCount: number;
  chunkCount: number;
  mode: SmartDocumentMode;
}

// 文档阅读任务
export interface SmartDocumentReadingJob {
  id: string;
  documentId: string;
  revision: number;
  bindingId: string;
  scope: SmartDocumentScope;
  instruction: string;
  strategy: SmartDocumentStrategy;
  status: SmartDocumentJobStatus;
  totalChunks: number;
  completedChunkIds: string[];
  failedChunkIds: string[];
  requestCount: number;
  retryCount: number;
  createdAt: number;
  updatedAt: number;
  error?: string;
}
