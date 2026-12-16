
/**
 * 反向查手机 - 权限基础模块
 *
 * 安全原则：
 * 1. 默认拒绝，必须由用户明确授权。
 * 2. 权限绑定角色、会话和查阅任务。
 * 3. 仅允许白名单中的资料类型。
 * 4. 仅提供只读权限。
 * 5. 不访问 API Key、密码及系统配置。
 * 6. 本模块不读取数据库，不发起 API 请求。
 */

export const INSPECTION_CATEGORIES = [
  "chat",
  "moments",
  "diary",
  "story",
  "notes",
  "documents",
] as const;

export type InspectionCategory =
  (typeof INSPECTION_CATEGORIES)[number];

export const INSPECTION_CATEGORY_LABELS:
  Record<InspectionCategory, string> = {
    chat: "聊天记录",
    moments: "朋友圈",
    diary: "日记",
    story: "剧情记录",
    notes: "收藏与备忘录",
    documents: "文档资料",
  };

export type InspectionPermissionMode =
  | "once"
  | "session";

export interface InspectionGrant {
  id: string;
  characterId: string;
  conversationId: string;
  taskId: string;

  mode: InspectionPermissionMode;

  categories: readonly InspectionCategory[];

  // 每种资料类型允许访问的具体来源 ID。
  allowedSourceIds: Partial<
    Record<InspectionCategory, readonly string[]>
  >;

  // null 表示不限制记录的起始日期。
  dataFrom: number | null;
  dataUntil: number;

  createdAt: number;
  expiresAt: number;

  revoked: boolean;
}

export interface InspectionAccessRequest {
  characterId: string;
  conversationId: string;
  taskId: string;

  category: string;
  sourceId: string;
  recordTimestamp: number | null;

  action: string;
}

export type InspectionAccessResult =
  | {
      allowed: true;
    }
  | {
      allowed: false;
      reason: string;
    };

// 初始建议：单次授权最多有效 10 分钟。
export const DEFAULT_GRANT_DURATION_MS =
  10 * 60 * 1000;

// 第一版授权最长有效 30 分钟。
export const MAX_GRANT_DURATION_MS =
  30 * 60 * 1000;

export function isInspectionCategory(
  value: unknown
): value is InspectionCategory {
  return (
    typeof value === "string" &&
    INSPECTION_CATEGORIES.some(
      (category) => category === value
    )
  );
}

export function isValidInspectionId(
  value: unknown
): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 256
  );
}

function deny(
  reason: string
): InspectionAccessResult {
  return {
    allowed: false,
    reason,
  };
}

/**
 * 检查可信应用状态中的授权是否允许本次读取。
 *
 * 注意：
 * grant 必须由应用的授权界面创建，
 * 不得接受模型自行生成的授权对象。
 */
export function checkInspectionAccess(
  grant: InspectionGrant | null | undefined,
  request: InspectionAccessRequest,
  now: number = Date.now()
): InspectionAccessResult {
  if (!grant || !request) {
    return deny("尚未获得用户授权");
  }

  if (grant.revoked !== false) {
    return deny("查阅授权已撤销或无效");
  }

  if (
    !Number.isFinite(now) ||
    !Number.isFinite(grant.createdAt) ||
    !Number.isFinite(grant.expiresAt) ||
    grant.createdAt > now ||
    grant.expiresAt <= now ||
    grant.expiresAt <= grant.createdAt ||
    grant.expiresAt - grant.createdAt >
      MAX_GRANT_DURATION_MS
  ) {
    return deny("查阅授权已过期或无效");
  }

  if (
    grant.mode !== "once" &&
    grant.mode !== "session"
  ) {
    return deny("未知的授权方式");
  }

  if (request.action !== "read") {
    return deny("查手机仅允许只读操作");
  }

  if (
    !isValidInspectionId(grant.id) ||
    !isValidInspectionId(request.characterId) ||
    !isValidInspectionId(request.conversationId) ||
    !isValidInspectionId(request.taskId) ||
    !isValidInspectionId(request.sourceId)
  ) {
    return deny("查阅请求缺少有效标识");
  }

  if (
    request.characterId !== grant.characterId
  ) {
    return deny("该角色未获得查阅授权");
  }

  if (
    request.conversationId !==
    grant.conversationId
  ) {
    return deny("当前会话未获得查阅授权");
  }

  if (request.taskId !== grant.taskId) {
    return deny("当前任务未获得查阅授权");
  }

  if (!isInspectionCategory(request.category)) {
    return deny("该资料类型不允许查阅");
  }

  if (
    !Array.isArray(grant.categories) ||
    !grant.categories.includes(request.category)
  ) {
    return deny("用户未授权此类资料");
  }

  const sourceIds =
    grant.allowedSourceIds?.[request.category];

  if (
    !Array.isArray(sourceIds) ||
    !sourceIds.includes(request.sourceId)
  ) {
    return deny("用户未授权此资料来源");
  }

  if (
    !Number.isFinite(grant.dataUntil) ||
    grant.dataUntil > grant.createdAt ||
    (
      grant.dataFrom !== null &&
      (
        !Number.isFinite(grant.dataFrom) ||
        grant.dataFrom > grant.dataUntil
      )
    )
  ) {
    return deny("授权的时间范围无效");
  }

  const timestamp = request.recordTimestamp;

  if (
    timestamp === null ||
    !Number.isFinite(timestamp)
  ) {
    return deny("无法验证该资料的时间范围");
  }

  if (
    timestamp > grant.dataUntil ||
    (
      grant.dataFrom !== null &&
      timestamp < grant.dataFrom
    )
  ) {
    return deny("资料超出授权的时间范围");
  }

  return {
    allowed: true,
  };
}
