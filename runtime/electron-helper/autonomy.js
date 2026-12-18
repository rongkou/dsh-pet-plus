/**
 * dsh-pet-plus 自主表现统一控制器 / 策略门（纯逻辑 CommonJS，可单测，不依赖 Electron）。
 *
 * 设计口径（已批准）：
 *   - 档位 L0–L3，默认 L1；非法/空值一律回落到 L1。
 *   - L0 = 关闭宠物的一切自主表现（turn / move 等），全部宠 locked。
 *   - L1 / L2 / L3 = 允许自主表现，但必须同时满足：该宠 fixedEnabled !== true（未上报配置时按
 *     fixedEnabled: true 处理，fail-closed）、未暂停、用户不活跃、非全屏。
 *     当前 L1/L2/L3 在策略门上不做额外区分，L2/L3 也不授予 observe/control 任何自动权限。
 *     注：isUserActive 钩子保留且默认 false；helper 默认不传（false）——2026-12-17 用户决定 B：
 *     不用全局键鼠空闲暂停；钩子留给将来可选策略。
 *   - 本门只控制「主动表现（移动 / 待机表现）」：不授予 observe（看屏）或 control（控制）能力。
 *   - 任何自动来源都不能看屏或控制：self 只能请求 move，且即便 L3 也不能 observe/control；
 *     event / schedule 的 observe/control 一律拒绝，move 也不允许（主动表现只能 self 或用户显式触发）。
 *   - user 的 observe / control 必须显式 approved === true 才放行，否则 ask（永远不默认自动放行）；
 *     user 的 move 是显式命令，只受 paused 约束。
 *   - 每次 request（含 allow / ask / deny）都写审计：环形最多保留 200 条，logger.log 输出一行 JSON。
 *
 * 代码稳健性约定：对外 request 不抛未捕获异常；非法参数返回 deny / ask；
 * 用户活跃、全屏、暂停等探针若抛错按「已触发」处理（fail-closed，宁可不自主移动）。
 */
'use strict';

/** 合法档位（从低到高；当前 L1 为默认口径） */
const AUTONOMY_MODES = Object.freeze(['L0', 'L1', 'L2', 'L3']);
/** 默认档位：L1 */
const DEFAULT_AUTONOMY_MODE = 'L1';
/** 审计日志环形缓冲上限（超出后覆盖最旧一条） */
const AUDIT_LOG_LIMIT = 200;

const VALID_SOURCES = new Set(['user', 'event', 'schedule', 'self']);
const VALID_CAPABILITIES = new Set(['move', 'observe', 'control']);

/**
 * 把任意外部输入解析成合法档位：合法值原样返回，其余（非法 / 空 / undefined / 非字符串）→ 'L1'。
 * @param {unknown} value
 * @returns {'L0'|'L1'|'L2'|'L3'}
 */
function resolveMode(value) {
  return typeof value === 'string' && AUTONOMY_MODES.includes(value) ? value : DEFAULT_AUTONOMY_MODE;
}

/**
 * 创建统一控制器实例。
 *
 * @param {object} [options]
 * @param {string} [options.mode='L1'] 初始档位（经 resolveMode 归一化）
 * @param {{log?: Function}} [options.logger=console] 审计日志输出（只需 log 方法；测试可注入假 logger）
 * @param {() => number} [options.now=Date.now] 时钟（测试可注入）
 * @param {() => boolean} [options.isUserActive] 用户是否正在活跃（默认 false；helper 不接真实探针，
 *   固定传 () => false —— 2026-12-17 用户决定 B：不用全局键鼠空闲暂停，钩子留给将来可选策略）
 * @param {() => boolean} [options.isFullscreen] 是否处于前台全屏（默认 false；helper 尚未接入探测）
 * @param {() => boolean} [options.isPaused] 是否暂停（默认 false）
 */
