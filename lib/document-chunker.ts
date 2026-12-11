/** 智能文档系统：保留原文位置的自动分块 */
import type { SmartDocumentChunk, SmartDocumentFormat, SmartDocumentParseMode } from "./document-types";
import type { SmartDocumentHeading } from "./document-parser";

export interface SmartDocumentChunkInput {
  documentId: string;
  revision: number;
  format: SmartDocumentFormat;
  parseMode: SmartDocumentParseMode;
  sourceText: string;
  headings?: SmartDocumentHeading[];
}

export interface SmartDocumentChunkOptions {
  maxTokens?: number;
  overlapTokens?: number;
  workingMemoryBytes?: number;
  signal?: AbortSignal;
  onProgress?: (processedChars: number, totalChars: number) => void;
}

function abortIfNeeded(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("已取消文档分块。", "AbortError");
}

async function yieldToBrowser(signal?: AbortSignal): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  abortIfNeeded(signal);
}

// UTF-8 字节数作为保守的正文 Token 估算，不是模型的精确计数。
function charCost(cp: number): number {
  return cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
}

export function estimateSmartDocumentTokens(text: string): number {
  let total = 0;
  for (const ch of text) total += charCost(ch.codePointAt(0)!);
  return total;
}

function endWithinBudget(text: string, start: number, end: number, budget: number): number {
  let i = start;
  while (i < end) {
    const cp = text.codePointAt(i)!;
    const cost = charCost(cp);
    if (cost > budget) break;
    budget -= cost;
    i += cp > 0xffff ? 2 : 1;
  }
  return Math.min(i, end);
}

// 优先段落、换行、句末；没有自然边界时才硬切。
function naturalEnd(text: string, start: number, hardEnd: number): number {
  const min = start + Math.floor((hardEnd - start) * 0.55);
  const tail = text.slice(min, hardEnd);
  let best = -1;
  for (const pattern of [/(?:\r?\n){2,}/g, /\r?\n/g, /[。！？!?；;]+[”’」』）】]*/g, /[.!?]+(?=\s)/g, /[，、,\s]+/g]) {
    for (const match of tail.matchAll(pattern)) best = min + match.index! + match[0].length;
    if (best > start) return best;
  }
  return hardEnd;
}

function overlapStart(text: string, floor: number, end: number, budget: number): number {
  let i = end;
  while (i > floor && budget > 0) {
    let prev = i - 1;
    const code = text.charCodeAt(prev);
    if (code >= 0xdc00 && code <= 0xdfff && prev > floor) {
      const high = text.charCodeAt(prev - 1);
      if (high >= 0xd800 && high <= 0xdbff) prev--;
    }
    const cost = estimateSmartDocumentTokens(text.slice(prev, i));
    if (cost > budget) break;
    budget -= cost;
    i = prev;
  }
  return i;
}

async function findHeadings(input: SmartDocumentChunkInput, signal?: AbortSignal): Promise<SmartDocumentHeading[]> {
  if (input.headings?.length) return [...input.headings];
  const result: SmartDocumentHeading[] = [];
  let fence = "";
  let lines = 0;
  for (const match of input.sourceText.matchAll(/^[^\r\n]+/gm)) {
    if (++lines % 2048 === 0) await yieldToBrowser(signal);
    if (match[0].length > 200) continue;
    const line = match[0].trim();
    if (input.format === "md") {
      const marker = /^(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker[0] === fence[0] && marker.length >= fence.length && line === marker) fence = "";
        continue;
      }
      if (fence) continue;
    }
    const md = input.format === "md" ? /^(#{1,6})\s+(.+)$/.exec(line) : null;
    const chapter = /^(?:第[零〇一二三四五六七八九十百千万两\d]+[卷章节回部篇]|序章|楔子|终章|尾声|番外)(?:$|[\s：:、.\-]|[^\s].{0,80}$)/.test(line) && line.length <= 100;
    if (md || chapter) {
      const start = match.index!;
      result.push({ start, end: start + match[0].length, level: md ? md[1].length : /^第.*?卷/.test(line) ? 1 : 2, title: md ? md[2] : line });
    }
  }
  return result;
}

interface JsonUnit { start: number; end: number; path?: string; rank?: number }
interface JsonFrame {
  path: string;
  kind: "object" | "array";
  state: "key" | "colon" | "value" | "after";
  index: number;
  keyPath?: string;
}

