/**
 * Node 24: node --experimental-strip-types --test scripts/check-phone-inspection.mjs
 * 不依赖真实 API/用户数据。注入模拟模型；使用真实授权管理和聊天文字过滤。
 */
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { test } from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "../chat-storage" && context.parentURL?.endsWith("/phone-inspection/chat-source.ts")) {
      const code = 'export const isChatStorageHydrated = () => globalThis.__inspectionFixture.hydrated; export const loadChatMessages = (id, limit) => { globalThis.__inspectionFixture.reads.push(id); return globalThis.__inspectionFixture.messages.slice(-limit); };';
      return { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true };
    }
    try { return nextResolve(specifier, context); }
    catch (error) {
      if (error.code === "ERR_MODULE_NOT_FOUND" && specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
        return nextResolve(specifier + ".ts", context);
      }
      throw error;
    }
  },
});

const { runInspectionFlow, parseInspectionChoice } = await import("../lib/phone-inspection/inspection-flow.ts");
const { createInspectionGrant, finishInspectionTask, revokeAllInspectionGrants, getInspectionSourceWindow, checkActiveInspectionAccess } = await import("../lib/phone-inspection/grant-manager.ts");
const { getInspectionPlainText } = await import("../lib/phone-inspection/chat-text.ts");
const { readInspectionChatPreview } = await import("../lib/phone-inspection/chat-source.ts");

const sources = [
  { sourceId: "source-a-private-id", name: "甲" },
  { sourceId: "source-b-private-id", name: "乙" },
  { sourceId: "source-c-private-id", name: "丙" },
];
const characterId = "role-a";
const conversationId = "room-a";
const create = (ids = sources.map(source => source.sourceId)) => {
  revokeAllInspectionGrants();
  const { taskId } = createInspectionGrant({
    characterId, conversationId, allowedSourceIds: { chat: ids },
    dataFrom: Date.now() - 86400000,
  });
  return taskId;
};
const scoped = (taskId, sourceId, extra = {}) => ({
  characterId, conversationId, taskId, sourceId, category: "chat", ...extra,
});
const run = (taskId, options = {}) => runInspectionFlow({
  sources,
  persona: "测试角色",
  userName: "我",
  ownContext: "本会话测试内容",
  onProgress: () => {},
  assertActive: sourceId => getInspectionSourceWindow(scoped(taskId, sourceId)),
  read: sourceId => ({
    sourceId, limited: false,
    records: [{ messageId: "private-message-id", role: "user", text: "真实测试记录-" + sourceId.slice(7,8), timestamp: Date.now() - 1000, truncated: false }],
  }),
  complete: async () => "测试回应",
  ...options,
});

