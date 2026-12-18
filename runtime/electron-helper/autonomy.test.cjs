/**
 * autonomy.js 单元测试（node:test + node:assert/strict，无 Electron / 无第三方依赖）。
 * 运行：node --test runtime/electron-helper/autonomy.test.cjs
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AUTONOMY_MODES,
  DEFAULT_AUTONOMY_MODE,
  AUDIT_LOG_LIMIT,
  resolveMode,
  createAutonomyController,
} = require('./autonomy.js');

/** 构造带假 logger / 可控时钟的控制器；logs 收集每次 logger.log 的参数 */
function makeController(overrides = {}) {
  const logs = [];
  const logger = { log: (...args) => { logs.push(args); } };
  let tick = 1700000000000;
  const ctl = createAutonomyController({
    logger,
    now: () => tick++,
    ...overrides,
  });
  return { ctl, logs };
}

test('常量与 resolveMode：L0..L3 合法原样返回；非法/空/undefined → L1；默认 L1', () => {
  assert.deepEqual([...AUTONOMY_MODES], ['L0', 'L1', 'L2', 'L3']);
  assert.equal(DEFAULT_AUTONOMY_MODE, 'L1');
  for (const mode of ['L0', 'L1', 'L2', 'L3']) assert.equal(resolveMode(mode), mode);
  for (const bad of ['', ' ', 'L4', 'l1', 'L1 ', ' L1', ' L2 ', 'L0x', 'x', null, undefined, 0, 1, true, {}, [], ['L1']]) {
    assert.equal(resolveMode(bad), 'L1', '非法值 ' + JSON.stringify(bad) + ' 应回落 L1');
  }
  assert.equal(AUTONOMY_MODES.includes('L5'), false);
});

test('控制器默认档位 L1；mode 选项经 resolveMode 归一化；setMode 非法值保持原档位', () => {
  assert.equal(makeController().ctl.getMode(), 'L1');
  assert.equal(makeController({ mode: undefined }).ctl.getMode(), 'L1');
  assert.equal(makeController({ mode: '' }).ctl.getMode(), 'L1');
  assert.equal(makeController({ mode: 'bogus' }).ctl.getMode(), 'L1');
  assert.equal(makeController({ mode: 'L0' }).ctl.getMode(), 'L0');
  assert.equal(makeController({ mode: 'L3' }).ctl.getMode(), 'L3');

  const { ctl } = makeController();
  assert.equal(ctl.setMode('L2'), 'L2');
  assert.equal(ctl.getMode(), 'L2');
  for (const bad of ['L9', '', 'l3', null, undefined, 3]) {
    assert.equal(ctl.setMode(bad), 'L2');
    assert.equal(ctl.getMode(), 'L2');
  }
  // 无参 / null 选项不抛异常
  assert.equal(createAutonomyController().getMode(), 'L1');
  assert.equal(createAutonomyController(null).getMode(), 'L1');
  assert.equal(makeController({ logger: null }).ctl.getMode(), 'L1');
});

test('初始未上报宠物配置 → fail-closed 锁定（config-pending）', () => {
  const { ctl } = makeController();
  assert.deepEqual(ctl.getPetState('main'), { mode: 'L1', allowed: false, locked: true, reason: 'config-pending' });
  assert.deepEqual(ctl.getPetState('another'), { mode: 'L1', allowed: false, locked: true, reason: 'config-pending' });
  // 缺 petId 同样锁定，不抛异常
  assert.equal(ctl.getPetState().locked, true);
  assert.equal(ctl.getPetState(undefined).reason, 'config-pending');
  // 未上报前 self move 被拒，且带 config-pending 原因
  const r = ctl.request({ source: 'self', capability: 'move', petId: 'main', reason: '想走一走' });
  assert.equal(r.decision, 'deny');
  assert.equal(r.reason, 'config-pending');
});