async function jsonStringEnd(text: string, start: number, signal?: AbortSignal): Promise<number> {
  let lastYield = start;
  for (let i = start + 1; i < text.length; i++) {
    if (i - lastYield >= 32768) {
      await yieldToBrowser(signal);
      lastYield = i;
    }
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i + 1;
  }
  throw new Error("JSON 字符串结构不完整，无法建立索引。");
}

// 对已经通过 JSON.parse 验证的原文进行位置扫描，不重新序列化 JSON。
async function* jsonUnits(text: string, memoryBudget: number, signal?: AbortSignal): AsyncGenerator<JsonUnit> {
  const stack: JsonFrame[] = [];
  let rootStarted = false;
  let i = 0;
  let steps = 0;
  let activePathBytes = 0;
  const invalid = () => new Error("JSON 结构索引失败，请重新解析文档。");
  while (i < text.length) {
    if (++steps % 2048 === 0) await yieldToBrowser(signal);
    const start = i;
    const c = text[i];
    const frame = stack[stack.length - 1];
    let path: string | undefined;
    let rank: number | undefined;
    if (/[ \t\r\n]/.test(c) || (i === 0 && c === "\uFEFF")) {
      i++;
      while (i < text.length && /[ \t\r\n]/.test(text[i])) i++;
    } else if (c === "}" || c === "]") {
      if (!frame || (c === "}") !== (frame.kind === "object")) throw invalid();
      path = frame.path;
      activePathBytes -= frame.path.length * 2;
      stack.pop();
      i++;
      rank = stack.length;
    } else if (c === ",") {
      if (!frame || frame.state !== "after") throw invalid();
      rank = stack.length;
      frame.index++;
      frame.keyPath = undefined;
      frame.state = frame.kind === "object" ? "key" : "value";
      i++;
    } else if (frame?.state === "key") {
      if (c !== '"') throw invalid();
      i = await jsonStringEnd(text, start, signal);
      path = `${frame.path}[${text.slice(start, i)}]`;
      frame.keyPath = path;
      frame.state = "colon";
    } else if (frame?.state === "colon") {
      if (c !== ":") throw invalid();
      i++;
      frame.state = "value";
      path = frame.keyPath;
    } else {
      if (frame && frame.state !== "value") throw invalid();
      if (!frame && rootStarted) throw invalid();
      path = !frame ? "$" : frame.kind === "array" ? `${frame.path}[${frame.index}]` : frame.keyPath;
      if (!path) throw invalid();
      if (frame) frame.state = "after";
      else rootStarted = true;
      if (c === "{" || c === "[") {
        const kind = c === "{" ? "object" : "array";
        activePathBytes += path.length * 2;
        stack.push({ path, kind, state: kind === "object" ? "key" : "value", index: 0 });
        i++;
      } else {
        if (c === '"') i = await jsonStringEnd(text, start, signal);
        else {
          while (i < text.length && !/[\s,}\]]/.test(text[i])) i++;
          if (i === start) throw invalid();
        }
        rank = stack.length;
      }
    }
    if (activePathBytes + (path?.length ?? 0) * 2 > memoryBudget) throw new Error("JSON 层级索引超出安全内存预算，原文没有被截断。");
    yield { start, end: i, path, rank };
  }
  if (!rootStarted || stack.length) throw invalid();
}

