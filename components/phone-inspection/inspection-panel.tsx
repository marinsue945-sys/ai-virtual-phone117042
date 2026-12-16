"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createInspectionGrant, finishInspectionTask } from "@/lib/phone-inspection/grant-manager";
import { readInspectionChatPreview, type ChatInspectionPreview } from "@/lib/phone-inspection/chat-source";
import { isValidInspectionId } from "@/lib/phone-inspection/permissions";
import { MAX_INSPECTION_SOURCES, MAX_READ_SOURCES, type InspectionRunRequest, type InspectionRunResult } from "@/lib/phone-inspection/inspection-flow";

export interface InspectionSourceOption {
  sourceId: string;
  name: string;
}

export interface InspectionPanelProps {
  scopeKey: string;
  characterId: string;
  characterName: string;
  conversationId: string;
  sources: readonly InspectionSourceOption[];
  busy: boolean;
  onRun: (request: InspectionRunRequest) => Promise<InspectionRunResult>;
  onClose: () => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function PhoneInspectionPanel(props: InspectionPanelProps) {
  return (
    <InspectionPanelBody
      key={JSON.stringify([props.scopeKey, props.characterId, props.conversationId])}
      {...props}
    />
  );
}

type ActiveTask = {
  taskId: string;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
};

function InspectionPanelBody({ characterId, characterName, conversationId, sources, busy, onRun, onClose }: InspectionPanelProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [days, setDays] = useState(7);
  const [error, setError] = useState("");
  const [previews, setPreviews] = useState<ChatInspectionPreview[]>([]);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState("");
  const [result, setResult] = useState<InspectionRunResult | null>(null);
  const activeTask = useRef<ActiveTask | null>(null);

  const availableSources = sources.filter(source =>
    isValidInspectionId(source.sourceId) && source.sourceId !== "*" && source.sourceId !== conversationId
  );
  const selectedSources = availableSources.filter(source => selectedIds.includes(source.sourceId));
  const selectionValid = selectedIds.length > 0 &&
    selectedIds.length <= MAX_INSPECTION_SOURCES &&
    selectedSources.length === selectedIds.length &&
    [1, 7, 30].includes(days);

  function releaseTask(cancel: boolean) {
    const task = activeTask.current;
    if (!task) return;
    activeTask.current = null;
    finishInspectionTask(task.taskId);
    clearTimeout(task.timer);
    if (cancel) task.controller.abort();
  }

  // 同步卸载清理，切换角色/会话/账户时旧任务不能继续发送或写入回复。
  useLayoutEffect(() => () => releaseTask(true), []);

  useEffect(() => {
    function clearSensitiveState() {
      releaseTask(true);
      setRunning(false);
      setProgress("");
      setPreviews([]);
      setResult(null);
      setSelectedIds([]);
      setError("");
    }
    function onVisibilityChange() {
      if (document.hidden) clearSensitiveState();
    }
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) clearSensitiveState();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", clearSensitiveState);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", clearSensitiveState);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, []);

  function resetResults() {
    setError("");
    setPreviews([]);
    setResult(null);
  }

  function toggleSource(id: string) {
    if (activeTask.current) return;
    resetResults();
    setSelectedIds(previous => previous.includes(id)
      ? previous.filter(item => item !== id)
      : previous.length < MAX_INSPECTION_SOURCES ? [...previous, id] : previous);
  }

  function createGrant() {
    if (!selectionValid || document.hidden) {
      throw new Error("请在前台选择有效的聊天对象和日期范围");
    }
    return createInspectionGrant({
      characterId, conversationId,
      allowedSourceIds: { chat: selectedSources.map(source => source.sourceId) },
      dataFrom: Math.max(0, Date.now() - days * DAY_MS),
    });
  }

  function handlePreview() {
    if (activeTask.current || busy) return;
    resetResults();
    let taskId: string | undefined;
    try {
      taskId = createGrant().taskId;
      setPreviews(selectedSources.map(source => readInspectionChatPreview({
        characterId, conversationId, taskId: taskId!, sourceId: source.sourceId,
      })));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取聊天记录失败");
    } finally {
      if (taskId) finishInspectionTask(taskId);
    }
  }