test('setPetConfig：false 解除锁定；true 重新锁定；再改回 false 恢复 allowed；非法配置 fail-closed', () => {
  const { ctl } = makeController();
  const s1 = ctl.setPetConfig('main', { fixedEnabled: false });
  assert.deepEqual(s1, { mode: 'L1', allowed: true, locked: false, reason: 'L1-ok' });
  assert.deepEqual(ctl.getPetState('main'), s1);
  // 只影响上报的那只宠物
  assert.equal(ctl.getPetState('other').locked, true);
  assert.equal(ctl.getPetState('other').reason, 'config-pending');

  const s2 = ctl.setPetConfig('main', { fixedEnabled: true });
  assert.deepEqual(s2, { mode: 'L1', allowed: false, locked: true, reason: 'fixed' });
  assert.deepEqual(ctl.getPetState('main'), s2);

  const s3 = ctl.setPetConfig('main', { fixedEnabled: false });
  assert.deepEqual(s3, { mode: 'L1', allowed: true, locked: false, reason: 'L1-ok' });

  // fail-closed：只有显式 fixedEnabled === false 才解锁，缺失/非布尔 false 均按 true
  for (const [id, cfg] of [
    ['no-flag', {}],
    ['null-cfg', null],
    ['undefined-cfg', undefined],
    ['string-false', { fixedEnabled: 'false' }],
    ['zero', { fixedEnabled: 0 }],
  ]) {
    const st = ctl.setPetConfig(id, cfg);
    assert.equal(st.locked, true, id + ' 应保持锁定');
    assert.equal(st.allowed, false);
    assert.equal(st.reason, 'fixed');
  }
  // 非法 petId：不抛异常、返回 null、不影响已有宠物
  for (const badId of ['', '   ', null, undefined, 123, {}]) {
    assert.equal(ctl.setPetConfig(badId, { fixedEnabled: false }), null);
  }
  assert.equal(ctl.getPetState('main').allowed, true);
});

test('档位：L0 全锁（mode-L0）；L1/L2/L3 空闲且已上报非固定时允许（<mode>-ok）；运行期切档即时生效', () => {
  for (const mode of ['L1', 'L2', 'L3']) {
    const { ctl } = makeController({ mode });
    assert.equal(ctl.getPetState('main').reason, 'config-pending');
    ctl.setPetConfig('main', { fixedEnabled: false });
    assert.deepEqual(ctl.getPetState('main'), { mode, allowed: true, locked: false, reason: mode + '-ok' });
  }
  const { ctl: l0 } = makeController({ mode: 'L0' });
  l0.setPetConfig('main', { fixedEnabled: false });
  assert.deepEqual(l0.getPetState('main'), { mode: 'L0', allowed: false, locked: true, reason: 'mode-L0' });
  // L0 优先于配置未上报
  assert.equal(makeController({ mode: 'L0' }).ctl.getPetState('main').reason, 'mode-L0');

  // 运行期切换档位
  const { ctl } = makeController();
  ctl.setPetConfig('main', { fixedEnabled: false });
  assert.equal(ctl.getPetState('main').allowed, true);
  ctl.setMode('L0');
  assert.deepEqual(ctl.getPetState('main'), { mode: 'L0', allowed: false, locked: true, reason: 'mode-L0' });
  ctl.setMode('L2');
  assert.deepEqual(ctl.getPetState('main'), { mode: 'L2', allowed: true, locked: false, reason: 'L2-ok' });
  ctl.setMode('L3');
  assert.deepEqual(ctl.getPetState('main'), { mode: 'L3', allowed: true, locked: false, reason: 'L3-ok' });
});