export async function chunkSmartDocument(input: SmartDocumentChunkInput, options: SmartDocumentChunkOptions = {}): Promise<SmartDocumentChunk[]> {
  const max = options.maxTokens ?? 3000;
  if (!Number.isSafeInteger(max) || max < 16) throw new Error("文档单片 Token 预算过小或无效。");
  const overlap = Math.min(Math.floor(max / 4), Math.max(0, Math.floor(options.overlapTokens ?? 120)));
  if (!Number.isFinite(overlap)) throw new Error("文档重叠预算无效。");
  const deviceMemory = typeof navigator !== "undefined" ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory : undefined;
  const memoryBudget = options.workingMemoryBytes ?? (deviceMemory && deviceMemory > 0 ? deviceMemory * 1024 ** 3 / 32 : 64 * 1024 ** 2);
  if (!Number.isFinite(memoryBudget) || memoryBudget <= 0) throw new Error("文档分块内存预算无效。");
  const text = input.sourceText;
  if (!/\S/u.test(text)) throw new Error("没有可分块的文档正文。");
  const chunks: SmartDocumentChunk[] = [];
  let estimatedMemory = text.length * 2;
  let processed = 0;
  let lastYield = 0;
  function addChunk(start: number, end: number, overlapChars: number, headingPath: string[], jsonPaths: string[]): void {
    const body = text.slice(start, end);
    const estimatedTokens = estimateSmartDocumentTokens(body);
    if (end <= processed || start + overlapChars !== processed || estimatedTokens > max) throw new Error("文档分块完整性或预算检查失败。");
    estimatedMemory += body.length * 2 + 256 + [...headingPath, ...jsonPaths].reduce((sum, path) => sum + path.length * 2 + 64, 0);
    if (estimatedMemory > memoryBudget) throw new Error("文档分块超出安全内存预算，已停止处理，原文没有被截断。");
    const index = chunks.length;
    chunks.push({ id: `${input.documentId}:${input.revision}:${index}`, documentId: input.documentId, revision: input.revision, index, text: body, title: headingPath[headingPath.length - 1] ?? null, headingPath, jsonPaths, sourceRanges: [{ start, end }], estimatedTokens, overlapChars });
    processed = end;
    options.onProgress?.(processed, text.length);
  }
  async function checkpoint(): Promise<void> {
    abortIfNeeded(options.signal);
    if (processed - lastYield >= 32768) {
      lastYield = processed;
      await yieldToBrowser(options.signal);
    }
  }
  abortIfNeeded(options.signal);
  if (input.parseMode === "structured-json") {
    type Part = JsonUnit & { cost: number };
    let pending: Part[] = [];
    let cost = 0;
    let pendingPathBytes = 0;
    function flush(preferStructure: boolean): void {
      let count = pending.length;
      if (preferStructure) {
        let used = 0;
        let bestRank = Infinity;
        for (let j = 0; j < pending.length; j++) {
          const part = pending[j];
          used += part.cost;
          if (used >= max * 0.4 && part.rank !== undefined && part.rank <= bestRank) {
            bestRank = part.rank;
            count = j + 1;
          }
        }
      }
      const selected = pending.splice(0, count);
      const paths = Array.from(new Set(selected.flatMap(part => part.path === undefined ? [] : [part.path])));
      addChunk(selected[0].start, selected[selected.length - 1].end, 0, [], paths);
      for (const part of selected) {
        cost -= part.cost;
        pendingPathBytes -= (part.path?.length ?? 0) * 2 + 128;
      }
    }
    for await (const unit of jsonUnits(text, memoryBudget, options.signal)) {
      let start = unit.start;
      while (start < unit.end) {
        const hard = endWithinBudget(text, start, unit.end, max);
        const end = hard === unit.end ? hard : naturalEnd(text, start, hard);
        const part: Part = { start, end, path: unit.path, rank: end === unit.end ? unit.rank : undefined, cost: estimateSmartDocumentTokens(text.slice(start, end)) };
        while (pending.length && cost + part.cost > max) {
          flush(true);
          await checkpoint();
        }
        pendingPathBytes += (part.path?.length ?? 0) * 2 + 128;
        if (estimatedMemory + pendingPathBytes > memoryBudget) throw new Error("JSON 分块索引超出安全内存预算，原文没有被截断。");
        pending.push(part);
        cost += part.cost;
        start = end;
      }
    }
    if (pending.length) flush(false);
  } else {
    const headings = (await findHeadings(input, options.signal)).filter(h => Number.isInteger(h.start) && h.start >= 0 && h.start < text.length).sort((a, b) => a.start - b.start);
    const stack: SmartDocumentHeading[] = [];
    let sectionStart = 0;
    async function emitSection(end: number): Promise<void> {
      if (end <= sectionStart) return;
      const path = stack.map(h => h.title);
      let cursor = sectionStart;
      let start = cursor;
      while (cursor < end) {
        const hard = endWithinBudget(text, start, end, max);
        const next = hard === end ? hard : naturalEnd(text, cursor, hard);
        addChunk(start, next, cursor - start, path, []);
        start = overlapStart(text, cursor, next, overlap);
        cursor = next;
        await checkpoint();
      }
      sectionStart = end;
    }
    for (const heading of headings) {
      await emitSection(heading.start);
      while (stack.length && stack[stack.length - 1].level >= heading.level) stack.pop();
      stack.push(heading);
    }
    await emitSection(text.length);
  }
  abortIfNeeded(options.signal);
  if (processed !== text.length) throw new Error("文档原文覆盖不完整，不能标记分块完成。");
  return chunks;
}
