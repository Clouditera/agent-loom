/**
 * 支柱① 上下文：Session = 一个 pi 会话文件（条目树）+ 一个角色。
 *
 * 会话组成（pi 1.3.0 实测）：系统提示词以 system 消息落进条目树（首次全量、之后补丁）；
 * 任务周期的边界由 SDK 写成 custom 条目（不进 LLM 上下文，随条目树走）。
 *
 * 能力：
 *   tasks()   看这个会话跑过哪些任务（按周期标记重建，续跑时天然还原）
 *   digest()  旁路摘要：只读，按任务取一段历史、调模型、登记成产物；不改会话、不要求叶子退回
 *   compress()原位压缩：用 pi 的 context_edit 把任意任务段替换成摘要（只追加、可撤回）
 *   fork()    分叉：落新会话文件；按任务选 原文 / 摘要 / 不带；可换角色
 *
 * 并发铁律：同一会话同一时刻只有一个 Task 在写（lock）。要并发 → fork 成不同会话。
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { relative, resolve, sep, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import type { Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
  type ResourceLoader,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ArtifactStore } from "./artifacts.ts";
import {
  EMPTY_TURN_NUDGE_PROMPT,
  inspectTurnMessages,
  isDeterministicModelError,
  LENGTH_CONTINUATION_PROMPT,
  type RecoveryPolicy,
  type TurnMessageLike,
} from "./recovery.ts";
import { CYCLE_TYPE, DIGEST_TYPE, cycleData, DEFAULT_SUMMARY_PROMPT, OUTLIER_COMPACTION_PROMPT, serializeSegment, type CycleData, type EntryLike } from "./serialize.ts";
import type { AgentRole, ArtifactSource, AssetPath, AttachmentKind, ContextAsset, ContextWatermarkRule, Digest, DuplicatePolicy, ForkOptions, InheritPlan, PiAgentOptions, PiResourceOptions, RunEvent, RunningTaskPolicy, SummarySpec, TakeMode, TaskView, ThinkingLevel } from "./types.ts";
import { ArtifactConflictError, ArtifactError } from "./types.ts";
import { clip, hashText, Mutex, sha256 } from "./util.ts";

export const DIGEST_KIND = "sdk:digest";

export interface TrackFiles {
  /** 相对 run.cwd 的目录；agent 用 write/edit 写进这里的文件会被自动登记 */
  dir: string;
  kind: string;
  state?: string;
}

/** Session 需要从 Run 拿的东西（避免循环依赖） */
export interface SessionHost {
  runId: string;
  cwd: string;
  workdir: string;
  modelRuntime: import("@earendil-works/pi-coding-agent").ModelRuntime;
  artifacts: ArtifactStore;
  piSettings: Record<string, unknown>;
  recovery: RecoveryPolicy;
  trackFiles: TrackFiles[];
  emit(e: RunEvent): void;
  summarize(text: string, spec: SummarySpec): Promise<string>;
  summarizeDirect(model: Model<any>, thinking: ThinkingLevel | undefined, systemPrompt: string, userText: string, signal?: AbortSignal): Promise<string>;
  findSession(name: string): Session | undefined;
  reopenSession(name: string, role: AgentRole, fallbackParent?: string): Session | undefined;
  createSessionFile(name: string, entries: EntryLike[], parentFile?: string, overwrite?: boolean): string;
  registerSession(s: Session): void;
}

export interface OutlierTrigger {
  liveOutputTokens: number;
  budgetTokens: number;
  peerMedianTokens: number;
  peerSamples: number;
}

export interface OutlierCheckState {
  liveOutputTokens: number;
  completedTurns: number;
  recentWrite: boolean;
  inToolExecution: boolean;
}

export interface PromptOutcome {
  ok: boolean;
  output: string;
  outputTokens: number;
  error?: string;
  aborted?: boolean;
  outlier?: OutlierTrigger;
  /** false = 确定性失败或语义恢复已耗尽，外层 Pool 不应盲目重跑 */
  retryable?: boolean;
}

export class Session {
  readonly name: string;
  readonly file: string;
  role: AgentRole;
  readonly parent?: string;
  /** 同一会话同一时刻只允许一个 Task */
  readonly lock = new Mutex();
  /** @internal 当前在跑的任务（产物工具 / 文件钩子据此自动填来源） */
  current?: { taskId: string; attempt: number; pool: string; item?: string; written: string[] };

  private host: SessionHost;
  private sm: SessionManager;
  private agent?: AgentSession;
  private agentModelKey?: string;
  private unsubscribe?: () => void;
  private pendingArgs = new Map<string, Record<string, unknown>>();
  private firedWatermarks = new Set<number>();
  private recoveryCount = 0;
  private clockPauseDepth = 0;
  private clockPauseStartedAt = 0;
  private clockCtl?: { pause(): void; resume(pausedMs: number): void };

  private constructor(host: SessionHost, name: string, role: AgentRole, file: string, parent?: string) {
    this.host = host;
    this.name = name;
    this.role = role;
    this.file = file;
    this.parent = parent;
    this.sm = SessionManager.open(file, join(host.workdir, "sessions"), host.cwd);
  }

  /** @internal 打开（或复活）会话文件；上次进程退出时没收尾的任务补一个 aborted 结束标记 */
  static open(host: SessionHost, name: string, role: AgentRole, file: string, parent?: string): Session {
    if (role.pi && typeof role.pi !== "function") assertNoManaged(role, role.pi);
    const s = new Session(host, name, role, file, parent);
    for (const t of s.tasks()) {
      if (t.status !== "running") continue;
      s.appendCycle({ phase: "end", taskId: t.taskId, attempt: t.attempts, session: t.origin, status: "aborted", error: "上次进程退出时任务未完成" });
    }
    return s;
  }

  // ------------------------------------------------------------ 只读

  /** 这个会话（当前路径上）跑过的任务，按先后顺序 */
  tasks(): TaskView[] {
    const views = new Map<string, TaskView>();
    for (const e of this.branch()) {
      const cd = cycleData(e);
      if (!cd) continue;
      let v = views.get(cd.taskId);
      if (cd.phase === "start") {
        if (!v) {
          v = { taskId: cd.taskId, label: cd.label, status: "running", attempts: 0, promptPreview: clip(cd.prompt ?? "", 80), startEntry: e.id, origin: cd.session };
          views.set(cd.taskId, v);
        }
        v.attempts = Math.max(v.attempts, cd.attempt);
        v.status = "running";
      } else if (v) {
        v.status = cd.status ?? "done";
        v.endEntry = e.id;
      }
    }
    return [...views.values()];
  }

  task(taskId: string): TaskView | undefined {
    return this.tasks().find((t) => t.taskId === taskId);
  }