test('环境门：isUserActive / isFullscreen / isPaused 任一为真均锁定，动态变化即时反映', () => {
  const cases = [
    ['isUserActive', 'user-active'],
    ['isFullscreen', 'fullscreen'],
    ['isPaused', 'paused'],
  ];
  for (const [key, expectedReason] of cases) {
    let flag = true;
    const { ctl } = makeController({ [key]: () => flag });
    ctl.setPetConfig('main', { fixedEnabled: false });
    assert.deepEqual(ctl.getPetState('main'), { mode: 'L1', allowed: false, locked: true, reason: expectedReason });
    flag = false;
    assert.deepEqual(ctl.getPetState('main'), { mode: 'L1', allowed: true, locked: false, reason: 'L1-ok' });
    flag = true;
    assert.equal(ctl.getPetState('main').locked, true);
    assert.equal(ctl.getPetState('main').reason, expectedReason);
  }

  // L2/L3 下用户活跃同样锁定（档位再高也不越过环境门）
  for (const mode of ['L2', 'L3']) {
    const { ctl } = makeController({ mode, isUserActive: () => true });
    ctl.setPetConfig('main', { fixedEnabled: false });
    assert.equal(ctl.getPetState('main').allowed, false);
    assert.equal(ctl.getPetState('main').reason, 'user-active');
  }

  // 多条件同时触发：按优先级返回第一个挡住的原因（paused > user-active > fullscreen）
  const { ctl: multi } = makeController({ isPaused: () => true, isUserActive: () => true, isFullscreen: () => true });
  multi.setPetConfig('main', { fixedEnabled: false });
  assert.equal(multi.getPetState('main').reason, 'paused');
  // fixed 优先于环境探针
  const { ctl: fixed } = makeController({ isPaused: () => true });
  fixed.setPetConfig('main', { fixedEnabled: true });
  assert.equal(fixed.getPetState('main').reason, 'fixed');
});

test('稳健性：探针抛异常按受阻处理（fail-closed）；logger 抛异常不影响决策；非函数探针回落默认 false', () => {
  for (const [key, expectedReason] of [
    ['isPaused', 'paused'],
    ['isUserActive', 'user-active'],
    ['isFullscreen', 'fullscreen'],
  ]) {
    const { ctl } = makeController({ [key]: () => { throw new Error('probe boom'); } });
    ctl.setPetConfig('main', { fixedEnabled: false });
    assert.equal(ctl.getPetState('main').locked, true);
    assert.equal(ctl.getPetState('main').reason, expectedReason);
  }

  const throwingLogger = { log() { throw new Error('logger boom'); } };
  const { ctl } = makeController({ logger: throwingLogger });
  ctl.setPetConfig('main', { fixedEnabled: false });
  const r = ctl.request({ source: 'self', capability: 'move', petId: 'main', reason: '想走一走' });
  assert.equal(r.decision, 'allow');
  assert.equal(ctl.getAuditLog().length, 1);

  // paused 探针抛错时 user move 也按暂停处理
  const { ctl: pausedErr } = makeController({ isPaused: () => { throw new Error('paused boom'); } });
  const pm = pausedErr.request({ source: 'user', capability: 'move', petId: 'main', reason: '过来' });
  assert.equal(pm.decision, 'deny');
  assert.equal(pm.reason, 'paused');

  // 非函数探针回落默认 false（不抛异常，默认不阻塞）
  const { ctl: odd } = makeController({ isUserActive: 'yes', isFullscreen: 1, isPaused: null });
  odd.setPetConfig('main', { fixedEnabled: false });
  assert.equal(odd.getPetState('main').allowed, true);

  // 非法 now 不抛异常（回落 Date.now，得到有限数字）
  const { ctl: badNow } = makeController({ now: () => NaN });
  badNow.setPetConfig('main', { fixedEnabled: false });
  badNow.request({ source: 'self', capability: 'move', petId: 'main', reason: '走走' });
  assert.ok(Number.isFinite(badNow.getAuditLog()[0].ts));
});

