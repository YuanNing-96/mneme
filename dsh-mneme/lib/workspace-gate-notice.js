// 2026-12-19：把“工作区先正常用过、后来才加入黑名单”这件事说给用户听。
//
// 黑名单只影响会话内是否激活；它不删除也没有能力隔离此前写进共享记忆库的旧
// 记忆。配置是 bundle 文件里的数组、没有面板编辑器，所以用户最容易漏掉的就是
// 这一步：名单里某个目录其实已有会话，旧记忆仍在别的工作区可见。插件加载时
// 用宿主会话头的 cwd 轻量枚举（sessionPersistence.list 只读头，不扫日志），
// 一旦发现就写一条明确警告；面板状态页也读同一份快照显示提示卡。
//
// 口径：只报“普通会话”（排除委派出来的子会话），空会话不算；cwd 匹配复用
// distillExcludeProjects 的路径前缀规则。拿不到持久化服务/枚举失败时不报——
// 这是一个提示，不是启动前提。

import { isExcludedProject } from "./distill-guard.js";

const isDelegated = (header) => header?.origin === "subagent"
  || Number(header?.delegationDepth ?? 0) > 0;

/**
 * Pure tally over already-listed session snapshots. Exported so the warning
 * shape can be tested without a host persistence service.
 */
export function buildWorkspaceGateNotice(config, snapshots) {
  if (config?.workspaceGateEnabled !== true) return null;
  const projects = Array.isArray(config?.workspaceGateProjects) ? config.workspaceGateProjects : [];
  if (!projects.length) return null;

  const rows = projects.map((path) => ({ path, sessions: 0 }));
  let sessions = 0;
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    const header = snapshot?.header ?? {};
    if (isDelegated(header)) continue;
    // eventCount is optional; only its explicit zero rules out an empty session.
    if (snapshot?.eventCount === 0) continue;
    const cwd = header.cwd;
    let matched = false;
    for (const row of rows) {
      if (isExcludedProject(cwd, [row.path])) {
        row.sessions += 1;
        matched = true;
      }
    }
    if (matched) sessions += 1;
  }
  const affected = rows.filter((row) => row.sessions > 0);
  return affected.length ? { sessions, projects: affected } : null;
}

export function formatWorkspaceGateWarning(notice) {
  if (!notice) return null;
  const dirs = notice.projects
    .map((row) => `${row.path}（${row.sessions} 个会话）`)
    .join("、");
  return `[dsh-mneme] 工作区黑名单命中了已有会话的目录：${dirs}，共 ${notice.sessions} 个会话。`
    + "这些会话现在不再激活 mneme；它们此前写入共享记忆库的旧记忆不会自动删除，其他工作区的会话仍可能检索或注入到。";
}

/**
 * Caches the notice for the status page and logs the warning once per plugin
 * lifetime. `refresh` takes sessionPersistence explicitly so the host service
 * remains an optional dependency.
 */
export function createWorkspaceGateNotice({ config, logger } = {}) {
  let snapshot = null;
  let generation = 0;
  let warned = false;

  async function refresh(sessionPersistence) {
    const current = ++generation;
    if (config?.workspaceGateEnabled !== true
      || !Array.isArray(config?.workspaceGateProjects)
      || !config.workspaceGateProjects.length
      || typeof sessionPersistence?.list !== "function") {
      return null;
    }
    let sessions;
    try {
      sessions = await sessionPersistence.list();
    } catch {
      // 提示是锦上添花；枚举失败不应成为插件启动或运行时的故障。
      return null;
    }
    const next = buildWorkspaceGateNotice(config, sessions);
    if (current !== generation) return next;
    snapshot = next;
    if (next && !warned) {
      warned = true;
      try {
        logger?.warn?.(formatWorkspaceGateWarning(next));
      } catch {
        // logger 自身故障同样不能反噬插件。
      }
    }
    return next;
  }

  return {
    refresh,
    snapshot: () => snapshot
  };
}
