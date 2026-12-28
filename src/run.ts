/**
 * Run：一次工作流运行的总入口。把三根支柱装到一起：
 *   ① 上下文   run.session() / session.digest / compress / fork
 *   ② 并行调度 run.capacity() / run.pool() / pool.run() / pool.consume() / run.parallel()
 *   ③ 可靠运行 续跑（同一 workdir 再启动）/ run.step() 串行记账 / 任务内重试 / 全局静默收工 / state.json 观测
 *
 * 先后用 await，并列用 run.parallel；池与池之间不连线，靠产物"类型 + 状态"接力。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AgentBook } from "./agents.ts";
import { ArtifactStore, type AttachInput, type CreateInput, type UpdateInput } from "./artifacts.ts";
import { isDeterministicModelError, resolveRecoveryPolicy, type RecoveryPolicy } from "./recovery.ts";
import type { DatabaseSync } from "node:sqlite";
import { acquireAll, Capacity, normalizeNeeds, PoolGate, type Permit } from "./sched.ts";
import { DEFAULT_SUMMARY_PROMPT, OUTLIER_CONTINUATION_PROMPT, type EntryLike } from "./serialize.ts";
import { isValidSessionFile, Session, writeSessionFile, type OutlierCheckState, type OutlierTrigger, type SessionHost, type TrackFiles } from "./session.ts";
import {
  RunStopped,
  SummaryFailed,
  TaskAborted,
  TaskFailed,
  TaskOutlierExhausted,
  type AgentConfigs,
  type AgentRole,
  type AgentSpec,
  type Artifact,
  type ArtifactAttachment,
  type ArtifactListOptions,
  type ArtifactListResult,
  type ArtifactMetricsProvider,
  type ArtifactSelector,
  type ArtifactSource,
  type ArtifactStatsOptions,
  type ArtifactStatsResult,
  type CapacityOptions,
  type GraphEdge,
  type KindSpec,
  type OutlierPolicy,
  type PoolGraph,
  type ModelRef,
  type PoolOptions,
  type Priority,
  type RunEvent,
  type SummarySpec,
  type TaskOptions,
  type TaskResult,
  type ThinkingLevel,
  type TimedEvent,
  type WriteSpec,
} from "./types.ts";
import { appendJSONL, atomicWriteJSON, ensureDir, newId, Notifier, readJSON, readJSONL } from "./util.ts";

export interface RunOptions {
  /** 运行目录：产物库 store.sqlite、会话、台账、state.json 都落这里。同一目录再启动 = 续跑 */
  workdir: string;
  /** 附件归档根目录（attach 写入 <attachmentDir>/attachments/<artifactId>/<name>）；默认同 workdir */
  attachmentDir?: string;
  /** agent 的工作目录（内置工具的根）。默认 process.cwd() */
  cwd?: string;
  /** pi 的模型运行时。默认 ModelRuntime.create()（读 ~/.pi/agent 下的凭证与 models.json） */
  modelRuntime?: ModelRuntime;
  /** 摘要默认用哪个模型容量；不填用第一个声明的模型容量 */
  summaryCapacity?: string;
  /** 文件钩子：agent 用 write/edit 写进这些目录的文件自动登记成产物 */
  trackFiles?: TrackFiles[];
  /** 透传给 pi 的 SettingsManager.inMemory（默认关闭 pi 内置网络重试以交由模型中心统一控流，保留上下文压缩） */
  piSettings?: Record<string, unknown>;
  /** L3 语义恢复策略（stopReason=length 截断续推、仅思考空转催促与会话总上限） */
  recovery?: Partial<RecoveryPolicy>;
  /** L4 Pool 外层重跑的退避毫秒数（默认 3000ms，测试可设 0） */
  retryBackoffMs?: number;
  /** 全局静默判定的安静窗口（毫秒），默认 1500 */
  quietMs?: number;
  /** 各 agent 的配置（按 agent 名）；工作流用 run.agents(specs) 取到角色与容量 */
  agents?: AgentConfigs;
  /** 消费循环没活时的轮询间隔（毫秒），默认 1000（有新产物写入会立刻唤醒） */
  pollMs?: number;
  /** 会话有效上下文窗口上限（token）；若底层模型 contextWindow 更大则封顶在此值以提前触发自动压缩 */
  maxContextTokens?: number;
}

export interface ConsumeOptions {
  /** 从什么状态取活；不填用池声明的 reads */
  reads?: ArtifactSelector;
  /** 处理一条：通常在里面开 / 分叉会话、跑一个 Task、推进这条产物的状态 */
  handle: (item: Artifact, ctx: ConsumeContext) => Promise<void>;
  /** 某条处理失败时：stop（默认）= 停整个 run，状态已落盘可续跑；skip = 本 run 内跳过这条继续 */
  onError?: "stop" | "skip";
  /** 并行几路；默认 = 池并发上限 */
  lanes?: number;
}

export interface ConsumeContext {
  pool: Pool;
  run: Run;
  signal: AbortSignal;
}

export interface ConsumeReport {
  pool: string;
  handled: number;
  failed: number;
  /** handle 跑完但没推进状态的条目（本 run 内不再取，避免空转） */
  stalled: string[];
}

interface LedgerRow {
  t: "run" | "task" | "step" | "item-failed";
  [k: string]: unknown;
}

interface SessionMeta {
  file: string;
  role: string;
  parent?: string;
  createdAt: number;
}

interface TaskRecord {
  taskId: string;
  pool: string;
  session: string;
  label?: string;
  item?: string;
  attempt: number;
  startedAt: number;
  status?: "done" | "failed" | "aborted";
  endedAt?: number;
  outputTokens?: number;
  outlierCompactions?: number;
  outlierResets?: number;
  error?: string;
}

/** 消费循环里的上下文：代码里写产物时自动带上 "哪个池在处理哪条" */
const laneCtx = new AsyncLocalStorage<{ pool: string; item: string }>();

/** 当前正在执行的 Pool.run 任务上下文（用于审批挂起时释放容量许可并暂停会话计时） */
const activeTaskCtx = new AsyncLocalStorage<{
  session: Session;
  suspendPermits<T>(fn: () => Promise<T>): Promise<T>;
}>();

/**
 * 在人工审批等长时间阻塞期间，临时归还当前任务持有的容量许可并暂停会话超时计时，
 * 避免阻塞并发子智能体或误触发单轮超时；恢复后以高优先级重新获取许可。
 */
export async function suspendActiveTask<T>(fn: () => Promise<T>): Promise<{ value: T; pausedMs: number }> {
  const ctx = activeTaskCtx.getStore();
  const startedAt = Date.now();
  if (!ctx) {
    const value = await fn();
    return { value, pausedMs: Math.max(0, Date.now() - startedAt) };
  }
  const value = await ctx.session.withClockPaused(() => ctx.suspendPermits(fn));
  return { value, pausedMs: Math.max(0, Date.now() - startedAt) };
}

export async function createRun(opts: RunOptions): Promise<Run> {
  const runtime = opts.modelRuntime ?? (await ModelRuntime.create());
  return new Run(opts, runtime);
}

