/**
 * 公共类型。只认识：容量 / 池 / 会话 / 任务 / 产物。不认识任何具体业务。
 */

import type { Model } from "@earendil-works/pi-ai";
import type { CreateAgentSessionOptions, CreateAgentSessionServicesOptions, ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";

/** pi 认识的思考档位。某一档某个模型支不支持，由 pi 按模型配置判断（`getSupportedThinkingLevels`），这里只是全集。 */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** 数字越小 = 越下游 = 越优先（缺省 50） */
export type Priority = number;

/** "provider/model" 或 "provider/model:thinking"，或直接给 pi 的 Model 对象 */
export type ModelRef = string | Model<any>;

// ---------------------------------------------------------------- 并行调度

export interface CapacityOptions {
  /** 绑定模型 → 这是一个"模型容量"；不填 = 普通资源（沙箱机位等） */
  model?: ModelRef;
  /**
   * 这个容量跑在哪个思考档位。给了模型对象时用它：模型对象本来带不了档位，只有从这里进得去，
   * 不必把档位塞进 "provider/model:thinking" 字符串再拆回来。
   */
  thinking?: ThinkingLevel;
  /** 同时几路。由外部能力决定（凭证并发 / 机位数），是真闸门 */
  concurrency: number;
  /** 等待超过此毫秒数视同最高优先（防饿死）。默认 15 分钟 */
  agingMs?: number;
}

export interface OutlierPolicy {
  /** 启用离群截断前需积累的已完成同侪样本数，默认 4 */
  minSamples?: number;
  /** 中位数倍数下界（Budget >= medianMultiplier * Median），默认 4 */
  medianMultiplier?: number;
  /** 鲁棒离散度倍数（Budget >= Median + madSigmaMultiplier * 1.4826 * MAD），默认 5 */
  madSigmaMultiplier?: number;
  /** 最近 2 轮内有实质产物写入时的单次收尾宽限比例，默认 0.25（+25%） */
  recentWriteGrace?: number;
  /** 单任务首次超预算时触发受控全段提纯压缩的次数上限，默认 1（设为 0 则直接走硬重置） */
  maxCompactions?: number;
  /** 定制化压缩后收敛续跑的预算占同侪预算比例，默认 0.75 */
  compactionBudgetRatio?: number;
  /** 定制化压缩系统提示词；不填用 SDK 默认事实提纯提示词 */
  compactionPrompt?: string;
  /** 定制化压缩后的收敛接续 user 提示词；不填用 SDK 默认收敛提示词 */
  continuationPrompt?: string;
  /** 压缩续跑仍超预算后触发干净上下文硬重置的次数上限，默认 1 */
  maxResets?: number;
  /** 压缩与硬重置均用尽后最后一次尝试的硬熔断预算倍数（相对同侪预算），默认 1.25 */
  hardCapRatio?: number;
}

export interface ContextWatermarkContext {
  percent: number;
  usedTokens: number;
  contextWindow: number;
  thresholdPercent: number;
  sessionName: string;
  roleName: string;
}

export interface ContextWatermarkRule {
  /** 触发水位百分比（0-100，例如 50、75） */
  percent: number;
  /** 通过 pi steer 注入的 user 提示词 */
  message: string | ((ctx: ContextWatermarkContext) => string);
}

export interface PoolOptions {
  /** 需要哪些容量：名字、名字列表、或 {名字: 份数}。一个池最多需要一个模型容量 */
  needs?: string | string[] | Record<string, number>;
  /** 池自己的上限，只限流。真实并发 = min(池, 容量) */
  concurrency: number;
  /** 默认优先级（越小越优先，表示越下游） */
  priority?: Priority;
  /** 输入：从哪种 类型+状态 取活（consume 默认用它） */
  reads?: ArtifactSelector;
  /** 输出：本池会写出哪些 类型(+状态)。声明了就校验：本池任务写出未声明的类型/状态会报错 */
  writes?: WriteSpec | WriteSpec[];
  /** 同侪自适应消耗离群截断与干净重采样策略（设为 true 使用默认策略） */
  outlier?: boolean | OutlierPolicy;
}

/** 输出声明：state 不填 = 该类型任意状态 */
export interface WriteSpec {
  kind: string;
  state?: string | string[];
}

/** 由各池 reads / writes 对出来的一段链路 */
export interface GraphEdge {
  from: string;
  to: string;
  kind: string;
  /** "*" = 任意状态 */
  state: string;
  /** 这一段此刻积压了多少条（匹配下游 reads 的产物数） */
  backlog: number;
}

export interface PoolGraph {
  edges: GraphEdge[];
  /** 有池读、没有池声明写（若由池外代码投放可忽略） */
  warnings: string[];
  /** 有池写、没有池读：通常是终态产出 */
  terminal: string[];
}

// ---------------------------------------------------------------- 角色 / 任务

/**
 * SDK 强制接管的 pi 创建选项 —— 这几样由 SDK 管，不能由角色指定：
 *   会话文件（周期标记 / 摘要 / 分叉 / 续跑）、模型（随容量许可）、注入产物工具与事件、
 *   创建时机与释放。其余 pi 选项一律直通。
 */
type ManagedOptions = "sessionManager" | "model" | "modelRuntime" | "thinkingLevel" | "scopedModels" | "agentDir" | "sessionStartEvent";

/**
 * 资源加载选项（不传 resourceLoader 时，SDK 用它们构造 pi 的 DefaultResourceLoader）。
 * 去掉了自动发现开关和资产路径：自动发现由 SDK 全关，资产在角色上声明（skills / extensions / prompts / context）。
 */
export type PiResourceOptions = Omit<
  NonNullable<CreateAgentSessionServicesOptions["resourceLoaderOptions"]>,
  DiscoveryOptions | AssetOptions
>;

/** pi 的自动发现开关 —— SDK 固定全关，不能改 */
type DiscoveryOptions = "noExtensions" | "noSkills" | "noPromptTemplates" | "noThemes" | "noContextFiles";
/** pi 的资产路径 —— 改由角色上的 skills / extensions / prompts 声明 */
type AssetOptions = "additionalExtensionPaths" | "additionalSkillPaths" | "additionalPromptTemplatePaths" | "extensionFactories";

/**
 * 可以原样交给 pi 的选项：createAgentSession 的选项（去掉 SDK 接管的）+ 资源加载选项
 * （systemPrompt / appendSystemPrompt / *Override 钩子 / eventBus …）。
 */
export type PiAgentOptions = Omit<CreateAgentSessionOptions, ManagedOptions> & PiResourceOptions;

/** 资产路径：绝对路径、相对路径（相对进程 cwd）、file: URL（如 new URL("./skills", import.meta.url)），或 npm: / git: 包源 */
export type AssetPath = string | URL;

/** 上下文文件（等同 AGENTS.md）：给路径就读文件，或直接给内容 */
export type ContextAsset = AssetPath | { name: string; content: string };

export interface AgentRole {
  name: string;
  /** 系统提示词：pi 没带基础提示词时它就是基础提示词；带了（pi.systemPrompt / pi.resourceLoader）就追加在后 */
  system: string;

  // ---- 资产：pi 的自动发现（cwd 的 .pi/ .agents/、~/.agents、AGENTS.md、APPEND_SYSTEM.md…）全关，只用这里声明的

  /** skills：SKILL.md 所在目录，或包含多个 skill 目录的父目录 */
  skills?: AssetPath[];
  /** 扩展：扩展文件 / 目录 / 包源，或内联的扩展工厂 (pi) => void */
  extensions?: Array<AssetPath | ExtensionFactory>;
  /** 提示词模板：.md 文件或目录；任务里发 /名字 会展开 */
  prompts?: AssetPath[];
  /** 上下文文件（等同 AGENTS.md），按顺序放进系统提示词 */
  context?: ContextAsset[];

  // ---- 工具

  /** 要开哪些工具（白名单）：pi 内置工具、扩展注册的工具都写这里；产物工具和 customTools 自动并入 */
  tools?: string[];
  /** 额外自定义工具；和 pi.customTools 合并 */
  customTools?: ToolDefinition<any, any, any>[];
  /** 注入 SDK 的产物工具（默认开）；可限定允许写的类型、可读类型与跨沙箱读取附件源文件回调 */
  artifactTool?: boolean | {
    kinds?: string[];
    readKinds?: string[];
    readAttachment?: (filePath: string) => Promise<Buffer | Uint8Array>;
  };
  /** 思考强度；不填用容量上模型串里的，再不填 "medium" */
  thinking?: ThinkingLevel;
  /** 上下文水位线提醒规则：工具轮结束时按上下文占用比例经 pi steer 注入 user 消息（同一压缩周期内每档最多触发一次） */
  contextWatermarks?: ContextWatermarkRule[];

  /**
   * 其余 pi 选项原样直通：excludeTools、settingsManager、cwd、systemPrompt、appendSystemPrompt、*Override 钩子……
   * 也可以是工厂，按当前模型 / 会话名决定。SDK 接管的（会话文件、模型、思考强度、agentDir）和自动发现开关不能写。
   */
  pi?: PiAgentOptions | ((ctx: { model: Model<any>; sessionName: string }) => PiAgentOptions | Promise<PiAgentOptions>);
}

/**
 * 一个 agent（一个会话的角色）的外部配置：模型、思考强度、技能、扩展、提示词与工具。
 * 由调用方按 agent 名给出；工作流只声明有哪些名字，这里负责规范与合并。
 */
export interface AgentConfig {
  /** "provider/model[:thinking]"，或直接给 pi Model；不填用 run 的默认 */
  model?: ModelRef;
  /** 思考强度；优先级低于 model 串里的，高于角色自己的 */
  thinking?: ThinkingLevel;
  /** 追加到角色技能上的路径 */
  skills?: AssetPath[];
  /** 追加到角色上的扩展 */
  extensions?: Array<AssetPath | ExtensionFactory>;
  /** 追加到角色上的提示词模板 */
  prompts?: AssetPath[];
  /** 追加到白名单里的工具名 */
  tools?: string[];
}

/** 一个可配的 agent：名字、给人看的标题与说明、它自己的默认配置。 */
export interface AgentSpec {
  key: string;
  title: string;
  description?: string;
  defaults?: AgentConfig;
}

/** 一次运行接受的 agent 配置，按名字。工作流要到没声明的名字是错误。 */
export type AgentConfigs = Readonly<Record<string, AgentConfig>>;

export interface RetryPolicy {
  /** 最多尝试几次（含首次）。默认 3 */
  max?: number;
  /** 重试前退避毫秒数；不填用 Run 的 retryBackoffMs（默认 3000ms） */
  backoffMs?: number;
  /** 第 2 次起的继续提示词；不填用 SDK 默认 */
  retryPrompt?: (err: string, attempt: number, original: string) => string;
}

export interface TaskOptions {
  retry?: RetryPolicy;
  /** 覆盖池的默认优先级 */
  priority?: Priority;
  /** 单次尝试超时（毫秒），超时视为失败、进入重试 */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 便于观测的短标签 */
  label?: string;
  /** 池声明了 writes 时，在提示词末尾附「本步骤需登记的产出」，默认 true */
  outputHint?: boolean;
}

export interface TaskResult {
  taskId: string;
  sessionId: string;
  /** 最后一条 assistant 回复的文本 */
  output: string;
  attempts: number;
  durationMs: number;
  /** 本任务期间登记的产物 */
  artifacts: Artifact[];
}

// ---------------------------------------------------------------- 产物

export interface FileRef {
  /** 相对 run.cwd 的路径 */
  path: string;
  sha256: string;
  bytes: number;
}

/** 来源：SDK 自动附带，使用者不填 */
export interface ArtifactSource {
  runId: string;
  by: "tool" | "hook" | "code";
  sessionId?: string;
  taskId?: string;
  attempt?: number;
  pool?: string;
  /** 若在消费循环里写：正在处理的那条产物 */
  item?: string;
}

/** 附件类别 */
export type AttachmentKind = "poc" | "binary" | "screenshot" | "log" | "evidence";

export interface ArtifactAttachment {
  id: string;
  artifactId: string;
  name: string;
  /** 相对 attachmentRoot 的路径，例如 attachments/<artifactId>/<name> */
  relPath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  kind: AttachmentKind;
  description: string;
  createdAt: number;
}

export interface Artifact<F extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  kind: string;
  state: string;
  uniqueKey?: string;
  title?: string;
  summary?: string;
  fields: F;
  file?: FileRef;
  attachments?: ArtifactAttachment[];
  source: ArtifactSource;
  /** 每次改动的来源都追加在这里（最多保留 50 条） */
  history: Array<{ at: number; state: string; source: ArtifactSource }>;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface ArtifactSummary {
  id: string;
  kind: string;
  state: string;
  uniqueKey?: string;
  title: string;
  summary: string;
  version: number;
  attachmentCount: number;
  createdAt: number;
  updatedAt: number;
  fields?: Record<string, unknown>;
}

export type DuplicatePolicy = "reject" | "return_existing" | "upsert";

export interface ArtifactListOptions {
  kind: string;
  state?: string | string[];
  where?: Record<string, unknown>;
  q?: string;
  sort?: "updated_desc" | "created_desc" | "created_asc";
  page?: number;
  pageSize?: number;
}

export interface ArtifactListResult {
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  items: ArtifactSummary[];
}

export interface ArtifactStatsOptions {
  kind?: string;
  groupBy?: string;
  includeMetrics?: boolean;
  allowedKinds?: ReadonlySet<string>;
}

export interface ArtifactKindStats {
  total: number;
  byState: Record<string, number>;
  byGroup?: Record<string, number>;
}

export interface ArtifactStatsResult {
  counts: Record<string, ArtifactKindStats>;
  metrics?: Record<string, unknown>;
}

export type ArtifactMetricsProvider = (opts: { kind?: string }) => unknown;

export interface ArtifactSelector {
  kind: string;
  state?: string | string[];
  where?: (a: Artifact) => boolean;
}

export interface BeforeWriteContext {
  op: "create" | "patch";
  id: string;
  kind: string;
  state: string;
  prevState?: string;
  fields: Record<string, unknown>;
  prevFields?: Record<string, unknown>;
  source: ArtifactSource;
}

/** 类型约束与钩子（全部可选）：声明了就校验/规范化，不声明就不管 */
export interface KindSpec {
  /** 允许的状态 */
  states?: string[];
  /** 新建时的默认状态；不填 "new" */
  initial?: string;
  /** 允许的状态迁移 from → [to...]；不填 = 任意 */
  transitions?: Record<string, string[]>;
  /** 必填字段 */
  required?: string[];
  /** 逻辑去重键：返回非空字符串时受 SQLite UNIQUE(kind, unique_key) 原子约束 */
  uniqueKey?: (fields: Record<string, unknown>) => string | null | undefined;
  /** 写入前校验与规范化：抛 Error/ArtifactError 即拦截；返回对象替换 fields */
  beforeWrite?: (ctx: BeforeWriteContext) => Record<string, unknown> | void;
  /** 提取列表标题、精简摘要与检索串 */
  summarize?: (fields: Record<string, unknown>) => { title?: string; summary?: string; searchText?: string };
  /** list 摘要投影中额外携带的 fields 键名 */
  listFields?: string[];
}

// ---------------------------------------------------------------- 上下文

/** 摘要程度：仅过程 / 过程+回复 / 全部（含任务提示词） */
export type SummaryRange = "process" | "process+output" | "all";

export interface SummarySpec {
  /** 默认 "process+output" */
  range?: SummaryRange;
  /** 摘要规范（进 system 位置）；不填用 SDK 默认 */
  prompt?: string;
  /** null = 合规；字符串 = 不合规原因 → 带着原因重试 */
  validate?: (text: string) => string | null;
  /** 不合规时重试几次，默认 1 */
  maxRetries?: number;
  /** 用哪个模型容量做摘要；不填用 run 的 summaryCapacity，再不填用第一个模型容量 */
  capacity?: string;
  maxTokens?: number;
  /** 同会话 + 同任务 + 同 range + 同提示词 的旧摘要直接复用（默认 true） */
  reuse?: boolean;
  /** 允许对仍在运行中的任务按当前已落盘条目做即时快照摘要（按当前叶子条目隔离缓存，不污染终态摘要） */
  allowRunning?: boolean;
}

export type TakeMode = "raw" | "digest" | "skip";
export type RunningTaskPolicy = "snapshot" | "wait" | "error";

export interface InheritPlan {
  /** 没单独指定的任务用它；默认 "raw" */
  default?: TakeMode;
  /** 按任务单独指定 */
  tasks?: Record<string, TakeMode>;
  /** 失败的任务也带上（默认 false） */
  includeFailed?: boolean;
  /** 命中仍在运行中的任务时的策略：snapshot（即时快照）| wait（等任务结束）| error（报错）；默认显式指定的任务走 snapshot，其余跳过 */
  onRunning?: RunningTaskPolicy;
  /** digest 模式用的摘要参数 */
  digest?: SummarySpec;
}

export interface ForkOptions {
  /** 新会话名（同一 run 内唯一）；不填自动生成 */
  name?: string;
  /** 子会话换角色；不填沿用父会话 */
  agent?: AgentRole;
  /** 继承方案；false = 全新会话（只留血缘） */
  inherit?: InheritPlan | false;
  /** 只考虑到这个任务为止（含）；不填 = 当前全部 */
  upTo?: string;
}

export interface TaskView {
  taskId: string;
  label?: string;
  status: "running" | "done" | "failed" | "aborted";
  attempts: number;
  promptPreview: string;
  /** 第一次尝试的启动标记条目 id */
  startEntry: string;
  /** 最后一次尝试的结束标记条目 id */
  endEntry?: string;
  /** 谁跑的：分叉继承来的任务保留原会话名 */
  origin: string;
}

export interface Digest {
  id: string;
  sessionId: string;
  tasks: string[];
  range: SummaryRange;
  text: string;
  promptHash: string;
  createdAt: number;
}

// ---------------------------------------------------------------- 事件 / 观测

export type RunEvent =
  | { type: "capacity:grant"; capacity: string; tag: string; waitedMs: number }
  | { type: "capacity:release"; capacity: string; tag: string; heldMs: number }
  | { type: "task:start"; taskId: string; pool: string; session: string; attempt: number; label?: string }
  | { type: "task:retry"; taskId: string; pool: string; attempt: number; reason: string }
  | { type: "session:recovery"; session: string; kind: "length" | "empty_turn"; attempt: number; limit: number }
  | {
      type: "task:outlier-compact";
      taskId: string;
      pool: string;
      session: string;
      compactCount: number;
      outputTokens: number;
      budgetTokens: number;
      nextBudgetTokens: number;
      peerMedianTokens: number;
      peerSamples: number;
    }
  | {
      type: "task:outlier-reset";
      taskId: string;
      pool: string;
      session: string;
      resetCount: number;
      outputTokens: number;
      budgetTokens: number;
      peerMedianTokens: number;
      peerSamples: number;
      archivedFile?: string;
    }
  | {
      type: "task:outlier-abort";
      taskId: string;
      pool: string;
      session: string;
      outputTokens: number;
      budgetTokens: number;
      peerMedianTokens: number;
      peerSamples: number;
    }
  | {
      type: "session:context-watermark";
      session: string;
      pool?: string;
      taskId?: string;
      thresholdPercent: number;
      percent: number;
      usedTokens: number;
      contextWindow: number;
    }
  | { type: "task:end"; taskId: string; pool: string; status: "done" | "failed" | "aborted"; attempts: number; ms: number; error?: string }
  | { type: "artifact:write"; id: string; kind: string; state: string; prev?: string; by: ArtifactSource["by"]; pool?: string; version: number; changedFields?: string[] }
  | { type: "artifact:attach"; id: string; attachmentId: string; name: string; relPath: string; kind: AttachmentKind; sizeBytes: number; by: ArtifactSource["by"]; pool?: string }
  | { type: "artifact:rejected"; kind: string; path?: string; reason: string; by: ArtifactSource["by"]; taskId?: string }
  | { type: "summary"; session: string; tasks: string[]; mode: "digest" | "compress"; reused: boolean }
  | { type: "fork"; parent: string; child: string; inherit: string }
  | { type: "step"; name: string; status: "skipped" | "done" | "failed" }
  | { type: "consumer:item-failed"; pool: string; item: string; error: string }
  | { type: "extension:error"; session: string; extension: string; event: string; error: string }
  | { type: "run:stopping"; reason: string };

export type TimedEvent = RunEvent & { ts: number };

// ---------------------------------------------------------------- 错误

export class TaskFailed extends Error {
  readonly taskId: string;
  readonly attempts: number;
  constructor(taskId: string, attempts: number, cause: string) {
    super(`任务 ${taskId} 在 ${attempts} 次尝试后失败：${cause}`);
    this.name = "TaskFailed";
    this.taskId = taskId;
    this.attempts = attempts;
  }
}

export class TaskOutlierExhausted extends TaskFailed {
  readonly outputTokens: number;
  readonly budgetTokens: number;
  constructor(taskId: string, attempts: number, outputTokens: number, budgetTokens: number) {
    super(taskId, attempts, `同侪消耗离群硬熔断（输出 ${outputTokens} > 封顶预算 ${budgetTokens}）`);
    this.name = "TaskOutlierExhausted";
    this.outputTokens = outputTokens;
    this.budgetTokens = budgetTokens;
  }
}

export class TaskAborted extends Error {
  readonly taskId: string;
  constructor(taskId: string) {
    super(`任务 ${taskId} 被中止`);
    this.name = "TaskAborted";
    this.taskId = taskId;
  }
}

export class SummaryFailed extends Error {
  constructor(reason: string) {
    super(`摘要不合规范：${reason}`);
    this.name = "SummaryFailed";
  }
}

export class ArtifactError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "ArtifactError";
  }
}

export class ArtifactConflictError extends ArtifactError {
  readonly existingId: string;
  readonly existingState: string;
  readonly uniqueKey?: string;
  constructor(msg: string, info: { existingId: string; existingState: string; uniqueKey?: string }) {
    super(msg);
    this.name = "ArtifactConflictError";
    this.existingId = info.existingId;
    this.existingState = info.existingState;
    this.uniqueKey = info.uniqueKey;
  }
}

export class RunStopped extends Error {
  constructor(reason: string) {
    super(`run 已停止：${reason}`);
    this.name = "RunStopped";
  }
}