  /** pi 报告的上下文占用（未跑过任务时为 undefined） */
  contextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined {
    return this.agent?.getContextUsage() as { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  }

  /** 当前路径上的全部条目（调试 / 自定义处理用） */
  entries(): EntryLike[] {
    return this.branch();
  }

  // ------------------------------------------------------------ 摘要

  /**
   * 旁路摘要：只读。按任务编号取那一段历史 → 按程度裁剪 → 调模型（过容量门）→ 登记成 sdk:digest 产物。
   * 同会话 + 同任务 + 同程度 + 同提示词 的旧摘要默认直接复用。
   */
  async digest(taskIds: string | string[], spec: SummarySpec = {}): Promise<Digest> {
    const ids = [taskIds].flat();
    if (ids.length === 0) throw new Error("digest：至少给一个任务编号");
    const views = this.requireTasks(ids);
    const hasRunning = views.some((v) => v.status === "running");
    if (hasRunning && !spec.allowRunning) {
      const running = views.find((v) => v.status === "running")!;
      throw new Error(`digest：任务 ${running.taskId} 还在跑`);
    }
    const segments = ids.map((tid) => this.segment(tid));
    const snapshotLeaf = hasRunning ? (segments.at(-1)?.at(-1)?.id ?? "") : "";
    const range = spec.range ?? "process+output";
    const prompt = spec.prompt ?? DEFAULT_SUMMARY_PROMPT;
    const promptHash = hashText(prompt);
    const id = `digest:${this.name}:${hashText(`${ids.join(",")}|${range}|${promptHash}${snapshotLeaf ? `|snap:${snapshotLeaf}` : ""}`)}`;

    const cached = this.host.artifacts.get(id);
    if (cached && spec.reuse !== false) {
      this.host.emit({ type: "summary", session: this.name, tasks: ids, mode: "digest", reused: true });
      return toDigest(cached.fields);
    }

    const history = segments.map((seg) => serializeSegment(seg, range)).filter(Boolean).join("\n\n---\n\n");
    const text = await this.host.summarize(
      `以下是要摘要的会话历史（任务 ${ids.join(", ")}）：\n\n${history || "（这段没有可摘要的内容）"}`,
      { ...spec, prompt },
    );
    const d: Digest = { id, sessionId: this.name, tasks: ids, range, text, promptHash, createdAt: Date.now() };
    const source: ArtifactSource = { runId: this.host.runId, by: "code", sessionId: this.name };
    if (cached) this.host.artifacts.update(id, { fields: { ...d } }, source);
    else this.host.artifacts.create(DIGEST_KIND, { id, state: "ready", fields: { ...d } }, source);
    this.host.emit({ type: "summary", session: this.name, tasks: ids, mode: "digest", reused: false });
    return d;
  }

  /**
   * 原位压缩：先拿（或复用）这些任务的摘要，再用 pi 的 context_edit
   * 把这段历史在本会话上下文里替换成摘要。原条目仍在文件里，以后选"原文继承"照样取得到。
   */
  async compress(taskIds: string | string[], spec: SummarySpec = {}): Promise<Digest> {
    const release = await this.lock.lock();
    try {
      const ids = [taskIds].flat();
      const d = await this.digest(ids, spec);
      const targets = ids.flatMap((tid) => this.segment(tid)).filter(isContextEntry);
      if (targets.length > 0) {
        this.sm.appendContextEdit(targets[0]!.id, { content: `[已压缩 · 任务 ${ids.join(", ")}]\n\n${d.text}` } as never);
        for (const e of targets.slice(1)) this.sm.appendContextEdit(e.id, null);
      }
      this.host.emit({ type: "summary", session: this.name, tasks: ids, mode: "compress", reused: false });
      return d;
    } finally {
      release();
    }
  }

  // ------------------------------------------------------------ 分叉

  /**
   * 分叉：写一个新会话文件，按任务选 原文(raw) / 摘要(digest) / 不带(skip)。
   * 原文 = 整段任务逐条复制（含工具调用与返回、周期标记）；上游的 system 消息不复制，
   * 子会话第一次请求时写入自己的系统提示词 → 可换角色。
   * 同名分叉已存在时直接返回它（续跑时幂等）。
   */
  async fork(opts: ForkOptions = {}): Promise<Session> {
    const name = opts.name ?? `${this.name}~${randomBytes(3).toString("hex")}`;
    const targetRole = opts.agent ?? this.role;
    const existing = this.host.reopenSession(name, targetRole, this.name);
    if (existing) return existing;

    let views = this.tasks();
    if (opts.upTo) {
      const i = views.findIndex((v) => v.taskId === opts.upTo);
      if (i < 0) throw new Error(`fork：会话 ${this.name} 上没有任务 ${opts.upTo}`);
      views = views.slice(0, i + 1);
    }
    const entries: EntryLike[] = [];
    const plan = opts.inherit === false ? undefined : (opts.inherit ?? {});
    if (plan) {
      const known = new Set(views.map((v) => v.taskId));
      for (const tid of Object.keys(plan.tasks ?? {})) {
        if (!known.has(tid)) throw new Error(`fork：继承方案里的任务 ${tid} 不在会话 ${this.name} 上`);
      }
      const modeOf = (v: TaskView): TakeMode => plan.tasks?.[v.taskId] ?? plan.default ?? "raw";
      if (plan.onRunning === "wait" && views.some((v) => v.status === "running" && modeOf(v) !== "skip")) {
        const release = await this.lock.lock();
        release();
        views = this.tasks();
        if (opts.upTo) {
          const i = views.findIndex((v) => v.taskId === opts.upTo);
          if (i >= 0) views = views.slice(0, i + 1);
        }
      }
      // 相邻、同为 digest 的任务合并成一次摘要
      const groups: Array<{ mode: TakeMode; ids: string[]; hasRunning: boolean }> = [];
      for (const v of views) {
        const mode = modeOf(v);
        if (mode === "skip") continue;
        if (v.status === "running") {
          const explicit = Boolean(plan.tasks && v.taskId in plan.tasks);
          const effective: RunningTaskPolicy | "skip" = plan.onRunning ?? (explicit ? "snapshot" : "skip");
          if (effective === "skip") continue;
          if (effective === "error") throw new Error(`fork：任务 ${v.taskId} 仍在运行中，无法按 onRunning=error 继承`);
        } else if (v.status !== "done" && !plan.includeFailed) {
          continue;
        }
        const last = groups.at(-1);
        if (last && last.mode === mode) {
          last.ids.push(v.taskId);
          if (v.status === "running") last.hasRunning = true;
        } else {
          groups.push({ mode, ids: [v.taskId], hasRunning: v.status === "running" });
        }
      }
      for (const g of groups) {
        if (g.mode === "raw") {
          for (const tid of g.ids) entries.push(...this.segment(tid).filter(isRawCopyable).map((e) => structuredClone(e)));
        } else {
          const d = await this.digest(g.ids, { ...(plan.digest ?? {}), ...(g.hasRunning ? { allowRunning: true } : {}) });
          entries.push(digestEntry(d));
        }
      }
    }
    const file = this.host.createSessionFile(name, entries, this.file, true);
    const child = Session.open(this.host, name, targetRole, file, this.name);
    this.host.registerSession(child);
    this.host.emit({ type: "fork", parent: this.name, child: name, inherit: plan && entries.length > 0 ? describePlan(plan) : "none" });
    return child;
  }

  // ------------------------------------------------------------ 给 Task 用（内部）

  /** @internal */
  async ensureAgent(model: Model<any>, thinking: ThinkingLevel): Promise<AgentSession> {
    const baseKey = `${model.provider}/${model.id}`;
    const loomHeaderSig = [model.headers?.["x-loom-priority"], model.headers?.["x-loom-stage"], model.headers?.["x-loom-node"]].filter(Boolean).join("|");
    const key = loomHeaderSig ? `${baseKey}#${loomHeaderSig}` : baseKey;
    if (!this.agent) {
      const pi = await this.piOptions(model);
      const cwd = pi.cwd ?? this.host.cwd;
      const custom: ToolDefinition<any, any, any>[] = [...(this.role.customTools ?? []), ...(pi.customTools ?? [])];
      if (this.role.artifactTool !== false) custom.push(this.makeArtifactTool());
      const tools = [...new Set([...(this.role.tools ?? []), ...(pi.tools ?? []), ...custom.map((t) => t.name)])];
      const settingsManager = pi.settingsManager ?? SettingsManager.inMemory(this.host.piSettings as never);
      const sessionStartEvent = this.startEvent();
      const { session } = await createAgentSession({
        ...pi, // 资源发现选项 createAgentSession 不认，会被忽略；它们在下面的加载器里生效
        // ↓ SDK 接管：会话文件、模型、产物工具注入、创建时机（角色传了会在创建会话时直接报错）
        cwd,
        agentDir: join(this.host.workdir, "agent"),
        model,
        thinkingLevel: thinking,
        modelRuntime: this.host.modelRuntime,
        sessionManager: this.sm,
        resourceLoader: await this.resourceLoader(pi, cwd, settingsManager),
        tools,
        customTools: custom,
        settingsManager,
        sessionStartEvent,
      });
      // 模型回退守卫：pi 在凭证缺失时可能静默换成别的模型，这里硬失败
      const got = session.model ? `${session.model.provider}/${session.model.id}` : "（无）";
      if (got !== baseKey) {
        session.dispose();
        throw new Error(`模型回退：要求 ${baseKey}，实际生效 ${got}。请检查该 provider 的凭证。`);
      }
      this.agent = session;
      this.agentModelKey = key;
      this.unsubscribe = session.subscribe((ev) => this.onEvent(ev as unknown as Record<string, unknown>));
      // 绑定扩展：发 session_start（MCP 等扩展在这里连服务器 / 注册工具）和 resources_discover。
      // pi 的 CLI / RPC 都会调这一步；SDK 不调，靠 session_start 启动的扩展就全部哑火。
      try {
        await session.bindExtensions({
          mode: "print",
          onError: (e) =>
            this.host.emit({ type: "extension:error", session: this.name, extension: e.extensionPath, event: e.event, error: e.error }),
        });
      } catch (err) {
        await this.dispose();
        throw err;
      }
    } else if (this.agentModelKey !== key) {
      await this.agent.setModel(model);
      this.agentModelKey = key;
    }
    this.agent.setThinkingLevel(thinking);
    return this.agent;
  }

  /** 角色的 pi 选项：对象或按当前模型 / 会话名计算的工厂 */
  private async piOptions(model: Model<any>): Promise<PiAgentOptions> {
    const raw = this.role.pi;
    const pi = (typeof raw === "function" ? await raw({ model, sessionName: this.name }) : raw) ?? {};
    assertNoManaged(this.role, pi);
    return pi;
  }

  /**
   * 资源加载器：pi 的 DefaultResourceLoader，**自动发现全关**，只加载角色声明的资产
   * （skills / extensions / prompts / context）。其余 pi 资源选项原样交给它。
   * 角色的 system 总是生效：pi 没带基础提示词时它就是基础提示词；带了（systemPrompt 或自己的 resourceLoader）就追加在后。
   * 自带 resourceLoader = 自己负责全部资源，SDK 不再干预（此时不能再在角色上声明资产）。
   */
  private async resourceLoader(pi: PiAgentOptions, cwd: string, settingsManager: unknown): Promise<ResourceLoader> {
    const given = pi.resourceLoader;
    const role = this.role;
    if (!given) {
      const system = role.system;
      const ownBase = pi.systemPrompt !== undefined;
      const userAppend = pi.appendSystemPromptOverride;
      const userAgents = pi.agentsFilesOverride;
      const extensions = role.extensions ?? [];
      const skills = (role.skills ?? []).map(assetPath);
      const prompts = (role.prompts ?? []).map(assetPath);
      const extPaths = extensions.filter((e) => typeof e !== "function").map((e) => assetPath(e as AssetPath));
      const missing = [
        ...skills.filter(isMissing).map((x) => `skill 路径不存在：${x}`),
        ...prompts.filter(isMissing).map((x) => `提示词模板路径不存在：${x}`),
        ...extPaths.filter(isMissing).map((x) => `扩展路径不存在：${x}`),
      ];
      if (missing.length) throw new Error(`角色 ${role.name} 的资产加载失败：\n  ${missing.join("\n  ")}`);
      const declaredContext = { agentsFiles: (role.context ?? []).map((c, i) => readContext(role, c, i)) };
      const loader = new DefaultResourceLoader({
        ...(pi as PiResourceOptions),
        cwd,
        agentDir: join(this.host.workdir, "agent"),
        settingsManager: settingsManager as never,
        // 自动发现全关：cwd 的 .pi/ 与 .agents/、~/.agents、设置里的包、AGENTS.md、SYSTEM.md / APPEND_SYSTEM.md
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        appendSystemPrompt: pi.appendSystemPrompt ?? [],
        // 只用声明的资产 + SDK 内置上下文治理扩展（水位线 steer 与自动压缩账本注入）
        additionalSkillPaths: skills,
        additionalPromptTemplatePaths: prompts,
        additionalExtensionPaths: extPaths,
        extensionFactories: [
          this.makeGovernanceExtension(),
          ...extensions.filter((e): e is ExtensionFactory => typeof e === "function"),
        ],
        agentsFilesOverride: () => (userAgents ? userAgents(declaredContext) : declaredContext),
        systemPrompt: ownBase ? pi.systemPrompt : system,
        appendSystemPromptOverride:
          ownBase && system ? (base) => [...(userAppend ? userAppend(base) : base), system] : userAppend,
      });
      await loader.reload();
      const problems = [
        ...loader.getExtensions().errors.map((e) => `扩展 ${e.path}：${e.error}`),
        ...loader.getSkills().diagnostics.filter((d) => d.type === "error").map((d) => `skill ${d.path ?? ""}：${d.message}`),
        ...loader.getPrompts().diagnostics.filter((d) => d.type === "error").map((d) => `提示词模板 ${d.path ?? ""}：${d.message}`),
      ];
      if (problems.length) throw new Error(`角色 ${role.name} 的资产加载失败：\n  ${problems.join("\n  ")}`);
      return loader;
    }
    const declared = (["skills", "extensions", "prompts", "context"] as const).filter((k) => role[k]?.length);
    if (declared.length) {
      throw new Error(`角色 ${role.name}：自带 pi.resourceLoader 时，${declared.join(" / ")} 请在你的加载器里提供`);
    }
    const system = role.system;
    return {
      getExtensions: () => given.getExtensions(),
      getSkills: () => given.getSkills(),
      getPrompts: () => given.getPrompts(),
      getThemes: () => given.getThemes(),
      getAgentsFiles: () => given.getAgentsFiles(),
      getSystemPrompt: () => given.getSystemPrompt(),
      getSystemPromptSource: () => given.getSystemPromptSource(),
      getAppendSystemPrompt: () => (system ? [...given.getAppendSystemPrompt(), system] : given.getAppendSystemPrompt()),
      getAppendSystemPromptSources: () => given.getAppendSystemPromptSources(),
      extendResources: (paths) => given.extendResources(paths),
      reload: async (opts) => given.reload(opts),
    };
  }

  /** @internal */
  appendCycle(data: CycleData): string {
    return this.sm.appendCustomEntry(CYCLE_TYPE, data);
  }

  /** 等待人工审批等外部阻塞期间暂停本会话 promptOnce 计时器，恢复后按实际等待时长顺延截止时间 */
  async withClockPaused<T>(fn: () => Promise<T>): Promise<T> {
    if (this.clockPauseDepth === 0) {
      this.clockPauseStartedAt = Date.now();
      this.clockCtl?.pause();
    }
    this.clockPauseDepth += 1;
    try {
      return await fn();
    } finally {
      this.clockPauseDepth -= 1;
      if (this.clockPauseDepth === 0) {
        const pausedMs = Math.max(0, Date.now() - this.clockPauseStartedAt);
        this.clockCtl?.resume(pausedMs);
      }
    }
  }

  /** @internal 截取当前会话在本次任务启动前的可继承条目快照（供离群重置时回退到任务前基线） */
  snapshotPreTaskEntries(): EntryLike[] {
    return this.branch().filter(isRawCopyable).map((e) => structuredClone(e));
  }

  /** @internal 从 SQLite 提取当前会话已持久化的产物账本，供离群定制压缩和常规自动压缩注入，消除压缩失忆 */
  formatPersistedArtifactsLedger(): string {
    const ids = new Set<string>();
    if (this.current?.item) ids.add(this.current.item);
    for (const id of this.current?.written ?? []) ids.add(id);
    try {
      const rows = this.host.artifacts
        .db()
        .prepare(
          "SELECT DISTINCT artifact_id FROM artifact_events WHERE json_extract(actor_json, '$.sessionId') = ? AND kind NOT LIKE 'sdk:%' ORDER BY seq ASC",
        )
        .all(this.name) as Array<{ artifact_id?: string }>;
      for (const r of rows) {
        if (typeof r.artifact_id === "string" && r.artifact_id) ids.add(r.artifact_id);
      }
    } catch {
      /* 事件表查询异常时退化使用内存 written 列表 */
    }
    if (ids.size === 0) return "";
    const lines: string[] = [];
    for (const id of ids) {
      const a = this.host.artifacts.get(id);
      if (!a || a.kind.startsWith("sdk:")) continue;
      const isTarget = this.current?.item === a.id;
      const tag = isTarget ? "当前处理目标" : "已落盘";
      lines.push(`- [${tag} · ${a.kind}] ${a.id}（state=${a.state}, v${a.version}）${a.title ? `：${clip(a.title, 120)}` : ""}`);
      for (const [fieldKey, fieldVal] of Object.entries(a.fields ?? {})) {
        if (!Array.isArray(fieldVal) || fieldVal.length === 0) continue;
        const first = fieldVal[0];
        if (!first || typeof first !== "object" || Array.isArray(first)) continue;
        const rec = first as Record<string, unknown>;
        if (!("id" in rec) && !("topic" in rec) && !("title" in rec)) continue;
        const items = fieldVal.slice(0, 30).map((raw) => {
          const item = (raw ?? {}) as Record<string, unknown>;
          const itemId = typeof item.id === "string" ? item.id : "";
          const label = typeof item.topic === "string" ? item.topic : typeof item.title === "string" ? item.title : "";
          return [itemId, clip(label, 60)].filter(Boolean).join(":");
        }).filter(Boolean);
        if (items.length > 0) {
          lines.push(`  - 已持久化 ${fieldKey}（共 ${fieldVal.length} 项）：${items.join("；")}${fieldVal.length > 30 ? " …" : ""}`);
        }
      }
    }
    if (lines.length === 0) return "";
    return `## 系统已持久化产物账本（已安全写入 SQLite，请勿重复创建或重新提交）\n${lines.join("\n")}`;
  }

  /** @internal 离群受控全段提纯压缩：剥离历史 <thinking> 与死循环试错，注入 SQLite 产物账本并落盘为 compaction 检查点 */
  async compactForOutlier(opts: {
    taskId: string;
    model: Model<any>;
    thinking?: ThinkingLevel;
    prompt?: string;
    signal?: AbortSignal;
  }): Promise<{ summary: string; tokensBefore: number }> {
    const tokensBefore = this.contextUsage()?.tokens ?? 0;
    await this.dispose();
    this.firedWatermarks.clear();

    const seg = this.segment(opts.taskId);
    const branch = this.branch();
    const priorCompactions = branch.filter((e) => e.type === "compaction");
    const latestPriorSummary = priorCompactions.length > 0 ? String(priorCompactions.at(-1)?.summary ?? "").trim() : "";
    const rawFactHistory = serializeSegment(seg, "all", {
      includeThinking: false,
      maxToolResultChars: 1600,
      maxTextChars: 3000,
    });
    const ledger = this.formatPersistedArtifactsLedger();
    const userInput = [
      ...(ledger ? [ledger] : ["## 系统已持久化产物账本\n（当前尚未写入任何产物）"]),
      ...(latestPriorSummary ? [`## 前序检查点摘要\n${clip(latestPriorSummary, 6000)}`] : []),
      `## 本任务执行事实记录（已剥离思考推演）\n${clip(rawFactHistory || "（无记录）", 90_000)}`,
    ].join("\n\n---\n\n");

    const distilled = await this.host.summarizeDirect(
      opts.model,
      opts.thinking,
      opts.prompt ?? OUTLIER_COMPACTION_PROMPT,
      userInput,
      opts.signal,
    );
    const finalSummary = ledger && !distilled.includes("已持久化")
      ? `${ledger}\n\n---\n\n${distilled}`
      : distilled;

    // firstKeptEntryId 传 undefined → SessionManager.appendCompaction 自动指向当前 compaction 自身 ID，
    // 从而在投影中保留 0 条压缩前污染原文，同时 JSONL 原始历史完整保留供前端与取证查看。
    this.sm.appendCompaction(
      finalSummary,
      undefined as unknown as string,
      tokensBefore,
      { reason: "outlier", taskId: opts.taskId },
      true,
    );
    this.sm = SessionManager.open(this.file, join(this.host.workdir, "sessions"), this.host.cwd);
    this.host.emit({ type: "summary", session: this.name, tasks: [opts.taskId], mode: "compress", reused: false });
    return { summary: finalSummary, tokensBefore };
  }

  /** @internal 离群消耗重置：归档污染会话文件，重建干净会话文件（或回退到任务前快照） */
  async resetForOutlier(archiveTag: string, restoreEntries: EntryLike[] = []): Promise<string | undefined> {
    await this.dispose();
    this.firedWatermarks.clear();
    this.recoveryCount = 0;
    let archived: string | undefined;
    if (existsSync(this.file)) {
      const archiveDir = join(this.host.workdir, "sessions-archive");
      mkdirSync(archiveDir, { recursive: true });
      archived = join(archiveDir, `${this.name}.${archiveTag}.jsonl`);
      renameSync(this.file, archived);
    }
    const parentFile = this.parent ? this.host.findSession(this.parent)?.file : undefined;
    writeSessionFile(this.file, this.host.cwd, restoreEntries, parentFile, true);
    this.sm = SessionManager.open(this.file, join(this.host.workdir, "sessions"), this.host.cwd);
    return archived;
  }

  /** @internal 发一次提示词，等这一轮彻底结束；内置 L3 截断/仅思考空转续推与同侪离群流式探针，模型错误不抛 */
  async promptOnce(
    text: string,
    opts: { signal?: AbortSignal; timeoutMs?: number; checkOutlier?: (state: OutlierCheckState) => OutlierTrigger | undefined },
  ): Promise<PromptOutcome> {
    const agent = this.agent;
    if (!agent) throw new Error("内部错误：会话还没有绑定模型");
    const policy = this.host.recovery;
    let currentPrompt = text;
    let lengthAttempts = 0;
    let emptyAttempts = 0;
    let anyToolActivity = false;
    let deadline = opts.timeoutMs && opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : undefined;

    let completedOutputTokens = 0;
    let inFlightChars = 0;
    let lastCheckedChars = 0;
    let completedTurns = 0;
    let lastWriteTurn = -99;
    let activeToolCalls = 0;
    let writtenBeforeTurn = this.current?.written.length ?? 0;
    let outlierTriggered: OutlierTrigger | undefined;
    const currentOutputTokens = () => completedOutputTokens + Math.ceil(inFlightChars / 3.5);

    for (;;) {
      const before = agent.messages.length;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let observedAssistant: TurnMessageLike | undefined;

      const unsubProbe = agent.subscribe((rawEv) => {
        const ev = rawEv as unknown as Record<string, any>;
        if (ev.type === "turn_start") {
          writtenBeforeTurn = this.current?.written.length ?? 0;
        } else if (ev.type === "message_start") {
          inFlightChars = 0;
          lastCheckedChars = 0;
        } else if (ev.type === "tool_execution_start") {
          activeToolCalls++;
        } else if (ev.type === "tool_execution_end") {
          activeToolCalls = Math.max(0, activeToolCalls - 1);
          if ((this.current?.written.length ?? 0) > writtenBeforeTurn) {
            lastWriteTurn = completedTurns + 1;
          }
        } else if (ev.type === "message_update") {
          const ame = ev.assistantMessageEvent;
          if (
            ame &&
            (ame.type === "thinking_delta" || ame.type === "text_delta" || ame.type === "toolcall_delta") &&
            typeof ame.delta === "string"
          ) {
            inFlightChars += ame.delta.length;
            if (opts.checkOutlier && !outlierTriggered && inFlightChars - lastCheckedChars >= 1024) {
              lastCheckedChars = inFlightChars;
              const liveOutputTokens = completedOutputTokens + Math.ceil(inFlightChars / 3.5);
              const recentWrite = (this.current?.written.length ?? 0) > writtenBeforeTurn || completedTurns - lastWriteTurn <= 2;
              const hit = opts.checkOutlier({
                liveOutputTokens,
                completedTurns,
                recentWrite,
                inToolExecution: activeToolCalls > 0,
              });
              if (hit) {
                outlierTriggered = hit;
                void agent.abort();
              }
            }
          }
        } else if (ev.type === "message_end") {
          const msg = ev.message;
          if (msg && msg.role === "assistant") {
            observedAssistant = msg as TurnMessageLike;
            const out = Number(msg.usage?.output ?? 0) || Math.ceil(inFlightChars / 3.5);
            inFlightChars = 0;
            lastCheckedChars = 0;
            if (msg.stopReason !== "error") {
              completedOutputTokens += out;
              completedTurns++;
              if ((this.current?.written.length ?? 0) > writtenBeforeTurn) {
                lastWriteTurn = completedTurns;
              }
              if (opts.checkOutlier && !outlierTriggered && msg.stopReason === "toolUse" && activeToolCalls === 0) {
                const recentWrite = completedTurns - lastWriteTurn <= 2;
                const hit = opts.checkOutlier({
                  liveOutputTokens: completedOutputTokens,
                  completedTurns,
                  recentWrite,
                  inToolExecution: false,
                });
                if (hit) {
                  outlierTriggered = hit;
                  void agent.abort();
                }
              }
            }
          }
        }
      });

      const onAbort = () => void agent.abort();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const clearClock = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      const armClock = (): boolean => {
        clearClock();
        if (deadline === undefined) return true;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          timedOut = true;
          void agent.abort();
          return false;
        }
        timer = setTimeout(() => {
          timedOut = true;
          void agent.abort();
        }, remainingMs);
        return true;
      };
      if (deadline !== undefined && deadline - Date.now() <= 0) {
        unsubProbe();
        opts.signal?.removeEventListener("abort", onAbort);
        return { ok: false, output: "", outputTokens: currentOutputTokens(), error: `单次尝试超时（${opts.timeoutMs}ms）`, retryable: true };
      }
      if (this.clockPauseDepth === 0) armClock();
      this.clockCtl = {
        pause: () => clearClock(),
        resume: (pausedMs) => {
          if (deadline !== undefined) deadline += pausedMs;
          armClock();
        },
      };
      try {
        await agent.prompt(currentPrompt);
        await agent.waitForIdle();
      } catch (e) {
        const outTok = currentOutputTokens();
        if (opts.signal?.aborted) return { ok: false, output: "", outputTokens: outTok, aborted: true, error: "已中止", retryable: false };
        if (outlierTriggered) return { ok: false, output: "", outputTokens: outTok, outlier: outlierTriggered, error: "同侪消耗离群" };
        const msg = e instanceof Error ? e.message : String(e);
        return { ok: false, output: "", outputTokens: outTok, error: msg, retryable: !isDeterministicModelError(msg) };
      } finally {
        this.clockCtl = undefined;
        unsubProbe();
        clearClock();
        opts.signal?.removeEventListener("abort", onAbort);
      }
      const outTok = currentOutputTokens();
      if (opts.signal?.aborted) return { ok: false, output: "", outputTokens: outTok, aborted: true, error: "已中止", retryable: false };
      if (outlierTriggered) return { ok: false, output: "", outputTokens: outTok, outlier: outlierTriggered, error: "同侪消耗离群" };
      if (timedOut) return { ok: false, output: "", outputTokens: outTok, error: `单次尝试超时（${opts.timeoutMs}ms）`, retryable: true };

      const fresh = agent.messages.slice(before) as TurnMessageLike[];
      const turn = inspectTurnMessages(fresh.length > 0 || !observedAssistant ? fresh : [observedAssistant]);
      if (turn.hadToolActivity) anyToolActivity = true;
      const last = turn.last ?? observedAssistant;
      if (!last) return { ok: false, output: "", outputTokens: outTok, error: "模型没有回复", retryable: true };
      if (last.stopReason === "aborted") return { ok: false, output: "", outputTokens: outTok, aborted: true, error: "已中止", retryable: false };
      if (last.stopReason === "error") {
        const msg = last.errorMessage || "模型返回错误";
        return { ok: false, output: "", outputTokens: outTok, error: msg, retryable: !isDeterministicModelError(msg) };
      }
      if (last.stopReason === "length") {
        if (lengthAttempts < policy.maxLengthContinuations && this.recoveryCount < policy.maxPerSession) {
          lengthAttempts++;
          this.recoveryCount++;
          this.host.emit({ type: "session:recovery", session: this.name, kind: "length", attempt: lengthAttempts, limit: policy.maxLengthContinuations });
          currentPrompt = LENGTH_CONTINUATION_PROMPT;
          continue;
        }
        return {
          ok: false,
          output: "",
          outputTokens: outTok,
          error: "output_truncated: 模型多次达到单次输出上限（stopReason=length）未能完成输出，请检查模型最大输出 Token 配置",
          retryable: false,
        };
      }
      if (turn.hasThinking && !turn.hasVisibleText && !turn.hasToolCall) {
        if (emptyAttempts < policy.maxEmptyTurnNudges && this.recoveryCount < policy.maxPerSession) {
          emptyAttempts++;
          this.recoveryCount++;
          this.host.emit({ type: "session:recovery", session: this.name, kind: "empty_turn", attempt: emptyAttempts, limit: policy.maxEmptyTurnNudges });
          currentPrompt = EMPTY_TURN_NUDGE_PROMPT;
          continue;
        }
        if (!anyToolActivity) {
          return {
            ok: false,
            output: "",
            outputTokens: outTok,
            error: "empty_turn: 模型仅输出思考过程，未产出正文或工具调用",
            retryable: false,
          };
        }
      }
      return { ok: true, output: agent.getLastAssistantText() ?? "", outputTokens: outTok };
    }
  }

