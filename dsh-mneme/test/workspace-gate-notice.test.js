import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWorkspaceGateNotice,
  createWorkspaceGateNotice,
  formatWorkspaceGateWarning
} from "../src/workspace-gate-notice.js";
import { createApi } from "../src/api.js";
import { createService } from "../src/service.js";
import { createSettings } from "../src/settings.js";
import { createStore } from "../src/store.js";
import { testConfig } from "./helpers/test-config.js";

const CONFIG = {
  workspaceGateEnabled: true,
  workspaceGateProjects: ["/work/secret"]
};

const SNAPSHOTS = [
  { header: { cwd: "/work/secret" }, eventCount: 1 },
  { header: { cwd: "/work/secret/sub" }, eventCount: 2 },
  { header: { cwd: "/work/secret/sub", origin: "subagent" }, eventCount: 5 },
  { header: { cwd: "/work/secret/sub", delegationDepth: 1 }, eventCount: 5 },
  { header: { cwd: "/work/secret/empty" }, eventCount: 0 },
  { header: { cwd: "/work/secret-two" }, eventCount: 1 },
  { header: { cwd: "/work/public" }, eventCount: 1 }
];

test("workspace gate notice counts ordinary sessions under the blacklisted directory", () => {
  assert.deepEqual(buildWorkspaceGateNotice(CONFIG, SNAPSHOTS), {
    sessions: 2,
    projects: [{ path: "/work/secret", sessions: 2 }]
  });
  assert.equal(buildWorkspaceGateNotice({ ...CONFIG, workspaceGateEnabled: false }, SNAPSHOTS), null,
    "the master switch keeps the warning silent");
  assert.equal(buildWorkspaceGateNotice({ ...CONFIG, workspaceGateProjects: [] }, SNAPSHOTS), null,
    "an empty list has nothing to report");
});

test("workspace gate warning is concrete about the legacy sessions and their old memories", () => {
  const warning = formatWorkspaceGateWarning(buildWorkspaceGateNotice(CONFIG, SNAPSHOTS));
  assert.match(warning, /\/work\/secret（2 个会话）/);
  assert.match(warning, /共 2 个会话/);
  assert.match(warning, /旧记忆不会自动删除/);
  assert.match(warning, /其他工作区的会话仍可能检索或注入到/);
});

test("notice refresh caches the snapshot and warns once per plugin lifetime", async () => {
  const warnings = [];
  const notice = createWorkspaceGateNotice({
    config: CONFIG,
    logger: { warn: (message) => warnings.push(message) }
  });
  assert.equal(notice.snapshot(), null, "nothing is known before the host lists sessions");
  const persistence = { list: async () => SNAPSHOTS };

  assert.deepEqual(await notice.refresh(persistence), buildWorkspaceGateNotice(CONFIG, SNAPSHOTS));
  assert.deepEqual(notice.snapshot(), buildWorkspaceGateNotice(CONFIG, SNAPSHOTS));
  assert.equal(warnings.length, 1);

  await notice.refresh(persistence);
  assert.equal(warnings.length, 1, "a second refresh does not repeat the same warning");
});

test("unavailable or failing session listing produces no warning and no throw", async () => {
  const warnings = [];
  const notice = createWorkspaceGateNotice({
    config: CONFIG,
    logger: { warn: (message) => warnings.push(message) }
  });
  assert.equal(await notice.refresh(undefined), null);
  assert.equal(await notice.refresh({ list: async () => { throw new Error("host down"); } }), null);
  assert.equal(warnings.length, 0);

  let listed = 0;
  const disabled = createWorkspaceGateNotice({ config: { ...CONFIG, workspaceGateEnabled: false } });
  await disabled.refresh({ list: async () => { listed += 1; return SNAPSHOTS; } });
  assert.equal(listed, 0, "the disabled gate must not enumerate every stored session");
});

test("health exposes the cached workspace notice to the panel", () => {
  const store = createStore(":memory:");
  try {
    const service = createService({ store, mirror: null, config: testConfig({}) });
    const settings = createSettings(store.db);
    const commands = {
      add: () => {},
      remove: () => false,
      list: () => []
    };
    const routes = [];
    const ctx = { webServer: { register(route) { routes.push(route); return () => {}; } } };
    const notice = { sessions: 2, projects: [{ path: "/work/secret", sessions: 2 }] };
    createApi(
      ctx, service, settings, commands, undefined, undefined, "", null,
      null, null, null, null, null, null, null, null, { snapshot: () => notice }
    );
    const health = routes.find((route) => route.path === "/api/dsh-mneme/health");
    assert.ok(health);
    const res = { statusCode: 200, body: "" };
    health.handler({ url: "/api/dsh-mneme/health", method: "GET", headers: {} }, {
      writeHead() { return this; },
      end(text) { res.body = text ?? ""; }
    });
    assert.deepEqual(JSON.parse(res.body).workspaceGate, notice,
      "the panel reads the same cached notice as the startup warning");
  } finally {
    store.close();
  }
});
