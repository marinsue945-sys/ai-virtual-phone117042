/**
 * 反向查手机的专用 AI 入口。
 * 复用角色的聊天 API 配置、预设生成参数及供应商协议，
 * 不经过普通聊天工具、跨应用记忆、插件 LLM 钩子、提示词调试快照或 API 正文日志。
 */
import { loadCharacters } from "../character-storage";
import { isChatStorageHydrated, listInspectionChatSources, loadChatMessages, loadChatSessions } from "../chat-storage";
import { loadApiConfigs, loadBindingConfig, loadPresets, resolveBinding, resolveUserIdentity } from "../settings-storage";
import { buildProviderRequest, parseProviderResponse } from "../llm-provider-adapter";
import { fetchLlmPayload } from "../llm-http";
import { throwIfAborted } from "../abort-utils";
import { isSelfHostedModeEnabled } from "../self-hosting";
import { getInspectionSourceWindow } from "./grant-manager";
import { readInspectionChatPreview } from "./chat-source";
import { getInspectionPlainText } from "./chat-text";
import { MAX_INSPECTION_SOURCES, runInspectionFlow, type InspectionRunRequest, type InspectionRunResult } from "./inspection-flow";

export async function generateInspectionReaction(request: InspectionRunRequest): Promise<InspectionRunResult> {
  const { characterId, conversationId, taskId, signal, onProgress } = request;
  const sourceIds = [...request.sourceIds];
  if (sourceIds.length === 0 || sourceIds.length > MAX_INSPECTION_SOURCES ||
      new Set(sourceIds).size !== sourceIds.length) throw new Error("请选择有效的聊天来源");

  const getCurrentSources = () => {
    throwIfAborted(signal);
    if (document.hidden || !isSelfHostedModeEnabled() || !isChatStorageHydrated()) {
      throw new Error("查阅环境已经改变，请重新授权");
    }
    const session = loadChatSessions().find(item => item.id === conversationId);
    if (!session || session.contactId !== characterId || session.isGroup ||
        session.isSpectator || session.isBlacklisted) {
      throw new Error("当前查阅角色或会话已失效");
    }
    return listInspectionChatSources(conversationId, loadCharacters());
  };

  const sourceRequest = (sourceId: string) => ({ characterId, conversationId, taskId, sourceId, category: "chat" as const });
  const assertActive = (sourceId: string) => {
    throwIfAborted(signal);
    if (!sourceIds.includes(sourceId)) throw new Error("该聊天来源不在本次授权内");
    getInspectionSourceWindow(sourceRequest(sourceId));
    if (!getCurrentSources().some(source => source.sourceId === sourceId)) {
      throw new Error("该聊天来源已不存在或不再可查阅");
    }
  };
  sourceIds.forEach(assertActive);
  const currentSources = getCurrentSources();
  const sources = sourceIds.map(sourceId => {
    const source = currentSources.find(item => item.sourceId === sourceId);
    if (!source) throw new Error("聊天来源已失效");
    return { sourceId, name: source.name };
  });
  const character = loadCharacters().find(item => item.id === characterId);
  if (!character) throw new Error("角色不存在");
  const binding = resolveBinding(loadBindingConfig(), characterId, "chat");
  const config = loadApiConfigs().find(item => item.id === binding.apiConfigId);
  if (!config || !config.apiKey || !config.defaultModel) {
    throw new Error("请先为当前角色绑定可用的聊天 API 和模型");
  }
  const presets = loadPresets();
  const preset = presets.find(item => item.id === binding.presetId) ?? presets.find(item => item.builtIn) ?? null;
  const userName = resolveUserIdentity(characterId, "chat")?.name || "用户";

  // 仅额外带上当前角色自己本就可以看到的私聊文字，帮助它延续对话。
  // 不调用普通短期/长期记忆组装，避免跨来源注入。
  const ownContext = loadChatMessages(conversationId, 12)
    .flatMap(message => {
      const text = getInspectionPlainText(message);
      if (!text || (message.role !== "user" && message.role !== "assistant")) return [];
      return [JSON.stringify({ speaker: message.role === "user" ? userName : character.name, text: text.slice(0, 300) })];
    }).join("\n").slice(-2400);
  const persona = JSON.stringify({ name: character.name, persona: character.persona, personality: character.personality || "" });

  return runInspectionFlow({
    sources, persona, userName, ownContext, assertActive, onProgress,
    read: sourceId => readInspectionChatPreview(sourceRequest(sourceId)),
    complete: async (messages, maxTokens) => {
      // 发送前再次核验权限；没有自动重试，避免撤权后再次发送或重复计费。
      sourceIds.forEach(assertActive);
      const payload = buildProviderRequest(config, preset, messages, { maxTokens });
      let response: Response;
      try {
        response = await fetchLlmPayload(payload, { signal });
      } catch {
        throwIfAborted(signal);
        throw new Error("查阅请求无法连接当前角色的 API，请检查网络或 API 配置");
      }
      throwIfAborted(signal);
      if (!response.ok) throw new Error(`查阅 API 请求失败（HTTP ${response.status}）`);
      const parsed = parseProviderResponse(payload.providerKind, await response.json());
      sourceIds.forEach(assertActive);
      if (parsed.toolCalls.length || !parsed.content.trim()) {
        throw new Error("查阅 API 未返回可用的普通文字");
      }
      return parsed.content;
    },
  });
}