  /** 切换会话当前挂载的角色配置（若角色变更且空闲，先释放旧 pi 实例以便下次按新工具集重建） */
  async useRole(role: AgentRole): Promise<void> {
    if (this.role === role) return;
    if (role.pi && typeof role.pi !== "function") assertNoManaged(role, role.pi);
    if (!this.current) await this.dispose();
    this.role = role;
  }

  /**
   * 释放 pi 会话资源（会话文件保留，可再次打开）。
   * 先发 session_shutdown 让扩展收尾（如 MCP 断开连接），再释放。
   */
  async dispose(): Promise<void> {
    const agent = this.agent;
    this.agent = undefined;
    this.agentModelKey = undefined;
    if (!agent) return;
    try {
      const runner = agent.extensionRunner;
      if (runner.hasHandlers("session_shutdown")) {
        // 扩展收尾最多等 SHUTDOWN_TIMEOUT_MS，免得一个卡住的扩展拖住 run.close
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), SHUTDOWN_TIMEOUT_MS)));
        const r = await Promise.race([runner.emit({ type: "session_shutdown", reason: "quit" }), timeout]);
        clearTimeout(timer);
        if (r === "timeout") throw new Error(`扩展 session_shutdown 超过 ${SHUTDOWN_TIMEOUT_MS}ms 未完成，已强制释放`);
      }
    } catch (err) {
      this.host.emit({ type: "extension:error", session: this.name, extension: "", event: "session_shutdown", error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      agent.dispose();
    }
  }

  /**
   * session_start 的原因：分叉出来、自己还没跑过任务的子会话 fork（带上游文件）；
   * 文件里已有对话（续跑 / 释放后再用）resume；其余 startup。
   */
  private startEvent(): { type: "session_start"; reason: "startup" | "resume" | "fork"; previousSessionFile?: string } {
    if (this.parent && !this.tasks().some((t) => t.origin === this.name)) {
      return { type: "session_start", reason: "fork", previousSessionFile: this.host.findSession(this.parent)?.file };
    }
    const hasMessages = this.sm.getEntries().some((e: { type: string }) => e.type === "message");
    return { type: "session_start", reason: hasMessages ? "resume" : "startup" };
  }

  // ------------------------------------------------------------ 私有

  private branch(): EntryLike[] {
    return this.sm.getBranch() as unknown as EntryLike[];
  }

  private requireTasks(ids: string[]): TaskView[] {
    const all = new Map(this.tasks().map((t) => [t.taskId, t]));
    return ids.map((id) => {
      const v = all.get(id);
      if (!v) throw new Error(`会话 ${this.name} 上没有任务 ${id}`);
      return v;
    });
  }

  /** 一个任务的整段：第一次尝试的启动标记 … 最后一次尝试的结束标记（含两端） */
  private segment(taskId: string): EntryLike[] {
    const branch = this.branch();
    let start = -1;
    let end = -1;
    branch.forEach((e, i) => {
      const cd = cycleData(e);
      if (!cd || cd.taskId !== taskId) return;
      if (cd.phase === "start" && start < 0) start = i;
      if (cd.phase === "end") end = i;
    });
    if (start < 0) throw new Error(`会话 ${this.name} 上没有任务 ${taskId}`);
    return branch.slice(start, (end >= 0 ? end : branch.length - 1) + 1);
  }

  private source(by: ArtifactSource["by"]): ArtifactSource {
    const c = this.current;
    return { runId: this.host.runId, by, sessionId: this.name, taskId: c?.taskId, attempt: c?.attempt, pool: c?.pool, item: c?.item };
  }

  /** SDK 内置上下文治理扩展：① 工具轮结束按水位线经 pi steer 注入 user 提示；② 常规自动压缩后重置水位并补充 SQLite 已落盘产物账本 */
  private makeGovernanceExtension(): ExtensionFactory {
    return (pi) => {
      pi.on("session_compact", async (event) => {
        this.firedWatermarks.clear();
        if (!event.fromExtension) {
          const ledger = this.formatPersistedArtifactsLedger();
          if (ledger) {
            pi.sendMessage(
              { customType: "sdk.persisted_ledger", content: ledger, display: false },
              { triggerTurn: false, deliverAs: "nextTurn" },
            );
          }
        }
      });

      pi.on("turn_end", async (event, ctx) => {
        const rules: ContextWatermarkRule[] | undefined = this.role.contextWatermarks;
        if (!rules || rules.length === 0) return;
        if (event.outcome !== "completed") return;
        // 仅在本轮执行了工具调用（即将进入下一轮模型请求）时注入 steer；若模型已自然收尾结束则不唤醒
        if (!Array.isArray(event.toolResults) || event.toolResults.length === 0) return;

        const usage = ctx.getContextUsage();
        if (!usage || usage.tokens === null || usage.percent === null || usage.contextWindow <= 0) return;

        const sorted = [...rules]
          .filter((r) => Number.isFinite(r.percent) && r.percent > 0 && r.percent < 100)
          .sort((a, b) => a.percent - b.percent);
        const crossed = sorted.filter((r) => usage.percent! >= r.percent && !this.firedWatermarks.has(r.percent));
        if (crossed.length === 0) return;

        for (const r of crossed) this.firedWatermarks.add(r.percent);
        const top = crossed.at(-1)!;
        const pct = Math.round(usage.percent * 10) / 10;
        const used = Math.round(usage.tokens);
        const text =
          typeof top.message === "function"
            ? top.message({
                percent: pct,
                usedTokens: used,
                contextWindow: usage.contextWindow,
                thresholdPercent: top.percent,
                sessionName: this.name,
                roleName: this.role.name,
              })
            : top.message;
        if (!text.trim()) return;

        if (this.agent) {
          await this.agent.steer(text, undefined, { source: "extension" });
        } else {
          pi.sendUserMessage(text, { deliverAs: "steer", expandPromptTemplates: false });
        }
        this.host.emit({
          type: "session:context-watermark",
          session: this.name,
          pool: this.current?.pool,
          taskId: this.current?.taskId,
          thresholdPercent: top.percent,
          percent: pct,
          usedTokens: used,
          contextWindow: usage.contextWindow,
        });
      });
    };
  }

  /** 工具钩子：write / edit 落进登记目录的文件 → 自动登记（文件引用 + 哈希 + 来源） */
  private onEvent(ev: Record<string, unknown>): void {
    const type = ev.type;
    if (type === "tool_execution_start") {
      this.pendingArgs.set(String(ev.toolCallId), (ev.args ?? {}) as Record<string, unknown>);
      return;
    }
    if (type !== "tool_execution_end") return;
    const args = this.pendingArgs.get(String(ev.toolCallId));
    this.pendingArgs.delete(String(ev.toolCallId));
    if (ev.isError || !args) return;
    const tool = String(ev.toolName);
    if (tool !== "write" && tool !== "edit") return;
    const p = typeof args.path === "string" ? args.path : undefined;
    if (!p || this.host.trackFiles.length === 0) return;
    const abs = resolve(this.host.cwd, p);
    for (const t of this.host.trackFiles) {
      const dir = resolve(this.host.cwd, t.dir);
      if (!(abs === dir || abs.startsWith(dir + sep))) continue;
      if (!existsSync(abs)) return;
      const buf = readFileSync(abs);
      const rel = relative(this.host.cwd, abs);
      try {
        const a = this.host.artifacts.upsertFile(t.kind, { path: rel, sha256: sha256(buf), bytes: buf.length }, this.source("hook"), t.state);
        this.current?.written.push(a.id);
      } catch (e) {
        // 文件已经写出，没法退回给 agent；不登记，留事件供观测
        this.host.emit({ type: "artifact:rejected", kind: t.kind, path: rel, reason: e instanceof Error ? e.message : String(e), by: "hook", taskId: this.current?.taskId });
      }
      return;
    }
  }

  /** 统一 REST 风格产物工具：list / stats / get / create / patch / attach；来源自动带上当前任务 */
  private makeArtifactTool(): ToolDefinition<any, any, any> {
    const cfg = typeof this.role.artifactTool === "object" ? this.role.artifactTool : {};
    const writeAllowed = cfg.kinds ? new Set(cfg.kinds) : undefined;
    const readAllowed = cfg.readKinds ? new Set(cfg.readKinds) : writeAllowed;
    const store = this.host.artifacts;
    const checkWrite = (kind: string) => {
      if (kind.startsWith("sdk:")) throw new ArtifactError(`类型 ${kind} 是 SDK 保留类型，不能通过工具写`);
      if (writeAllowed && !writeAllowed.has(kind)) throw new ArtifactError(`本角色只能写入这些类型：${[...writeAllowed].join(", ")}`);
    };
    const checkRead = (kind: string) => {
      if (kind.startsWith("sdk:")) throw new ArtifactError(`类型 ${kind} 是 SDK 保留类型，不可直接读取`);
      if (readAllowed && !readAllowed.has(kind)) throw new ArtifactError(`本角色只能查询这些类型：${[...readAllowed].join(", ")}`);
    };
    const brief = (a: {
      id: string; kind: string; state: string; uniqueKey?: string; version: number;
      fields: unknown; file?: unknown; attachments?: unknown; createdAt: number; updatedAt: number;
    }) => ({
      id: a.id, kind: a.kind, state: a.state,
      ...(a.uniqueKey ? { uniqueKey: a.uniqueKey } : {}),
      version: a.version, fields: a.fields,
      ...(a.file ? { file: a.file } : {}),
      ...(a.attachments ? { attachments: a.attachments } : {}),
      createdAt: a.createdAt, updatedAt: a.updatedAt,
    });
    const kindsHint = writeAllowed
      ? (readAllowed && readAllowed !== writeAllowed
          ? `可写：${[...writeAllowed].join(", ")}；可读：${[...readAllowed].join(", ")}。`
          : `可用类型：${[...writeAllowed].join(", ")}。`)
      : "";
    return defineTool({
      name: "artifact",
      label: "artifact",
      description:
        `中央产物数据库工具（REST 风格单入口）。${kindsHint}` +
        "op=list 分页查摘要（kind, state?, where?, q?, sort?, page?, pageSize?）；" +
        "stats 看各类型/状态统计与指标（kind?, groupBy?）；" +
        "get 按 id 或 ids[] 读完整详情与附件；" +
        "create 新建（kind, fields, state?, id?, onDuplicate?）；" +
        "patch 改状态、合并顶层 fields 或用 ops[] 做嵌套/数组局部更新（id, state?, fields?, ops?, expectedVersion?）；" +
        "attach 绑定文件附件（id, filePath, attachmentKind?, description?）。",
      parameters: Type.Object({
        op: Type.Optional(Type.Union([
          Type.Literal("list"),
          Type.Literal("stats"),
          Type.Literal("get"),
          Type.Literal("create"),
          Type.Literal("patch"),
          Type.Literal("attach"),
        ], { description: "操作类型：list | stats | get | create | patch | attach" })),
        action: Type.Optional(Type.String({ description: "旧参数别名（兼容用，新调用请用 op）" })),
        kind: Type.Optional(Type.String({ description: "产物类型（list/create 必填，stats 可选）" })),
        id: Type.Optional(Type.String({ description: "产物编号（get/patch/attach 必填，create 可选自定义 id）" })),
        ids: Type.Optional(Type.Array(Type.String(), { maxItems: 10, description: "批量读取编号（get 可选，最多 10 条）" })),
        state: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: "状态（list 过滤可传数组；create/patch 传单值）" })),
        where: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "list 按 fields 精确或集合匹配" })),
        q: Type.Optional(Type.String({ description: "list 关键词搜索（命中标题/摘要/字段）" })),
        groupBy: Type.Optional(Type.String({ description: "stats 按 fields.<groupBy> 二维分组" })),
        sort: Type.Optional(Type.Union([Type.Literal("updated_desc"), Type.Literal("created_desc"), Type.Literal("created_asc")])),
        page: Type.Optional(Type.Integer({ minimum: 1 })),
        pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
        fields: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "结构化字段（create 全量；patch 顶层合并，null 删除键）" })),
        ops: Type.Optional(Type.Array(Type.Object({
          op: Type.Union([Type.Literal("set"), Type.Literal("append"), Type.Literal("upsert"), Type.Literal("remove")]),
          path: Type.String({ description: "点分字段路径，例如 checked 或 architecture.storage" }),
          value: Type.Optional(Type.Unknown({ description: "set / append / upsert 的值" })),
          match: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "upsert / remove 匹配数组元素的键值条件，例如 { id: 'c1' }" })),
        }), { maxItems: 50, description: "patch 结构化局部操作（避免覆盖整个数组或嵌套对象）" })),
        onDuplicate: Type.Optional(Type.Union([Type.Literal("reject"), Type.Literal("return_existing"), Type.Literal("upsert")])),
        expectedVersion: Type.Optional(Type.Integer({ minimum: 1, description: "patch 乐观锁版本号" })),
        filePath: Type.Optional(Type.String({ description: "attach 源文件路径（相对工作目录或绝对路径）" })),
        attachmentKind: Type.Optional(Type.Union([
          Type.Literal("poc"), Type.Literal("binary"), Type.Literal("screenshot"), Type.Literal("log"), Type.Literal("evidence"),
        ])),
        description: Type.Optional(Type.String({ description: "attach 附件简短说明" })),
      }),
      execute: async (_id, p) => {
        try {
          const rawOp = p.op ?? normalizeLegacyAction(p.action);
          if (!rawOp) throw new ArtifactError("必须提供 op（list | stats | get | create | patch | attach）");
          let out: unknown;
          if (rawOp === "create") {
            if (!p.kind) throw new ArtifactError("create 需要 kind");
            if (Array.isArray(p.state)) throw new ArtifactError("create 的 state 必须是单个字符串");
            checkWrite(p.kind);
            const a = store.create(
              p.kind,
              {
                id: p.id,
                fields: p.fields as Record<string, unknown> | undefined,
                state: p.state,
                onDuplicate: p.onDuplicate as DuplicatePolicy | undefined,
              },
              this.source("tool"),
            );
            this.current?.written.push(a.id);
            out = brief(a);
          } else if (rawOp === "patch") {
            if (!p.id) throw new ArtifactError("patch 需要 id");
            if (Array.isArray(p.state)) throw new ArtifactError("patch 的 state 必须是单个字符串");
            const cur = store.get(p.id);
            if (!cur) throw new ArtifactError(`找不到产物 ${p.id}；可先用 op="list" 查询`);
            checkWrite(cur.kind);
            const a = store.update(
              p.id,
              {
                state: p.state,
                fields: p.fields as Record<string, unknown> | undefined,
                ops: p.ops as import("./artifacts.ts").FieldPatchOp[] | undefined,
              },
              this.source("tool"),
              { expectedVersion: p.expectedVersion },
            );
            this.current?.written.push(a.id);
            out = brief(a);
          } else if (rawOp === "get") {
            if (p.ids && p.ids.length > 0) {
              const res = store.getMany(p.ids.slice(0, 10));
              for (const item of res.items) checkRead(item.kind);
              out = { items: res.items.map(brief), ...(res.missingIds.length ? { missingIds: res.missingIds } : {}) };
            } else {
              if (!p.id) throw new ArtifactError("get 需要 id 或 ids");
              const a = store.get(p.id);
              if (!a) throw new ArtifactError(`找不到产物 ${p.id}`);
              checkRead(a.kind);
              out = brief(a);
            }
          } else if (rawOp === "list") {
            if (!p.kind) throw new ArtifactError("list 需要 kind");
            checkRead(p.kind);
            out = store.list({
              kind: p.kind,
              state: p.state,
              where: p.where as Record<string, unknown> | undefined,
              q: p.q,
              sort: p.sort,
              page: p.page,
              pageSize: p.pageSize,
            });
          } else if (rawOp === "stats") {
            if (p.kind) checkRead(p.kind);
            out = store.stats({ kind: p.kind, groupBy: p.groupBy, allowedKinds: readAllowed });
          } else if (rawOp === "attach") {
            if (!p.id) throw new ArtifactError("attach 需要目标产物 id");
            if (!p.filePath) throw new ArtifactError("attach 需要 filePath");
            const cur = store.get(p.id);
            if (!cur) throw new ArtifactError(`找不到产物 ${p.id}，无法绑定附件`);
            checkWrite(cur.kind);
            let content: Buffer | Uint8Array | undefined;
            if (cfg.readAttachment) {
              const rawPath = p.filePath.trim();
              if (!rawPath) throw new ArtifactError("attach 需要提供 filePath");
              const resolved = resolve(this.host.cwd, rawPath);
              try {
                content = await cfg.readAttachment(resolved);
              } catch (err) {
                throw new ArtifactError(`读取附件源文件失败（${rawPath}）：${err instanceof Error ? err.message : String(err)}`);
              }
            }
            out = store.attach(
              p.id,
              { filePath: p.filePath, content, kind: p.attachmentKind as AttachmentKind | undefined, description: p.description },
              this.source("tool"),
              this.host.cwd,
            );
          } else {
            throw new ArtifactError(`不支持的操作 op=${String(rawOp)}`);
          }
          return { content: [{ type: "text" as const, text: JSON.stringify(out, null, 2) }], details: {} };
        } catch (e) {
          if (e instanceof ArtifactConflictError) {
            return {
              content: [{
                type: "text" as const,
                text: JSON.stringify({ error: "conflict", existingId: e.existingId, existingState: e.existingState, message: e.message }, null, 2),
              }],
              details: {},
              isError: true,
            };
          }
          return { content: [{ type: "text" as const, text: `错误：${e instanceof Error ? e.message : String(e)}` }], details: {}, isError: true };
        }
      },
    });
  }
}

