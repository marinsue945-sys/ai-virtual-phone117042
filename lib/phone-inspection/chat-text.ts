/** 仅从普通、已发送的聊天消息提取受限纯文字；不能保证识别所有秘密。 */
import type { ChatMessage } from "../chat-storage";

const MAX_RAW_CHARS = 10000;

export function getInspectionPlainText(message: ChatMessage): string | null {
  if (
    message.isRetracted ||
    message.phoneInspectionReaction ||
    message.isTyping ||
    message.mediaType ||
    message.mediaUrl ||
    message.mediaData ||
    message.toolExecutionId ||
    message.nativeToolCalls?.length ||
    message.nativeToolResult ||
    message.cloudSync ||
    (message.origin !== undefined && message.origin !== "chat") ||
    (message.status !== "sent" && message.status !== "read")
  ) {
    return null;
  }

  if (
    typeof message.content !== "string" ||
    message.content.length > MAX_RAW_CHARS
  ) {
    return null;
  }

  const text = message.content.trim();
  if (!text) return null;

  // 文档正文与普通聊天分开授权。
  if (text.includes("【参考文档")) return null;

  // 保守过滤常见凭证提示，不能保证识别所有秘密。
  const sensitive = /api[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|密钥|密码|访问令牌|authorization\s*:|bearer\s+|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[a-z0-9_-]{16,}|\bgh[pousr]_[a-z0-9_]{20,}|\bAKIA[A-Z0-9]{16}\b|data:[^\s;]+;base64,/i;
  if (sensitive.test(text)) return null;

  return text;
}