test("默认拒绝、角色/会话/任务/来源/类别/写入隔离及时间范围", () => {
  revokeAllInspectionGrants();
  assert.throws(() => getInspectionSourceWindow(scoped("none", sources[0].sourceId)));
  const task = create([sources[0].sourceId]);
  const valid = scoped(task, sources[0].sourceId);
  assert.doesNotThrow(() => getInspectionSourceWindow(valid));
  for (const change of [
    { characterId: "role-b" }, { conversationId: "room-b" }, { taskId: "other" },
    { sourceId: sources[1].sourceId }, { category: "notes" },
  ]) assert.throws(() => getInspectionSourceWindow({ ...valid, ...change }));
  const window = getInspectionSourceWindow(valid);
  const check = (recordTimestamp, action = "read") => checkActiveInspectionAccess({ ...valid, recordTimestamp, action }).allowed;
  assert.equal(check(window.dataUntil), true);
  assert.equal(check(window.dataUntil + 1), false);
  assert.equal(check(window.dataFrom - 1), false);
  assert.equal(check(null), false);
  assert.equal(check(window.dataUntil, "write"), false);
  finishInspectionTask(task);
  assert.throws(() => getInspectionSourceWindow(valid));
});
test("到期授权不可继续使用", () => {
  revokeAllInspectionGrants();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const { taskId } = createInspectionGrant({ characterId, conversationId, allowedSourceIds: { chat: [sources[0].sourceId] }, dataFrom: null, durationMs: 100 });
    now += 100;
    assert.throws(() => getInspectionSourceWindow(scoped(taskId, sources[0].sourceId)));
  } finally { Date.now = realNow; revokeAllInspectionGrants(); }
});
test("多来源由模型选择，仅传送选中对象的真实文本；不传内部 ID", async () => {
  const task = create();
  const reads = [], calls = [];
  const result = await run(task, {
    read: sourceId => {
      reads.push(sourceId);
      return { sourceId, limited: false, records: [{ messageId: "private-message-id", role:"assistant", text:"真实消息-" + sourceId.slice(7,8), timestamp: Date.now() - 1000, truncated: false }] };
    },
    complete: async messages => {
      calls.push(JSON.stringify(messages));
      return calls.length === 1 ? "[2,1]" : "看到这两条消息了。";
    },
  });
  assert.deepEqual(reads, [sources[1].sourceId, sources[0].sourceId]);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[0], /真实消息/);
  assert.match(calls[1], /真实消息-b/);
  assert.match(calls[1], /真实消息-a/);
  assert.doesNotMatch(calls[1], /真实消息-c|private-message-id|source-[abc]-private-id/);
  assert.equal(result.reply, "看到这两条消息了。");
  assert.deepEqual(result.read.map(item => item.name), ["乙","甲"]);
  finishInspectionTask(task);
});
test("模型无效、越权、重复、超限选择全部拒绝", async () => {
  for (const raw of ["[4]", "[0]", "[1,1]", "[1,2,3,4]", '["1"]', '{"ids":[1]}', "请查看其他资料"]) {
    assert.throws(() => parseInspectionChoice(raw, 3));
    const task = create();
    let readCount = 0;
    await assert.rejects(run(task, { complete: async () => raw, read: () => { readCount++; throw new Error("unexpected"); } }));
    assert.equal(readCount, 0);
    finishInspectionTask(task);
  }
  assert.deepEqual(parseInspectionChoice("```json\n[2]\n```",3), [2]);
});
test("模型选择放弃时不读取或生成虚构回复", async () => {
  const task = create();
  const out = await run(task, { complete: async () => "[]", read: () => { throw new Error("unexpected"); } });
  assert.deepEqual(out, { read: [], reply: null });
  finishInspectionTask(task);
});
test("只有单个授权对象，直接读取后仅调用一次模型", async () => {
  const task = create([sources[0].sourceId]);
  let calls = 0;
  const result = await run(task, {
    sources: [sources[0]], complete: async messages => {
      calls++; assert.match(JSON.stringify(messages), /真实测试记录-a/); return "只看甲的聊天";
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.reply, "只看甲的聊天");
  finishInspectionTask(task);
});
test("空记录不发送第二次请求，也没有虚构回应", async () => {
  const task = create();
  let calls = 0;
  const out = await run(task, {
    read: sourceId => ({ sourceId, records: [], limited: false }),
    complete: async () => { calls++; return "[1]"; },
  });
  assert.equal(calls, 1);
  assert.equal(out.reply, null);
  assert.equal(out.read[0].messageCount, 0);
  finishInspectionTask(task);
});
test("模型选择返回前撤销授权：不读取，不进行第二次 API 请求", async () => {
  const task = create();
  let reads = 0, calls = 0;
  await assert.rejects(run(task, {
    complete: async () => { calls++; finishInspectionTask(task); return "[1]"; },
    read: () => { reads++; throw new Error("unexpected"); },
  }));
  assert.equal(reads, 0);
  assert.equal(calls, 1);
});
test("回应生成期间撤销：不返回或保存过期回复", async () => {
  const task = create([sources[0].sourceId]);
  await assert.rejects(run(task, {
    sources: [sources[0]],
    complete: async () => { finishInspectionTask(task); return "过期回应"; },
  }));
});
test("普通文字保留，媒体、工具、撤回、文档、凭证及派生查阅消息被过滤", () => {
  const base = { id: "m", sessionId: "s", role: "user", status: "sent", createdAt: new Date().toISOString(), content: "我们明天见。" };
  assert.equal(getInspectionPlainText(base), base.content);
  for (const change of [
    { mediaType: "image" }, { mediaUrl: "url" }, { isRetracted: true }, { isTyping: true },
    { nativeToolCalls: [{}] }, { toolExecutionId: "t" }, { status: "failed" }, { phoneInspectionReaction: true },
    { content: "【参考文档】正文" }, { content: "API Key: abc" }, { content: "密码是xxx" },
    { content: "sk-1234567890123456789" }, { origin: "custom_app" }, { cloudSync: {} },
  ]) assert.equal(getInspectionPlainText({ ...base, ...change }), null);
});

test("真实聊天读取器逐条校验来源、日期、类型、授权并截断正文", () => {
  const taskId = create([sources[0].sourceId]);
  const sourceId = sources[0].sourceId;
  const window = getInspectionSourceWindow(scoped(taskId, sourceId));
  const base = { id: "m", sessionId: sourceId, role: "user", status: "sent", createdAt: new Date(window.dataUntil - 1000).toISOString(), content: "合法内容" };
  globalThis.__inspectionFixture = {
    hydrated: true, reads: [],
    messages: [
      { ...base, id: "old", createdAt: new Date(window.dataFrom - 1).toISOString() },
      { ...base, id: "future", createdAt: new Date(window.dataUntil + 1).toISOString() },
      { ...base, id: "foreign", sessionId: sources[1].sourceId },
      { ...base, id: "retracted", isRetracted: true },
      { ...base, id: "secret", content: "密码是123" },
      { ...base, id: "media", mediaType: "image" },
      { ...base, id: "valid" },
      { ...base, id: "long", content: "长".repeat(700) },
    ],
  };
  const req = { characterId, conversationId, taskId, sourceId };
  const preview = readInspectionChatPreview(req);
  assert.deepEqual(preview.records.map(r => r.messageId), ["valid", "long"]);
  assert.equal(preview.records[1].text.length, 600);
  assert.equal(preview.records[1].truncated, true);
  assert.equal(preview.limited, true);
  assert.throws(() => readInspectionChatPreview({ ...req, sourceId: sources[1].sourceId }));
  assert.throws(() => readInspectionChatPreview({ ...req, characterId: "role-b" }));
  assert.equal(globalThis.__inspectionFixture.reads.length, 1);
  finishInspectionTask(taskId);
  assert.throws(() => readInspectionChatPreview(req));
  assert.equal(globalThis.__inspectionFixture.reads.length, 1);
  delete globalThis.__inspectionFixture;
});
test("查阅回应中的富文本代码不能作为正常角色消息返回", async () => {
  for (const malicious of ["<script>alert(1)</script>", "```html\n<img src=x>\n```"]) {
    const task = create([sources[0].sourceId]);
    await assert.rejects(run(task, { sources: [sources[0]], complete: async () => malicious }));
    finishInspectionTask(task);
  }
});