function normalizeLegacyAction(action: string | undefined): "list" | "stats" | "get" | "create" | "patch" | "attach" | undefined {
  if (!action) return undefined;
  if (action === "query") return "list";
  if (action === "update") return "patch";
  if (action === "list" || action === "stats" || action === "get" || action === "create" || action === "patch" || action === "attach") return action;
  return undefined;
}

// ---------------------------------------------------------------- 辅助


/** 释放会话时等扩展 session_shutdown 的上限 */
const SHUTDOWN_TIMEOUT_MS = 5000;

/** SDK 接管、角色不能在 pi 里指定的创建选项 */
const MANAGED_KEYS = ["sessionManager", "model", "modelRuntime", "thinkingLevel", "scopedModels", "agentDir", "sessionStartEvent"] as const;
/** pi 的自动发现开关：SDK 固定全关 */
const DISCOVERY_KEYS = ["noExtensions", "noSkills", "noPromptTemplates", "noThemes", "noContextFiles"] as const;
/** pi 的资产路径：改由角色上的字段声明 */
const ASSET_KEYS = {
  additionalSkillPaths: "skills",
  additionalExtensionPaths: "extensions",
  extensionFactories: "extensions",
  additionalPromptTemplatePaths: "prompts",
} as const;

function assertNoManaged(role: AgentRole, pi: PiAgentOptions): void {
  const has = (k: string) => (pi as Record<string, unknown>)[k] !== undefined;
  const managed = MANAGED_KEYS.filter(has);
  if (managed.length) {
    throw new Error(
      `角色 ${role.name}：pi.${managed.join(" / pi.")} 由 SDK 接管，不能在角色里指定` +
        `（会话文件、模型和思考强度随容量许可分配；换模型请改容量，思考强度用 role.thinking）`,
    );
  }
  const discovery = DISCOVERY_KEYS.filter(has);
  if (discovery.length) {
    throw new Error(`角色 ${role.name}：pi.${discovery.join(" / pi.")} 不能指定 —— 自动发现由 SDK 固定全关，资产请在角色上声明`);
  }
  const assets = Object.keys(ASSET_KEYS).filter(has) as (keyof typeof ASSET_KEYS)[];
  if (assets.length) {
    throw new Error(`角色 ${role.name}：${assets.map((k) => `pi.${k} 请改用 role.${ASSET_KEYS[k]}`).join("；")}`);
  }
}