  async function handleRun() {
    if (activeTask.current || busy) return;
    resetResults();
    let task: ActiveTask | null = null;
    try {
      const grant = createGrant();
      const controller = new AbortController();
      const timer = setTimeout(() => {
        if (activeTask.current?.taskId !== grant.taskId) return;
        releaseTask(true);
        setRunning(false);
        setProgress("");
        setError("本次授权已到期，已停止查阅。");
      }, Math.max(0, grant.expiresAt - Date.now()));
      task = { taskId: grant.taskId, controller, timer };
      activeTask.current = task;
      setRunning(true);
      setProgress("正在准备已授权的查阅任务…");
      const outcome = await onRun({
        characterId, conversationId, taskId: grant.taskId,
        sourceIds: selectedSources.map(source => source.sourceId),
        signal: controller.signal,
        onProgress: status => {
          if (activeTask.current === task && !controller.signal.aborted) setProgress(status);
        },
      });
      if (activeTask.current === task && !controller.signal.aborted) {
        // 详细回复仅由聊天页保存；面板只保存查阅统计，不持久化资料正文。
        setResult({ read: outcome.read, reply: outcome.reply === null ? null : "已发送" });
      }
    } catch (cause) {
      if (!task || activeTask.current === task) {
        setError(cause instanceof DOMException && cause.name === "AbortError"
          ? "本次查阅已停止。"
          : cause instanceof Error ? cause.message : "角色查阅失败");
      }
    } finally {
      if (task && activeTask.current === task) {
        releaseTask(false);
        setRunning(false);
        setProgress("");
      }
    }
  }

  function handleCancel() {
    releaseTask(true);
    setRunning(false);
    setProgress("");
    setError("已撤销本次授权；已经发送给 API 的资料无法撤回。");
  }

  function handleClose() {
    releaseTask(true);
    resetResults();
    setSelectedIds([]);
    onClose();
  }

