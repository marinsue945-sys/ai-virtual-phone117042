/** 智能文档系统：浏览器本地解析 */
import JSZip from "jszip";
import type { SmartDocumentFormat, SmartDocumentParseMode } from "./document-types";

export interface SmartDocumentHeading {
  start: number;
  end: number;
  level: number;
  title: string;
}

export interface SmartDocumentParseOptions {
  signal?: AbortSignal;
  allowInvalidJsonAsText?: boolean;
  textEncoding?: "utf-8" | "utf-16le" | "utf-16be" | "gb18030";
  workingMemoryBytes?: number;
}

export interface ParsedSmartDocument {
  file: File;
  name: string;
  format: SmartDocumentFormat;
  sourceText: string;
  parseMode: SmartDocumentParseMode;
  warnings: string[];
  headings: SmartDocumentHeading[];
}

export class SmartDocumentJsonError extends Error {
  readonly code = "INVALID_JSON";
  constructor() {
    super("JSON 格式不正确。可以选择按普通文本读取，原始文件不会被修改。");
    this.name = "SmartDocumentJsonError";
  }
}

const MiB = 1024 * 1024;
const READ_BLOCK = 256 * 1024;

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("已取消文档读取。", "AbortError");
  }
}

function getMemoryBudget(options: SmartDocumentParseOptions): number {
  const configured = options.workingMemoryBytes;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return configured;
  }
  const memory = typeof navigator !== "undefined"
    ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
    : undefined;
  return typeof memory === "number" && memory > 0
    ? memory * 1024 * MiB / 16
    : 128 * MiB;
}

function checkMemory(estimatedBytes: number, budget: number): void {
  if (estimatedBytes > budget) {
    throw new Error("预计解析内存超过当前安全预算，已停止处理，未截断文档。请尝试释放内存或使用内存更充足的设备。");
  }
}

function detectFormat(name: string): SmartDocumentFormat {
  const ext = name.split(".").pop()?.toLowerCase();
  if (name.includes(".") && (ext === "txt" || ext === "md" || ext === "docx" || ext === "json")) {
    return ext;
  }
  throw new Error("暂时只支持 TXT、MD、DOCX 和 JSON 文件。");
}

function detectEncoding(bytes: Uint8Array, fallback = "utf-8"): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  return fallback;
}

async function readPlainText(file: File, budget: number, options: SmartDocumentParseOptions): Promise<string> {
  checkMemory(file.size * 4, budget);
  checkAbort(options.signal);
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const encoding = detectEncoding(head, options.textEncoding);
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  const parts: string[] = [];
  let charCount = 0;
  for (let offset = 0; offset < file.size; offset += READ_BLOCK) {
    checkAbort(options.signal);
    const bytes = await file.slice(offset, offset + READ_BLOCK).arrayBuffer();
    checkAbort(options.signal);
    let text: string;
    try {
      text = decoder.decode(bytes, { stream: true });
    } catch {
      throw new Error("文档文字编码无法正确识别。请使用 UTF-8 或选择正确的文字编码后重试。");
    }
    charCount += text.length;
    checkMemory(charCount * 6, budget);
    parts.push(text);
  }
  try {
    parts.push(decoder.decode());
  } catch {
    throw new Error("文档末尾文字编码不完整，无法完整读取。");
  }
  checkAbort(options.signal);
  return parts.join("");
}

