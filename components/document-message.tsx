
"use client";

import { FileText, FileType, ChevronDown } from "lucide-react";

type DocumentPart =
    | { type: "text"; text: string }
    | { type: "document"; name: string; text: string };

function parseDocumentMessage(content: string): DocumentPart[] {
    const pattern =
        /【参考文档：([^】\r\n]+)】\r?\n([\s\S]*?)\r?\n【参考文档结束】/g;

    const parts: DocumentPart[] = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(content)) !== null) {
        const before = content.slice(lastIndex, match.index);

        if (before.trim()) {
            parts.push({
                type: "text",
                text: before.trim(),
            });
        }

        parts.push({
            type: "document",
            name: match[1],
            text: match[2],
        });

        lastIndex = pattern.lastIndex;
    }

    const remaining = content.slice(lastIndex);

    if (remaining.trim()) {
        parts.push({
            type: "text",
            text: remaining.trim(),
        });
    }

    return parts;
}

export function hasDocumentMessage(content: string): boolean {
    return parseDocumentMessage(content).some(
        part => part.type === "document"
    );
}

export function DocumentMessage({
    content,
}: {
    content: string;
}) {
    const parts = parseDocumentMessage(content);

    return (
        <div style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            minWidth: 0,
            maxWidth: "100%",
        }}>
            {parts.map((part, index) => {
                if (part.type === "text") {
                    return (
                        <div
                            key={index}
                            style={{
                                whiteSpace: "pre-wrap",
                                overflowWrap: "anywhere",
                                background: "#2563eb",
color: "#ffffff",
padding: "8px 12px",
borderRadius: 12,
alignSelf: "flex-end",
                            }}
                        >
                            {part.text}
                        </div>
                    );
                }

                const ext =
                    part.name.split(".").pop()?.toUpperCase()
                    || "TXT";

                const Icon =
                    ext === "DOCX" ? FileType : FileText;

                const iconColor =
                    ext === "DOCX" ? "#3974bd" :
                    ext === "MD" ? "#8874b8" :
                    "#8296a8";

                return (
                    <details
                        key={index}
                        style={{
                            width: 240,
                            maxWidth: "100%",
                            boxSizing: "border-box",
                            background: "#ffffff",
                            color: "#30343b",
                            border: "1px solid #e5e7eb",
                            borderRadius: 12,
                            overflow: "hidden",
                            textAlign: "left",
                        }}
                    >
                        <summary
                            onClick={(e) => e.stopPropagation()}
                            style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 11,
                                padding: 13,
                                cursor: "pointer",
                                listStyle: "none",
                            }}
                        >
                            <div style={{
                                width: 42,
                                height: 48,
                                flexShrink: 0,
                                borderRadius: 7,
                                background: iconColor,
                                color: "#ffffff",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                            }}>
                                <Icon size={27} />
                            </div>

                            <div style={{
                                flex: 1,
                                minWidth: 0,
                            }}>
                                <div style={{
                                    fontSize: 13,
                                    fontWeight: 500,
                                    lineHeight: 1.5,
                                    overflowWrap: "anywhere",
                                }}>
                                    {part.name}
                                </div>

                                <div style={{
                                    marginTop: 5,
                                    fontSize: 11,
                                    color: "#8b9098",
                                }}>
                                    {ext} · {Array.from(part.text).length} 字符
                                </div>

                                <div style={{
                                    marginTop: 3,
                                    fontSize: 10,
                                    color: "#a0a5ad",
                                }}>
                                    点击查看文档
                                </div>
                            </div>

                            <ChevronDown
                                size={15}
                                color="#969ca5"
                                style={{ flexShrink: 0 }}
                            />
                        </summary>

                        <div style={{
                            borderTop: "1px solid #edf0f2",
                            padding: 12,
                            maxHeight: 280,
                            overflowY: "auto",
                            whiteSpace: "pre-wrap",
                            overflowWrap: "anywhere",
                            fontSize: 13,
                            lineHeight: 1.7,
                        }}>
                            {part.text}
                        </div>
                    </details>
                );
            })}
        </div>
    );
}