export class Run {
  readonly id: string;
  readonly workdir: string;
  readonly cwd: string;
  readonly modelRuntime: ModelRuntime;
  /** 代码里读写产物（来源自动记为 code，在消费循环里还会带上池与条目） */
  readonly artifacts: {
    readonly dbPath: string;
    db(): DatabaseSync;
    execExtensionSchema(sql: string): void;
    defineKind(kind: string, spec: KindSpec): void;
    registerMetrics(name: string, provider: ArtifactMetricsProvider): void;
    create(kind: string, input?: CreateInput): Artifact;
    update(id: string, input: UpdateInput, opts?: { expectState?: string | string[]; expectedVersion?: number }): Artifact;
    get(id: string): Artifact | undefined;
    getMany(ids: readonly string[]): { items: Artifact[]; missingIds: string[] };
    query(sel: ArtifactSelector): Artifact[];
    list(opts: ArtifactListOptions): ArtifactListResult;
    listSince(sinceUpdatedAt: number, limit?: number): Artifact[];
    stats(opts?: ArtifactStatsOptions): ArtifactStatsResult;
    attach(artifactId: string, input: AttachInput): ArtifactAttachment;
    listAttachments(artifactId: string): ArtifactAttachment[];
    counts(): Record<string, Record<string, number>>;
  };

  private store: ArtifactStore;
  private capacities = new Map<string, Capacity>();
  private pools = new Map<string, Pool>();
  private sessions = new Map<string, Session>();
  private sessionMeta: Record<string, SessionMeta>;
  private steps = new Map<string, { result: unknown; at: number }>();
  private historicalPoolOutputs = new Map<string, number[]>();
  private listeners = new Set<(e: TimedEvent) => void>();
  private events: TimedEvent[] = [];
  private summaryCapacity?: string;
  private trackFiles: TrackFiles[];
  private readonly agentConfigs: AgentConfigs;
  private piSettings: Record<string, unknown>;
  private recovery: RecoveryPolicy;
  /** @internal */ readonly retryBackoffMs: number;
  private quietMs: number;
  private maxContextTokens?: number;
  /** @internal */ readonly pollMs: number;
  /** @internal */ readonly notifier = new Notifier();
  /** @internal */ readonly claims = new Set<string>();
  /** @internal */ inflight = 0;
  /** @internal */ activeItems = 0;
  /** @internal */ openJobs = 0;
  /** @internal */ openConsumes = 0;
  /** @internal */ lastActivity = Date.now();
  /** @internal */ readonly running = new Map<string, TaskRecord>();
  private recent: TaskRecord[] = [];
  private stopCtl = new AbortController();
  private abortCtl = new AbortController();
  private status: "running" | "stopping" | "closed" = "running";
  private stopReason?: string;
  private startedAt = Date.now();
  private stateTimer?: ReturnType<typeof setTimeout>;
  private host: SessionHost;

  /** @internal 用 createRun() */
  constructor(opts: RunOptions, runtime: ModelRuntime) {
    this.workdir = opts.workdir;
    this.cwd = opts.cwd ?? process.cwd();
    this.modelRuntime = runtime;
    this.summaryCapacity = opts.summaryCapacity;
    this.trackFiles = opts.trackFiles ?? [];
    this.agentConfigs = opts.agents ?? {};
    this.piSettings = opts.piSettings ?? { compaction: { enabled: true }, retry: { enabled: false } };
    this.recovery = resolveRecoveryPolicy(opts.recovery);
    this.retryBackoffMs = Math.max(0, Math.floor(opts.retryBackoffMs ?? DEFAULT_POOL_RETRY_BACKOFF_MS));
    this.quietMs = opts.quietMs ?? 1500;
    this.pollMs = opts.pollMs ?? 1000;
    this.maxContextTokens = opts.maxContextTokens;
    ensureDir(join(this.workdir, "sessions"));

    // 续跑：读台账（已完成的串行步）与会话表
    const rows = readJSONL<LedgerRow>(this.ledgerPath);
    const prevRuns = rows.filter((r) => r.t === "run").length;
    this.id = `run-${prevRuns + 1}-${Date.now().toString(36)}`;
    for (const r of rows) {
      if (r.t === "step" && r.status === "done") this.steps.set(String(r.name), { result: r.result, at: Number(r.at) });
      if (r.t === "task" && r.status === "done" && typeof r.pool === "string" && typeof r.outputTokens === "number" && r.outputTokens > 0) {
        const list = this.historicalPoolOutputs.get(r.pool) ?? [];
        list.push(r.outputTokens);
        this.historicalPoolOutputs.set(r.pool, list);
      }
    }
    this.sessionMeta = readJSON<Record<string, SessionMeta>>(join(this.workdir, "sessions.json")) ?? {};
    appendJSONL(this.ledgerPath, { t: "run", runId: this.id, at: Date.now(), resumed: prevRuns > 0 });

    this.store = new ArtifactStore(
      this.workdir,
      (e) => this.emit(e),
      () => this.touch(),
      {
        dbPath: join(this.workdir, "store.sqlite"),
        legacyJsonDir: join(this.workdir, "artifacts"),
        attachmentRoot: opts.attachmentDir ?? this.workdir,
      },
    );
    this.store.guard = (w) => this.guardWrite(w);
    this.artifacts = {
      dbPath: this.store.dbPath,
      db: () => this.store.db(),
      execExtensionSchema: (sql) => this.store.execExtensionSchema(sql),
      defineKind: (kind, spec) => this.store.defineKind(kind, spec),
      registerMetrics: (name, provider) => this.store.registerMetrics(name, provider),
      create: (kind, input = {}) => this.store.create(kind, input, this.codeSource()),
      update: (id, input, o) => this.store.update(id, input, this.codeSource(), o),
      get: (id) => this.store.get(id),
      getMany: (ids) => this.store.getMany(ids),
      query: (sel) => this.store.query(sel),
      list: (o) => this.store.list(o),
      listSince: (since, limit) => this.store.listSince(since, limit),
      stats: (o) => this.store.stats(o),
      attach: (artifactId, input) => this.store.attach(artifactId, input, this.codeSource(), this.cwd),
      listAttachments: (artifactId) => this.store.listAttachments(artifactId),
      counts: () => this.store.counts(),
    };

    const self = this;
    this.host = {
      runId: this.id,
      cwd: this.cwd,
      workdir: this.workdir,
      modelRuntime: runtime,
      artifacts: this.store,
      piSettings: this.piSettings,
      recovery: this.recovery,
      trackFiles: this.trackFiles,
      emit: (e) => self.emit(e),
      summarize: (text, spec) => self.summarize(text, spec),
      summarizeDirect: (model, thinking, sys, userText, sig) => self.summarizeDirect(model, thinking, sys, userText, sig),
      findSession: (name) => self.findSession(name),
      reopenSession: (name, role, fallbackParent) => self.reopenSession(name, role, fallbackParent),
      createSessionFile: (name, entries, parentFile, overwrite) => self.createSessionFile(name, entries, parentFile, overwrite),
      registerSession: (s) => self.registerSession(s),
    };
    this.writeState();
  }

  // ------------------------------------------------------------ 声明

  /** 工作流声明的 agent 与本 run 的配置：按名字取角色、取容量 */
  agents(specs: readonly AgentSpec[], given: AgentConfigs = this.agentConfigs): AgentBook {
    return new AgentBook(specs, given);
  }

