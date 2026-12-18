import test from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../src/store.js";
import { createService } from "../src/service.js";
import { createInjector } from "../src/inject.js";
import { createSettings } from "../src/settings.js";
import { testConfig } from "./helpers/test-config.js";

// 注入节奏（injectCadence*）回归。宿主契约：RuntimeContextProjection 只在
// sections 文本变化时追加一份 runtime-context。所以「节流」的可观测口径就是
// 同一帧文本是否与上一帧相同——本文件用「新写入的记忆是否出现在块里」当尺子：
// 出现在块里 = 重算过；没出现 = 走了缓存。
function setup(over = {}) {
  const store = createStore(":memory:");
  const service = createService({ store, mirror: null, config: testConfig({}) });
  const settings = createSettings(store.db);
  const contexts = [];
  const handlers = new Map();
  const ctx = {
    on(event, fn) { handlers.set(event, fn); return () => handlers.delete(event); },
    systemPrompt: { context(def) { contexts.push(def); return () => {}; } },
    logger: { warn() {} }
  };
  // hybridInject=false：规则排序下少量条目全量入选，让「新记忆是否进块」成为
  // 确定性的观测点（语义路在无关查询下可能不选它，测试就变成看运气）。
  const config = {
    maxInjectedItems: 5,
    importanceThreshold: 3,
    hybridInject: false,
    injectCadenceEnabled: true,
    ...over
  };
  const injector = createInjector(ctx, service, settings, config);
  return { store, service, contexts, injector, handlers };
}

const human = (text, seq) => ({ type: "user/message", seq, data: { source: { kind: "user" }, content: [{ type: "text", text }] } });
const assistant = (text, seq, usage) => ({ type: "assistant/message", seq, data: { message: { content: [{ type: "text", text }] }, usage } });
const requestContext = (contextWindow, seq) => ({ type: "request/context", seq, data: { contextWindow } });
const compaction = (seq) => ({ type: "compaction/summary", seq, data: {} });
const mkSession = (id, events, header = {}) => ({ id, header, events, snapshotEvents() { return events; } });
const remember = (service, title, content) => service.saveWithDedupe({ type: "preference", title, content, importance: 5 });

test("默认关：每帧重算，新写入的记忆当帧可见（既有行为不变）", () => {
  const { contexts, service } = setup({ injectCadenceEnabled: false });
  remember(service, "第一条", "甲");
  const events = [requestContext(1_000_000, 1), human("先问一句", 2)];
  const session = mkSession("s-off", events);
  assert.ok(contexts[0].text({ agent: { session } }).includes("甲"));
  remember(service, "第二条", "乙");
  assert.ok(contexts[0].text({ agent: { session } }).includes("乙"), "关着时逐帧重算");
});

test("开启后：未命中触发点返回上一帧，新记忆不进块", () => {
  const { contexts, service } = setup();
  remember(service, "第一条", "甲");
  const events = [requestContext(1_000_000, 1), human("先问一句", 2)];
  const session = mkSession("s-quiet", events);
  const first = contexts[0].text({ agent: { session } });
  assert.ok(first.includes("甲"));
  remember(service, "第二条", "乙");
  const second = contexts[0].text({ agent: { session } });
  assert.equal(second, first, "未命中触发点时逐字节相同（宿主不会追加）");
  assert.ok(!second.includes("乙"));
});

test("人类回合累计到 5 条触发重算", () => {
  const { contexts, service } = setup();
  remember(service, "第一条", "甲");
  // 首帧没有人类消息：humanAnchor = 0，于是第 5 条消息命中阈值（口径好读）。
  const events = [requestContext(1_000_000, 1)];
  const session = mkSession("s-turns", events);
  contexts[0].text({ agent: { session } });
  remember(service, "第二条", "乙");
  for (let i = 0; i < 4; i++) {
    events.push(human(`第 ${i + 1} 问`, 10 + i));
    const t = contexts[0].text({ agent: { session } });
    assert.ok(!t.includes("乙"), `第 ${i + 1} 条人类消息时不该重算`);
  }
  events.push(human("第五问", 20));
  const refreshed = contexts[0].text({ agent: { session } });
  assert.ok(refreshed.includes("乙"), "第 5 个人类回合触发重算");
});

test("上下文用量增长到窗口的 10% 触发重算（1M 窗口 = +100K）", () => {
  const { contexts, service } = setup({ injectGrowthWindowPercent: 10 });
  remember(service, "第一条", "甲");
  const events = [requestContext(1_000_000, 1), human("先问一句", 2)];
  const session = mkSession("s-growth", events);
  contexts[0].text({ agent: { session } }); // 首帧：tokenAnchor 留空
  // 下一帧采样基线 = 100K
  events.push(assistant("答", 3, { inputTokens: 100_000, cacheReadTokens: 0 }));
  contexts[0].text({ agent: { session } });
  remember(service, "第二条", "乙");
  // +50K：未达阈值
  events.push(assistant("答", 4, { inputTokens: 150_000, cacheReadTokens: 0 }));
  assert.ok(!contexts[0].text({ agent: { session } }).includes("乙"), "涨幅 5% 不触发");
  // +110K：达到阈值
  events.push(assistant("答", 5, { inputTokens: 210_000, cacheReadTokens: 0 }));
  assert.ok(contexts[0].text({ agent: { session } }).includes("乙"), "涨幅 ≥10% 触发");
});