// JSZip 3.10.1 提供此方法，但其 ZipObject 类型声明未包含它。
async function readWordXml(entry: JSZip.JSZipObject, fileSize: number, budget: number, signal?: AbortSignal): Promise<string> {
  checkAbort(signal);
  const stream = (entry as JSZip.JSZipObject & {
    internalStream(type: "uint8array"): JSZip.JSZipStreamHelper<Uint8Array>;
  }).internalStream("uint8array");
  return new Promise<string>((resolve, reject) => {
    const parts: Uint8Array[] = [];
    let total = 0;
    let finished = false;
    function cleanup() {
      signal?.removeEventListener("abort", onAbort);
    }
    function fail(error: unknown) {
      if (finished) return;
      finished = true;
      stream.pause();
      parts.length = 0;
      cleanup();
      reject(error);
    }
    function onAbort() {
      fail(new DOMException("已取消文档读取。", "AbortError"));
    }
    stream.on("data", (bytes) => {
      if (finished) return;
      try {
        checkAbort(signal);
        total += bytes.byteLength;
        checkMemory(fileSize * 3 + total * 24, budget);
        parts.push(bytes);
      } catch (error) {
        fail(error);
      }
    }).on("error", fail).on("end", () => {
      if (finished) return;
      try {
        checkAbort(signal);
        const all = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          all.set(part, offset);
          offset += part.byteLength;
        }
        const fallback = all[0] === 0x3c && all[1] === 0 ? "utf-16le"
          : all[0] === 0 && all[1] === 0x3c ? "utf-16be" : "utf-8";
        const xml = new TextDecoder(detectEncoding(all, fallback), { fatal: true }).decode(all);
        finished = true;
        parts.length = 0;
        cleanup();
        resolve(xml);
      } catch (error) {
        fail(error);
      }
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else stream.resume();
  });
}

function getParagraphText(paragraph: Element, ns: string): string {
  const walker = paragraph.ownerDocument.createTreeWalker(paragraph, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const element = node as Element;
      if (element.namespaceURI === ns && ["p", "pPr", "rPr", "del", "moveFrom"].includes(element.localName)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node as Element;
    if (element.namespaceURI !== ns) continue;
    switch (element.localName) {
      case "t": parts.push(element.textContent ?? ""); break;
      case "tab": parts.push("\t"); break;
      case "br": case "cr": parts.push("\n"); break;
      case "noBreakHyphen": parts.push("\u2011"); break;
      case "softHyphen": parts.push("\u00ad"); break;
    }
  }
  return parts.join("");
}

function getHeadingLevel(paragraph: Element, ns: string): number | null {
  const properties = Array.from(paragraph.children).find(el => el.namespaceURI === ns && el.localName === "pPr");
  if (!properties) return null;
  const outline = properties.getElementsByTagNameNS(ns, "outlineLvl").item(0)?.getAttributeNS(ns, "val");
  if (outline && /^[0-8]$/.test(outline)) return Number(outline) + 1;
  const style = properties.getElementsByTagNameNS(ns, "pStyle").item(0)?.getAttributeNS(ns, "val") ?? "";
  const match = /^(?:heading|标题)\s*([1-9])$/i.exec(style);
  return match ? Number(match[1]) : null;
}

async function readDocx(file: File, budget: number, options: SmartDocumentParseOptions): Promise<{ sourceText: string; headings: SmartDocumentHeading[]; warnings: string[] }> {
  checkMemory(file.size * 3, budget);
  checkAbort(options.signal);
  const bytes = await file.arrayBuffer();
  checkAbort(options.signal);
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (error) {
    throw new Error("Word 文件损坏、受密码保护或使用了不支持的压缩格式。", { cause: error });
  }
  checkAbort(options.signal);
  const entry = zip.file("word/document.xml");
  if (!entry || !zip.file("[Content_Types].xml")) throw new Error("无法识别有效的 Word 文档正文。");
  const xml = await readWordXml(entry, file.size, budget, options.signal);
  if (/<!DOCTYPE/i.test(xml)) throw new Error("Word 正文包含不支持的 XML 声明，已停止解析。");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagNameNS("*", "parsererror").length) throw new Error("Word 文档正文解析失败。");
  const ns = doc.documentElement.namespaceURI;
  if (!ns || !["http://schemas.openxmlformats.org/wordprocessingml/2006/main", "http://purl.oclc.org/ooxml/wordprocessingml/main"].includes(ns)) throw new Error("不支持的 Word 正文结构。");
  const body = doc.getElementsByTagNameNS(ns, "body").item(0);
  if (!body) throw new Error("Word 文档缺少正文。");
  const paragraphs = body.getElementsByTagNameNS(ns, "p");
  const parts: string[] = [];
  const headings: SmartDocumentHeading[] = [];
  let offset = 0;
  for (let i = 0; i < paragraphs.length; i++) {
    if (i % 256 === 0) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      checkAbort(options.signal);
    }
    const p = paragraphs[i];
    let removed = false;
    for (let parent = p.parentElement; parent && parent !== body; parent = parent.parentElement) {
      if (parent.namespaceURI === ns && ["del", "moveFrom"].includes(parent.localName)) { removed = true; break; }
    }
    if (removed) continue;
    const text = getParagraphText(p, ns);
    if (parts.length) offset++;
    const level = getHeadingLevel(p, ns);
    if (level !== null && text.trim()) headings.push({ start: offset, end: offset + text.length, level, title: text });
    parts.push(text);
    offset += text.length;
  }
  checkAbort(options.signal);
  const warnings = ["Word 已提取正文段落和表格中的文字；原始文件保留完整排版，本次文字提取不等同于完整排版还原。"];
  if (Object.keys(zip.files).some(name => /^word\/(?:header|footer|footnotes|endnotes|comments|media\/|embeddings\/|charts\/|diagrams\/)/i.test(name)) || body.getElementsByTagNameNS(ns, "drawing").length || body.getElementsByTagNameNS(ns, "altChunk").length) {
    warnings.push("检测到图片、附件、页眉页脚、批注或脚注等附加内容。本次仅提取主文档文字，附加内容保留在原文件中，未纳入阅读。");
  }
  if (body.getElementsByTagNameNS(ns, "del").length || body.getElementsByTagNameNS(ns, "moveFrom").length) warnings.push("Word 修订中的已删除文字未纳入阅读，原文件仍完整保留。");
  return { sourceText: parts.join("\n"), headings, warnings };
}

export async function parseSmartDocument(file: File, options: SmartDocumentParseOptions = {}): Promise<ParsedSmartDocument> {
  checkAbort(options.signal);
  if (!file.size) throw new Error("不能读取空文件。");
  const format = detectFormat(file.name);
  const budget = getMemoryBudget(options);
  let sourceText: string;
  let parseMode: SmartDocumentParseMode;
  let warnings: string[] = [];
  let headings: SmartDocumentHeading[] = [];
  if (format === "docx") {
    const result = await readDocx(file, budget, options);
    ({ sourceText, headings, warnings } = result);
    parseMode = "word";
  } else {
    sourceText = await readPlainText(file, budget, options);
    parseMode = format === "md" ? "markdown" : "text";
    if (format === "json") {
      checkMemory(sourceText.length * 12, budget);
      try {
        JSON.parse(sourceText.replace(/^\uFEFF/, ""));
        parseMode = "structured-json";
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        if (!options.allowInvalidJsonAsText) throw new SmartDocumentJsonError();
        parseMode = "json-text-fallback";
        warnings.push("JSON 格式不正确，已根据用户选择按普通文本读取，未修改原文。");
      }
    }
  }
  checkAbort(options.signal);
  if (!/\S/u.test(sourceText)) throw new Error("没有读取到有效的文字内容。");
  return { file, name: file.name, format, sourceText, parseMode, warnings, headings };
}
