import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { TaskFailed, type AgentRole, type TimedEvent } from "../src/index.ts";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "../src/testing.ts";
import { closeAll, mkRun, msgs, suiteRoot } from "./helpers.ts";

after(() => rmSync(suiteRoot(), { recursive: true, force: true }));

const A: AgentRole = { name: "a", system: "SYS-A", thinking: "high" };

test("L3 length 续推：保留原思考档位续推并恢复；耗尽后显式报 output_truncated 且不触发 Pool 外层重跑", async () => {
  const { run, faux } = await mkRun("length-recovery");
  const events: TimedEvent[] = [];
  run.on((e) => events.push(e));
  const p = run.pool("p", { needs: "m", concurrency: 1 });
  const s = await run.session("s", A);

  let continuationPrompt = "";
  faux.setResponses([
    fauxAssistantMessage([fauxThinking("long reasoning truncated")], { stopReason: "length" }),
    (ctx: any) => {
      continuationPrompt = msgs(ctx).at(-1)!;
      return fauxAssistantMessage("FINAL-ANSWER");
    },
  ]);

  const r = await p.run(s, "ANALYZE", { retry: { max: 3 } });
  assert.equal(r.output, "FINAL-ANSWER");
  assert.equal(r.attempts, 1, "length 续推发生在 L3 会话内，不应消耗 Pool 外层 attempt");
  assert.match(continuationPrompt, /输出截断续推/);
  assert.ok(events.some((e) => e.type === "session:recovery" && e.kind === "length" && e.attempt === 1));

  // 耗尽场景：连续 3 次 length（首次 + 2 次续推）后应直接抛出 TaskFailed(attempts=1)，Pool 不应再重跑
  const callsBefore = faux.state.callCount;
  const s2 = await run.session("s2", A);
  faux.setResponses([
    fauxAssistantMessage([fauxThinking("cut-1")], { stopReason: "length" }),
    fauxAssistantMessage([fauxThinking("cut-2")], { stopReason: "length" }),
    fauxAssistantMessage([fauxThinking("cut-3")], { stopReason: "length" }),
    fauxAssistantMessage("SHOULD-NOT-BE-CALLED"),
  ]);
  await assert.rejects(
    p.run(s2, "TRUNCATE-FOREVER", { retry: { max: 3 } }),
    (e: unknown) => e instanceof TaskFailed && e.attempts === 1 && /output_truncated/.test(e.message),
  );
  assert.equal(faux.state.callCount - callsBefore, 3, "只应发 1 次原始 + 2 次 L3 续推，Pool 不应再额外重跑");
  await closeAll(run);
});

test("L3 仅思考空转续推：正常 stop 但仅思考无正文无工具时注入提醒并恢复；无工具活动耗尽报 empty_turn", async () => {
  const { run, faux } = await mkRun("empty-turn");
  const events: TimedEvent[] = [];
  run.on((e) => events.push(e));
  const p = run.pool("p", { needs: "m", concurrency: 1 });
  const s = await run.session("s", A);

  let nudgePrompt = "";
  faux.setResponses([
    fauxAssistantMessage([fauxThinking("I know what to do but forgot to act")], { stopReason: "stop" }),
    (ctx: any) => {
      nudgePrompt = msgs(ctx).at(-1)!;
      return fauxAssistantMessage("ACTED-NOW");
    },
  ]);

  const r = await p.run(s, "DO-WORK");
  assert.equal(r.output, "ACTED-NOW");
  assert.equal(r.attempts, 1);
  assert.match(nudgePrompt, /空转提醒/);
  assert.ok(events.some((e) => e.type === "session:recovery" && e.kind === "empty_turn" && e.attempt === 1));

  // 耗尽且无任何工具产出 → 显式失败
  const s2 = await run.session("s2", A);
  faux.setResponses([
    fauxAssistantMessage([fauxThinking("t1")], { stopReason: "stop" }),
    fauxAssistantMessage([fauxThinking("t2")], { stopReason: "stop" }),
    fauxAssistantMessage([fauxThinking("t3")], { stopReason: "stop" }),
  ]);
  await assert.rejects(
    p.run(s2, "STUCK-THINKING", { retry: { max: 3 } }),
    (e: unknown) => e instanceof TaskFailed && e.attempts === 1 && /empty_turn/.test(e.message),
  );

  // 已调用过工具落盘，仅末尾缺少收尾正文 → 耗尽后放行，不丢弃已完成产物
  const s3 = await run.session("s3", A);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("artifact", { action: "create", kind: "note", fields: { text: "saved" } })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxThinking("done thinking 1")], { stopReason: "stop" }),
    fauxAssistantMessage([fauxThinking("done thinking 2")], { stopReason: "stop" }),
    fauxAssistantMessage([fauxThinking("done thinking 3")], { stopReason: "stop" }),
  ]);
  const r3 = await p.run(s3, "WORK-THEN-SILENT");
  assert.equal(r3.artifacts.length, 1);
  await closeAll(run);
});

test("L4 确定性错误快失败：401/402/余额耗尽 429/404 立刻终止不重跑；瞬时错误仍按上限重跑", async () => {
  const { run, faux } = await mkRun("deterministic-fast-fail");
  const p = run.pool("p", { needs: "m", concurrency: 1 });

  for (const errMsg of [
    "401 Unauthorized: invalid_api_key",
    "429 You exceeded your current quota, please check your plan and billing details",
    "402 insufficient balance 余额不足",
    "404 model_not_found: ghost-model",
  ]) {
    const s = await run.session(`s-${Math.random().toString(36).slice(2, 8)}`, A);
    const before = faux.state.callCount;
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: errMsg }),
      fauxAssistantMessage("SHOULD-NOT-RUN"),
    ]);
    await assert.rejects(
      p.run(s, "FAIL-FAST", { retry: { max: 3 } }),
      (e: unknown) => e instanceof TaskFailed && e.attempts === 1,
    );
    assert.equal(faux.state.callCount - before, 1, `确定性错误不应重试: ${errMsg}`);
  }

  // 瞬时错误（如中途断流 / 503）仍正常重跑
  const sOk = await run.session("s-transient", A);
  faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "stream ended without finish_reason" }),
    fauxAssistantMessage("RECOVERED-AFTER-DROP"),
  ]);
  const r = await p.run(sOk, "TRANSIENT", { retry: { max: 3 } });
  assert.equal(r.output, "RECOVERED-AFTER-DROP");
  assert.equal(r.attempts, 2);
  await closeAll(run);
});
