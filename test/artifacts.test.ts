import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ArtifactStore } from "../src/artifacts.ts";
import { ArtifactConflictError, type ArtifactSource } from "../src/types.ts";
import { suiteRoot, tmpDir } from "./helpers.ts";

after(() => rmSync(suiteRoot(), { recursive: true, force: true }));

const src: ArtifactSource = { runId: "r1", by: "code" };
const mk = (dir: string, onWrite = () => {}) => new ArtifactStore(dir, () => {}, onWrite);

test("产物：外壳字段齐全，来源与历史自动记录", () => {
  const s = mk(tmpDir("art"));
  const a = s.create("item", { fields: { title: "x" } }, { ...src, taskId: "t1" });
  assert.equal(a.kind, "item");
  assert.equal(a.state, "new");
  assert.equal(a.source.taskId, "t1");
  assert.equal(a.version, 1);
  const b = s.update(a.id, { state: "checked", fields: { note: "ok" } }, { ...src, by: "tool", taskId: "t2" });
  assert.equal(b.state, "checked");
  assert.deepEqual(b.fields, { title: "x", note: "ok" });
  assert.equal(b.history.length, 2);
  assert.equal(b.history[1]!.source.taskId, "t2");
  assert.equal(b.version, 2);
  s.close();
});

test("产物：查询接口按类型 + 状态过滤，按创建先后", () => {
  const s = mk(tmpDir("art"));
  const x = s.create("item", {}, src);
  s.create("other", {}, src);
  const y = s.create("item", { state: "done" }, src);
  const z = s.create("item", {}, src);
  assert.deepEqual(s.query({ kind: "item", state: "new" }).map((a) => a.id), [x.id, z.id]);
  assert.deepEqual(new Set(s.query({ kind: "item", state: ["new", "done"] }).map((a) => a.id)), new Set([x.id, y.id, z.id]));
  assert.deepEqual(s.counts(), { item: { new: 2, done: 1 }, other: { new: 1 } });
  s.close();
});

test("产物：类型约束（状态 / 迁移 / 必填）报错可读", () => {
  const s = mk(tmpDir("art"));
  s.defineKind("ticket", { states: ["open", "fixed", "closed"], initial: "open", transitions: { open: ["fixed"], fixed: ["closed"] }, required: ["title"] });
  assert.throws(() => s.create("ticket", {}, src), /缺少必填字段：title/);
  const t = s.create("ticket", { fields: { title: "a" } }, src);
  assert.equal(t.state, "open");
  assert.throws(() => s.update(t.id, { state: "closed" }, src), /不能从 open 改到 closed；允许：fixed/);
  assert.throws(() => s.update(t.id, { state: "weird" }, src), /不允许状态 weird/);
  s.update(t.id, { state: "fixed" }, src);
  s.close();
});

test("产物：expectState 与 expectedVersion 比较并交换", () => {
  const s = mk(tmpDir("art"));
  const a = s.create("item", {}, src);
  const b = s.update(a.id, { state: "taken" }, src, { expectState: "new", expectedVersion: 1 });
  assert.equal(b.version, 2);
  assert.throws(() => s.update(a.id, { state: "taken" }, src, { expectState: "new" }), /不是期望的 new/);
  assert.throws(() => s.update(a.id, { fields: { x: 1 } }, src, { expectedVersion: 1 }), ArtifactConflictError);
  s.close();
});

test("产物：SQLite 落盘后重启全部载回；编号含特殊字符正常工作", () => {
  const dir = tmpDir("art");
  const s = mk(dir);
  s.create("f", { id: "file:a/b" }, src);
  s.create("f", { id: "file:a_b" }, src);
  s.create("item", { fields: { n: 1 } }, src);
  s.close();
  assert.equal(existsSync(join(dir, "store.sqlite")), true);
  const s2 = mk(dir);
  assert.equal(s2.query({ kind: "*" }).length, 3);
  assert.ok(s2.get("file:a/b"));
  assert.ok(s2.get("file:a_b"));
  s2.close();
});