test('self + move：策略门允许时 allow（<mode>-ok）；fixedEnabled / L0 / 未上报配置时 deny 并带锁定原因', () => {
  const { ctl } = makeController();
  ctl.setPetConfig('main', { fixedEnabled: false });
  const req = { source: 'self', capability: 'move', petId: 'main', reason: '想走一走' };
  const r = ctl.request(req);
  assert.equal(r.decision, 'allow');
  assert.equal(r.reason, 'L1-ok');
  assert.equal(r.request, req);

  // fixedEnabled true → deny fixed
  ctl.setPetConfig('main', { fixedEnabled: true });
  let d = ctl.request(req);
  assert.equal(d.decision, 'deny');
  assert.equal(d.reason, 'fixed');
  ctl.setPetConfig('main', { fixedEnabled: false });

  // L0 → deny mode-L0
  ctl.setMode('L0');
  d = ctl.request(req);
  assert.equal(d.decision, 'deny');
  assert.equal(d.reason, 'mode-L0');
  ctl.setMode('L1');

  // 未上报配置的宠物 → config-pending
  d = ctl.request({ ...req, petId: 'unknown-pet' });
  assert.equal(d.decision, 'deny');
  assert.equal(d.reason, 'config-pending');
  // 缺 petId → 同样不允许
  d = ctl.request({ source: 'self', capability: 'move', reason: '想走一走' });
  assert.equal(d.decision, 'deny');
  assert.equal(d.reason, 'config-pending');

  // 环境门挡住 self move
  let active = true;
  const { ctl: envCtl } = makeController({ isUserActive: () => active });
  envCtl.setPetConfig('main', { fixedEnabled: false });
  d = envCtl.request(req);
  assert.equal(d.decision, 'deny');
  assert.equal(d.reason, 'user-active');
  active = false;
  assert.equal(envCtl.request(req).decision, 'allow');

  // L2/L3 且空闲：self move 可允许，reason 对应当前档位
  ctl.setMode('L2');
  d = ctl.request(req);
  assert.equal(d.decision, 'allow');
  assert.equal(d.reason, 'L2-ok');
  ctl.setMode('L3');
  d = ctl.request(req);
  assert.equal(d.decision, 'allow');
  assert.equal(d.reason, 'L3-ok');
});

test('self + observe / self + control：始终 deny（即使 L3、fixedEnabled=false、空闲、approved=true）', () => {
  const { ctl } = makeController({ mode: 'L3' });
  ctl.setPetConfig('main', { fixedEnabled: false });
  assert.equal(ctl.getPetState('main').allowed, true); // 自主表现是允许的
  for (const capability of ['observe', 'control']) {
    for (const extra of [{}, { approved: true }, { params: { screen: 1 } }]) {
      const r = ctl.request({ source: 'self', capability, petId: 'main', reason: '想试试', ...extra });
      assert.equal(r.decision, 'deny');
      assert.equal(r.reason, 'self-may-only-request-performance');
    }
  }
});

test('event / schedule：observe、control 一律 deny（event-cannot-observe-or-control）；move 也 deny；approved 不能绕过', () => {
  const { ctl } = makeController({ mode: 'L3' });
  ctl.setPetConfig('main', { fixedEnabled: false });
  for (const source of ['event', 'schedule']) {
    for (const capability of ['observe', 'control']) {
      for (const approved of [undefined, false, true]) {
        const r = ctl.request({ source, capability, petId: 'main', reason: '自动触发', approved });
        assert.equal(r.decision, 'deny');
        assert.equal(r.reason, 'event-cannot-observe-or-control');
      }
    }
    const m = ctl.request({ source, capability: 'move', petId: 'main', reason: '自动巡逻', approved: true });
    assert.equal(m.decision, 'deny');
    assert.equal(m.reason, 'move-requires-self-or-user');
  }
});

