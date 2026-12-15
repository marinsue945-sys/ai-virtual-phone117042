
"use client";

import { useEffect, useRef, useState } from "react";
import { Paperclip } from "lucide-react";
import JSZip from "jszip";

async function readDocument(file: File): Promise<string> {
    const ext = file.name.split(".").pop()?.toLowerCase();

    if (file.size > 2 * 1024 * 1024) {
        throw new Error("文件过大，请选择 2MB 以内的文档。");
    }

    let text = "";

   if (ext === "txt" || ext === "md" || ext === "json") {
        text = await file.text();
    } else if (ext === "docx") {
        const zip = await JSZip.loadAsync(
            await file.arrayBuffer()
        );

        const entry = zip.file("word/document.xml");

        if (!entry) {
            throw new Error("无法读取 Word 文档正文。");
        }

        const xml = await entry.async("string");

        const doc = new DOMParser().parseFromString(
            xml,
            "application/xml"
        );

        if (doc.querySelector("parsererror")) {
            throw new Error("Word 文档解析失败。");
        }

        const paragraphs = Array.from(
            doc.getElementsByTagNameNS("*", "p")
        );

        text = paragraphs.map(p =>
            Array.from(
                p.getElementsByTagNameNS("*", "t")
            ).map(t => t.textContent || "").join("")
        ).join("\n");
    } else {
        throw new Error("暂时只支持 TXT、MD、DOCX 和 JSON 文件。");
    }

    text = text.trim();

    if (!text) {
        throw new Error("没有读取到有效的文字内容。");
    }

    if (text.length > 12000) {
        throw new Error(
            "文档超过 12000 字符，请分段后再导入。"
        );
    }

    return text;
}

type DocumentPickerProps = {
  onRead: (text: string) => void;
  onSmartDocumentFile?: (file: File) => void | Promise<void>;
  disabled?: boolean;
};

export function DocumentPicker({
  onRead,
  onSmartDocumentFile,
  disabled = false,
}: DocumentPickerProps) {
    const fileRef = useRef<HTMLInputElement>(null);
    const aliveRef = useRef(true);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    async function handleFile(file: File) {
        setBusy(true);

           try {
      // 小卷与剧情可以通过独立入口接收完整文件，
      // 后续交由智能文档系统解析、保存及自动分块。
      if (onSmartDocumentFile) {
        if (!aliveRef.current) return;
        await onSmartDocumentFile(file);
        return;
      }

      // 其他场景继续使用原有的文档读取方式。
      const text = await readDocument(file);

      if (!aliveRef.current) return;

            const content =
                "\n\n【参考文档：" + file.name + "】\n" +
                text +
                "\n【参考文档结束】\n\n";

            onRead(content);

        } catch (error) {
            if (aliveRef.current) {
                alert(
                    error instanceof Error
                        ? error.message
                        : "文档读取失败"
                );
            }
        } finally {
            if (aliveRef.current) {
                setBusy(false);
            }
        }
    }

    return (
        <>
            <input
                ref={fileRef}
                type="file"
                accept=".txt,.md,.docx,.json,application/json"
                style={{ display: "none" }}
                onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void handleFile(file);
                }}
            />

            <button
                type="button"
                className="ui-bare-btn"
                disabled={busy || disabled}
                title={busy ? "正在读取" : "读取文档"}
                aria-label="读取文档"
                onClick={() => fileRef.current?.click()}
                style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    padding: "6px",
                    flexShrink: 0,
                    color: "inherit",
                    opacity: busy || disabled ? 0.4 : 1,
                }}
            >
                {busy ? "…" : <Paperclip size={21} />}
            </button>
        </>
    );
}
