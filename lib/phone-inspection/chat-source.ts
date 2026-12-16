
/**
 * 反向查手机 - 本地聊天文字预览
 * 只读；不请求 API；不写入聊天历史。
 */
import {
  isChatStorageHydrated,
  loadChatMessages,
} from "../chat-storage";
import {
  getInspectionSourceWindow,
  checkActiveInspectionAccess,
  type InspectionSourceRequest,
} from "./grant-manager";
import { isValidInspectionId } from "./permissions";
import { getInspectionPlainText } from "./chat-text";

const MAX_CANDIDATES = 100;
const MAX_MESSAGES = 12;
const MAX_MESSAGE_CHARS = 600;
const MAX_TOTAL_CHARS = 2400;

export type ChatInspectionRequest = Omit<
  InspectionSourceRequest,
  "category"
>;

export interface InspectionChatRecord {
  messageId: string;
  role: "user" | "assistant";
  timestamp: number;
  text: string;
  truncated: boolean;
}

export interface ChatInspectionPreview {
  sourceId: string;
  records: InspectionChatRecord[];
  limited: boolean;
}

/** 仅由可信应用代码提供角色、会话和任务标识。 */
export function readInspectionChatPreview(
  request: ChatInspectionRequest
): ChatInspectionPreview {
  const source: InspectionSourceRequest = {
    characterId: request.characterId,
    conversationId: request.conversationId,
    taskId: request.taskId,
    sourceId: request.sourceId,
    category: "chat",
  };

  // 没有授权时，不读取聊天缓存。
  const window = getInspectionSourceWindow(source);
  if (!isChatStorageHydrated()) {
    throw new Error("聊天数据尚未加载完成，请稍后再试");
  }

  const candidates = loadChatMessages(
    source.sourceId,
    MAX_CANDIDATES + 1
  );

  const records: InspectionChatRecord[] = [];
  let remaining = MAX_TOTAL_CHARS;
  let limited = candidates.length > MAX_CANDIDATES;
  const start = Math.max(0, candidates.length - MAX_CANDIDATES);

  // 从较新的消息开始，优先保留最近的合格内容。
  for (let i = candidates.length - 1; i >= start; i--) {
    if (records.length >= MAX_MESSAGES || remaining <= 0) {
      limited = true;
      break;
    }

    const message = candidates[i];
    if (
      message.sessionId !== source.sourceId ||
      !isValidInspectionId(message.id) ||
      (message.role !== "user" && message.role !== "assistant") ||
      typeof message.createdAt !== "string"
    ) {
      continue;
    }

    const timestamp = Date.parse(message.createdAt);
    if (
      !Number.isFinite(timestamp) ||
      timestamp > window.dataUntil ||
      (window.dataFrom !== null && timestamp < window.dataFrom)
    ) {
      continue;
    }

    const access = checkActiveInspectionAccess({
      ...source,
      recordTimestamp: timestamp,
      action: "read",
    });
    if (access.allowed === false) {
      throw new Error(access.reason);
    }

    const fullText = getInspectionPlainText(message);
    if (fullText === null) continue;

    const text = fullText
      .slice(0, Math.min(MAX_MESSAGE_CHARS, remaining))
      .replace(/[\uD800-\uDBFF]$/, "");
    if (!text) continue;

    const truncated = text.length < fullText.length;
    if (truncated) limited = true;
    remaining -= text.length;

    // 显式选择允许返回的字段，不返回整条消息对象。
    records.push({
      messageId: message.id,
      role: message.role,
      timestamp,
      text,
      truncated,
    });
  }

  // 返回前再次检查授权是否仍然有效。
  getInspectionSourceWindow(source);
  return {
    sourceId: source.sourceId,
    records: records.reverse(),
    limited,
  };
}
