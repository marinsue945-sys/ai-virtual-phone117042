
/**
 * 反向查手机 - 临时授权管理
 * 只允许可信的用户授权界面创建授权。
 * 不向模型开放创建授权的函数。
 * 不写入数据库，不自动恢复旧授权。
 */
import {
  checkInspectionAccess,
  isInspectionCategory,
  isValidInspectionId,
  DEFAULT_GRANT_DURATION_MS,
  MAX_GRANT_DURATION_MS,
  type InspectionGrant,
  type InspectionCategory,
  type InspectionAccessRequest,
  type InspectionAccessResult,
} from "./permissions";

export interface CreateInspectionGrantOptions {
  characterId: string;
  conversationId: string;
  allowedSourceIds: InspectionGrant["allowedSourceIds"];
  dataFrom: number | null;
  durationMs?: number;
}

// 第一版每个页面只允许一个正在进行的查阅任务。
let activeGrant: InspectionGrant | null = null;

function removeExpiredGrant(now: number): void {
  if (
    activeGrant &&
    (activeGrant.revoked ||
      now < activeGrant.createdAt ||
      now >= activeGrant.expiresAt)
  ) {
    activeGrant = null;
  }
}

/** 只能在用户明确点击同意后调用。 */
export function createInspectionGrant(
  options: CreateInspectionGrantOptions
): { taskId: string; expiresAt: number } {
  const now = Date.now();
  removeExpiredGrant(now);

  if (activeGrant) {
    throw new Error("已有查阅任务，请先结束或取消");
  }

  if (
    !isValidInspectionId(options.characterId) ||
    !isValidInspectionId(options.conversationId)
  ) {
    throw new Error("角色或会话标识无效");
  }

  const duration =
    options.durationMs ?? DEFAULT_GRANT_DURATION_MS;

  if (
    !Number.isSafeInteger(duration) ||
    duration <= 0 ||
    duration > MAX_GRANT_DURATION_MS
  ) {
    throw new Error("授权有效时间无效");
  }

  if (
    options.dataFrom !== null &&
    (!Number.isSafeInteger(options.dataFrom) ||
      options.dataFrom < 0 ||
      options.dataFrom > now)
  ) {
    throw new Error("资料起始时间无效");
  }

  const categories: InspectionCategory[] = [];
  const allowedSourceIds: InspectionGrant["allowedSourceIds"] = {};
  const selected = options.allowedSourceIds;

  if (!selected || typeof selected !== "object" || Array.isArray(selected)) {
    throw new Error("资料来源无效");
  }

  for (const category of Object.keys(selected)) {
    if (!isInspectionCategory(category)) {
      throw new Error("发现不允许查阅的资料类型");
    }

    const ids = selected[category];
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new Error("请选择具体资料来源");
    }

    for (const id of ids) {
      if (!isValidInspectionId(id) || id === "*") {
        throw new Error("资料来源标识无效");
      }
    }

    categories.push(category);
    // 复制选择结果，防止外部修改授权范围。
    allowedSourceIds[category] = [...new Set(ids)];
  }

  if (categories.length === 0) {
    throw new Error("至少选择一种资料来源");
  }

  const taskId = crypto.randomUUID();
  const expiresAt = now + duration;

  activeGrant = {
    id: crypto.randomUUID(),
    taskId,
    characterId: options.characterId,
    conversationId: options.conversationId,
    mode: "once",
    categories,
    allowedSourceIds,
    dataFrom: options.dataFrom,
    dataUntil: now,
    createdAt: now,
    expiresAt,
    revoked: false,
  };

  return { taskId, expiresAt };
}

/** 每次读取真实记录及发送资料前都需要检查。 */
export function checkActiveInspectionAccess(
  request: InspectionAccessRequest
): InspectionAccessResult {
  const now = Date.now();
  removeExpiredGrant(now);
  return checkInspectionAccess(activeGrant, request, now);
}

/** 用户撤销授权、任务完成或失败时调用。 */
export function finishInspectionTask(taskId: string): void {
  if (activeGrant?.taskId === taskId) {
    activeGrant = null;
  }
}

/** 页面退出、切换使用者等场景中撤销所有授权。 */
export function revokeAllInspectionGrants(): void {
  activeGrant = null;
}



/**
 * 反向查手机 - 数据来源预检查
 * 在读取聊天会话等资料之前验证授权。
 * 仅供可信应用代码调用。
 */
export type InspectionSourceRequest = Pick<
  InspectionAccessRequest,
  | "characterId"
  | "conversationId"
  | "taskId"
  | "category"
  | "sourceId"
>;

export interface InspectionSourceWindow {
  dataFrom: number | null;
  dataUntil: number;
}

export function getInspectionSourceWindow(
  request: InspectionSourceRequest
): InspectionSourceWindow {
  const now = Date.now();

  removeExpiredGrant(now);

  const grant = activeGrant;

  if (!grant) {
    throw new Error("尚未获得有效的查手机授权");
  }

  // 使用授权自身的时间上界进行来源预检查。
  // 真正读取记录时仍须检查每条记录的实际时间。
  const result = checkInspectionAccess(
    grant,
    {
      ...request,
      action: "read",
      recordTimestamp: grant.dataUntil,
    },
    now
  );

  if (result.allowed === false) {
    throw new Error(result.reason);
  }

  // 仅返回允许读取的时间范围。
  // 不返回完整授权对象或其他资料来源。
  return {
    dataFrom: grant.dataFrom,
    dataUntil: grant.dataUntil,
  };
}
