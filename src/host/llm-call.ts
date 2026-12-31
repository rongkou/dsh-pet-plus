/**
 * 本插件所有 LLM 调用的调用身份，以及「没有正文」时的原因解析。
 */

/**
 * 调用身份：适配器据此生成服务商需要的载体（opencode-go 会翻成 `x-opencode-session`
 * 请求头，缺这个头该路由回 400）。值只需稳定，不要求是真实会话 id。
 * 注意：WorkBuddy 系列例外，见 petSessionField。
 */
export const PET_CALL_IDENTITY = 'dsh-pet';

/** 走 WorkBuddy 连接器、必须省略 sessionId 的 provider 系列（规范化后比较） */
const WORKBUDDY_PROVIDERS = new Set(['workbuddy', 'workbuddy-global']);

/**
 * 单次模型调用的会话字段。
 * - WorkBuddy 系列（workbuddy / workbuddy-global，忽略大小写与首尾空白）：返回 `{}`，**不带**
 *   sessionId —— 适配器会按 sessionId 查找真实 DSH 会话，假 id `dsh-pet` 不是真实会话，
 *   会被判成账号会话不可用（403 account_unavailable）；省略后适配器走全局账号回退。
 * - 其他 provider：返回 `{ sessionId: PET_CALL_IDENTITY }`（opencode-go 等缺这个身份会 400）。
 * 用法：spread 进调用参数 `...petSessionField(sel.provider)`，WorkBuddy 时参数里不出现该键。
 */
export function petSessionField(provider: string): { sessionId?: string } {
  const name = String(provider || '').trim().toLowerCase();
  return WORKBUDDY_PROVIDERS.has(name) ? {} : { sessionId: PET_CALL_IDENTITY };
}

/**
 * 没有正文时，按流终止原因给出要展示的原因。
 * @param finish - `BlockAssembler.finish`（dsh-llm 把适配器抛错折进终止块，不在流里抛出）
 * @returns 上层拼在「对话失败：」之后的文案
 */
export function noTextReason(finish: unknown): string {
  const { kind, failure } = (finish ?? {}) as { kind?: unknown; failure?: unknown };
  if (kind === 'aborted') return '生成已取消';
  if (kind === 'max-tokens') return '输出达到上限，未产出正文';
  if (kind !== 'error') return '模型未返回文本';
  const { message, code } = (failure ?? {}) as { message?: unknown; code?: unknown };
  if (typeof message === 'string' && message.trim() !== '') return message;
  if (typeof code === 'string' && code.trim() !== '') return code;
  return '未提供失败原因';
}