/** 资产路径 → 绝对路径（相对路径按进程 cwd 解析；npm: / git: 等包源原样） */
function assetPath(p: AssetPath): string {
  if (p instanceof URL) return fileURLToPath(p);
  if (PACKAGE_SOURCE.test(p)) return p;
  return resolve(p);
}

const PACKAGE_SOURCE = /^(npm|git|github|gitlab|https?|ssh):/;

function isMissing(p: string): boolean {
  return !PACKAGE_SOURCE.test(p) && !existsSync(p);
}

function readContext(role: AgentRole, c: ContextAsset, i: number): { path: string; content: string } {
  if (typeof c === "object" && !(c instanceof URL)) return { path: c.name || `context-${i + 1}`, content: c.content };
  const file = assetPath(c);
  if (!existsSync(file)) throw new Error(`角色 ${role.name}：上下文文件不存在：${file}`);
  return { path: file, content: readFileSync(file, "utf8") };
}

function isContextEntry(e: EntryLike): boolean {
  if (e.type === "custom_message") return true;
  if (e.type !== "message") return false;
  const role = (e.message as { role?: string } | undefined)?.role;
  return role === "user" || role === "assistant" || role === "toolResult";
}

/** 原文继承复制哪些条目：非 system 消息、周期标记、注入消息、分支摘要 */
function isRawCopyable(e: EntryLike): boolean {
  if (e.type === "message") return (e.message as { role?: string } | undefined)?.role !== "system";
  if (e.type === "custom") return e.customType === CYCLE_TYPE;
  return e.type === "custom_message" || e.type === "branch_summary";
}

