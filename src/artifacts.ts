/**
 * 中央产物存储引擎（基于 Node.js 内置 node:sqlite，单文件 WAL 模式）。
 *
 * 职责边界：
 *   - 通用结构化产物表（artifacts / artifact_events / artifact_attachments）
 *   - 原子唯一键去重（UNIQUE(kind, unique_key)）与乐观锁版本控制
 *   - 轻量分页检索（list）、聚合统计（stats）、完整读取（get / getMany）、附件归档绑定（attach）
 *   - 引擎扩展表注册（execExtensionSchema / db()）与旧版 artifacts/*.json 一次性自动导入
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  Artifact,
  ArtifactAttachment,
  ArtifactKindStats,
  ArtifactListOptions,
  ArtifactListResult,
  ArtifactMetricsProvider,
  ArtifactSelector,
  ArtifactSource,
  ArtifactStatsOptions,
  ArtifactStatsResult,
  ArtifactSummary,
  AttachmentKind,
  DuplicatePolicy,
  FileRef,
  KindSpec,
  RunEvent,
} from "./types.ts";
import { ArtifactConflictError, ArtifactError } from "./types.ts";
import { ensureDir, newId, readJSON, sha256 } from "./util.ts";

const HISTORY_CAP = 50;
const MAX_PAGE_SIZE = 50;
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const SCHEMA_VERSION = "1";

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".yaml": "application/yaml; charset=utf-8",
  ".yml": "application/yaml; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".go": "text/x-go; charset=utf-8",
  ".c": "text/x-c; charset=utf-8",
  ".cpp": "text/x-c++; charset=utf-8",
  ".rs": "text/x-rust; charset=utf-8",
  ".java": "text/x-java; charset=utf-8",
  ".http": "message/http",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".pcap": "application/vnd.tcpdump.pcap",
  ".pcapng": "application/x-pcapng",
  ".zip": "application/zip",
  ".gz": "application/gzip",
};

const CORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  state        TEXT NOT NULL,
  unique_key   TEXT,
  title        TEXT NOT NULL DEFAULT '',
  summary      TEXT NOT NULL DEFAULT '',
  search_text  TEXT NOT NULL DEFAULT '',
  fields_json  TEXT NOT NULL,
  file_json    TEXT,
  source_json  TEXT NOT NULL,
  history_json TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE(kind, unique_key)
);

CREATE INDEX IF NOT EXISTS idx_artifacts_kind_state ON artifacts(kind, state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_updated_at ON artifacts(updated_at);

CREATE TABLE IF NOT EXISTS artifact_events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  artifact_id TEXT NOT NULL,
  kind        TEXT NOT NULL,
  op          TEXT NOT NULL,
  from_state  TEXT,
  to_state    TEXT,
  actor_json  TEXT,
  created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_artifact ON artifact_events(artifact_id, seq);

CREATE TABLE IF NOT EXISTS artifact_attachments (
  id          TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  name        TEXT NOT NULL,
  rel_path    TEXT NOT NULL,
  mime_type   TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes  INTEGER NOT NULL DEFAULT 0,
  sha256      TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL DEFAULT 'evidence',
  description TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  FOREIGN KEY (artifact_id) REFERENCES artifacts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_attachments_artifact ON artifact_attachments(artifact_id);
`;

export interface ArtifactStoreOptions {
  /** SQLite 文件路径；默认 join(dir, "store.sqlite") */
  dbPath?: string;
  /** 旧版 JSON 文件目录（若库为空且该目录有 *.json 则自动一次性导入）；默认 dir */
  legacyJsonDir?: string;
  /** 附件存储根目录（文件写入 <attachmentRoot>/attachments/<artifactId>/<name>）；默认 dir */
  attachmentRoot?: string;
}

export interface CreateInput {
  fields?: Record<string, unknown>;
  state?: string;
  file?: FileRef;
  /** 自定义编号（同 id 已存在会报错） */
  id?: string;
  /** 显式逻辑去重键（优先于 kind.uniqueKey） */
  uniqueKey?: string;
  /** 命中 uniqueKey 冲突时的策略（默认 reject） */
  onDuplicate?: DuplicatePolicy;
}

export interface FieldPatchOp {
  /** set（按路径赋值）| append（数组追加）| upsert（按 match 匹配数组项更新或追加）| remove（按路径或 match 删除） */
  op: "set" | "append" | "upsert" | "remove";
  /** 点分字段路径，例如 "checks" 或 "architecture.storage" */
  path: string;
  /** set / append / upsert 的值 */
  value?: unknown;
  /** upsert / remove 匹配数组元素的键值条件，例如 { id: "c3" } */
  match?: Record<string, unknown>;
}

export interface UpdateInput {
  state?: string;
  /** 浅合并进已有字段；值为 null 表示删除该字段 */
  fields?: Record<string, unknown>;
  /** 复杂字段的结构化局部操作（按顺序执行于 fields 合并之后） */
  ops?: FieldPatchOp[];
  file?: FileRef;
}