  return (
    <section aria-label="反向查手机" className="w-full rounded-2xl border border-gray-200 bg-white p-4 text-gray-900 shadow-sm">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-lg font-semibold">查手机</h2>
        <button type="button" onClick={handleClose} className="rounded-lg px-3 py-2 text-sm text-gray-600">关闭</button>
      </div>

      <p className="mb-3 text-sm text-gray-700">授权角色：<strong>{characterName}</strong></p>
      <div className="mb-4 rounded-xl bg-amber-50 p-3 text-xs leading-relaxed text-amber-900">
        只授权下面勾选的虚拟私聊和时间范围，有效期最多 10 分钟。<br />
        “本地预览”不调用 API；“让角色查阅”会向该角色绑定的聊天 API 发送授权对象名称、实际查阅的文字、人设和当前私聊的少量上下文（通常 1–2 次请求），可能产生费用。角色回应会保存在当前聊天中。已发往 API 的资料无法撤回，服务商可能保留请求。
      </div>

      <fieldset disabled={running || busy} className="mb-4">
        <legend className="mb-2 text-sm font-medium">允许查阅的聊天对象（已选 {selectedIds.length}/{MAX_INSPECTION_SOURCES}）</legend>
        {availableSources.length === 0 ? (
          <p className="text-sm text-gray-500">暂无其他可供查阅的私聊会话。</p>
        ) : (
          <div className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-gray-200 p-2">
            {availableSources.map(source => (
              <label key={source.sourceId} className="flex cursor-pointer items-center gap-3 rounded-lg p-2 text-sm">
                <input type="checkbox" checked={selectedIds.includes(source.sourceId)}
                  disabled={!selectedIds.includes(source.sourceId) && selectedIds.length >= MAX_INSPECTION_SOURCES}
                  onChange={() => toggleSource(source.sourceId)} className="h-4 w-4 shrink-0 accent-gray-900" />
                <span className="min-w-0 break-words">{source.name}</span>
              </label>
            ))}
          </div>
        )}
        <p className="mt-2 text-xs text-gray-500">角色会自行决定最多翻看 {MAX_READ_SOURCES} 个已授权对象；不会浏览未选择的聊天。</p>
      </fieldset>

      <label className="mb-4 block text-sm font-medium">
        查阅时间范围
        <select value={days} disabled={running || busy} onChange={event => { setDays(Number(event.target.value)); resetResults(); }}
          className="mt-2 w-full rounded-lg border border-gray-300 bg-white p-3 text-base">
          <option value={1}>最近24小时</option><option value={7}>最近7天</option><option value={30}>最近30天</option>
        </select>
      </label>

      {running ? (
        <div className="rounded-xl bg-gray-50 p-3">
          <p aria-live="polite" className="mb-3 text-sm text-gray-700">{progress}</p>
          <button type="button" onClick={handleCancel} className="w-full rounded-xl border border-red-300 p-3 text-sm font-medium text-red-700">撤销授权并停止查阅</button>
        </div>
      ) : (
        <div className="space-y-2">
          <button type="button" disabled={!selectionValid || busy} onClick={handleRun}
            className="w-full rounded-xl bg-gray-900 p-3 text-sm font-medium text-white disabled:opacity-40">
            同意授权，让{characterName}查阅并回应
          </button>
          <button type="button" disabled={!selectionValid || busy} onClick={handlePreview}
            className="w-full rounded-xl border border-gray-300 p-3 text-sm disabled:opacity-40">仅本地预览（不发送给 AI）</button>
          {busy && <p className="text-xs text-gray-500">当前聊天正在生成，请等待完成后再查阅。</p>}
        </div>
      )}

      {error && <p role="alert" className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}

      {result && (
        <div className="mt-4 rounded-xl border border-gray-200 p-3 text-sm">
          <h3 className="mb-2 font-medium">本次查阅已结束</h3>
          {result.read.length === 0 ? <p className="text-gray-500">角色选择了不查阅。</p> : result.read.map((item, index) => (
            <p key={index} className="mb-1 break-words">{item.name}：{item.messageCount} 条文字{item.limited && "（部分内容受限）"}</p>
          ))}
          <p className="mt-2 text-xs text-gray-600">
            {result.reply ? "角色已根据实际记录回应，回复在当前聊天中。" : result.read.length ? "没有符合条件的文字记录，未生成虚构回复。" : ""}
            {" "}授权已失效，再次查阅须重新同意。
          </p>
          <button type="button" onClick={handleClose} className="mt-3 w-full rounded-lg bg-gray-900 p-2 text-sm text-white">返回聊天</button>
        </div>
      )}

      {previews.length > 0 && (
        <div className="mt-4 border-t border-gray-200 pt-3">
          {previews.map(preview => {
            const name = selectedSources.find(source => source.sourceId === preview.sourceId)?.name;
            if (!name) return null;
            return (
              <div key={preview.sourceId} className="mb-3">
                <h3 className="mb-1 text-sm font-medium">{name}的聊天记录</h3>
                <p className="mb-2 text-xs text-gray-500">显示 {preview.records.length} 条文字消息。{preview.limited && "部分内容受限。"}</p>
                <div className="max-h-64 space-y-2 overflow-y-auto rounded-xl bg-gray-50 p-3">
                  {!preview.records.length && <p className="text-sm text-gray-500">当前范围没有符合条件的文字消息。</p>}
                  {preview.records.map(record => (
                    <div key={record.messageId} className={record.role === "user" ? "flex justify-end" : "flex justify-start"}>
                      <div className={record.role === "user" ? "max-w-[85%] rounded-xl bg-green-100 p-3" : "max-w-[85%] rounded-xl bg-white p-3"}>
                        <p className="mb-1 text-xs text-gray-500">{record.role === "user" ? "我" : name} · {new Date(record.timestamp).toLocaleString("zh-CN")}</p>
                        <p className="whitespace-pre-wrap break-words text-sm">{record.text}{record.truncated && "……"}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
          <p className="text-xs text-gray-500">本地预览授权已结束，AI 没有收到正文。若同意让角色查阅，将重新创建授权。</p>
        </div>
      )}
    </section>
  );
}
