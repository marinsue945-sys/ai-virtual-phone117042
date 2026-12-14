/** 智能文档：本地关键词索引与 BM25 相关性评分。 */
import type { SmartDocumentChunk } from "./document-types";

export const SMART_DOCUMENT_INDEX_VERSION = 1;

export interface SmartDocumentIndexPosting {
  documentId: string;
  revision: number;
  indexVersion: number;
  chunkIndex: number;
  term: string;
  bodyFrequency: number;
  metadataFrequency: number;
  bodyLength: number;
}

export interface SmartDocumentIndexedChunk {
  bodyLength: number;
  postings: SmartDocumentIndexPosting[];
}

export interface SmartDocumentIndexStats {
  documentId: string;
  revision: number;
  indexVersion: number;
  chunkCount: number;
  totalBodyLength: number;
}

export interface SmartDocumentSearchTerm {
  term: string;
  weight: number;
  primary: boolean;
}

export interface SmartDocumentSearchHit {
  documentId: string;
  revision: number;
  chunkIndex: number;
  score: number;
  matchedTerms: number;
  matchedPrimaryTerms: number;
  contextOnly: boolean;
}

const STOP = new Set([
  "的", "了", "是", "在", "和", "与", "你", "我", "他", "她", "它",
  "我们", "你们", "他们", "她们", "这个", "那个", "什么", "怎么",
  "一下", "请问", "是否", "可以", "如何", "因为", "所以",
  "a", "an", "the", "is", "are", "of", "to", "and", "or", "in",
  "you", "i", "it", "he", "she", "we", "they", "what", "how",
]);

let segmenter: Intl.Segmenter | null = null;
try {
  if (typeof Intl.Segmenter === "function") {
    segmenter = new Intl.Segmenter("zh", { granularity: "word" });
  }
} catch { /* 不支持中文分词时仍可使用字组索引。 */ }

