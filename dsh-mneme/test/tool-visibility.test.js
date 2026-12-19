import test from "node:test";
import assert from "node:assert/strict";
import { createSessionGate } from "../src/session-gate.js";
import { createToolVisibility } from "../src/tool-visibility.js";

const TOOL_NAMES = ["memory_save", "memory_search", "memory_org"];

function harness(existingAgents = []) {
  const listeners = new Map();
  const warnings = [];
  const ctx = {
    logger: { warn(message) { warnings.push(message); } },
    reflect: { get(name) { return name === "agents" ? { list: () => existingAgents } : undefined; } },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(listener);
      return () => {
        const list = listeners.get(name) ?? [];
        const at = list.indexOf(listener);
        if (at >= 0) list.splice(at, 1);
      };
    }
  };
  return {
    ctx,
    warnings,
    fire(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args);
    },
    count(name) {
      return (listeners.get(name) ?? []).length;
    }
  };
}

function fakeAgent(cwd, options = {}) {
  const restrictions = [];
  const restrictionsLifted = [];
  return {
    session: { id: options.id ?? `session:${cwd}`, header: { cwd } },
    ctx: {
      tools: options.noRestrict ? {} : {
        restrict(filter) {
          restrictions.push(filter);
          return () => {
            restrictionsLifted.push(filter);
          };
        }
      }
    },
    restrictions,
    restrictionsLifted
  };
}

test("workspace-gated agents lose all mneme tools from their inherited tool list", () => {
  const cfg = { workspaceGateEnabled: true, workspaceGateProjects: ["/work/secret"] };
  const gate = createSessionGate(cfg);
  const bus = harness();
  const dispose = createToolVisibility(bus.ctx, gate, TOOL_NAMES);

  const gated = fakeAgent("/work/secret");
  const normal = fakeAgent("/work/public");
  bus.fire("agent/created", { agent: gated });
  bus.fire("agent/created", { agent: normal });

  assert.deepEqual(gated.restrictions, [{ deny: TOOL_NAMES }]);
  assert.deepEqual(normal.restrictions, [], "sessions outside the blacklist keep their tools");

  bus.fire("agent/pre-step", { agent: gated }, () => "next");
  assert.equal(gated.restrictions.length, 1, "repeated syncs do not stack restrictions");

  bus.fire("agent/disposed", { agent: gated });
  assert.deepEqual(gated.restrictionsLifted, [{ deny: TOOL_NAMES }], "agent disposal lifts the restriction");
  dispose();
});

test("existing agents are synchronized on install and live config changes reconcile them", () => {
  const cfg = { workspaceGateEnabled: true, workspaceGateProjects: ["/work/secret"] };
  const gate = createSessionGate(cfg);
  const existing = fakeAgent("/work/secret", { id: "already-open" });
  const bus = harness([existing]);
  const dispose = createToolVisibility(bus.ctx, gate, TOOL_NAMES);

  assert.deepEqual(existing.restrictions, [{ deny: TOOL_NAMES }], "an agent open before plugin reload is covered");

  cfg.workspaceGateEnabled = false;
  bus.fire("agent/pre-step", { agent: existing }, () => "next");
  assert.deepEqual(existing.restrictionsLifted, [{ deny: TOOL_NAMES }], "turning the gate off restores the tool list");

  cfg.workspaceGateEnabled = true;
  bus.fire("agent/pre-step", { agent: existing }, () => "next");
  assert.equal(existing.restrictions.length, 2, "turning it back on hides them again");
  dispose();
});

test("agent-created listener never rejects and a host without scoped restriction keeps working", () => {
  const cfg = { workspaceGateEnabled: true, workspaceGateProjects: ["/work/secret"] };
  const gate = createSessionGate(cfg);
  const bus = harness();
  const dispose = createToolVisibility(bus.ctx, gate, TOOL_NAMES);
  const unsupported = fakeAgent("/work/secret", { noRestrict: true });

  assert.doesNotThrow(() => bus.fire("agent/created", { agent: unsupported }));
  assert.equal(bus.count("agent/created"), 1);
  assert.match(bus.warnings[0], /no scoped tool restriction/);
  dispose();
});
