// 工作区门控的工具面：命中黑名单的会话不能只是“调用时被拒”——模型工具列表里
// 也不该出现 mneme 的工具。mneme 的工具注册在宿主全局作用域（一次注册、所有会话
// 继承），所以这里在 DSH 的 agent 作用域上调用 tools.restrict({ deny })：它只
// 挡住该 agent 继承到的工具，全局登记和其他会话不受影响（dsh-world 的 worldScope
// 用 agent.ctx.tools.include 做同类的事，我们复用同一个按 agent 收窄的宿主接口）。
//
// 时机：工具清单在每个模型步开始前由宿主捕获。agent/created 保证新会话第一步就
// 看不到；已有 agent（插件热重载/补装）在创建本模块时先扫一遍；pre-step 与
// system-prompt/assemble 再兜一次配置在会话生命周期内的变化。

const read = (target, key) => {
  try {
    return target?.[key];
  } catch {
    return undefined;
  }
};

/** 免 inject 读取可选宿主服务；直接访问未在 inject 声明的属性在 Cordis 下会抛。 */
const serviceOf = (ctx, name) => {
  try {
    if (typeof ctx?.reflect?.get === "function") return ctx.reflect.get(name);
    return ctx?.get?.(name);
  } catch {
    return undefined;
  }
};

export function createToolVisibility(ctx, sessionGate, toolNames) {
  const names = [...new Set((Array.isArray(toolNames) ? toolNames : []).filter((name) => typeof name === "string" && name))];
  if (!names.length) return () => {};

  const active = new Map();
  let warnedUnsupported = false;
  const warnOnce = (message) => {
    if (warnedUnsupported) return;
    warnedUnsupported = true;
    ctx?.logger?.warn?.(message);
  };

  /**
   * 把某个 agent 的工具可见性同步到当前门控状态。返回 true 表示活动限制发生了变化
   * （创建者可用它决定是否重新装配，同 dsh-world 的 syncTools 返回值语义）。
   */
  function sync(agent) {
    const session = read(agent, "session");
    if (!session) return false;
    const tools = read(read(agent, "ctx"), "tools");
    if (!tools) return false;
    const shouldHide = sessionGate?.isWorkspaceOff?.(session) === true;
    const current = active.get(agent);
    if (shouldHide) {
      if (current) return false;
      if (typeof tools.restrict !== "function") {
        warnOnce("[dsh-mneme] host has no scoped tool restriction; workspace-gated sessions still reject calls but may list the tools");
        return false;
      }
      try {
        const dispose = tools.restrict({ deny: names });
        active.set(agent, typeof dispose === "function" ? dispose : () => {});
        return true;
      } catch (error) {
        warnOnce(`[dsh-mneme] failed to hide memory tools for a workspace-gated session: ${String(error)}`);
        return false;
      }
    }
    if (!current) return false;
    active.delete(agent);
    try {
      current();
    } catch {
      // 该 agent 的宿主作用域可能已经随它一起销毁；清理失败不应反噬插件。
    }
    return true;
  }

  function forget(agent) {
    const current = active.get(agent);
    if (!current) return;
    active.delete(agent);
    try {
      current();
    } catch {
      // 同上：agent 先走时宿主可能已经清掉了它的作用域。
    }
  }

  const disposers = [];
  const on = (name, listener, options) => {
    try {
      const dispose = ctx?.on?.(name, listener, options);
      if (typeof dispose === "function") disposers.push(dispose);
    } catch {
      // 老宿主没有某个事件时，其他同步点仍覆盖新建/已有 agent。
    }
  };

  on("agent/created", ({ agent }) => {
    sync(agent);
    // 创建监听器不要拒绝，否则宿主会留下一个半创建的空会话（dsh-world 同约定）。
    return undefined;
  });
  on("agent/pre-step", ({ agent }, next) => {
    sync(agent);
    return next();
  }, { prepend: true });
  on("system-prompt/assemble", async (_assembly, context, next) => {
    if (context?.agent) sync(context.agent);
    return next();
  }, { prepend: true });
  on("agent/disposed", ({ agent }) => {
    forget(agent);
  });

  try {
    const agents = serviceOf(ctx, "agents");
    for (const agent of agents?.list?.() ?? []) sync(agent);
  } catch {
    // 拿不到 agent 列表时靠 agent/created 与 pre-step 兜底。
  }

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // 卸载期宿主作用域可能已释放。
      }
    }
    for (const agent of [...active.keys()]) forget(agent);
  };
}