  /** 声明资源。带 model = 模型容量（凭证并发）；不带 = 普通资源（沙箱机位等） */
  capacity(name: string, opts: CapacityOptions): Capacity {
    const existing = this.capacities.get(name);
    if (existing) {
      existing.setConcurrency(opts.concurrency);
      return existing;
    }
    let model: Model<any> | undefined;
    let thinking: ThinkingLevel | undefined;
    if (opts.model !== undefined) ({ model, thinking } = this.resolveModel(opts.model));
    // 显式给的档位优先：模型对象本来带不到档位，只有从这里进得去
    thinking = opts.thinking ?? thinking;
    const cap = new Capacity(name, { concurrency: opts.concurrency, agingMs: opts.agingMs, model, thinking }, (e) => this.emit(e));
    this.capacities.set(name, cap);
    this.dirty();
    return cap;
  }

  /** 声明池（同名返回已有的）。池只限流，真实并发 = min(池, 容量) */
  pool(name: string, opts: PoolOptions): Pool {
    const existing = this.pools.get(name);
    if (existing) return existing;
    const needs = normalizeNeeds(opts.needs);
    for (const n of needs) if (!this.capacities.has(n.capacity)) throw new Error(`池 ${name} 需要的容量 ${n.capacity} 还没声明`);
    const models = needs.filter((n) => this.capacities.get(n.capacity)!.model);
    if (models.length > 1) throw new Error(`池 ${name} 需要了多个模型容量（${models.map((m) => m.capacity).join(", ")}），一个池最多一个`);
    if (opts.reads && !opts.reads.kind) throw new Error(`池 ${name} 的 reads 需要 kind`);
    const writes = opts.writes === undefined ? undefined : [opts.writes].flat();
    for (const w of writes ?? []) if (!w.kind) throw new Error(`池 ${name} 的 writes 需要 kind`);
    const p = new Pool(this, name, needs, opts.concurrency, opts.priority ?? 50, opts.reads, writes, opts.outlier, this.historicalPoolOutputs.get(name));
    this.pools.set(name, p);
    this.dirty();
    return p;
  }

  /** 开或复活一个会话（按名字）。同一 workdir 再启动时自动接上原会话文件（含崩溃遗留的未登记会话文件） */
  async session(name: string, role: AgentRole): Promise<Session> {
    const existing = this.reopenSession(name, role);
    if (existing) {
      await existing.useRole(role);
      return existing;
    }
    const file = this.createSessionFile(name, [], undefined, true);
    const s = Session.open(this.host, name, role, file, this.sessionMeta[name]?.parent);
    this.registerSession(s);
    return s;
  }

  getSession(name: string): Session | undefined {
    return this.sessions.get(name);
  }

  // ------------------------------------------------------------ 编排