function digestEntry(d: Digest): EntryLike {
  return {
    type: "custom_message",
    id: randomBytes(4).toString("hex"),
    parentId: null,
    timestamp: new Date().toISOString(),
    customType: DIGEST_TYPE,
    content: `[上游摘要 · 会话 ${d.sessionId} · 任务 ${d.tasks.join(", ")}]\n\n${d.text}`,
    display: false,
    details: { digestId: d.id, tasks: d.tasks },
  };
}

function toDigest(f: Record<string, unknown>): Digest {
  return f as unknown as Digest;
}

function describePlan(p: InheritPlan): string {
  const per = Object.entries(p.tasks ?? {}).map(([k, v]) => `${k}=${v}`).join(",");
  return `default=${p.default ?? "raw"}${per ? `;${per}` : ""}`;
}

/** @internal 检查磁盘上的会话文件是否包含合法的 session 头部 */
export function isValidSessionFile(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    const raw = readFileSync(path, "utf8");
    const firstLine = raw.split("\n").find((line) => line.trim().length > 0);
    if (!firstLine) return false;
    const parsed = JSON.parse(firstLine) as { type?: unknown } | null;
    return Boolean(parsed && typeof parsed === "object" && parsed.type === "session");
  } catch {
    return false;
  }
}

/** @internal 写会话文件：头部 + 条目（重串 parentId），原子落盘避免中途崩溃残留半截文件。给 Run.createSessionFile 用 */
export function writeSessionFile(path: string, cwd: string, entries: EntryLike[], parentFile?: string, overwrite = false): void {
  if (!overwrite && existsSync(path)) throw new Error(`会话文件已存在：${path}`);
  const header: Record<string, unknown> = { type: "session", version: 3, id: randomUUID(), timestamp: new Date().toISOString(), cwd };
  if (parentFile) header.parentSession = parentFile;
  const lines = [JSON.stringify(header)];
  let parent: string | null = null;
  for (const e of entries) {
    lines.push(JSON.stringify({ ...e, parentId: parent }));
    parent = e.id;
  }
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${lines.join("\n")}\n`);
  renameSync(tmp, path);
}
