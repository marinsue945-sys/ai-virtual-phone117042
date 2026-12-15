
"use client";

/**
 * 反向查手机 - 本地授权与预览界面
 * 仅由用户主动操作，不发送 API 请求。
 */

import { useEffect, useState } from "react";
import {
  createInspectionGrant,
  finishInspectionTask,
} from "@/lib/phone-inspection/grant-manager";
import {
  readInspectionChatPreview,
  type ChatInspectionPreview,
} from "@/lib/phone-inspection/chat-source";
import {
  isValidInspectionId,
} from "@/lib/phone-inspection/permissions";

export interface InspectionSourceOption {
  sourceId: string;
  name: string;
}

export interface InspectionPanelProps {
  scopeKey: string;
  characterId: string;
  characterName: string;
  conversationId: string;

  // 由可信应用界面提供当前用户的私聊会话列表。
  sources: readonly InspectionSourceOption[];

  onClose: () => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function PhoneInspectionPanel(
  props: InspectionPanelProps
) {
  return (
    <InspectionPanelBody
      key={JSON.stringify([
        props.scopeKey,
        props.characterId,
        props.conversationId,
      ])}
      {...props}
    />
  );
}

function InspectionPanelBody({
  characterId,
  characterName,
  conversationId,
  sources,
  onClose,
}: InspectionPanelProps) {
  const [sourceId, setSourceId] = useState("");
  const [days, setDays] = useState(7);
  const [error, setError] = useState("");
  const [preview, setPreview] =
    useState<ChatInspectionPreview | null>(null);

  const availableSources = sources.filter(
    (source) =>
      isValidInspectionId(source.sourceId) &&
      source.sourceId !== "*" &&
      source.sourceId !== conversationId
  );

  const selectedSource = availableSources.find(
    (source) => source.sourceId === sourceId
  );

  // 切换到后台或离开页面时清除本地预览。
  useEffect(() => {
    function clearPreview() {
      setPreview(null);
      setSourceId("");
      setError("");
    }

    function onVisibilityChange() {
      if (document.hidden) {
        clearPreview();
      }
    }

    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) {
        clearPreview();
      }
    }

    document.addEventListener(
      "visibilitychange",
      onVisibilityChange
    );

    window.addEventListener("pagehide", clearPreview);
    window.addEventListener("pageshow", onPageShow);

    return () => {
      document.removeEventListener(
        "visibilitychange",
        onVisibilityChange
      );

      window.removeEventListener(
        "pagehide",
        clearPreview
      );

      window.removeEventListener(
        "pageshow",
        onPageShow
      );
    };
  }, []);

  function handlePreview() {
    setError("");
    setPreview(null);

    if (!selectedSource) {
      setError("请先选择允许查阅的聊天对象");
      return;
    }

    if (![1, 7, 30].includes(days)) {
      setError("查阅日期范围无效");
      return;
    }

    if (document.hidden) {
      setError("请在前台打开查阅界面");
      return;
    }

    let taskId: string | undefined;

    try {
      const grant = createInspectionGrant({
        characterId,
        conversationId,
        allowedSourceIds: {
          chat: [selectedSource.sourceId],
        },
        dataFrom: Math.max(
          0,
          Date.now() - days * DAY_MS
        ),
      });

      taskId = grant.taskId;

      const result = readInspectionChatPreview({
        characterId,
        conversationId,
        taskId,
        sourceId: selectedSource.sourceId,
      });

      setPreview(result);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "读取聊天记录失败"
      );
    } finally {
      // 本地预览完成后立即结束本次授权。
      // 不允许模型继承这次读取权限。
      if (taskId) {
        finishInspectionTask(taskId);
      }
    }
  }

  function handleClose() {
    setPreview(null);
    setSourceId("");
    setError("");
    onClose();
  }

  const visiblePreview =
    preview && selectedSource &&
    preview.sourceId === selectedSource.sourceId
      ? preview
      : null;

  return (
    <section
      aria-label="反向查手机"
      className="w-full rounded-2xl border border-gray-200 bg-white p-4 text-gray-900 shadow-sm"
    >
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-lg font-semibold">
          查手机
        </h2>

        <button
          type="button"
          onClick={handleClose}
          className="rounded-lg px-3 py-2 text-sm text-gray-600"
        >
          关闭
        </button>
      </div>

      <p className="mb-4 text-sm text-gray-600">
        当前角色：{characterName}
      </p>

      <div className="mb-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
        请亲自选择允许查阅的聊天记录。
        当前仅进行本地预览，不会发送给 AI，
        也不会消耗 API Token。
      </div>

      <label className="mb-4 block text-sm">
        允许查阅的聊天对象

        <select
          value={sourceId}
          onChange={(event) => {
            setSourceId(event.target.value);
            setPreview(null);
            setError("");
          }}
          className="mt-2 w-full rounded-lg border border-gray-300 bg-white p-3 text-base"
        >
          <option value="">请选择聊天对象</option>

          {availableSources.map((source) => (
            <option
              key={source.sourceId}
              value={source.sourceId}
            >
              {source.name}
            </option>
          ))}
        </select>
      </label>

      {availableSources.length === 0 && (
        <p className="mb-3 text-sm text-gray-500">
          暂无其他可供查阅的私聊会话。
        </p>
      )}

      <label className="mb-4 block text-sm">
        查阅时间范围

        <select
          value={days}
          onChange={(event) => {
            setDays(Number(event.target.value));
            setPreview(null);
            setError("");
          }}
          className="mt-2 w-full rounded-lg border border-gray-300 bg-white p-3 text-base"
        >
          <option value={1}>最近24小时</option>
          <option value={7}>最近7天</option>
          <option value={30}>最近30天</option>
        </select>
      </label>

      <button
        type="button"
        disabled={!selectedSource}
        onClick={handlePreview}
        className="w-full rounded-xl bg-gray-900 p-3 text-sm font-medium text-white disabled:opacity-40"
      >
        同意本次查阅并预览
      </button>

      {error && (
        <p
          role="alert"
          className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700"
        >
          {error}
        </p>
      )}

      {visiblePreview && (
        <div className="mt-4 border-t border-gray-200 pt-4">
          <h3 className="mb-2 font-medium">
            {selectedSource?.name}的聊天记录
          </h3>

          <p className="mb-3 text-xs text-gray-500">
            本次显示 {visiblePreview.records.length} 条文字消息。
            {visiblePreview.limited &&
              " 部分记录因数量或长度限制未显示。"}
          </p>

          <div className="max-h-72 space-y-3 overflow-y-auto rounded-xl bg-gray-50 p-3">
            {visiblePreview.records.length === 0 && (
              <p className="text-sm text-gray-500">
                在当前范围内没有符合条件的文字消息。
              </p>
            )}

            {visiblePreview.records.map((record) => (
              <div
                key={record.messageId}
                className={
                  record.role === "user"
                    ? "flex justify-end"
                    : "flex justify-start"
                }
              >
                <div
                  className={
                    record.role === "user"
                      ? "max-w-[85%] rounded-xl bg-green-100 p-3"
                      : "max-w-[85%] rounded-xl bg-white p-3"
                  }
                >
                  <p className="mb-1 text-xs text-gray-500">
                    {record.role === "user"
                      ? "我"
                      : selectedSource?.name}
                    {" · "}
                    {new Date(
                      record.timestamp
                    ).toLocaleString("zh-CN")}
                  </p>

                  <p className="whitespace-pre-wrap break-words text-sm">
                    {record.text}
                    {record.truncated && "……"}
                  </p>
                </div>
              </div>
            ))}
          </div>

          <p className="mt-3 text-xs text-gray-500">
            本次读取授权已结束。
            预览内容仅保留在当前界面中。
          </p>

          <button
            type="button"
            onClick={handleClose}
            className="mt-3 w-full rounded-xl border border-gray-300 p-3 text-sm"
          >
            结束查阅
          </button>
        </div>
      )}
    </section>
  );
}