test('reason 必填：缺失/空/纯空白/非字符串 → deny missing-reason；非法请求不抛异常；未知 source/capability → deny', () => {
  const { ctl } = makeController({ mode: 'L3' });
  ctl.setPetConfig('main', { fixedEnabled: false });
  const before = ctl.getAuditLog().length;
  const base = { source: 'user', capability: 'observe', petId: 'main', approved: true };

  const badReasons = [undefined, null, '', '   ', '\t\n', 0, 123, true, {}, []];
  for (const reason of badReasons) {
    const r = ctl.request({ ...base, reason });
    assert.equal(r.decision, 'deny', 'reason=' + JSON.stringify(reason) + ' 应被拒');
    assert.equal(r.reason, 'missing-reason');
  }
  // 完全没有 reason 字段（即使 approved:true、L3、空闲可表现）
  const { reason: _omitted, ...noReason } = base;
  assert.equal(ctl.request(noReason).reason, 'missing-reason');
  assert.equal(ctl.request({ source: 'user', capability: 'move', phone: 'x' }).reason, 'missing-reason');
  assert.equal(ctl.request({ source: 'self', capability: 'move', petId: 'main' }).reason, 'missing-reason');

  // 非对象入参不抛异常 → deny
  for (const badReq of [null, undefined, 'hello', 42, []]) {
    const r = ctl.request(badReq);
    assert.equal(r.decision, 'deny');
    assert.equal(r.reason, 'missing-reason');
  }
  // 有 reason 但缺/未知 source
  const noSource = ctl.request({ capability: 'move', reason: 'hi' });
  assert.equal(noSource.decision, 'deny');
  assert.equal(noSource.reason, 'invalid-source');
  const unknownSource = ctl.request({ source: 'system', capability: 'move', petId: 'main', reason: 'hi' });
  assert.equal(unknownSource.decision, 'deny');
  assert.equal(unknownSource.reason, 'invalid-source');
  // 合法 source + 未知 capability
  for (const source of ['user', 'self', 'event', 'schedule']) {
    const r = ctl.request({ source, capability: 'teleport', petId: 'main', reason: 'hi', approved: true });
    assert.equal(r.decision, 'deny');
    assert.equal(r.reason, 'invalid-capability');
  }

  // 以上全部都被审计，且没有任何一条是 allow
  const calls = 10 + 3 + 5 + 1 + 1 + 4; // badReasons + 3 个缺 reason + 5 个非对象 + noSource + unknownSource + 4 个未知 capability
  const log = ctl.getAuditLog().slice(before);
  assert.equal(log.length, calls);
  assert.ok(log.every((e) => e.decision === 'deny'));
});

test('user：observe/control 未 approved（含非严格 true）→ ask；approved===true → allow；move 放行且只受 paused 约束', () => {
  // 故意把档位/配置/活跃/全屏都设成最严：用户的显式请求不应被这些「自主表现门」额外拦住
  const { ctl } = makeController({ mode: 'L0', isUserActive: () => true, isFullscreen: () => true });
  ctl.setPetConfig('main', { fixedEnabled: true });

  for (const capability of ['observe', 'control']) {
    let r = ctl.request({ source: 'user', capability, petId: 'main', reason: '帮我看一下' });
    assert.equal(r.decision, 'ask');
    assert.equal(r.reason, 'user-confirmation-required');
    // 只有严格 approved === true 才放行：truthy 值一律不算
    for (const approved of [false, 'true', 1, 'yes', {}, [], null]) {
      r = ctl.request({ source: 'user', capability, petId: 'main', reason: '帮我看一下', approved });
      assert.equal(r.decision, 'ask', 'approved=' + JSON.stringify(approved) + ' 不应放行');
      assert.equal(r.reason, 'user-confirmation-required');
    }
    r = ctl.request({ source: 'user', capability, petId: 'main', reason: '帮我看一下', approved: true });
    assert.equal(r.decision, 'allow');
    assert.equal(r.reason, 'user-approved');
  }

  // user + move：L0 / fixedEnabled=true / 用户活跃 / 全屏 都放行
  let m = ctl.request({ source: 'user', capability: 'move', petId: 'main', reason: '过来一下' });
  assert.equal(m.decision, 'allow');
  assert.equal(m.reason, 'user-command');
  // 未上报配置 / 没带 petId 一样放行
  m = ctl.request({ source: 'user', capability: 'move', reason: '过来一下' });
  assert.equal(m.decision, 'allow');
  assert.equal(m.reason, 'user-command');

  // paused 优先：user move → deny paused
  const { ctl: paused } = makeController({ isPaused: () => true });
  const pm = paused.request({ source: 'user', capability: 'move', petId: 'main', reason: '过来一下' });
  assert.equal(pm.decision, 'deny');
  assert.equal(pm.reason, 'paused');
  // 已批准的 observe/control 仍按批准口径放行（paused 约束只作用于 user move）
  const pObs = paused.request({ source: 'user', capability: 'observe', petId: 'main', reason: '看一下', approved: true });
  assert.equal(pObs.decision, 'allow');
  assert.equal(pObs.reason, 'user-approved');
});

