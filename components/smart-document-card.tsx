"use client";

import type { MouseEvent } from "react";
import { FileText } from "lucide-react";
import type { SmartDocumentReference } from "../lib/document-types";

export type SmartDocumentCardStage =
  | "parsing" | "saving" | "chunking" | "ready"
  | "direct" | "reading" | "summarizing"
  | "paused" | "failed" | "cancelled" | "completed";

export interface SmartDocumentCardProps {
  name: string;
  sizeBytes?: number;
  reference?: SmartDocumentReference;
  stage: SmartDocumentCardStage;
  progress?: {
    completed: number;
    total: number;
    unit: "chars" | "chunks";
  };
  requestCount?: number;
  message?: string;
  onPause?: () => void;
  onResume?: () => void;
  onRemove?: () => void;
  onViewOriginal?: () => void;
}

const LABELS: Record<SmartDocumentCardStage, string> = {
  parsing: "正在解析文档",
  saving: "正在保存原文",
  chunking: "正在自动分块",
  ready: "文档准备就绪",
  direct: "正在读取文档",
  reading: "正在分批阅读",
  summarizing: "正在汇总全文",
  paused: "处理已暂停",
  failed: "文档处理失败",
  cancelled: "处理已取消",
  completed: "文档阅读完成",
};

const ACTIVE = new Set<SmartDocumentCardStage>([
  "parsing", "saving", "chunking", "direct", "reading", "summarizing",
]);

function validCount(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function SmartDocumentCard({
  name, sizeBytes, reference, stage, progress, requestCount, message,
  onPause, onResume, onRemove, onViewOriginal,
}: SmartDocumentCardProps) {
  const title = reference?.name ?? name;
  const format = (reference?.format ?? title.split(".").pop() ?? "").toUpperCase();
  const bytes = reference?.sizeBytes ?? sizeBytes;
  const active = ACTIVE.has(stage);
  const metadata = [format];
  if (validCount(bytes)) metadata.push(formatSize(bytes));
  if (reference) {
    metadata.push(`${reference.charCount.toLocaleString()} 字符`);
    metadata.push(`${reference.chunkCount.toLocaleString()} 个片段`);
  }

  // 仅展示真实进度；汇总阶段不使用已读片段数冒充任务总进度。
  const showProgress = progress && validCount(progress.completed) &&
    validCount(progress.total) && progress.total > 0 &&
    progress.completed <= progress.total && (
      (stage === "chunking" && progress.unit === "chars") ||
      (stage === "reading" && progress.unit === "chunks") ||
      stage === "paused" || stage === "failed"
    );

  const actions: { label: string; run: () => void }[] = [];
  if (active && onPause) actions.push({ label: "暂停", run: onPause });
  if ((stage === "paused" || stage === "failed") && onResume) {
    actions.push({ label: stage === "paused" ? "继续" : "重试", run: onResume });
  }
  if (!active && onViewOriginal) actions.push({ label: "查看原文", run: onViewOriginal });
  if (!active && onRemove) actions.push({ label: "移除附件", run: onRemove });

  return (
    <div className="w-64 max-w-full min-w-0 rounded-xl border border-border bg-background p-3 text-left text-foreground">
      <div className="flex min-w-0 items-center gap-2">
        <div className="flex h-11 w-10 shrink-0 items-center justify-center rounded-lg bg-muted">
          <FileText size={23} aria-hidden={true} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium" style={{ overflowWrap: "anywhere" }}>
            {title}
          </div>
          <div className="mt-1 text-xs text-muted-foreground" style={{ overflowWrap: "anywhere" }}>
            {metadata.filter(Boolean).join(" · ")}
          </div>
        </div>
      </div>

      <div className="mt-3 border-t border-border pt-2">
        <div className="flex flex-wrap items-center justify-between gap-1 text-xs" role="status">
          <span>{LABELS[stage]}</span>
          {showProgress && progress && (
            <span className="tabular-nums">
              {progress.completed.toLocaleString()} / {progress.total.toLocaleString()}
              {progress.unit === "chars" ? " 字符" : " 片段"}
            </span>
          )}
        </div>
        {showProgress && progress && (
          <progress className="mt-2 block h-2 w-full" aria-label={progress.unit === "chars" ? "分块进度" : "片段阅读进度"}
            value={progress.completed} max={progress.total} />
        )}
        {stage === "ready" && (
          <p className="mt-1 text-xs text-muted-foreground">等待发送阅读任务</p>
        )}
        {stage === "summarizing" && (
          <p className="mt-1 text-xs text-muted-foreground">原文片段分析结束，正在整理参考资料。</p>
        )}
        {validCount(requestCount) && (
          <p className="mt-1 text-xs text-muted-foreground">本任务 API 请求次数：{requestCount.toLocaleString()}</p>
        )}
        {message && (
          <p className="mt-1 whitespace-pre-wrap text-xs" style={{ overflowWrap: "anywhere" }}>
            {message}
          </p>
        )}
        {actions.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-2">
            {actions.map(action => (
              <button key={action.label} type="button"
                className="min-h-10 rounded-md border border-border px-2 py-1 text-xs"
                onClick={(event: MouseEvent<HTMLButtonElement>) => {
                  event.stopPropagation();
                  action.run();
                }}>
                {action.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