export interface AttachInput {
  /** 要归档绑定的源文件路径（相对 cwd 或绝对路径） */
  filePath: string;
  /** 双沙箱模式下由执行沙箱预先读取的原始字节内容（提供时不再访问引擎容器本地 filePath） */
  content?: Buffer | Uint8Array;
  /** 可选覆盖展示文件名 */
  name?: string;
  kind?: AttachmentKind;
  description?: string;
}

/** 写入守卫：返回 null 放行；返回字符串 = 拒绝原因 */
export type WriteGuard = (w: { kind: string; state: string; stateChanged: boolean; created: boolean; source: ArtifactSource }) => string | null;

interface ArtifactRow {
  id: string;
  kind: string;
  state: string;
  unique_key: string | null;
  title: string;
  summary: string;
  search_text: string;
  fields_json: string;
  file_json: string | null;
  source_json: string;
  history_json: string;
  version: number;
  created_at: number;
  updated_at: number;
}

interface AttachmentRow {
  id: string;
  artifact_id: string;
  name: string;
  rel_path: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  kind: string;
  description: string;
  created_at: number;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function parseFieldPath(raw: string): string[] {
  const segs = raw.trim().split(".").filter(Boolean);
  if (segs.length === 0) throw new ArtifactError("ops[].path 不能为空");
  for (const s of segs) {
    if (s === "__proto__" || s === "constructor" || s === "prototype") {
      throw new ArtifactError(`ops[].path 包含非法键名：${s}`);
    }
  }
  return segs;
}

function resolveParent(root: Record<string, unknown>, segs: string[], createMissing: boolean): Record<string, unknown> | null {
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < segs.length - 1; i++) {
    const key = segs[i]!;
    const next = cur[key];
    if (next === undefined || next === null) {
      if (!createMissing) return null;
      const obj: Record<string, unknown> = {};
      cur[key] = obj;
      cur = obj;
    } else if (isPlainRecord(next)) {
      cur = next;
    } else {
      throw new ArtifactError(`ops[].path 路径 ${segs.slice(0, i + 1).join(".")} 不是对象，无法继续访问`);
    }
  }
  return cur;
}

function itemMatches(item: unknown, match: Record<string, unknown>): boolean {
  if (!isPlainRecord(item)) return false;
  for (const [k, v] of Object.entries(match)) {
    if (item[k] !== v) return false;
  }
  return true;
}

function applyFieldOps(fields: Record<string, unknown>, ops: readonly FieldPatchOp[]): void {
  for (const step of ops) {
    const segs = parseFieldPath(step.path);
    const leaf = segs[segs.length - 1]!;
    if (step.op === "set") {
      const parent = resolveParent(fields, segs, true)!;
      parent[leaf] = step.value;
      continue;
    }
    if (step.op === "append") {
      const parent = resolveParent(fields, segs, true)!;
      const arr = parent[leaf] === undefined ? (parent[leaf] = []) : parent[leaf];
      if (!Array.isArray(arr)) throw new ArtifactError(`append 目标 ${step.path} 不是数组`);
      arr.push(step.value);
      continue;
    }
    if (step.op === "upsert") {
      if (!isPlainRecord(step.match) || Object.keys(step.match).length === 0) {
        throw new ArtifactError(`upsert(${step.path}) 需要非空 match 对象，例如 { id: "c1" }`);
      }
      const parent = resolveParent(fields, segs, true)!;
      const arr = parent[leaf] === undefined ? (parent[leaf] = []) : parent[leaf];
      if (!Array.isArray(arr)) throw new ArtifactError(`upsert 目标 ${step.path} 不是数组`);
      const idx = arr.findIndex((el) => itemMatches(el, step.match!));
      if (idx >= 0) {
        const prev = arr[idx];
        arr[idx] = isPlainRecord(prev) && isPlainRecord(step.value) ? { ...prev, ...step.match, ...step.value } : step.value;
      } else {
        arr.push(isPlainRecord(step.value) ? { ...step.match, ...step.value } : step.value);
      }
      continue;
    }
    if (step.op === "remove") {
      const parent = resolveParent(fields, segs, false);
      if (!parent || !(leaf in parent)) continue;
      if (isPlainRecord(step.match) && Object.keys(step.match).length > 0) {
        const arr = parent[leaf];
        if (!Array.isArray(arr)) throw new ArtifactError(`remove(${step.path}) 带 match 时目标必须是数组`);
        parent[leaf] = arr.filter((el) => !itemMatches(el, step.match!));
      } else {
        delete parent[leaf];
      }
      continue;
    }
    throw new ArtifactError(`不支持的 patch op：${String((step as { op?: unknown }).op)}`);
  }
}

export class ArtifactStore {
  /** 由 Run 注入：按"写入来源所在的池"校验 writes 声明 */
  guard?: WriteGuard;
  readonly dbPath: string;
  readonly attachmentRoot: string;
  private database: DatabaseSync;
  private closed = false;
  private txDepth = 0;
  private kinds = new Map<string, KindSpec>();
  private metricsProviders = new Map<string, ArtifactMetricsProvider>();
  private emit: (e: RunEvent) => void;
  private onWrite: () => void;