  /**
   * 并列跑：任一作业失败 → 整个 run 进入停止（不再派新活，在跑的跑完），等全部收尾后抛出第一个错误。
   * 非消费作业（如循环型生产者）还在跑时，消费循环不会判定收工。
   */
  async parallel<T extends readonly (() => Promise<unknown>)[]>(jobs: T): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
    const settled = await Promise.allSettled(
      jobs.map(async (job) => {
        this.openJobs++;
        try {
          return await job();
        } catch (e) {
          this.stop(`并列作业失败：${errMsg(e)}`);
          throw e;
        } finally {
          this.openJobs--;
          this.touch();
        }
      }),
    );
    const bad = settled.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (bad) throw bad.reason;
    return settled.map((r) => (r as PromiseFulfilledResult<unknown>).value) as never;
  }

  /**
   * 串行记账：同名步骤在之前的运行里完成过 → 直接返回记下的结果，不再执行。
   * 结果需可 JSON 序列化。循环轮次可用 step(`round-${i}`, ...)。
   */
  async step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const done = this.steps.get(name);
    if (done) {
      this.emit({ type: "step", name, status: "skipped" });
      return done.result as T;
    }
    try {
      const result = await fn();
      const at = Date.now();
      this.steps.set(name, { result: result ?? null, at });
      appendJSONL(this.ledgerPath, { t: "step", name, status: "done", result: result ?? null, at });
      this.emit({ type: "step", name, status: "done" });
      return result;
    } catch (e) {
      this.emit({ type: "step", name, status: "failed" });
      throw e;
    }
  }

  /**
   * 循环零件：目标（body）+ 判定（until）+ 上限（max）。每轮自动用 step 记账，
   * 续跑时已完成的轮次直接取回记下的结果、并用同一个 until 重新判定，从下一轮接着跑。
   */
  async loop<T>(
    name: string,
    opts: { max: number; until?: (result: T, round: number) => boolean | Promise<boolean> },
    body: (round: number) => Promise<T>,
  ): Promise<{ rounds: number; results: T[]; stopped: "until" | "max" }> {
    const max = Math.max(1, Math.floor(opts.max));
    const results: T[] = [];
    for (let round = 1; round <= max; round++) {
      const r = await this.step(`${name}#${round}`, () => body(round));
      results.push(r);
      if (opts.until && (await opts.until(r, round))) return { rounds: round, results, stopped: "until" };
    }
    return { rounds: max, results, stopped: "max" };
  }

  /** 平稳停止：不再派新活，在跑的跑完 */
  stop(reason: string): void {
    if (this.status !== "running") return;
    this.status = "stopping";
    this.stopReason = reason;
    this.emit({ type: "run:stopping", reason });
    this.stopCtl.abort();
    this.notifier.notify();
  }

  /** 立即中止：停止 + 打断在跑的任务 */
  abort(reason = "手动中止"): void {
    this.stop(reason);
    this.abortCtl.abort();
  }

  get stopping(): boolean {
    return this.status !== "running";
  }

  /** @internal */
  get abortSignal(): AbortSignal {
    return this.abortCtl.signal;
  }

  /** @internal */
  get stopSignal(): AbortSignal {
    return this.stopCtl.signal;
  }

  /** 收尾：释放所有 pi 会话，写最终状态并安全关闭产物库 */
  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.dispose()));
    this.status = "closed";
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.writeState();
    this.store.close();
  }

  // ------------------------------------------------------------ 观测

  on(fn: (e: TimedEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * 链路：把各池的 writes 和 reads 对起来（同类型、状态有交集即连一段），并给出每段积压。
   * warnings = 有池读却没有池声明写；terminal = 有池写却没有池读（通常是终态）。
   */
  graph(): PoolGraph {
    const pools = [...this.pools.values()];
    const edges: GraphEdge[] = [];
    const fed = new Set<string>();
    const consumed = new Set<string>();
    for (const w of pools) {
      for (const ws of w.writes ?? []) {
        for (const r of pools) {
          if (!r.reads || r.reads.kind !== ws.kind) continue;
          const wStates = ws.state === undefined ? undefined : [ws.state].flat();
          const rStates = r.reads.state === undefined ? undefined : [r.reads.state].flat();
          const states = wStates && rStates ? wStates.filter((s) => rStates.includes(s)) : (wStates ?? rStates ?? ["*"]);
          for (const state of states) {
            const backlog = this.store.query(state === "*" ? { kind: ws.kind, where: r.reads.where } : { kind: ws.kind, state, where: r.reads.where }).length;
            edges.push({ from: w.name, to: r.name, kind: ws.kind, state, backlog });
            fed.add(`${r.name}|${ws.kind}|${state}`);
            consumed.add(`${w.name}|${ws.kind}|${state}`);
          }
        }
      }
    }
    const warnings: string[] = [];
    for (const r of pools) {
      const rd = r.reads;
      if (!rd) continue;
      const states = rd.state === undefined ? ["*"] : [rd.state].flat();
      for (const s of states) {
        const any = [...fed].some((k) => k.startsWith(`${r.name}|${rd.kind}|`) && (s === "*" || k.endsWith(`|${s}`) || k.endsWith("|*")));
        if (!any) warnings.push(`池 ${r.name} 读 ${rd.kind}:${s}，但没有池声明写它（若由池外代码投放可忽略）`);
      }
    }
    const terminal: string[] = [];
    for (const w of pools) {
      for (const ws of w.writes ?? []) {
        const states = ws.state === undefined ? ["*"] : [ws.state].flat();
        for (const s of states) {
          const any = [...consumed].some((k) => k.startsWith(`${w.name}|${ws.kind}|`) && (s === "*" || k.endsWith(`|${s}`) || k.endsWith("|*")));
          if (!any) terminal.push(`${w.name} → ${ws.kind}:${s}`);
        }
      }
    }
    return { edges, warnings, terminal };
  }

  /** 一个接口看全局：容量 / 池 / 链路 / 在跑与最近的任务 / 产物计数 / 会话 / 串行步。state.json 是它的落盘版 */
  stats() {
    return {
      runId: this.id,
      status: this.status,
      stopReason: this.stopReason,
      startedAt: this.startedAt,
      updatedAt: Date.now(),
      cwd: this.cwd,
      quiescent: this.isQuiescent(),
      capacities: [...this.capacities.values()].map((c) => c.stats()),
      pools: [...this.pools.values()].map((p) => p.stats()),
      graph: this.graph(),
      tasks: { running: [...this.running.values()], recent: this.recent.slice(-30) },
      artifacts: this.store.counts(),
      sessions: Object.entries(this.sessionMeta).map(([name, m]) => ({ name, role: m.role, parent: m.parent, file: m.file })),
      steps: [...this.steps.entries()].map(([name, s]) => ({ name, at: s.at })),
      events: this.events.slice(-50),
    };
  }

  // ------------------------------------------------------------ 内部

  /** @internal 收工判断 = 全局静默：没有在跑的任务、没有在处理的条目、没有非消费作业、安静了一小会儿 */
  isQuiescent(): boolean {
    return (
      this.inflight === 0 &&
      this.activeItems === 0 &&
      this.openJobs - this.openConsumes <= 0 &&
      Date.now() - this.lastActivity >= this.quietMs
    );
  }

  /** @internal 取活：按选择器查，排除别的消费循环正在处理的、本循环已判定卡住的 */
  pick(sel: ArtifactSelector, exclude: Set<string>): Artifact | undefined {
    return this.store.query(sel).find((a) => !this.claims.has(a.id) && !exclude.has(a.id));
  }

  /** @internal */
  capacityOf(name: string): Capacity {
    const c = this.capacities.get(name);
    if (!c) throw new Error(`未声明的容量 ${name}`);
    return c;
  }

  /** @internal */
  touch(): void {
    this.lastActivity = Date.now();
    this.notifier.notify();
    this.dirty();
  }

  /** @internal */
  emit(e: RunEvent): void {
    const te = { ...e, ts: Date.now() } as TimedEvent;
    this.events.push(te);
    if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
    for (const l of this.listeners) {
      try {
        l(te);
      } catch {
        /* 监听器出错不影响运行 */
      }
    }
    this.dirty();
  }

  /** @internal */
  ledger(row: LedgerRow): void {
    appendJSONL(this.ledgerPath, { ...row, runId: this.id });
  }

  /** @internal */
  taskStarted(r: TaskRecord): void {
    this.running.set(r.taskId, r);
    this.dirty();
  }

  /** @internal */
  taskEnded(r: TaskRecord): void {
    this.running.delete(r.taskId);
    this.recent.push(r);
    if (this.recent.length > 200) this.recent.splice(0, this.recent.length - 200);
    this.ledger({ t: "task", ...r });
    this.touch();
  }

  /** @internal 摘要：过容量门（不变量①），提示词进 system，不合规带原因重试 */
  async summarize(text: string, spec: SummarySpec): Promise<string> {
    const capName = spec.capacity ?? this.summaryCapacity ?? [...this.capacities.values()].find((c) => c.model)?.name;
    if (!capName) throw new Error("没有可用于摘要的模型容量：请先 run.capacity(name, { model, concurrency })");
    const cap = this.capacityOf(capName);
    if (!cap.model) throw new Error(`容量 ${capName} 没有绑定模型，不能做摘要`);
    const model = withPriorityHeader(cap.model, SUMMARY_PRIORITY, { stage: "summary" });
    const permit = await cap.acquire(`summary:${newId("s")}`, SUMMARY_PRIORITY, this.abortSignal);
    this.inflight++;
    try {
      const maxTokens = spec.maxTokens ?? (model.maxTokens > 0 ? Math.min(model.maxTokens, 32_000) : 16_000);
      const reasoning = model.reasoning && cap.thinking && cap.thinking !== "off" ? cap.thinking : undefined;
      let lastBad: string | null = null;
      const maxRetries = spec.maxRetries ?? 1;
      for (let i = 0; i <= maxRetries; i++) {
        const content = lastBad ? `上一次输出不合规范：${lastBad}\n请修正后重新输出。\n\n---\n\n${text}` : text;
        const out = await this.completeWithRetry(model, spec.prompt ?? DEFAULT_SUMMARY_PROMPT, content, maxTokens, reasoning);
        const bad = spec.validate?.(out) ?? null;
        if (!bad) return out;
        lastBad = bad;
      }
      throw new SummaryFailed(lastBad ?? "未知");
    } finally {
      permit.release();
      this.inflight--;
      this.touch();
    }
  }

  /** @internal 直接复用当前任务已持有的模型容量许可生成定制压缩摘要（零额外容量申请，彻底避免单并发自死锁） */
  async summarizeDirect(
    model: Model<any>,
    thinking: ThinkingLevel | undefined,
    systemPrompt: string,
    userText: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const summaryModel = withPriorityHeader(model, SUMMARY_PRIORITY, { stage: "outlier-compact" });
    const maxTokens = summaryModel.maxTokens > 0 ? Math.min(summaryModel.maxTokens, 24_000) : 12_000;
    const reasoning = summaryModel.reasoning && thinking && thinking !== "off" ? thinking : undefined;
    return this.completeWithRetry(summaryModel, systemPrompt, userText, maxTokens, reasoning, signal);
  }

  private async completeWithRetry(
    model: Model<any>,
    system: string,
    user: string,
    maxTokens: number,
    reasoning?: ThinkingLevel,
    signal?: AbortSignal,
  ): Promise<string> {
    const effSignal = signal ? anySignal([signal, this.abortSignal]) : this.abortSignal;
    let last = "";
    const maxAttempts = SUMMARY_RETRY_BASE_MS.length + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const msg = await this.modelRuntime.completeSimple(
        model,
        { systemPrompt: system, messages: [{ role: "user", content: user, timestamp: Date.now() }] },
        { maxTokens, reasoning: reasoning as never, signal: effSignal },
      );
      if (msg.stopReason === "aborted") throw new Error("摘要被中止");
      if (msg.stopReason !== "error") {
        const text = msg.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("").trim();
        if (msg.stopReason === "length" && !text) {
          throw new Error("output_truncated: 摘要模型思考耗尽输出上限，未返回正文内容");
        }
        return text;
      }
      last = msg.errorMessage ?? "模型错误";
      if (isDeterministicModelError(last)) {
        throw new Error(`摘要模型调用失败：${last}`);
      }
      if (attempt < maxAttempts) {
        const base = parseRetryAfterMs(last) ?? SUMMARY_RETRY_BASE_MS[attempt - 1] ?? 12_000;
        const waitMs = isTransientSummaryError(last) ? Math.round(base * (0.85 + Math.random() * 0.3)) : 1_000;
        await sleepAbortable(waitMs, effSignal);
      }
    }
    throw new Error(`摘要模型调用失败：${last}`);
  }

  /**
   * "provider/model[:thinking]" 拆成模型与档位。先拆出模型、拿到 pi 的模型对象，再看尾巴是不是它**自己**支持的档位：
   * 这样模型名里的冒号（`ollama/llama3:8b`）不会被误拆，新档位也不需要在这里添一份名单。
   */
  private clampModel(model: Model<any>): Model<any> {
    if (this.maxContextTokens && this.maxContextTokens > 0 && model.contextWindow > this.maxContextTokens) {
      return { ...model, contextWindow: this.maxContextTokens };
    }
    return model;
  }

  private resolveModel(ref: ModelRef): { model: Model<any>; thinking?: ThinkingLevel } {
    if (typeof ref !== "string") return { model: this.clampModel(ref) };
    const slash = ref.indexOf("/");
    if (slash <= 0) throw new Error(`模型写法应为 "provider/model[:thinking]"，收到 ${ref}`);
    const provider = ref.slice(0, slash);
    const rest = ref.slice(slash + 1);
    const colon = rest.lastIndexOf(":");
    const levels = colon > 0 ? this.thinkingLevelsOf(provider, rest.slice(0, colon)) : [];
    const tail = colon > 0 ? rest.slice(colon + 1) : "";
    const isLevel = colon > 0 && levels.includes(tail as ThinkingLevel);
    const model = this.clampModel(this.modelOf(provider, isLevel ? rest.slice(0, colon) : rest, ref));
    return { model, thinking: isLevel ? (tail as ThinkingLevel) : undefined };
  }

  /** 这个模型自己支持的档位（pi 按模型配置判断）；模型不存在时返回空，留给 `modelOf` 报错。 */
  private thinkingLevelsOf(provider: string, id: string): ThinkingLevel[] {
    const model = this.modelRuntime.getModel(provider, id);
    return model ? (getSupportedThinkingLevels(model) as ThinkingLevel[]) : [];
  }

  private modelOf(provider: string, id: string, ref: string): Model<any> {
    const model = this.modelRuntime.getModel(provider, id);
    if (!model) {
      const known = this.modelRuntime.getModels(provider).map((m) => m.id).slice(0, 10);
      throw new Error(`找不到模型 ${provider}/${id}${known.length ? `；该 provider 下有：${known.join(", ")}` : "；该 provider 未注册"}（写法：provider/model[:thinking]，收到 ${ref}）`);
    }
    return model;
  }

  /** 写入校验：写入来源所在的池声明了 writes 时，只放行声明过的 类型+状态 */
  private guardWrite(w: { kind: string; state: string; stateChanged: boolean; created: boolean; source: ArtifactSource }): string | null {
    if (w.kind.startsWith("sdk:") || !w.source.pool) return null;
    const pool = this.pools.get(w.source.pool);
    if (!pool?.writes) return null;
    const declared = pool.writes;
    if (!w.created && !w.stateChanged) {
      // 只改字段、不改状态：本池读或写的类型都允许
      if (pool.reads?.kind === w.kind || declared.some((d) => d.kind === w.kind)) return null;
      return `池 ${pool.name} 没有声明会操作类型 ${w.kind}。本池声明的产出：${describeWrites(declared)}`;
    }
    const ok = declared.some((d) => d.kind === w.kind && (d.state === undefined || [d.state].flat().includes(w.state)));
    if (ok) return null;
    return `池 ${pool.name} 没有声明会写 ${w.kind}:${w.state}。本池声明的产出：${describeWrites(declared)}`;
  }

  private codeSource(): ArtifactSource {
    const lane = laneCtx.getStore();
    return { runId: this.id, by: "code", pool: lane?.pool, item: lane?.item };
  }

  private findSession(name: string): Session | undefined {
    return this.sessions.get(name);
  }

  private reopenSession(name: string, role: AgentRole, fallbackParent?: string): Session | undefined {
    const live = this.sessions.get(name);
    if (live) return live;
    if (!/^[\w.~-]+$/.test(name)) return undefined;
    const meta = this.sessionMeta[name];
    const defaultFile = join(this.workdir, "sessions", `${name}.jsonl`);
    const existingFile = meta?.file && isValidSessionFile(meta.file)
      ? meta.file
      : isValidSessionFile(defaultFile)
        ? defaultFile
        : undefined;
    if (!existingFile) return undefined;
    const s = Session.open(this.host, name, role, existingFile, meta?.parent ?? fallbackParent);
    this.registerSession(s);
    return s;
  }

  private createSessionFile(name: string, entries: EntryLike[], parentFile?: string, overwrite = false): string {
    if (this.sessions.has(name)) throw new Error(`会话名 ${name} 已被占用`);
    if (!overwrite && this.sessionMeta[name]) throw new Error(`会话名 ${name} 已被占用`);
    if (!/^[\w.~-]+$/.test(name)) throw new Error(`会话名只能用字母、数字、_ . ~ -：${name}`);
    const file = join(this.workdir, "sessions", `${name}.jsonl`);
    writeSessionFile(file, this.cwd, entries, parentFile, overwrite);
    return file;
  }

  private registerSession(s: Session): void {
    this.sessions.set(s.name, s);
    const prev = this.sessionMeta[s.name];
    if (!prev || prev.file !== s.file) {
      this.sessionMeta[s.name] = { file: s.file, role: s.role.name, parent: s.parent ?? prev?.parent, createdAt: prev?.createdAt ?? Date.now() };
      atomicWriteJSON(join(this.workdir, "sessions.json"), this.sessionMeta);
    }
    this.dirty();
  }

  private get ledgerPath(): string {
    return join(this.workdir, "ledger.jsonl");
  }

  private dirty(): void {
    if (this.stateTimer || this.status === "closed") return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = undefined;
      this.writeState();
    }, 300);
    this.stateTimer.unref?.();
  }

  private writeState(): void {
    try {
      atomicWriteJSON(join(this.workdir, "state.json"), this.stats());
    } catch {
      /* 观测写失败不影响运行 */
    }
  }
}