function createAutonomyController(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const logger = opts.logger && typeof opts.logger.log === 'function' ? opts.logger : console;
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const isUserActiveFn = typeof opts.isUserActive === 'function' ? opts.isUserActive : () => false;
  const isFullscreenFn = typeof opts.isFullscreen === 'function' ? opts.isFullscreen : () => false;
  const isPausedFn = typeof opts.isPaused === 'function' ? opts.isPaused : () => false;

  /** 当前档位（内部可变；对外只经 getMode / setMode） */
  let mode = resolveMode(opts.mode);
  /** petId -> { fixedEnabled: boolean }；未在 Map 中 = 尚未上报 → 视为 fixedEnabled: true（fail-closed） */
  const petConfigs = new Map();

  // ---- 审计环形缓冲（容量 AUDIT_LOG_LIMIT；按时间旧→新读取） ----
  const auditRing = new Array(AUDIT_LOG_LIMIT);
  let auditStart = 0;
  let auditSize = 0;

  function recordAudit(entry) {
    if (auditSize < AUDIT_LOG_LIMIT) {
      auditRing[(auditStart + auditSize) % AUDIT_LOG_LIMIT] = entry;
      auditSize += 1;
    } else {
      // 环形已满：覆盖最旧一条（auditStart 指向它），起点后移
      auditRing[auditStart] = entry;
      auditStart = (auditStart + 1) % AUDIT_LOG_LIMIT;
    }
  }

  /** 返回审计日志拷贝（新数组 + 每条浅拷贝；外部修改不会污染内部记录） */
  function getAuditLog() {
    const copy = [];
    for (let i = 0; i < auditSize; i += 1) {
      const entry = auditRing[(auditStart + i) % AUDIT_LOG_LIMIT];
      copy.push({ ...entry });
    }
    return copy;
  }

  function writeAuditLog(entry) {
    try {
      logger.log('[dsh-pet-autonomy]', JSON.stringify(entry));
    } catch {
      // 审计输出失败不影响策略决策（logger 注入异常也不得让 request 抛出）
    }
  }

  /**
   * 读取布尔探针：仅严格按真值处理；探针抛错时返回 fallbackOnError。
   * 三个环境探针的 fallbackOnError 都是 true —— 读不到状态时按「受阻」fail-closed。
   */
  function readFlag(fn, fallbackOnError) {
    try {
      return Boolean(fn());
    } catch {
      return fallbackOnError;
    }
  }

  function currentTs() {
    try {
      const t = nowFn();
      return typeof t === 'number' && Number.isFinite(t) ? t : Date.now();
    } catch {
      return Date.now();
    }
  }

  /** petId 规范化为非空字符串键；缺失/空白/非字符串 → ''（永远不会在 petConfigs 中命中） */
  function normalizePetId(petId) {
    return typeof petId === 'string' && petId.trim() !== '' ? petId : '';
  }

  function makeState(allowed, reason) {
    return { mode, allowed, locked: !allowed, reason };
  }

  /** 当前档位（内部/测试接口） */
  function getMode() {
    return mode;
  }

  /**
   * 切换档位（内部/测试接口）：仅接受 AUTONOMY_MODES 中的合法值；无效值保持原档位不变。
   * @returns {string} 调用后的当前档位
   */
  function setMode(nextMode) {
    if (typeof nextMode === 'string' && AUTONOMY_MODES.includes(nextMode)) mode = nextMode;
    return mode;
  }

  /**
   * 上报某只宠物的实际配置并返回其最新策略状态。
   * fail-closed：只有显式 fixedEnabled === false 才解除固定锁定；缺失/非法/true 均按 true 处理。
   * petId 非法时不做修改并返回 null（不抛异常）。
   * @returns {{mode: string, allowed: boolean, locked: boolean, reason: string} | null}
   */
  function setPetConfig(petId, config) {
    const id = normalizePetId(petId);
    if (!id) return null;
    const fixedEnabled = !(config && typeof config === 'object' && config.fixedEnabled === false);
    petConfigs.set(id, { fixedEnabled });
    return getPetState(id);
  }

  /**
   * 计算某只宠物此刻的自主表现状态。
   * 判定顺序（先命中先返回，reason 标明是哪一条挡住）：
   *   mode-L0 → config-pending → fixed → paused → user-active → fullscreen → <mode>-ok
   * 只有全部条件满足才 allowed=true / locked=false。
   * @returns {{mode: string, allowed: boolean, locked: boolean, reason: string}}
   */
  function getPetState(petId) {
    if (mode === 'L0') return makeState(false, 'mode-L0');
    if (mode !== 'L1' && mode !== 'L2' && mode !== 'L3') return makeState(false, 'mode-L0'); // 防御：内部档位恒合法
    const id = normalizePetId(petId);
    if (!id || !petConfigs.has(id)) return makeState(false, 'config-pending');
    const cfg = petConfigs.get(id);
    if (!cfg || cfg.fixedEnabled !== false) return makeState(false, 'fixed');
    if (readFlag(isPausedFn, true)) return makeState(false, 'paused');
    if (readFlag(isUserActiveFn, true)) return makeState(false, 'user-active');
    if (readFlag(isFullscreenFn, true)) return makeState(false, 'fullscreen');
    return makeState(true, mode + '-ok');
  }

  /**
   * 统一主动请求入口：校验入参、按 §9 口径出决策、写审计。
   *
   * req = { source: 'user'|'event'|'schedule'|'self', capability: 'move'|'observe'|'control',
   *         petId?, reason: string, params?, approved? }
   *
   * @returns {{decision: 'allow'|'ask'|'deny', reason: string, request: object}}
   *   reason 为策略原因码；request 为原请求回显（非法入参原样回显，不抛异常）。
   */
  function request(req) {
    const isObj = req !== null && typeof req === 'object' && !Array.isArray(req);
    const source = isObj && typeof req.source === 'string' ? req.source : null;
    const capability = isObj && typeof req.capability === 'string' ? req.capability : null;
    const rawReason = isObj ? req.reason : undefined;
    const auditReason = typeof rawReason === 'string' ? rawReason : null;
    const auditPetId = isObj ? normalizePetId(req.petId) || null : null;

    /** 记录审计并返回统一结果：initiator 仅 self 记 'self'，其余（user/event/schedule/未知）记 'master' */
    const decide = (decision, policyReason) => {
      const entry = {
        ts: currentTs(),
        initiator: source === 'self' ? 'self' : 'master',
        source,
        capability,
        petId: auditPetId,
        reason: auditReason,
        decision,
        policyReason,
      };
      recordAudit(entry);
      writeAuditLog(entry);
      return { decision, reason: policyReason, request: req };
    };

    // ① 理由必填：非空字符串（纯空白视为缺失）。任何来源/能力/审批状态都不能绕过。
    if (typeof rawReason !== 'string' || rawReason.trim().length === 0) {
      return decide('deny', 'missing-reason');
    }
    // ② 未知 source / capability 一律拒绝
    if (!VALID_SOURCES.has(source)) return decide('deny', 'invalid-source');
    if (!VALID_CAPABILITIES.has(capability)) return decide('deny', 'invalid-capability');

    // ③ self：宠物自身主动发起。只能请求表现类（move）；observe/control 永远拒绝（L3 也不行）。
    if (source === 'self') {
      if (capability !== 'move') return decide('deny', 'self-may-only-request-performance');
      const state = getPetState(auditPetId);
      if (state.allowed) return decide('allow', state.reason);
      return decide('deny', state.reason);
    }

    // ④ event / schedule：事件或定时器触发。不得自动看屏/控制，也不得触发主动表现。
    if (source === 'event' || source === 'schedule') {
      if (capability === 'observe' || capability === 'control') {
        return decide('deny', 'event-cannot-observe-or-control');
      }
      // 剩下的合法能力只有 move：主动表现只能由 self 或用户显式触发
      return decide('deny', 'move-requires-self-or-user');
    }

    // ⑤ user：主人显式发起。
    if (source === 'user') {
      if (capability === 'observe' || capability === 'control') {
        // 默认永远不自动放行：必须显式 approved === true 才 allow，否则 ask 等确认
        return req.approved === true
          ? decide('allow', 'user-approved')
          : decide('ask', 'user-confirmation-required');
      }
      // user + move：显式用户命令，只受 paused 约束（不受 fixed / L0 / 用户活跃 / 全屏 限制）
      if (capability === 'move') {
        if (readFlag(isPausedFn, true)) return decide('deny', 'paused');
        return decide('allow', 'user-command');
      }
    }

    // 理论上不可达（上面已覆盖全部合法 source/capability）；兜底拒绝，绝不默认放行
    return decide('deny', 'invalid-request');
  }

  return {
    getMode,
    setMode,
    setPetConfig,
    getPetState,
    request,
    getAuditLog,
  };
}

module.exports = {
  AUTONOMY_MODES,
  DEFAULT_AUTONOMY_MODE,
  AUDIT_LOG_LIMIT,
  resolveMode,
  createAutonomyController,
};