test("基线采样取「非缓存输入 + 缓存命中」，不是只看 inputTokens", () => {
  const { contexts, service } = setup({ injectGrowthWindowPercent: 10 });
  remember(service, "第一条", "甲");
  const events = [requestContext(1_000_000, 1), human("先问一句", 2)];
  const session = mkSession("s-cache", events);
  contexts[0].text({ agent: { session } });
  // 100K 全靠缓存命中：inputTokens 只有 200，若只读它，下一帧的「增长」会
  // 变成 100K+，凭空触发一次。
  events.push(assistant("答", 3, { inputTokens: 200, cacheReadTokens: 100_000 }));
  contexts[0].text({ agent: { session } });
  remember(service, "第二条", "乙");
  events.push(assistant("答", 4, { inputTokens: 200, cacheReadTokens: 120_000 }));
  assert.ok(!contexts[0].text({ agent: { session } }).includes("乙"), "缓存命中要计入基线，避免假增长");
});

test("上下文压缩后触发重算", () => {
  const { contexts, service } = setup();
  remember(service, "第一条", "甲");
  const events = [requestContext(1_000_000, 1), human("先问一句", 2)];
  const session = mkSession("s-compact", events);
  contexts[0].text({ agent: { session } });
  remember(service, "第二条", "乙");
  assert.ok(!contexts[0].text({ agent: { session } }).includes("乙"));
  events.push(compaction(3));
  assert.ok(contexts[0].text({ agent: { session } }).includes("乙"), "压缩后必须刷新一次");
});

test("切换会话（含切回旧会话）各触发一次", () => {
  const { contexts, service } = setup();
  remember(service, "第一条", "甲");
  const eventsA = [requestContext(1_000_000, 1), human("A 的问题", 2)];
  const eventsB = [requestContext(1_000_000, 1), human("B 的问题", 2)];
  const a = mkSession("s-a", eventsA);
  const b = mkSession("s-b", eventsB);
  contexts[0].text({ agent: { session: a } });
  remember(service, "第二条", "乙");
  contexts[0].text({ agent: { session: b } });
  assert.ok(contexts[0].text({ agent: { session: a } }).includes("乙"), "切回旧会话触发重算");
});

test("子代理会话交替组装不算「切换」：主会话保持缓存", () => {
  const { contexts, service } = setup();
  remember(service, "第一条", "甲");
  const eventsA = [requestContext(1_000_000, 1), human("主会话问题", 2)];
  const eventsS = [requestContext(1_000_000, 1), human("子代理问题", 2)];
  const main = mkSession("s-main", eventsA, { origin: "user" });
  const sub = mkSession("s-sub", eventsS, { delegationDepth: 1 });
  contexts[0].text({ agent: { session: main } });
  remember(service, "第二条", "乙");
  contexts[0].text({ agent: { session: main } });
  contexts[0].text({ agent: { session: sub } }); // 子代理插入一帧
  assert.ok(!contexts[0].text({ agent: { session: main } }).includes("乙"), "子代理运行不应让主会话重注入");
});

test("同帧重算（assemble 瀑布等向量）能覆盖本帧缓存", () => {
  const { contexts, service } = setup();
  remember(service, "第一条", "甲");
  const events = [requestContext(1_000_000, 1), human("先问一句", 2)];
  const session = mkSession("s-fresh", events);
  // 宿主契约：assemble 与瀑布传的是**同一个** context 对象（下一步才换新对象）。
  const ctx = { agent: { session } };
  contexts[0].text(ctx);
  remember(service, "第二条", "乙");
  const fresh = contexts[0].text(ctx, { fresh: true });
  assert.ok(fresh.includes("乙"), "同帧重算必须绕过本帧缓存（#683 向量路径）");
  // 下一步换了 context 对象：不再享受同帧重算，节流照旧。
  remember(service, "第三条", "丙");
  const nextStep = contexts[0].text({ agent: { session } }, { fresh: true });
  assert.ok(!nextStep.includes("丙"), "新一步的 fresh 不得绕过节流");
});

test("读不到事件流时不节流（宁可多注入一次，也不冻死记忆块）", () => {
  const { contexts, service } = setup();
  remember(service, "第一条", "甲");
  const session = { id: "s-noevents", snapshotEvents: () => [] };
  const first = contexts[0].text({ agent: { session } });
  assert.ok(first.includes("甲"));
  remember(service, "第二条", "乙");
  assert.ok(contexts[0].text({ agent: { session } }).includes("乙"), "无判据时退回每帧重算");
});