test("产物：文件登记按路径去重，内容不变不产生新版本", () => {
  let writes = 0;
  const s2 = new ArtifactStore(join(tmpDir("art2")), () => {}, () => { writes++; });
  const a = s2.upsertFile("patch", { path: "out/x.diff", sha256: "h1", bytes: 3 }, src);
  const b = s2.upsertFile("patch", { path: "out/x.diff", sha256: "h1", bytes: 3 }, src);
  assert.equal(a.id, b.id);
  assert.equal(b.version, 1);
  const c = s2.upsertFile("patch", { path: "out/x.diff", sha256: "h2", bytes: 4 }, src);
  assert.equal(c.version, 2);
  assert.equal(writes, 2);
  s2.close();
});

test("产物：uniqueKey 原子去重、beforeWrite 规范化、list 分页检索与 stats 聚合", () => {
  const s = mk(tmpDir("rest"));
  s.defineKind("asset", {
    states: ["seed", "discovered"],
    initial: "discovered",
    uniqueKey: (f) => (typeof f.url === "string" ? `url:${f.url.toLowerCase()}` : null),
    beforeWrite: ({ fields }) => ({ ...fields, normalized: true }),
    listFields: ["url", "type"],
  });
  s.registerMetrics("custom", () => ({ ready: true }));

  const a1 = s.create("asset", { fields: { url: "https://Example.com/login", type: "endpoint", title: "Login Page" } }, src);
  assert.equal(a1.fields.normalized, true);
  assert.throws(
    () => s.create("asset", { fields: { url: "https://example.com/login", type: "endpoint" } }, src),
    (err) => err instanceof ArtifactConflictError && err.existingId === a1.id,
  );
  const same = s.create("asset", { fields: { url: "https://example.com/login", type: "endpoint" }, onDuplicate: "return_existing" }, src);
  assert.equal(same.id, a1.id);
  const upserted = s.create("asset", { fields: { url: "https://example.com/login", type: "api", title: "Login API" }, onDuplicate: "upsert" }, src);
  assert.equal(upserted.id, a1.id);
  assert.equal(upserted.version, 2);
  assert.equal(upserted.fields.type, "api");

  s.create("asset", { fields: { url: "https://example.com/admin", type: "endpoint", title: "Admin Panel" } }, src);

  const page1 = s.list({ kind: "asset", q: "admin", page: 1, pageSize: 10 });
  assert.equal(page1.total, 1);
  assert.equal(page1.items[0]!.fields?.type, "endpoint");

  const filtered = s.list({ kind: "asset", where: { type: "api" } });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0]!.id, a1.id);

  const st = s.stats({ kind: "asset", groupBy: "type" });
  assert.equal(st.counts.asset?.total, 2);
  assert.deepEqual(st.counts.asset?.byGroup, { api: 1, endpoint: 1 });
  assert.deepEqual(st.metrics, { custom: { ready: true } });
  s.close();
});

test("产物：attach 归档绑定附件与旧 artifacts/*.json 一次性自动导入", () => {
  const root = tmpDir("att-legacy");
  const legacyDir = join(root, "legacy");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(
    join(legacyDir, "finding-1.json"),
    JSON.stringify({
      id: "finding-1",
      kind: "finding",
      state: "assessed",
      fields: { title: "SQLi", severity: "high" },
      source: src,
      history: [{ at: 1000, state: "assessed", source: src }],
      createdAt: 1000,
      updatedAt: 1000,
      version: 1,
    }),
  );

  const workCwd = join(root, "work");
  const attOut = join(root, "output");
  mkdirSync(workCwd, { recursive: true });
  writeFileSync(join(workCwd, "poc.py"), "print('poc')\n");

  const s = new ArtifactStore(root, () => {}, () => {}, {
    dbPath: join(root, "store.sqlite"),
    legacyJsonDir: legacyDir,
    attachmentRoot: attOut,
  });

  const imported = s.get("finding-1");
  assert.ok(imported);
  assert.equal(imported.fields.title, "SQLi");

  const att = s.attach("finding-1", { filePath: "poc.py", kind: "poc", description: "复现脚本" }, src, workCwd);
  assert.equal(att.artifactId, "finding-1");
  assert.equal(att.relPath, "attachments/finding-1/poc.py");
  assert.equal(existsSync(join(attOut, att.relPath)), true);

  const reloaded = s.get("finding-1");
  assert.equal(reloaded?.attachments?.length, 1);
  assert.equal(reloaded?.attachments?.[0]!.sha256, att.sha256);

  const listRes = s.list({ kind: "finding" });
  assert.equal(listRes.items[0]!.attachmentCount, 1);
  s.close();
});