test('审计：每次 request（含 ask/deny）都入账；字段齐全；initiator 仅 self 为 self，其余为 master', () => {
  const { ctl } = makeController({ mode: 'L1', now: () => 1700000000123 });
  ctl.setPetConfig('main', { fixedEnabled: false });

  const req1 = { source: 'self', capability: 'move', petId: 'main', reason: '想走一走', params: { step: 1 } };
  const r1 = ctl.request(req1);
  assert.equal(r1.decision, 'allow');
  const r2 = ctl.request({ source: 'user', capability: 'observe', petId: 'main', reason: '想看看屏幕' });
  assert.equal(r2.decision, 'ask');
  ctl.request({ source: 'self', capability: 'observe', petId: 'main', reason: '想偷看' });

  const log = ctl.getAuditLog();
  assert.equal(log.length, 3);
  assert.deepEqual(log[0], {
    ts: 1700000000123,
    initiator: 'self',
    source: 'self',
    capability: 'move',
    petId: 'main',
    reason: '想走一走',
    decision: 'allow',
    policyReason: 'L1-ok',
  });
  assert.deepEqual(log[1], {
    ts: 1700000000123,
    initiator: 'master',
    source: 'user',
    capability: 'observe',
    petId: 'main',
    reason: '想看看屏幕',
    decision: 'ask',
    policyReason: 'user-confirmation-required',
  });
  assert.equal(log[2].initiator, 'self');
  assert.equal(log[2].decision, 'deny');
  assert.equal(log[2].policyReason, 'self-may-only-request-performance');

  ctl.request({ source: 'user', capability: 'move', petId: 'main', reason: '过来' });
  ctl.request({ source: 'event', capability: 'observe', petId: 'main', reason: '事件' });
  ctl.request({ source: 'schedule', capability: 'move', petId: 'main', reason: '定时' });
  const after = ctl.getAuditLog();
  assert.equal(after[3].initiator, 'master');
  assert.equal(after[3].decision, 'allow');
  assert.equal(after[4].initiator, 'master');
  assert.equal(after[4].decision, 'deny');
  assert.equal(after[5].initiator, 'master');
  assert.equal(after[5].decision, 'deny');

  // 缺 reason 的请求：entry.reason 记为 null（键仍在），policyReason 记 missing-reason
  ctl.request({ source: 'user', capability: 'move', petId: 'main' });
  const missing = ctl.getAuditLog().at(-1);
  assert.ok(Object.hasOwn(missing, 'reason'));
  assert.equal(missing.reason, null);
  assert.equal(missing.policyReason, 'missing-reason');
  assert.equal(missing.decision, 'deny');

  // 字段集合固定，且 JSON 可序列化（不夹带 params 等大对象）
  for (const entry of ctl.getAuditLog()) {
    assert.deepEqual(Object.keys(entry).sort(), [
      'capability', 'decision', 'initiator', 'petId', 'policyReason', 'reason', 'source', 'ts',
    ]);
    assert.ok(JSON.stringify(entry).length > 0);
  }

  // getAuditLog 返回拷贝：外部修改数组/条目不影响内部记录
  const snapshot = ctl.getAuditLog();
  snapshot.push({ hacked: true });
  snapshot[0].decision = 'deny';
  snapshot[0].reason = 'tampered';
  snapshot[0].policyReason = 'tampered';
  const fresh = ctl.getAuditLog();
  assert.equal(fresh.length, 7); // 3 + user move + event + schedule + 缺 reason
  assert.equal(fresh[0].decision, 'allow');
  assert.equal(fresh[0].reason, '想走一走');
  assert.equal(fresh[0].policyReason, 'L1-ok');
  assert.ok(!fresh.some((e) => e.hacked));
});