// ================================================================ 池

interface ResolvedOutlierPolicy {
  minSamples: number;
  medianMultiplier: number;
  madSigmaMultiplier: number;
  recentWriteGrace: number;
  maxCompactions: number;
  compactionBudgetRatio: number;
  compactionPrompt?: string;
  continuationPrompt?: string;
  maxResets: number;
  hardCapRatio: number;
}

function resolveOutlierPolicy(spec?: boolean | OutlierPolicy): ResolvedOutlierPolicy | undefined {
  if (!spec) return undefined;
  const o = spec === true ? {} : spec;
  return {
    minSamples: Math.max(2, Math.floor(o.minSamples ?? 4)),
    medianMultiplier: Math.max(1.5, o.medianMultiplier ?? 4),
    madSigmaMultiplier: Math.max(1, o.madSigmaMultiplier ?? 5),
    recentWriteGrace: Math.max(0, o.recentWriteGrace ?? 0.25),
    maxCompactions: Math.max(0, Math.floor(o.maxCompactions ?? 1)),
    compactionBudgetRatio: Math.max(0.25, o.compactionBudgetRatio ?? 0.75),
    compactionPrompt: o.compactionPrompt,
    continuationPrompt: o.continuationPrompt,
    maxResets: Math.max(0, Math.floor(o.maxResets ?? 1)),
    hardCapRatio: Math.max(0.5, o.hardCapRatio ?? 1.25),
  };
}

