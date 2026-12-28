/**
 * 上下文：把一段条目按"摘要程度"裁剪后序列化成文本，喂给摘要器。
 *
 * 一个任务段 = [启动标记 → 任务提示词 → 过程(assistant/工具调用/工具返回/思考) → 回复 → 结束标记]
 *   process         只留过程
 *   process+output  过程 + 最终回复
 *   all             再加任务提示词（含重试时 SDK 发的继续提示词）
 */

import type { SummaryRange } from "./types.ts";
import { clip } from "./util.ts";

export const CYCLE_TYPE = "sdk.cycle";
export const DIGEST_TYPE = "sdk.digest";

/** pi 条目的最小形状（不依赖 pi 的内部类型，便于测试） */
export interface EntryLike {
  id: string;
  parentId: string | null;
  type: string;
  [k: string]: unknown;
}

export interface CycleData {
  phase: "start" | "end";
  taskId: string;
  attempt: number;
  /** 起源会话（分叉继承过来的任务保留原会话名） */
  session: string;
  label?: string;
  prompt?: string;
  status?: "done" | "failed" | "aborted";
  error?: string;
}

export function cycleData(e: EntryLike): CycleData | undefined {
  if (e.type !== "custom" || e.customType !== CYCLE_TYPE) return undefined;
  return e.data as CycleData;
}

type Part = "prompt" | "process" | "reply" | "meta";

/** 给段内每个条目标上它属于哪一部分 */
export function classify(segment: EntryLike[]): Array<{ e: EntryLike; part: Part }> {
  const out: Array<{ e: EntryLike; part: Part }> = [];
  let expectPrompt = false;
  let lastAssistantIdx = -1;
  for (const e of segment) {
    const cd = cycleData(e);
    if (cd) {
      out.push({ e, part: "meta" });
      if (cd.phase === "start") {
        expectPrompt = true;
        lastAssistantIdx = -1;
      } else if (cd.status === "done" && lastAssistantIdx >= 0) {
        // 每个成功周期的最后一条 assistant = 该任务的回复
        out[lastAssistantIdx]!.part = "reply";
        lastAssistantIdx = -1;
      }
      continue;
    }
    if (e.type === "message") {
      const role = (e.message as { role?: string } | undefined)?.role;
      if (role === "system") {
        out.push({ e, part: "meta" });
        continue;
      }
      if (role === "user" && expectPrompt) {
        out.push({ e, part: "prompt" });
        expectPrompt = false;
        continue;
      }
      if (role === "assistant") lastAssistantIdx = out.length;
      out.push({ e, part: "process" });
      continue;
    }
    if (e.type === "custom_message" || e.type === "branch_summary" || e.type === "compaction") {
      out.push({ e, part: "process" });
      continue;
    }
    out.push({ e, part: "meta" });
  }
  return out;
}

function keep(part: Part, range: SummaryRange): boolean {
  if (part === "meta") return false;
  if (range === "all") return true;
  if (range === "process+output") return part !== "prompt";
  return part === "process";
}

export interface SerializeOptions {
  /** 是否保留模型思考块；默认 true（离群定制压缩时设为 false 以彻底剥离推演惯性） */
  includeThinking?: boolean;
  /** 单条工具返回文本裁剪上限；默认 2000 */
  maxToolResultChars?: number;
  /** 单条普通消息文本裁剪上限；默认 4000 */
  maxTextChars?: number;
}

export function serializeSegment(segment: EntryLike[], range: SummaryRange, opts: SerializeOptions = {}): string {
  const lines: string[] = [];
  for (const { e, part } of classify(segment)) {
    if (!keep(part, range)) continue;
    const text = renderEntry(e, part, opts);
    if (text) lines.push(text);
  }
  return lines.join("\n\n");
}

function renderEntry(e: EntryLike, part: Part, opts: SerializeOptions = {}): string {
  const includeThinking = opts.includeThinking ?? true;
  const maxToolChars = opts.maxToolResultChars ?? 2000;
  const maxTextChars = opts.maxTextChars ?? 4000;
  if (e.type === "message") {
    const m = e.message as { role?: string; content?: unknown; toolName?: string };
    const role = m.role ?? "?";
    const title = part === "prompt" ? "## user（任务提示词）" : part === "reply" ? "## assistant（回复）" : role === "toolResult" ? `## 工具返回${m.toolName ? `（${m.toolName}）` : ""}` : `## ${role}`;
    const parts = Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>) : [{ type: "text", text: String(m.content ?? "") }];
    const body: string[] = [];
    for (const p of parts) {
      if (p.type === "text") body.push(clip(String(p.text ?? ""), role === "toolResult" ? maxToolChars : maxTextChars));
      else if (p.type === "thinking") {
        if (includeThinking) body.push(`[思考] ${clip(String(p.thinking ?? ""), 800)}`);
      }
      else if (p.type === "toolCall") body.push(`[调用工具 ${String(p.name)}] ${clip(JSON.stringify(p.arguments ?? {}), 1500)}`);
      else if (p.type === "image") body.push("[图片]");
    }
    return body.length ? `${title}\n${body.join("\n")}` : "";
  }
  if (e.type === "custom_message") {
    const c = e.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((x: { text?: string }) => x.text ?? "").join("\n") : "";
    return `## 注入消息\n${clip(text, maxTextChars)}`;
  }
  if (e.type === "branch_summary" || e.type === "compaction") {
    return `## 前序摘要\n${clip(String(e.summary ?? ""), 6000)}`;
  }
  return "";
}

export const DEFAULT_SUMMARY_PROMPT = `你是会话历史摘要器。把下面这段 agent 会话历史压缩成结构化摘要，供后续任务继承上下文。
要求：
1. 每个任务按「任务目标 → 完成的事实（产出、结论、改动清单）→ 关键依据（判断理由、代码位置 file:line）」记录；
2. 丢弃中间推演、重复内容、试错与回退；
3. 不确定或未完成的地方明确标出，不要补全或猜测。
输出 markdown，按任务分节，语言与原会话一致。`;

export const OUTLIER_COMPACTION_PROMPT = `你是会话上下文提纯器。请将以下任务执行记录提纯为简洁、客观的事实检查点摘要，剥离重复推演、试错过程与发散假设：
1. **任务目标**：原任务要求的核心目标与目标对象 ID；
2. **已落盘产物（以系统账本为准）**：原样保留输入中附带的系统已持久化产物清单，明确标注无需重复创建或提交；
3. **已核实事实**：已阅读的关键文件/行号范围及已确认的代码逻辑事实（附精确 file:line）；
4. **剩余待办**：完成本任务仅剩的具体收尾事项。
输出简洁的 Markdown，不推测未读代码。`;

export const OUTLIER_CONTINUATION_PROMPT =
  "当前任务输出消耗已超出同类任务常规预算，系统已将前序上下文提纯为上方事实摘要（历史推演已剥离，已写入数据库的产物均已保留）。请基于摘要中的已核实事实与当前职责边界直接推进剩余收尾工作，无需重读已确认部分，避免在边界问题上反复盘旋，尽快完成产物落盘并结束任务。";