test('审计环形上限：最多保留 200 条，超过后覆盖最旧、保留最近 200 条且顺序正确', () => {
  assert.equal(AUDIT_LOG_LIMIT, 200);
  let t = 1000;
  const { ctl, logs } = makeController({ now: () => (t += 1) });
  ctl.setPetConfig('main', { fixedEnabled: false });
  const total = AUDIT_LOG_LIMIT + 37;
  for (let i = 0; i < total; i += 1) {
    const source = i % 2 === 0 ? 'self' : 'user';
    const r = ctl.request({
      source,
      capability: source === 'self' ? 'move' : 'observe',
      petId: 'main',
      reason: 'r-' + i,
    });
    assert.ok(r.decision === 'allow' || r.decision === 'ask');
  }
  // logger 每次请求都被调用；审计缓冲只留最近 200 条
  assert.equal(logs.length, total);
  const log = ctl.getAuditLog();
  assert.equal(log.length, AUDIT_LOG_LIMIT);
  const firstKeptIndex = total - AUDIT_LOG_LIMIT; // 37
  assert.equal(log[0].reason, 'r-' + firstKeptIndex);
  assert.equal(log[0].ts, 1000 + firstKeptIndex + 1);
  assert.equal(log.at(-1).reason, 'r-' + (total - 1));
  assert.equal(log.at(-1).ts, 1000 + total);
  for (let i = 1; i < log.length; i += 1) assert.ok(log[i].ts > log[i - 1].ts, '审计应按时间旧→新排列');
});

test('logger.log 每次请求均被调用：首参 [dsh-pet-autonomy]，次参为审计条目 JSON', () => {
  const { ctl, logs } = makeController({ now: () => 1700000000456 });
  ctl.setPetConfig('main', { fixedEnabled: false });

  ctl.request({ source: 'self', capability: 'move', petId: 'main', reason: '想走一走' });
  ctl.request({ source: 'user', capability: 'observe', petId: 'main', reason: '帮我看屏' });
  ctl.request({ source: 'event', capability: 'observe', petId: 'main', reason: '自动看屏' });
  ctl.request({ source: 'user', capability: 'move', petId: 'main' }); // 缺 reason 被拒也记

  assert.equal(logs.length, 4);
  for (const args of logs) {
    assert.equal(args.length, 2);
    assert.equal(args[0], '[dsh-pet-autonomy]');
    assert.equal(typeof args[1], 'string');
    const parsed = JSON.parse(args[1]);
    assert.deepEqual(Object.keys(parsed).sort(), [
      'capability', 'decision', 'initiator', 'petId', 'policyReason', 'reason', 'source', 'ts',
    ]);
  }
  const parsedLogs = logs.map((args) => JSON.parse(args[1]));
  assert.deepEqual(parsedLogs.map((e) => e.decision), ['allow', 'ask', 'deny', 'deny']);
  assert.deepEqual(parsedLogs.map((e) => e.policyReason), [
    'L1-ok',
    'user-confirmation-required',
    'event-cannot-observe-or-control',
    'missing-reason',
  ]);
  // 日志内容与 getAuditLog() 一致
  assert.deepEqual(parsedLogs, ctl.getAuditLog());
});

test('接线回归（只读静态）：helper 不按全局键鼠空闲判活跃，isUserActive 显式固定为 () => false', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  // 2026-12-17 用户决定 B：不再使用系统空闲秒/空闲阈值相关 wiring
  assert.equal(source.includes('getSystemIdleTime'), false);
  assert.equal(source.includes('powerMonitor'), false);
  assert.equal(source.includes('DSH_PET_AUTONOMY_IDLE_SEC'), false);
  assert.equal(source.includes('AUTONOMY_IDLE_SEC'), false);
  // 控制器显式传 isUserActive: () => false（钩子保留，策略门仍会检查它）
  assert.ok(source.includes('isUserActive: () => false'));
  // 其余门控 wiring 保持不变：配置上报 IPC、状态推送、1s 定时器
  assert.ok(source.includes("ipcMain.on('pet:autonomy-config'"));
  assert.ok(source.includes("win.webContents.send('pet:autonomy-state', payload)"));
  assert.ok(source.includes('const autonomyTimer = setInterval('));
  assert.ok(source.includes('resolveMode(process.env.DSH_PET_AUTONOMY_MODE)'));
});