function medianSorted(sorted: readonly number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export class Pool {
  readonly name: string;
  readonly priority: Priority;
  /** 输入声明 */
  readonly reads?: ArtifactSelector;
  /** 输出声明 */
  readonly writes?: WriteSpec[];
  private owner: Run;
  private needs: Array<{ capacity: string; count: number }>;
  private gate: PoolGate;
  private outlier?: ResolvedOutlierPolicy;
  private peerOutputs: number[] = [];
  private outlierCompactionsTotal = 0;
  private outlierResetsTotal = 0;
  private outlierAbortsTotal = 0;
  private consumers: Array<{ reads: ArtifactSelector; report: ConsumeReport; active: number }> = [];

  /** @internal 用 run.pool() */
  constructor(
    run: Run,
    name: string,
    needs: Array<{ capacity: string; count: number }>,
    concurrency: number,
    priority: Priority,
    reads?: ArtifactSelector,
    writes?: WriteSpec[],
    outlier?: boolean | OutlierPolicy,
    initialPeerOutputs?: readonly number[],
  ) {
    this.owner = run;
    this.name = name;
    this.reads = reads;
    this.writes = writes;
    this.needs = needs;
    this.gate = new PoolGate(name, concurrency);
    this.priority = priority;
    this.outlier = resolveOutlierPolicy(outlier);
    if (initialPeerOutputs?.length) {
      this.peerOutputs.push(...initialPeerOutputs.slice(-500));
    }
  }

  private computeOutlierBaseline(): { budget: number; median: number; samples: number } | undefined {
    const cfg = this.outlier;
    if (!cfg || this.peerOutputs.length < cfg.minSamples) return undefined;
    const sorted = [...this.peerOutputs].sort((a, b) => a - b);
    const med = medianSorted(sorted);
    if (med <= 0) return undefined;
    const absDev = sorted.map((x) => Math.abs(x - med)).sort((a, b) => a - b);
    const mad = medianSorted(absDev);
    const sigmaMad = 1.4826 * mad;
    const budget = Math.ceil(Math.max(cfg.medianMultiplier * med, med + cfg.madSigmaMultiplier * sigmaMad));
    return { budget, median: Math.round(med), samples: sorted.length };
  }

  private recordPeerOutput(tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    this.peerOutputs.push(tokens);
    if (this.peerOutputs.length > 500) this.peerOutputs.splice(0, this.peerOutputs.length - 500);
  }

  setConcurrency(n: number): void {
    this.gate.setConcurrency(n);
  }

  /**
   * 跑一个 Task：对会话发一次提示词，等这一轮结束。
   * 顺序：会话锁（不占资源）→ 池名额 → 一次拿全容量许可 → 跑 → finally 全部归还。
   * 失败时在同一会话里重发 SDK 生成的继续提示词（新周期、同一个任务），用尽抛 TaskFailed。
   */
  async run(session: Session, prompt: string, opts: TaskOptions = {}): Promise<TaskResult> {
    const run = this.owner;
    if (run.stopping) throw new RunStopped("不再接受新任务");
    const caps = this.needs.map((n) => ({ cap: run.capacityOf(n.capacity), count: n.count }));
    const modelCap = caps.find((c) => c.cap.model)?.cap;
    if (!modelCap?.model) throw new Error(`池 ${this.name} 没有模型容量，不能跑 Task（needs 里加一个带 model 的容量）`);

    const taskId = newId("t");
    const lane = laneCtx.getStore();
    const signal = anySignal([opts.signal, run.abortSignal]);
    const maxAttempts = Math.max(1, opts.retry?.max ?? 3);
    const priority = opts.priority ?? this.priority;
    const tag = `${this.name}:${taskId}`;
    const rec: TaskRecord = { taskId, pool: this.name, session: session.name, label: opts.label, item: lane?.item, attempt: 0, startedAt: Date.now() };

    let releaseSession: (() => void) | undefined;
    let admitted = false;
    let started = false;
    let permits: Permit[] = [];
    const state: { status: "done" | "failed" | "aborted"; lastErr: string } = { status: "failed", lastErr: "" };
    run.inflight++;
    try {
      releaseSession = await session.lock.lock(signal);
      await this.gate.admit(tag, signal);
      admitted = true;
      permits = await acquireAll(caps, tag, priority, signal);
      let suspendDepth = 0;
      const suspendPermits = async <T>(fn: () => Promise<T>): Promise<T> => {
        if (suspendDepth === 0) {
          const held = permits;
          permits = [];
          for (const p of held) p.release();
        }
        suspendDepth += 1;
        try {
          return await fn();
        } finally {
          suspendDepth -= 1;
          if (suspendDepth === 0 && !signal.aborted) {
            permits = await acquireAll(caps, tag, Math.min(1, priority) as Priority, signal);
          }
        }
      };
      rec.startedAt = Date.now();
      started = true;
      run.taskStarted(rec);
      const taskModel = withPriorityHeader(modelCap.model, priority, { stage: this.name, node: taskId });
      const taskThinking = modelCap.thinking ?? session.role.thinking ?? "medium";
      // 思考强度：容量上的（外部配置落到那里）优先，角色的只作缺省，否则任务类型写在代码里的档位会盖掉用户配置
      await session.ensureAgent(taskModel, taskThinking);
      const priorEntries = this.outlier ? session.snapshotPreTaskEntries() : [];
      session.current = { taskId, attempt: 0, pool: this.name, item: lane?.item, written: [] };

      return await activeTaskCtx.run({ session, suspendPermits }, async () => {
        let outlierCompactions = 0;
        let outlierResets = 0;
        let cumulativeOutputTokens = 0;
        let useContinuationPrompt = false;
        for (let attempt = 1; attempt <= maxAttempts; ) {
          rec.attempt = attempt;
          session.current!.attempt = attempt;
          let graceGranted = false;
          const checkOutlier = this.outlier
            ? (st: OutlierCheckState): OutlierTrigger | undefined => {
                if (st.inToolExecution) return undefined;
                const base = this.computeOutlierBaseline();
                if (!base) return undefined;
                const budgetScale = useContinuationPrompt
                  ? this.outlier!.compactionBudgetRatio
                  : outlierCompactions < this.outlier!.maxCompactions || outlierResets < this.outlier!.maxResets
                    ? 1
                    : this.outlier!.hardCapRatio;
                const stageBudget = Math.ceil(base.budget * budgetScale);
                let effectiveBudget = stageBudget;
                if (graceGranted) {
                  effectiveBudget = Math.ceil(stageBudget * (1 + this.outlier!.recentWriteGrace));
                } else if (st.liveOutputTokens > stageBudget && st.recentWrite && this.outlier!.recentWriteGrace > 0) {
                  graceGranted = true;
                  effectiveBudget = Math.ceil(stageBudget * (1 + this.outlier!.recentWriteGrace));
                }
                if (st.liveOutputTokens <= effectiveBudget) return undefined;
                return {
                  liveOutputTokens: st.liveOutputTokens,
                  budgetTokens: effectiveBudget,
                  peerMedianTokens: base.median,
                  peerSamples: base.samples,
                };
              }
            : undefined;

          const text = useContinuationPrompt
            ? (this.outlier?.continuationPrompt ?? OUTLIER_CONTINUATION_PROMPT)
            : attempt === 1
              ? this.withHint(prompt, session, opts)
              : (opts.retry?.retryPrompt ?? defaultRetryPrompt)(state.lastErr, attempt, prompt);
          session.appendCycle({ phase: "start", taskId, attempt, session: session.name, label: opts.label, prompt: text.slice(0, 400) });
          run.emit({ type: "task:start", taskId, pool: this.name, session: session.name, attempt, label: opts.label });
          const r = await session.promptOnce(text, { signal, timeoutMs: opts.timeoutMs, checkOutlier });
          cumulativeOutputTokens += r.outputTokens;
          if (r.ok) {
            session.appendCycle({ phase: "end", taskId, attempt, session: session.name, status: "done" });
            state.status = "done";
            rec.outputTokens = cumulativeOutputTokens;
            if (outlierCompactions > 0) rec.outlierCompactions = outlierCompactions;
            if (outlierResets > 0) rec.outlierResets = outlierResets;
            // 仅未经历离群干预的正常完成样本计入同侪基线，防止压缩后短尾拉低同侪中位数
            if (outlierCompactions === 0 && outlierResets === 0) {
              this.recordPeerOutput(r.outputTokens);
            }
            const written = [...new Set(session.current!.written)];
            return {
              taskId,
              sessionId: session.name,
              output: r.output,
              attempts: attempt,
              durationMs: Date.now() - rec.startedAt,
              artifacts: written.map((id) => run.artifacts.get(id)).filter((a): a is Artifact => !!a),
            };
          }
          if (r.aborted) {
            session.appendCycle({ phase: "end", taskId, attempt, session: session.name, status: "aborted", error: r.error });
            state.status = "aborted";
            throw new TaskAborted(taskId);
          }
          if (r.outlier && this.outlier) {
            if (outlierCompactions < this.outlier.maxCompactions) {
              const reason = `同侪消耗离群定制压缩（输出 ${r.outlier.liveOutputTokens} > 预算 ${r.outlier.budgetTokens}，同侪中位数 ${r.outlier.peerMedianTokens}，样本 ${r.outlier.peerSamples}）`;
              session.appendCycle({ phase: "end", taskId, attempt, session: session.name, status: "aborted", error: reason });
              outlierCompactions++;
              this.outlierCompactionsTotal++;
              rec.outlierCompactions = outlierCompactions;
              await session.compactForOutlier({
                taskId,
                model: taskModel,
                thinking: taskThinking,
                prompt: this.outlier.compactionPrompt,
                signal,
              });
              await session.ensureAgent(taskModel, taskThinking);
              const baseNow = this.computeOutlierBaseline();
              const nextBudgetTokens = Math.ceil((baseNow?.budget ?? r.outlier.budgetTokens) * this.outlier.compactionBudgetRatio);
              run.emit({
                type: "task:outlier-compact",
                taskId,
                pool: this.name,
                session: session.name,
                compactCount: outlierCompactions,
                outputTokens: r.outlier.liveOutputTokens,
                budgetTokens: r.outlier.budgetTokens,
                nextBudgetTokens,
                peerMedianTokens: r.outlier.peerMedianTokens,
                peerSamples: r.outlier.peerSamples,
              });
              useContinuationPrompt = true;
              attempt = 1;
              continue;
            }
            if (outlierResets < this.outlier.maxResets) {
              const reason = `同侪消耗离群重置（输出 ${r.outlier.liveOutputTokens} > 预算 ${r.outlier.budgetTokens}，同侪中位数 ${r.outlier.peerMedianTokens}，样本 ${r.outlier.peerSamples}）`;
              session.appendCycle({ phase: "end", taskId, attempt, session: session.name, status: "aborted", error: reason });
              outlierResets++;
              this.outlierResetsTotal++;
              rec.outlierResets = outlierResets;
              useContinuationPrompt = false;
              // 若该轮在定制压缩前未写入新产物，连同本任务期间的内存写入记录保持原状（SQLite 已去重落盘）
              const archivedFile = await session.resetForOutlier(`${taskId}-outlier${outlierResets}`, priorEntries);
              await session.ensureAgent(taskModel, taskThinking);
              run.emit({
                type: "task:outlier-reset",
                taskId,
                pool: this.name,
                session: session.name,
                resetCount: outlierResets,
                outputTokens: r.outlier.liveOutputTokens,
                budgetTokens: r.outlier.budgetTokens,
                peerMedianTokens: r.outlier.peerMedianTokens,
                peerSamples: r.outlier.peerSamples,
                ...(archivedFile ? { archivedFile } : {}),
              });
              attempt = 1;
              continue;
            }
            const abortReason = `同侪消耗离群硬熔断（输出 ${r.outlier.liveOutputTokens} > 封顶预算 ${r.outlier.budgetTokens}，同侪中位数 ${r.outlier.peerMedianTokens}，样本 ${r.outlier.peerSamples}）`;
            session.appendCycle({ phase: "end", taskId, attempt, session: session.name, status: "failed", error: abortReason });
            this.outlierAbortsTotal++;
            rec.outputTokens = cumulativeOutputTokens;
            run.emit({
              type: "task:outlier-abort",
              taskId,
              pool: this.name,
              session: session.name,
              outputTokens: r.outlier.liveOutputTokens,
              budgetTokens: r.outlier.budgetTokens,
              peerMedianTokens: r.outlier.peerMedianTokens,
              peerSamples: r.outlier.peerSamples,
            });
            state.lastErr = abortReason;
            throw new TaskOutlierExhausted(taskId, attempt, r.outlier.liveOutputTokens, r.outlier.budgetTokens);
          }
          session.appendCycle({ phase: "end", taskId, attempt, session: session.name, status: "failed", error: r.error });
          state.lastErr = r.error ?? "未知错误";
          if (r.retryable === false || run.stopping || signal.aborted) {
            throw new TaskFailed(taskId, attempt, state.lastErr);
          }
          if (attempt < maxAttempts) {
            run.emit({ type: "task:retry", taskId, pool: this.name, attempt, reason: state.lastErr });
            const backoffMs = Math.max(0, Math.floor(opts.retry?.backoffMs ?? run.retryBackoffMs));
            if (backoffMs > 0) {
              try {
                await sleepAbortable(backoffMs, anySignal([signal, run.stopSignal]));
              } catch {
                if (signal.aborted) throw new TaskAborted(taskId);
                throw new TaskFailed(taskId, attempt, state.lastErr);
              }
            }
          }
          attempt++;
        }
        throw new TaskFailed(taskId, maxAttempts, state.lastErr);
      });
    } catch (e) {
      if (signal.aborted && !(e instanceof TaskAborted)) {
        state.status = "aborted";
        throw new TaskAborted(taskId);
      }
      if (!(e instanceof TaskFailed) && !(e instanceof TaskAborted)) state.lastErr = errMsg(e);
      throw e;
    } finally {
      session.current = undefined;
      for (const p of permits) p.release();
      if (admitted) this.gate.release(tag, state.status === "done");
      releaseSession?.();
      run.inflight--;
      if (started) {
        rec.status = state.status;
        rec.endedAt = Date.now();
        if (state.status !== "done") rec.error = state.lastErr;
        run.emit({ type: "task:end", taskId, pool: this.name, status: state.status, attempts: rec.attempt, ms: rec.endedAt - rec.startedAt, error: rec.error });
        run.taskEnded(rec);
      } else {
        run.touch();
      }
    }
  }

  /**
   * 为某条产物干活：body 里本池跑的任务、代码写的产物都记上这条产物（台账的 item、产物来源的 pool / item），
   * 和消费循环里一样，只是由代码自己点名。串行段里「先提出、再处理这一条」用它，链路才看得出因果。
   */
  async with<T>(itemId: string, body: () => Promise<T>): Promise<T> {
    if (!this.owner.artifacts.get(itemId)) throw new Error(`池 ${this.name}：没有产物 ${itemId}`);
    return laneCtx.run({ pool: this.name, item: itemId }, body);
  }

  /**
   * 常驻消费：从持久状态里取活（不看上游是否完成），多路并行处理，全局静默时返回。
   * 同一条产物同一时刻只会被一个消费循环处理。
   */
  async consume(opts: ConsumeOptions): Promise<ConsumeReport> {
    const run = this.owner;
    const reads = opts.reads ?? this.reads;
    if (!reads) throw new Error(`池 ${this.name} 没有声明 reads：在 run.pool(name, { reads }) 或 consume({ reads }) 里给出`);
    const report: ConsumeReport = { pool: this.name, handled: 0, failed: 0, stalled: [] };
    const entry = { reads, report, active: 0 };
    this.consumers.push(entry);
    const stalled = new Set<string>();
    let firstError: unknown;
    const lanes = Math.max(1, opts.lanes ?? this.gate.concurrency);
    run.openConsumes++;
    try {
      await Promise.all(
        Array.from({ length: lanes }, async () => {
          while (!run.stopping) {
            let item = run.pick(reads, stalled);
            if (!item) {
              if (run.isQuiescent()) {
                item = run.pick(reads, stalled);
                if (!item) return;
              } else {
                await run.notifier.wait(run.pollMs, run.stopSignal);
                continue;
              }
            }
            await this.handleItem(item, { ...opts, reads }, entry, stalled, (e) => {
              firstError ??= e;
            });
          }
        }),
      );
    } finally {
      run.openConsumes--;
      run.touch();
    }
    if (firstError) throw firstError;
    return report;
  }

  private async handleItem(
    item: Artifact,
    opts: ConsumeOptions & { reads: ArtifactSelector },
    entry: { reads: ArtifactSelector; report: ConsumeReport; active: number },
    stalled: Set<string>,
    fail: (e: unknown) => void,
  ): Promise<void> {
    const run = this.owner;
    run.claims.add(item.id);
    run.activeItems++;
    entry.active++;
    try {
      await laneCtx.run({ pool: this.name, item: item.id }, () => opts.handle(item, { pool: this, run, signal: run.abortSignal }));
      entry.report.handled++;
      // handle 跑完仍匹配选择器 = 没推进状态 → 本 run 内不再取，避免空转
      const now = run.artifacts.get(item.id);
      if (now && run.artifacts.query(opts.reads).some((a) => a.id === now.id)) {
        stalled.add(item.id);
        entry.report.stalled.push(item.id);
      }
    } catch (e) {
      entry.report.failed++;
      run.ledger({ t: "item-failed", pool: this.name, item: item.id, error: errMsg(e), at: Date.now() });
      run.emit({ type: "consumer:item-failed", pool: this.name, item: item.id, error: errMsg(e) });
      if ((opts.onError ?? "stop") === "stop") {
        fail(e);
        run.stop(`池 ${this.name} 处理 ${item.id} 失败：${errMsg(e)}`);
      } else {
        stalled.add(item.id);
      }
    } finally {
      run.claims.delete(item.id);
      run.activeItems--;
      entry.active--;
      run.touch();
    }
  }

  /** 池声明了 writes：在首次提示词末尾告诉 agent 这一步要登记什么 */
  private withHint(prompt: string, session: Session, opts: TaskOptions): string {
    if (!this.writes?.length || opts.outputHint === false) return prompt;
    const how = session.role.artifactTool === false ? "" : "（用 artifact 工具）";
    return `${prompt}\n\n---\n本步骤需登记的产出${how}：${describeWrites(this.writes)}`;
  }

  stats() {
    const baseline = this.computeOutlierBaseline();
    return {
      ...this.gate.stats(),
      priority: this.priority,
      needs: this.needs,
      reads: this.reads ? { kind: this.reads.kind, state: this.reads.state } : undefined,
      writes: this.writes,
      ...(this.outlier
        ? {
            outlier: {
              samples: this.peerOutputs.length,
              compactions: this.outlierCompactionsTotal,
              resets: this.outlierResetsTotal,
              aborts: this.outlierAbortsTotal,
              ...(baseline ? { medianTokens: baseline.median, budgetTokens: baseline.budget } : {}),
            },
          }
        : {}),
      consumers: this.consumers.map((c) => ({ reads: { kind: c.reads.kind, state: c.reads.state }, active: c.active, ...c.report })),
    };
  }
}

// ================================================================ 辅助

function describeWrites(ws: WriteSpec[]): string {
  return ws.map((w) => `${w.kind}（${w.state === undefined ? "任意状态" : `状态 ${[w.state].flat().join(" / ")}`}）`).join("；");
}

function defaultRetryPrompt(err: string, attempt: number): string {
  return `上一次执行中断（第 ${attempt - 1} 次尝试，原因：${err.slice(0, 300)}）。请核对当前进展，从未完成处继续完成原任务，不要重复已经完成的部分。`;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function anySignal(signals: Array<AbortSignal | undefined>): AbortSignal {
  const list = signals.filter((s): s is AbortSignal => !!s);
  if (list.length === 1) return list[0]!;
  return AbortSignal.any(list);
}

const SUMMARY_PRIORITY = 20;
const DEFAULT_POOL_RETRY_BACKOFF_MS = 3_000;
const SUMMARY_RETRY_BASE_MS = [2_000, 5_000, 12_000] as const;

function asciiHeaderValue(value: string): string {
  return /^[\x20-\x7e]+$/.test(value) ? value : encodeURIComponent(value);
}

function withPriorityHeader(model: Model<any>, priority: Priority, meta?: { stage?: string; node?: string }): Model<any> {
  if (model.api !== "pi-messages") return model;
  const tier = priority <= 25 ? "p1" : "p2";
  return {
    ...model,
    headers: {
      ...(model.headers ?? {}),
      "x-loom-priority": tier,
      ...(meta?.stage ? { "x-loom-stage": asciiHeaderValue(meta.stage) } : {}),
      ...(meta?.node ? { "x-loom-node": asciiHeaderValue(meta.node) } : {}),
    },
  };
}

function isTransientSummaryError(message: string): boolean {
  return /\b(429|50[0234])\b|rate.?limit|too many requests|overloaded|timed?\s*out|ECONNRESET|ETIMEDOUT|fetch failed|1302/i.test(message);
}

function parseRetryAfterMs(message: string): number | undefined {
  const match = message.match(/retry[- ]after[:\s=]+(\d+)/i);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, 60_000) : undefined;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new Error("等待重试被中止"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("等待重试被中止"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
