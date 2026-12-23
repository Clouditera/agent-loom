/**
 * L3 语义恢复与确定性错误判定：
 *   - 区分确定性错误（400/401/402/余额耗尽429/403/404/413/422、已耗尽的截断/空转）与瞬时错误；
 *   - 为 stopReason="length"（绝不篡改用户思考强度）与「仅思考、0 正文、0 工具」空转回合提供有界续推。
 */

export interface RecoveryPolicy {
  /** 单次 promptOnce 遇到 stopReason="length" 最多续推几次；默认 2 */
  maxLengthContinuations: number;
  /** 单次 promptOnce 遇到仅思考空转最多催促几次；默认 2 */
  maxEmptyTurnNudges: number;
  /** 单会话累计语义续推总量上限，防止病态循环；默认 4 */
  maxPerSession: number;
}

export const DEFAULT_RECOVERY_POLICY: RecoveryPolicy = {
  maxLengthContinuations: 2,
  maxEmptyTurnNudges: 2,
  maxPerSession: 4,
};

export function resolveRecoveryPolicy(raw?: Partial<RecoveryPolicy>): RecoveryPolicy {
  return {
    maxLengthContinuations: Math.max(0, Math.floor(raw?.maxLengthContinuations ?? DEFAULT_RECOVERY_POLICY.maxLengthContinuations)),
    maxEmptyTurnNudges: Math.max(0, Math.floor(raw?.maxEmptyTurnNudges ?? DEFAULT_RECOVERY_POLICY.maxEmptyTurnNudges)),
    maxPerSession: Math.max(0, Math.floor(raw?.maxPerSession ?? DEFAULT_RECOVERY_POLICY.maxPerSession)),
  };
}

export const LENGTH_CONTINUATION_PROMPT =
  "【输出截断续推】你上一轮回复因达到单次输出上限（stopReason=length）而被截断，尚未完整输出正文或工具调用。" +
  "请直接承接已有分析继续完成下一步：优先调用工具推进或直接给出精炼结论，不要重复之前的冗长思考。";

export const EMPTY_TURN_NUDGE_PROMPT =
  "【空转提醒】你上一轮只输出了思考过程，既没有给出正文回复，也没有调用任何工具。" +
  "请直接执行你刚才确定的下一步：要么调用工具推进，要么给出明确结论，不要重复思考。";

const DETERMINISTIC_PATTERNS: readonly RegExp[] = [
  // L3 terminal errors already exhausted in session recovery
  /^(?:output_truncated|empty_turn):/i,
  // Billing / quota exhaustion (including gateways returning HTTP 429 with quota body)
  /\b402\b|insufficient_quota|insufficient.?balance|exceeded your current quota|billing.?hard.?limit|out of credit|credit.?balance|payment required|余额不足|欠费|额度已用尽|额度不足/i,
  // Authentication / permission errors
  /\b(401|403)\b|unauthorized|invalid.?api.?key|authentication|permission.?denied|forbidden|API 密钥无效/i,
  // Model not found / unsupported
  /\b404\b|model.?not.?found|not_found_error|unknown model|invalid.?model|unsupported model|模型不存在/i,
  // Deterministic bad request / payload / content filter / context overflow
  /\b(400|413|422)\b|bad request|invalid_request_error|unsupported.{0,20}param|content.?filter|safety.?filter|context.?length|maximum context|prompt is too long/i,
];

/** 确定性错误：重跑同一请求必然再次失败，外层 Pool / 摘要应立即快速失败。 */
export function isDeterministicModelError(message: string | undefined): boolean {
  if (!message) return false;
  return DETERMINISTIC_PATTERNS.some((re) => re.test(message));
}

export interface AssistantContentPart {
  type?: string;
  text?: string;
  thinking?: string;
}

export interface TurnMessageLike {
  role?: string;
  stopReason?: string;
  errorMessage?: string;
  content?: string | AssistantContentPart[];
}

export interface TurnInspection {
  last?: TurnMessageLike;
  hasVisibleText: boolean;
  hasToolCall: boolean;
  hasThinking: boolean;
  hadToolActivity: boolean;
}

export function inspectTurnMessages(fresh: readonly TurnMessageLike[]): TurnInspection {
  const last = [...fresh].reverse().find((m) => m.role === "assistant");
  let hadToolActivity = false;
  for (const m of fresh) {
    if (m.role === "toolResult") {
      hadToolActivity = true;
      break;
    }
    if (m.role === "assistant" && Array.isArray(m.content) && m.content.some((p) => p.type === "toolCall")) {
      hadToolActivity = true;
      break;
    }
  }
  if (!last) return { last: undefined, hasVisibleText: false, hasToolCall: false, hasThinking: false, hadToolActivity };
  if (typeof last.content === "string") {
    return { last, hasVisibleText: last.content.trim().length > 0, hasToolCall: false, hasThinking: false, hadToolActivity };
  }
  const parts = Array.isArray(last.content) ? last.content : [];
  const hasVisibleText = parts.some((p) => p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0);
  const hasToolCall = parts.some((p) => p.type === "toolCall");
  const hasThinking = parts.some((p) => p.type === "thinking");
  return { last, hasVisibleText, hasToolCall, hasThinking, hadToolActivity };
}