// 只处理索引用的副本，不改变原始 JSON 或片段内容。
function decodeJsonEscapes(text: string): string {
  return text.replace(/\\(?:u([\da-fA-F]{4})|["\\/bfnrt])/g, (escape, hex?: string) => {
    if (hex) return String.fromCharCode(parseInt(hex, 16));
    const chars: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
    return chars[escape[1]] ?? escape[1];
  });
}

// w: 词语；b: 中文双字；t: 中文三字；h: 单个汉字。
function collectTerms(text: string, query: boolean, add: (term: string) => void): void {
  const normalized = text.normalize("NFKC").toLowerCase();
  const emit = (prefix: string, value: string) => {
    if (value && !STOP.has(value)) add(`${prefix}:${value}`);
  };
  for (const match of normalized.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
    for (const part of match[0].matchAll(/\p{Script=Han}+|[^\p{Script=Han}]+/gu)) {
      const run = part[0];
      if (/^\p{Script=Han}/u.test(run)) {
        const chars = Array.from(run);
        for (let i = 0; i < chars.length; i++) {
          if (!query || chars.length === 1) emit("h", chars[i]);
          if (i + 1 < chars.length) emit("b", chars[i] + chars[i + 1]);
          if (i + 2 < chars.length) emit("t", chars[i] + chars[i + 1] + chars[i + 2]);
        }
        if (segmenter) {
          for (const word of segmenter.segment(run)) {
            if (word.isWordLike && Array.from(word.segment).length > 1 && word.segment.length <= 96) emit("w", word.segment);
          }
        }
      } else {
        // 特别长的连续标识符只拆分索引词，不拆改原文。
        const chars = Array.from(run);
        for (let i = 0; i < chars.length; i += 48) emit("w", chars.slice(i, i + 48).join(""));
      }
    }
  }
}

// 每次只索引一个片段。数据库接入后可以逐页生成并保存。
export function indexSmartDocumentChunk(chunk: SmartDocumentChunk): SmartDocumentIndexedChunk {
  const frequencies = new Map<string, number>();
  const metadata = new Set<string>();
  let bodyLength = 0;
  const body = chunk.jsonPaths.length ? decodeJsonEscapes(chunk.text) : chunk.text;
  collectTerms(body, false, term => {
    frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    bodyLength++;
  });
  const labels = new Set([chunk.title ?? "", ...chunk.headingPath, ...chunk.jsonPaths.map(decodeJsonEscapes)]);
  for (const label of labels) collectTerms(label, false, term => metadata.add(term));
  const terms = new Set([...frequencies.keys(), ...metadata]);
  const length = Math.max(1, bodyLength);
  return {
    bodyLength: length,
    postings: Array.from(terms, term => ({
      documentId: chunk.documentId, revision: chunk.revision,
      indexVersion: SMART_DOCUMENT_INDEX_VERSION, chunkIndex: chunk.index,
      term, bodyFrequency: frequencies.get(term) ?? 0,
      metadataFrequency: metadata.has(term) ? 1 : 0, bodyLength: length,
    })),
  };
}

// 当前消息优先；近期聊天、角色名称、别名等作为辅助线索。
export function createSmartDocumentSearchTerms(query: string, hints: readonly string[] = []): SmartDocumentSearchTerm[] {
  const terms = new Map<string, SmartDocumentSearchTerm>();
  function include(text: string, primary: boolean): void {
    collectTerms(text, true, term => {
      const base = term.startsWith("w:") ? 1.6 : term.startsWith("t:") ? 1.4 : term.startsWith("b:") ? 1 : 0.55;
      const weight = base * (primary ? 1 : 0.35);
      const existing = terms.get(term);
      if (!existing || weight > existing.weight) terms.set(term, { term, weight, primary });
    });
  }
  include(query, true);
  for (const hint of hints) include(hint, false);
  return [...terms.values()];
}

interface Score {
  score: number;
  matchedTerms: number;
  matchedPrimaryTerms: number;
}

// 按文档和版本单独评分。每次只接收一个检索词的命中记录，
// 不需要读取整份正文，也不需要把所有索引加载到内存。
export class SmartDocumentSearchScorer {
  private readonly stats: SmartDocumentIndexStats;
  private readonly scores = new Map<number, Score>();
  private readonly seen = new Set<string>();

  constructor(stats: SmartDocumentIndexStats) {
    if (stats.indexVersion !== SMART_DOCUMENT_INDEX_VERSION || !stats.documentId ||
        !Number.isSafeInteger(stats.revision) || stats.revision < 1 ||
        !Number.isSafeInteger(stats.chunkCount) || stats.chunkCount < 1 ||
        !Number.isSafeInteger(stats.totalBodyLength) || stats.totalBodyLength < stats.chunkCount) {
      throw new Error("文档检索索引统计无效，需要重新建立索引。");
    }
    this.stats = { ...stats };
  }

  addTerm(query: SmartDocumentSearchTerm, rows: readonly SmartDocumentIndexPosting[]): void {
    if (this.seen.has(query.term)) throw new Error("检索词重复评分。");
    if (!Number.isFinite(query.weight) || query.weight <= 0 || rows.length > this.stats.chunkCount) {
      throw new Error("文档检索参数无效。");
    }
    const indices = new Set<number>();
    // 先校验整批，防止误用其他文档、版本或重复的索引记录。
    for (const row of rows) {
      if (row.documentId !== this.stats.documentId || row.revision !== this.stats.revision ||
          row.indexVersion !== this.stats.indexVersion || row.term !== query.term ||
          !Number.isSafeInteger(row.chunkIndex) || row.chunkIndex < 0 || row.chunkIndex >= this.stats.chunkCount ||
          !Number.isSafeInteger(row.bodyLength) || row.bodyLength < 1 ||
          !Number.isSafeInteger(row.bodyFrequency) || row.bodyFrequency < 0 || row.bodyFrequency > row.bodyLength ||
          (row.metadataFrequency !== 0 && row.metadataFrequency !== 1) ||
          row.bodyFrequency + row.metadataFrequency === 0 || indices.has(row.chunkIndex)) {
        throw new Error("文档索引记录不匹配或不完整。");
      }
      indices.add(row.chunkIndex);
    }
    this.seen.add(query.term);
    if (!rows.length) return;
    const n = this.stats.chunkCount;
    const df = rows.length;
    const average = this.stats.totalBodyLength / n;
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    const k = 1.2, b = 0.75;
    for (const row of rows) {
      const tf = row.bodyFrequency + 2.5 * row.metadataFrequency;
      const score = query.weight * idf * tf * (k + 1) /
        (tf + k * (1 - b + b * row.bodyLength / average));
      const current = this.scores.get(row.chunkIndex) ?? { score: 0, matchedTerms: 0, matchedPrimaryTerms: 0 };
      current.score += score;
      current.matchedTerms++;
      if (query.primary) current.matchedPrimaryTerms++;
      this.scores.set(row.chunkIndex, current);
    }
  }

  // 没有词语命中时返回空数组，不伪造相关原文。
  results(limit = 12): SmartDocumentSearchHit[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("检索结果数量无效。");
    return Array.from(this.scores, ([chunkIndex, value]) => ({
      documentId: this.stats.documentId, revision: this.stats.revision, chunkIndex,
      ...value, contextOnly: value.matchedPrimaryTerms === 0,
    })).sort((a, b) => Number(a.contextOnly) - Number(b.contextOnly) || b.score - a.score || a.chunkIndex - b.chunkIndex).slice(0, limit);
  }
}