  constructor(dir: string, emit: (e: RunEvent) => void, onWrite: () => void, opts: ArtifactStoreOptions = {}) {
    this.emit = emit;
    this.onWrite = onWrite;
    this.dbPath = opts.dbPath ?? join(dir, "store.sqlite");
    this.attachmentRoot = opts.attachmentRoot ?? dir;
    ensureDir(dirname(this.dbPath));
    this.database = new DatabaseSync(this.dbPath);
    this.database.exec("PRAGMA journal_mode = WAL;");
    this.database.exec("PRAGMA busy_timeout = 5000;");
    this.database.exec("PRAGMA synchronous = NORMAL;");
    this.database.exec("PRAGMA foreign_keys = ON;");
    this.database.exec(CORE_SCHEMA_SQL);
    this.database.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)").run("schema_version", SCHEMA_VERSION);

    const legacyDir = opts.legacyJsonDir ?? dir;
    this.importLegacyJsonIfEmpty(legacyDir);
  }

  /** 暴露底层数据库连接，供引擎在同一 WAL 事务与单文件库内扩展自定义表（如 coverage_*） */
  db(): DatabaseSync {
    return this.database;
  }

  /** 在同一 store.sqlite 中注册引擎扩展表结构 */
  execExtensionSchema(sql: string): void {
    this.database.exec(sql);
  }

  /** 注册引擎级统计指标（通过 artifact(op="stats") 一并返回） */
  registerMetrics(name: string, provider: ArtifactMetricsProvider): void {
    this.metricsProviders.set(name, provider);
  }

  defineKind(kind: string, spec: KindSpec): void {
    this.kinds.set(kind, spec);
  }

  kindSpec(kind: string): KindSpec | undefined {
    return this.kinds.get(kind);
  }

  get(id: string): Artifact | undefined {
    const row = this.database.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as ArtifactRow | undefined;
    if (!row) return undefined;
    return this.hydrate(row, true);
  }

  getMany(ids: readonly string[]): { items: Artifact[]; missingIds: string[] } {
    const unique = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
    const items: Artifact[] = [];
    const missingIds: string[] = [];
    for (const id of unique) {
      const a = this.get(id);
      if (a) items.push(a);
      else missingIds.push(id);
    }
    return { items, missingIds };
  }

  /** 兼容读取接口：按类型 + 状态（+ 附加谓词）过滤，按创建时间与插入顺序 */
  query(sel: ArtifactSelector): Artifact[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (sel.kind !== "*") {
      where.push("kind = ?");
      params.push(sel.kind);
    }
    const states = sel.state === undefined ? undefined : [sel.state].flat();
    if (states && states.length > 0) {
      where.push(`state IN (${states.map(() => "?").join(", ")})`);
      params.push(...states);
    } else if (states && states.length === 0) {
      return [];
    }
    const sql = `SELECT * FROM artifacts${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, rowid ASC`;
    const rows = this.database.prepare(sql).all(...params) as unknown as ArtifactRow[];
    const out: Artifact[] = [];
    for (const row of rows) {
      const a = this.hydrate(row, false);
      if (sel.where && !sel.where(a)) continue;
      out.push(a);
    }
    return out;
  }

  /** 增量拉取：供 WorkflowGraph 按 updatedAt 游标增量读取 */
  listSince(sinceUpdatedAt: number, limit = 500): Artifact[] {
    const rows = this.database
      .prepare("SELECT * FROM artifacts WHERE updated_at >= ? ORDER BY updated_at ASC, rowid ASC LIMIT ?")
      .all(sinceUpdatedAt, Math.max(1, limit)) as unknown as ArtifactRow[];
    return rows.map((row) => this.hydrate(row, false));
  }

  /** Web-API 风格分页检索（返回精简摘要投影，不膨胀上下文） */
  list(opts: ArtifactListOptions): ArtifactListResult {
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(opts.pageSize ?? 20)));
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.kind !== "*") {
      where.push("kind = ?");
      params.push(opts.kind);
    }
    const states = opts.state === undefined ? undefined : [opts.state].flat();
    if (states && states.length > 0) {
      where.push(`state IN (${states.map(() => "?").join(", ")})`);
      params.push(...states);
    } else if (states && states.length === 0) {
      return { total: 0, page, pageSize, hasMore: false, items: [] };
    }
    const q = opts.q?.trim().toLowerCase();
    if (q) {
      where.push("search_text LIKE ?");
      params.push(`%${q}%`);
    }
    const orderBy =
      opts.sort === "created_asc"
        ? "created_at ASC, rowid ASC"
        : opts.sort === "created_desc"
          ? "created_at DESC, rowid DESC"
          : "updated_at DESC, rowid DESC";

    const sql = `SELECT * FROM artifacts${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${orderBy}`;
    const rows = this.database.prepare(sql).all(...params) as unknown as ArtifactRow[];
    const filtered = opts.where && Object.keys(opts.where).length > 0 ? rows.filter((r) => matchesWhere(safeJsonParse(r.fields_json, {}), opts.where!)) : rows;
    const total = filtered.length;
    const start = (page - 1) * pageSize;
    const slice = filtered.slice(start, start + pageSize);
    const attCounts = this.attachmentCountsFor(slice.map((r) => r.id));
    const items = slice.map((row) => this.toSummary(row, attCounts.get(row.id) ?? 0));
    return { total, page, pageSize, hasMore: start + slice.length < total, items };
  }

  /** Web-API 风格聚合统计（含状态分布、字段分组与引擎指标） */
  stats(opts: ArtifactStatsOptions = {}): ArtifactStatsResult {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.kind && opts.kind !== "*") {
      where.push("kind = ?");
      params.push(opts.kind);
    }
    if (opts.allowedKinds) {
      const allowed = [...opts.allowedKinds];
      if (allowed.length === 0) return { counts: {} };
      where.push(`kind IN (${allowed.map(() => "?").join(", ")})`);
      params.push(...allowed);
    } else {
      where.push("kind NOT LIKE 'sdk:%'");
    }
    const sql = `SELECT kind, state, fields_json FROM artifacts${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
    const rows = this.database.prepare(sql).all(...params) as unknown as Array<{ kind: string; state: string; fields_json: string }>;
    const counts: Record<string, ArtifactKindStats> = {};
    for (const row of rows) {
      const entry = (counts[row.kind] ??= { total: 0, byState: {}, ...(opts.groupBy ? { byGroup: {} } : {}) });
      entry.total++;
      entry.byState[row.state] = (entry.byState[row.state] ?? 0) + 1;
      if (opts.groupBy && entry.byGroup) {
        const fields = safeJsonParse<Record<string, unknown>>(row.fields_json, {});
        const raw = fields[opts.groupBy];
        const key = raw === undefined || raw === null || raw === "" ? "(unset)" : String(raw);
        entry.byGroup[key] = (entry.byGroup[key] ?? 0) + 1;
      }
    }
    let metrics: Record<string, unknown> | undefined;
    if (opts.includeMetrics !== false && this.metricsProviders.size > 0) {
      metrics = {};
      for (const [name, fn] of this.metricsProviders) {
        try {
          const val = fn({ kind: opts.kind });
          if (val !== undefined) metrics[name] = val;
        } catch {
          /* 指标采集异常不影响主统计 */
        }
      }
      if (Object.keys(metrics).length === 0) metrics = undefined;
    }
    return metrics ? { counts, metrics } : { counts };
  }

  /** 观测用：类型 → 状态 → 数量 */
  counts(): Record<string, Record<string, number>> {
    const rows = this.database.prepare("SELECT kind, state, COUNT(*) AS cnt FROM artifacts GROUP BY kind, state").all() as unknown as Array<{
      kind: string;
      state: string;
      cnt: number;
    }>;
    const out: Record<string, Record<string, number>> = {};
    for (const row of rows) {
      const k = (out[row.kind] ??= {});
      k[row.state] = Number(row.cnt);
    }
    return out;
  }

  create(kind: string, input: CreateInput, source: ArtifactSource): Artifact {
    if (!kind || typeof kind !== "string") throw new ArtifactError("产物类型 kind 不能为空");
    const spec = this.kinds.get(kind);
    const state = input.state ?? spec?.initial ?? "new";
    this.checkState(kind, spec, state);
    const id = input.id ?? newId(slug(kind));
    let fields: Record<string, unknown> = { ...(input.fields ?? {}) };
    if (spec?.beforeWrite) {
      const normalized = spec.beforeWrite({ op: "create", id, kind, state, fields: structuredClone(fields), source });
      if (normalized) fields = normalized;
    }
    this.checkRequired(kind, spec, fields);
    const uniqueKey = normalizeUniqueKey(input.uniqueKey ?? spec?.uniqueKey?.(fields));
    const onDuplicate: DuplicatePolicy = input.onDuplicate ?? "reject";

    // 检查 id 或 uniqueKey 冲突
    const existingById = this.database.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as ArtifactRow | undefined;
    if (existingById) {
      throw new ArtifactConflictError(`产物编号 ${id} 已存在；要修改请用 patch/update`, {
        existingId: existingById.id,
        existingState: existingById.state,
        uniqueKey: existingById.unique_key ?? undefined,
      });
    }
    if (uniqueKey) {
      const dup = this.database.prepare("SELECT * FROM artifacts WHERE kind = ? AND unique_key = ?").get(kind, uniqueKey) as ArtifactRow | undefined;
      if (dup) {
        if (onDuplicate === "return_existing") return this.hydrate(dup, true);
        if (onDuplicate === "upsert") return this.update(dup.id, { state: input.state, fields, file: input.file }, source);
        throw new ArtifactConflictError(`类型 ${kind} 已存在相同唯一键（${uniqueKey}），已有编号 ${dup.id}（状态 ${dup.state}）；请改用 patch/update`, {
          existingId: dup.id,
          existingState: dup.state,
          uniqueKey,
        });
      }
    }

    this.checkGuard({ kind, state, stateChanged: true, created: true, source });
    const now = Date.now();
    const { title, summary, searchText } = extractIndexText(id, kind, state, uniqueKey, fields, spec);
    const history = [{ at: now, state, source }];

    this.inTx(() => {
      try {
        this.database
          .prepare(
            `INSERT INTO artifacts
              (id, kind, state, unique_key, title, summary, search_text, fields_json, file_json, source_json, history_json, version, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          )
          .run(
            id,
            kind,
            state,
            uniqueKey ?? null,
            title,
            summary,
            searchText,
            JSON.stringify(fields),
            input.file ? JSON.stringify(input.file) : null,
            JSON.stringify(source),
            JSON.stringify(history),
            now,
            now,
          );
      } catch (err) {
        if (uniqueKey && isUniqueConstraintError(err)) {
          const dup = this.database.prepare("SELECT id, state, unique_key FROM artifacts WHERE kind = ? AND unique_key = ?").get(kind, uniqueKey) as
            | { id: string; state: string; unique_key: string | null }
            | undefined;
          if (dup) {
            throw new ArtifactConflictError(`类型 ${kind} 已存在相同唯一键（${uniqueKey}），已有编号 ${dup.id}（状态 ${dup.state}）`, {
              existingId: dup.id,
              existingState: dup.state,
              uniqueKey: dup.unique_key ?? undefined,
            });
          }
        }
        throw err;
      }
      this.recordEvent(id, kind, "create", null, state, source, now);
    });

    this.emit({ type: "artifact:write", id, kind, state, by: source.by, pool: source.pool, version: 1 });
    this.onWrite();
    return this.get(id)!;
  }

  /**
   * 改状态 / 合并字段。expectState / expectedVersion 用于并发比较并交换。
   */
  update(
    id: string,
    input: UpdateInput,
    source: ArtifactSource,
    opts: { expectState?: string | string[]; expectedVersion?: number } = {},
  ): Artifact {
    const row = this.database.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as ArtifactRow | undefined;
    if (!row) throw new ArtifactError(`找不到产物 ${id}；可先用 list/query 查编号`);
    const cur = this.hydrate(row, false);
    if (opts.expectState !== undefined) {
      const ok = new Set([opts.expectState].flat());
      if (!ok.has(cur.state)) throw new ArtifactError(`产物 ${id} 当前状态是 ${cur.state}，不是期望的 ${[...ok].join("/")}`);
    }
    if (opts.expectedVersion !== undefined && cur.version !== opts.expectedVersion) {
      throw new ArtifactConflictError(`产物 ${id} 版本冲突：当前版本 ${cur.version}，期望 ${opts.expectedVersion}`, {
        existingId: cur.id,
        existingState: cur.state,
        uniqueKey: cur.uniqueKey,
      });
    }
    const spec = this.kinds.get(cur.kind);
    const prev = cur.state;
    const nextState = input.state ?? cur.state;
    this.checkGuard({ kind: cur.kind, state: nextState, stateChanged: nextState !== cur.state, created: false, source });
    if (input.state !== undefined && input.state !== cur.state) {
      this.checkState(cur.kind, spec, input.state);
      const allowed = spec?.transitions?.[cur.state];
      if (spec?.transitions && !(allowed ?? []).includes(input.state)) {
        throw new ArtifactError(
          `产物 ${id}（${cur.kind}）不能从 ${cur.state} 改到 ${input.state}；允许：${(allowed ?? []).join(", ") || "（无，终态）"}`,
        );
      }
    }

    const prevFields = structuredClone(cur.fields);
    let nextFields: Record<string, unknown> = structuredClone(cur.fields);
    if (input.fields) {
      for (const [k, v] of Object.entries(input.fields)) {
        if (v === null) delete nextFields[k];
        else nextFields[k] = v;
      }
    }
    if (input.ops && input.ops.length > 0) {
      applyFieldOps(nextFields, input.ops);
    }
    if (spec?.beforeWrite) {
      const normalized = spec.beforeWrite({
        op: "patch",
        id,
        kind: cur.kind,
        state: nextState,
        prevState: prev,
        fields: structuredClone(nextFields),
        prevFields,
        source,
      });
      if (normalized) nextFields = normalized;
    }
    if (input.fields || (input.ops && input.ops.length > 0) || spec?.beforeWrite) {
      this.checkRequired(cur.kind, spec, nextFields);
    }

    const nextUniqueKey = normalizeUniqueKey(spec?.uniqueKey ? spec.uniqueKey(nextFields) : cur.uniqueKey);
    const nextFile = input.file ?? cur.file;
    const now = Date.now();
    const nextVersion = cur.version + 1;
    const nextHistory = [...cur.history, { at: now, state: nextState, source }];
    if (nextHistory.length > HISTORY_CAP) nextHistory.splice(0, nextHistory.length - HISTORY_CAP);
    const { title, summary, searchText } = extractIndexText(id, cur.kind, nextState, nextUniqueKey, nextFields, spec);

    this.inTx(() => {
      try {
        this.database
          .prepare(
            `UPDATE artifacts
             SET state = ?, unique_key = ?, title = ?, summary = ?, search_text = ?,
                 fields_json = ?, file_json = ?, history_json = ?, version = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            nextState,
            nextUniqueKey ?? null,
            title,
            summary,
            searchText,
            JSON.stringify(nextFields),
            nextFile ? JSON.stringify(nextFile) : null,
            JSON.stringify(nextHistory),
            nextVersion,
            now,
            id,
          );
      } catch (err) {
        if (nextUniqueKey && isUniqueConstraintError(err)) {
          const dup = this.database.prepare("SELECT id, state, unique_key FROM artifacts WHERE kind = ? AND unique_key = ?").get(cur.kind, nextUniqueKey) as
            | { id: string; state: string; unique_key: string | null }
            | undefined;
          if (dup) {
            throw new ArtifactConflictError(`更新后与已有产物 ${dup.id} 唯一键冲突（${nextUniqueKey}）`, {
              existingId: dup.id,
              existingState: dup.state,
              uniqueKey: dup.unique_key ?? undefined,
            });
          }
        }
        throw err;
      }
      this.recordEvent(id, cur.kind, "patch", prev, nextState, source, now);
    });

    const changedFields = [...new Set([...Object.keys(prevFields), ...Object.keys(nextFields)])]
      .filter((key) => JSON.stringify(prevFields[key]) !== JSON.stringify(nextFields[key]));
    this.emit({
      type: "artifact:write",
      id,
      kind: cur.kind,
      state: nextState,
      prev,
      by: source.by,
      pool: source.pool,
      version: nextVersion,
      ...(changedFields.length > 0 ? { changedFields } : {}),
    });
    this.onWrite();
    return this.get(id)!;
  }

  /** 将非结构化文件（PoC 脚本 / 二进制 / 截图等）归档并绑定到指定产物 */
  attach(artifactId: string, input: AttachInput, source: ArtifactSource, baseDir = process.cwd()): ArtifactAttachment {
    const row = this.database.prepare("SELECT id, kind, state FROM artifacts WHERE id = ?").get(artifactId) as
      | { id: string; kind: string; state: string }
      | undefined;
    if (!row) throw new ArtifactError(`找不到产物 ${artifactId}，无法绑定附件`);
    this.checkGuard({ kind: row.kind, state: row.state, stateChanged: false, created: false, source });

    const rawPath = input.filePath?.trim();
    if (!rawPath) throw new ArtifactError("attach 需要提供 filePath");
    let buf: Buffer;
    if (input.content !== undefined) {
      buf = Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content);
      if (buf.length > MAX_ATTACHMENT_BYTES) {
        throw new ArtifactError(`附件超过体积上限（${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MiB）：${rawPath}`);
      }
    } else {
      const absSrc = isAbsolute(rawPath) ? rawPath : resolve(baseDir, rawPath);
      if (!existsSync(absSrc)) throw new ArtifactError(`附件源文件不存在：${rawPath}`);
      const st = statSync(absSrc);
      if (!st.isFile()) throw new ArtifactError(`附件路径不是普通文件：${rawPath}`);
      if (st.size > MAX_ATTACHMENT_BYTES) {
        throw new ArtifactError(`附件超过体积上限（${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MiB）：${rawPath}`);
      }
      buf = readFileSync(absSrc);
    }

    const digest = sha256(buf);
    const displayName = sanitizeFileName(input.name?.trim() || basename(rawPath));
    const safeDir = fileSafe(artifactId);
    const destDir = join(this.attachmentRoot, "attachments", safeDir);
    ensureDir(destDir);

    let finalName = displayName;
    let absDest = join(destDir, finalName);
    if (existsSync(absDest)) {
      const existingDigest = sha256(readFileSync(absDest));
      if (existingDigest !== digest) {
        const ext = extname(displayName);
        const stem = ext ? displayName.slice(0, -ext.length) : displayName;
        finalName = `${stem}-${digest.slice(0, 8)}${ext}`;
        absDest = join(destDir, finalName);
      }
    }
    if (!existsSync(absDest)) writeFileSync(absDest, buf);

    const relPath = join("attachments", safeDir, finalName).replaceAll("\\", "/");
    const mimeType = MIME_BY_EXT[extname(finalName).toLowerCase()] ?? "application/octet-stream";
    const attKind: AttachmentKind = input.kind ?? "evidence";
    const description = (input.description ?? "").trim();
    const id = newId("att");
    const now = Date.now();

    this.inTx(() => {
      this.database
        .prepare(
          `INSERT INTO artifact_attachments (id, artifact_id, name, rel_path, mime_type, size_bytes, sha256, kind, description, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, artifactId, displayName, relPath, mimeType, buf.length, digest, attKind, description, now);
      this.database.prepare("UPDATE artifacts SET updated_at = ? WHERE id = ?").run(now, artifactId);
      this.recordEvent(artifactId, row.kind, "attach", row.state, row.state, source, now);
    });

    this.emit({
      type: "artifact:attach",
      id: artifactId,
      attachmentId: id,
      name: displayName,
      relPath,
      kind: attKind,
      sizeBytes: buf.length,
      by: source.by,
      pool: source.pool,
    });
    this.onWrite();
    return { id, artifactId, name: displayName, relPath, mimeType, sizeBytes: buf.length, sha256: digest, kind: attKind, description, createdAt: now };
  }

  listAttachments(artifactId: string): ArtifactAttachment[] {
    const rows = this.database
      .prepare("SELECT * FROM artifact_attachments WHERE artifact_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(artifactId) as unknown as AttachmentRow[];
    return rows.map(toAttachment);
  }

  /** 工具钩子用：同一路径只对应一条产物，重写就更新哈希与来源 */
  upsertFile(kind: string, file: FileRef, source: ArtifactSource, state?: string): Artifact {
    const id = `file:${file.path}`;
    const existing = this.get(id);
    if (!existing) return this.create(kind, { id, file, state, fields: {} }, source);
    if (existing.file?.sha256 === file.sha256) return existing;
    return this.update(id, { file, state }, source);
  }

  /** 安全收尾：将 WAL 刷回单文件并关闭连接 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.database.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      /* 忽略只读或忙时 checkpoint 异常 */
    }
    try {
      this.database.close();
    } catch {
      /* ignore */
    }
  }

  private inTx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.txDepth++;
    this.database.exec("BEGIN IMMEDIATE;");
    try {
      const out = fn();
      this.database.exec("COMMIT;");
      return out;
    } catch (err) {
      try {
        this.database.exec("ROLLBACK;");
      } catch {
        /* ignore */
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  private recordEvent(
    artifactId: string,
    kind: string,
    op: string,
    fromState: string | null,
    toState: string,
    source: ArtifactSource,
    createdAt: number,
  ): void {
    this.database
      .prepare(
        `INSERT INTO artifact_events (artifact_id, kind, op, from_state, to_state, actor_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(artifactId, kind, op, fromState, toState, JSON.stringify(source), createdAt);
  }

  private hydrate(row: ArtifactRow, includeAttachments: boolean): Artifact {
    const a: Artifact = {
      id: row.id,
      kind: row.kind,
      state: row.state,
      ...(row.unique_key ? { uniqueKey: row.unique_key } : {}),
      ...(row.title ? { title: row.title } : {}),
      ...(row.summary ? { summary: row.summary } : {}),
      fields: safeJsonParse<Record<string, unknown>>(row.fields_json, {}),
      ...(row.file_json ? { file: safeJsonParse<FileRef | undefined>(row.file_json, undefined) } : {}),
      source: safeJsonParse<ArtifactSource>(row.source_json, { runId: "legacy", by: "code" }),
      history: safeJsonParse<Artifact["history"]>(row.history_json, []),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      version: Number(row.version),
    };
    if (includeAttachments) {
      const atts = this.listAttachments(row.id);
      if (atts.length > 0) a.attachments = atts;
    }
    return a;
  }

  private toSummary(row: ArtifactRow, attachmentCount: number): ArtifactSummary {
    const spec = this.kinds.get(row.kind);
    const fields = safeJsonParse<Record<string, unknown>>(row.fields_json, {});
    let projected: Record<string, unknown> | undefined;
    if (spec?.listFields && spec.listFields.length > 0) {
      projected = {};
      for (const k of spec.listFields) {
        if (fields[k] !== undefined) projected[k] = fields[k];
      }
      if (Object.keys(projected).length === 0) projected = undefined;
    }
    return {
      id: row.id,
      kind: row.kind,
      state: row.state,
      ...(row.unique_key ? { uniqueKey: row.unique_key } : {}),
      title: row.title,
      summary: row.summary,
      version: Number(row.version),
      attachmentCount,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      ...(projected ? { fields: projected } : {}),
    };
  }

  private attachmentCountsFor(ids: readonly string[]): Map<string, number> {
    const map = new Map<string, number>();
    if (ids.length === 0) return map;
    const rows = this.database
      .prepare(`SELECT artifact_id, COUNT(*) AS cnt FROM artifact_attachments WHERE artifact_id IN (${ids.map(() => "?").join(", ")}) GROUP BY artifact_id`)
      .all(...ids) as unknown as Array<{ artifact_id: string; cnt: number }>;
    for (const r of rows) map.set(r.artifact_id, Number(r.cnt));
    return map;
  }

  private importLegacyJsonIfEmpty(legacyDir: string): void {
    const countRow = this.database.prepare("SELECT COUNT(*) AS cnt FROM artifacts").get() as { cnt: number } | undefined;
    if ((countRow?.cnt ?? 0) > 0 || !existsSync(legacyDir)) return;
    let files: string[];
    try {
      files = readdirSync(legacyDir).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }
    if (files.length === 0) return;

    const legacy: Artifact[] = [];
    for (const f of files) {
      const a = readJSON<Artifact>(join(legacyDir, f));
      if (a?.id && a.kind && a.state) legacy.push(a);
    }
    if (legacy.length === 0) return;
    legacy.sort((x, y) => (x.createdAt ?? 0) - (y.createdAt ?? 0));

    this.inTx(() => {
      const insert = this.database.prepare(
        `INSERT OR IGNORE INTO artifacts
          (id, kind, state, unique_key, title, summary, search_text, fields_json, file_json, source_json, history_json, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const a of legacy) {
        const fields = a.fields ?? {};
        const { title, summary, searchText } = extractIndexText(a.id, a.kind, a.state, a.uniqueKey, fields, undefined);
        insert.run(
          a.id,
          a.kind,
          a.state,
          a.uniqueKey ?? null,
          title,
          summary,
          searchText,
          JSON.stringify(fields),
          a.file ? JSON.stringify(a.file) : null,
          JSON.stringify(a.source ?? { runId: "legacy", by: "code" }),
          JSON.stringify(Array.isArray(a.history) ? a.history : []),
          Number(a.version ?? 1),
          Number(a.createdAt ?? Date.now()),
          Number(a.updatedAt ?? a.createdAt ?? Date.now()),
        );
      }
    });
  }

  private checkGuard(w: Parameters<WriteGuard>[0]): void {
    const why = this.guard?.(w);
    if (why) throw new ArtifactError(why);
  }

  private checkState(kind: string, spec: KindSpec | undefined, state: string): void {
    if (!state || typeof state !== "string") throw new ArtifactError("状态 state 必须是非空字符串");
    if (spec?.states && !spec.states.includes(state)) {
      throw new ArtifactError(`类型 ${kind} 不允许状态 ${state}；允许：${spec.states.join(", ")}`);
    }
  }

  private checkRequired(kind: string, spec: KindSpec | undefined, fields: Record<string, unknown>): void {
    const missing = (spec?.required ?? []).filter((k) => fields[k] === undefined || fields[k] === null || fields[k] === "");
    if (missing.length) throw new ArtifactError(`类型 ${kind} 缺少必填字段：${missing.join(", ")}`);
  }
}

function toAttachment(r: AttachmentRow): ArtifactAttachment {
  return {
    id: r.id,
    artifactId: r.artifact_id,
    name: r.name,
    relPath: r.rel_path,
    mimeType: r.mime_type,
    sizeBytes: Number(r.size_bytes),
    sha256: r.sha256,
    kind: (r.kind as AttachmentKind) || "evidence",
    description: r.description,
    createdAt: Number(r.created_at),
  };
}

function extractIndexText(
  id: string,
  kind: string,
  state: string,
  uniqueKey: string | undefined,
  fields: Record<string, unknown>,
  spec: KindSpec | undefined,
): { title: string; summary: string; searchText: string } {
  const custom = spec?.summarize?.(fields);
  const title = clipText(custom?.title ?? firstString(fields, ["title", "name", "value", "url", "endpoint", "target", "label"]) ?? "", 160);
  const summary = clipText(custom?.summary ?? firstString(fields, ["summary", "claim", "body", "description", "note", "reason"]) ?? "", 300);
  const parts = [id, kind, state, uniqueKey ?? "", title, summary, custom?.searchText ?? ""];
  for (const v of Object.values(fields)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") parts.push(String(v));
    else if (Array.isArray(v)) {
      for (const item of v.slice(0, 12)) {
        if (typeof item === "string" || typeof item === "number") parts.push(String(item));
      }
    }
  }
  const searchText = clipText(parts.filter(Boolean).join(" ").toLowerCase(), 4000);
  return { title, summary, searchText };
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim().replace(/\s+/g, " ");
  }
  return undefined;
}

function clipText(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function normalizeUniqueKey(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function matchesWhere(fields: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [k, expected] of Object.entries(where)) {
    if (expected === undefined) continue;
    const actual = fields[k];
    if (Array.isArray(expected)) {
      if (Array.isArray(actual)) {
        if (!expected.some((e) => actual.includes(e))) return false;
      } else if (!expected.includes(actual)) {
        return false;
      }
    } else if (Array.isArray(actual)) {
      if (!actual.includes(expected)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("UNIQUE constraint failed");
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function slug(kind: string): string {
  return kind.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "a";
}

function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  return cleaned.slice(0, 120) || "attachment.bin";
}

function fileSafe(id: string): string {
  if (/^[a-zA-Z0-9._-]+$/.test(id)) return id;
  return `${id.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80)}-${sha256(id).slice(0, 10)}`;
}
