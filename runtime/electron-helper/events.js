/**
 * dsh-pet desktop helper —— 事件联动（余额 / 碎碎念 / 广播 / 工作状态）。
 *
 * 展示与 tick 回调经 PetSprite.prototype 挂载（运行时可解析，顺序无碍）；
 * startLoops 是全部轮询的组装入口（boot 后调用）。依赖 constants.js / sprite.js。
 */
'use strict';

// ---- 工作状态联动（DSH 会话状态，每只宠物按 workStatusEnabled 门控；容器 1s 轮询，ts 变化才递增 tick）----
// 气泡驻留语义与浏览器一致：thinking/working/result/waiting（"事情还没完"）常驻直到状态切走；
//   success/error（"这事结束了"）10s 自动收起；state=null（空闲/回合被打断）收起气泡回待机。
// 动画播放语义：终态档位播一遍回 idle 链；**进行中档位也播一遍**（不再无限循环）——
//   无限循环（el.loop=true、el.onended=null）会让 ended 永不触发、随机链就此失联，
//   持续 working 时桌宠恒定不动（见本函数末尾的说明与 sprite.js 的 handleEnded）。
PetSprite.prototype.onWorkTick = function onWorkTick(snapshot, tick) {
  if (!this.pet.workStatusEnabled) return; // 未启用工作状态联动 -> 该宠物完全免疫（与浏览器一致）
  if (tick === 0 || tick === this.prevWorkTick) return;
  this.prevWorkTick = tick;
  // 占用锁（issue #122 第 4 项）：锁生效时不响应工作状态——它是**自动**来源（任务事件驱动），
  // 没有"用户手动要"这条路。判在 tick 消费**之后**：占用期间的变化当过去了，解冻时由
  // applyFreeze 的 resumeWorkStatusAnim() 重新对齐**当前**状态，所以不会停在旧档位上。
  // 宿主侧不挡这个全局段：sections.workStatus 是所有宠物共用一份，宿主"跳过写入"会连带静音
  // 别的宠物（issue #122 要的是"只控制指定 main"），所以按宠物在渲染端忽略。
  if (this.frozen) return;
  const state = snapshot && snapshot.state ? snapshot.state : null;
  this.workState = state; // 当前工作状态：互动/事件动画播完恢复档位循环用（与浏览器 workStatusRef 同用途）
  const stateChanged = this.prevWorkState !== state;
  this.prevWorkState = state;
  if (!state) {
    // 回空闲：兜底——把当前这段工作状态动画改成"播完即停"。
    // 进行中档位现在**一律播一遍**（once=true，见本函数末尾），ended 本来就会来；
    // 这里保留这道兜底：万一当前段仍是旧的循环播（el.loop=true、el.onended=null），
    // 就把它改成播完即停——它结束后走 handleEnded → 随机链/回 idle，链因此拿得到推进信号。
    // 工作期间的原生 loop 不受影响（这一段当时不在 workStatus 池里）。
    if (S.poolIncludes(this.animations.events?.workStatus ?? [], this.anim)) {
      const frontEl = this.front === 0 ? this.videoA : this.videoB;
      if (frontEl) {
        frontEl.loop = false;
        frontEl.onended = () => this.handleEnded();
      }
    }
    // 空闲：收起常驻气泡
    if (this.workTimer !== null) window.clearTimeout(this.workTimer);
    this.workTimer = null;
    this.workOn = false;
    this.workText = null;
    this.renderBubble();
    return;
  }
  const pool = this.animations.events?.workStatus;
  if (!pool || pool.length === 0) {
    console.error('[dsh-pet] 配置缺少 animations.events.workStatus，无法播放工作状态动画');
    return;
  }
  const idx = S.WORK_STATUS_INDEX[state];
  const slot = pool[idx];
  if (slot === undefined) {
    console.error('[dsh-pet] work-status 档位索引越界：state=' + state + ' idx=' + idx);
    return;
  }
  const name = S.pickSlot(slot, this.anim); // 数组槽位档内随机抽 1，且避开当前正播动画（避免连续重复，与浏览器一致）
  console.log(
    '[dsh-pet] ' +
      new Date().toTimeString().slice(0, 8) +
      ' workStatus pet=' +
      this.pet.id +
      ' state=' +
      state +
      ' -> [' +
      idx +
      '] ' +
      name,
  );
  this.stopMove();
  // 气泡文本：任务详情（todo/write 提供）优先，否则从条目级 workStatusTexts[档位]（数组）随机抽一句；
  // 整字段/整档缺失 = 不弹文本，只播动画（与浏览器同一语义）。
  const textGroup = Array.isArray(this.pet.workStatusTexts) ? this.pet.workStatusTexts[idx] : undefined;
  const configuredText =
    Array.isArray(textGroup) && textGroup.length > 0
      ? textGroup[Math.floor(Math.random() * textGroup.length)]
      : undefined;
  this.workText = (snapshot && snapshot.task) || configuredText || null;
  const terminal = state === 'success' || state === 'error';
  // 气泡点亮/收起只在状态变化时动作：同状态后续 tick（todo 文案更新、其它会话事件搅动 ts）
  // 不重新点亮**已自动收起的终态气泡**——否则"任务完成"的气泡会被后续 ts 变化反复弹回（Bug 2，
  // 与浏览器 workBubbleOn 同一语义）。
  if (stateChanged) {
    this.workOn = true;
    if (this.workTimer !== null) window.clearTimeout(this.workTimer);
    this.workTimer = terminal
      ? window.setTimeout(() => {
          this.workOn = false;
          this.renderBubble();
        }, BUBBLE_DURATION_MS)
      : null; // 非终态：常驻，不设自动收起
  }
  this.renderBubble();
  // 播放语义（桌面端本次修正）：
  //   终态（success/error）：播一遍回 idle 链（不变）。
  //   非终态（进行中，thinking/working/result/waiting）：**一律播一遍**（once=true），不再无限循环。
  //
  // 为什么改（本次修复的因果链，一环扣一环）：
  //   进行中档位原来走 switchTo(name, false) → el.loop=true、el.onended=null → **ended 永不触发**
  //   → handleEnded() 永不执行 → 随机链入口 playIdle() 再也不被调用 → move 永不被抽
  //   → DSH 会话持续 working 时桌宠恒定不动（这正是「桌宠在桌面模式下不动」的主因）。
  //   「回空闲」分支只在 state 变 null 时才走，救不了持续 working 的场景。
  // 改播一遍后 ended 会来：sprite.handleEnded 走「工作状态段播完 → 随机链走一步 → 回到档位段」
  //   的交替（见 sprite.js 的 handleEnded / resumeWorkStatusAnim）：
  //   工作状态的视觉与档位语义不变（仍跟着当前状态走），而随机链每轮醒一次 → 自主移动能被抽到。
  this.playOnce(name);
};

// ---- 余额事件（自动轮询按 balanceEnabled 门控，手动请求无条件；档位与气泡内容来自 shared） ----
// manual = 这次刷新是用户主动要的（右键「查看余额」/ `/balance` 命令）：不受开关限制，一律给答复。
PetSprite.prototype.onBalanceTick = function onBalanceTick(state, tick, manual) {
  if (!this.pet.balanceEnabled && !manual) return; // 自动轮询受开关门控；手动无条件通过（与浏览器一致）
  if (tick === 0 || tick === this.prevTick) return;
  this.prevTick = tick;
  // 占用锁（issue #122 第 4 项）：锁生效时**不看自动余额**（那是宠物自己的行为）；**手动**请求照常
  // （用户右键「查看余额」/ `/balance` 命令——用户交互优先）。判在 tick 消费之后：占用期间这一拍
  // 就当过去了，解冻后不补播（事件是瞬时的）。
  if (this.frozen && !manual) return;
  this.showBalanceNow(state, manual);
};

// 余额不可用（服务商未登记 / 缺凭证 / 抓取失败）：只弹**文字说明**气泡，不播档位动画
// （非 ok 没有百分比语义，档位动画无从映射）。显隐/定时与成功路径同一套（10s 自动消失）；
// 不 stopMove——本次没有动画要抢前台，宠物没必要停下漫游。
// 门控：自动轮询要求 balanceEnabled；**手动请求无条件弹**（用户问了就该有答复，包括"服务商不支持"这件事）。
PetSprite.prototype.showBalanceNotice = function showBalanceNotice(state, manual) {
  if (!this.pet.balanceEnabled && !manual) return; // 自动轮询受开关门控；手动无条件通过
  if (this.frozen && !manual) return; // 占用锁：自动来源不看；手动照常（用户问了就得有答复）
  if (!state || state.ok) return;
  this.bubbleOn = true;
  this.balanceWrap = true; // 文字说明可能多行：renderBubble 据此套用紧凑变体（字号缩到 0.75、宽度下限更窄）
  this.balanceView = S.balanceBubbleView(state);
  this.balanceState = state; // 留着：不可用状态不可展开，但要防止上一次的余额读数残留在字段里
  this.balanceExpanded = false; // 文字说明没有展开态
  this.renderBubble();
  if (this.bubbleTimer !== null) window.clearTimeout(this.bubbleTimer);
  this.bubbleTimer = window.setTimeout(() => {
    this.bubbleOn = false;
    this.renderBubble();
  }, BUBBLE_DURATION_MS);
};

// ---- 碎碎念 / 命令气泡 / 对话回复 / 清空（**四合一**）：不再各自轮询 ----
// 改造前这里是两个循环（startWhisperLoop 按 eventsRefreshSec.whisper 轮询 /whisper、
// startBroadcastLoop 1s 轮询 /broadcast）。现在三者都写进 S 的 pets.<id>.say，由上面的
// /state 统一轮询分发到对应宠物（见 applySayLeaf）——本窗口只装一只宠物，按 id 命中即可。

// dsh-pet-voice: 桌宠"说话"（碎碎念 / 对话回复 / broadcast）→ 主进程合成语音。
// 余额气泡、工作状态气泡不经过这里，不会念"正在处理任务呢"这类系统提示。
function speakPetVoice(text, petId) {
  try {
    if (!text) return;
    var s = String(text).replace(/\s+/g, ' ').trim();
    if (!s) return;
    if (!window.petBridge || typeof window.petBridge.speak !== 'function') return;
    window.petBridge.speak({ text: s, petId: petId || '' });
  } catch (e) {
    console.warn('[dsh-pet-voice] speak failed: ' + (e && e.message ? e.message : e));
  }
}

// dsh-pet-voice: 分段流式播放 —— 主进程每合成好一段就发来一段 WebM/Opus，
// 这里按顺序排队播放（第一段到即出声；后续段边播边合成，基本无缝）。
(function () {
  var queue = [];
  var playing = false;
  var activeAudio = null;
  var activeUrl = null;
  var utterance = { text: '', reported: false };

  function toBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function report(ok, error, text) {
    try {
      if (window.petBridge && typeof window.petBridge.reportSpeechPlayed === 'function') {
        window.petBridge.reportSpeechPlayed({ ok: ok !== false, error: error || '', text: text || '' });
      }
    } catch (e) { /* ignore */ }
  }
  // dsh-pet-voice: 告诉主进程"正在出声/说完了"，网页端闲聊模式据此暂停麦克风，避免自问自答
  function reportSpeechPhase(phase) {
    try {
      if (window.petBridge && typeof window.petBridge.reportSpeechState === 'function') {
        window.petBridge.reportSpeechState({ phase: phase });
      }
    } catch (e) { /* ignore */ }
  }

  function stopActive() {
    if (activeAudio) reportSpeechPhase('end');
    try { if (activeAudio) { activeAudio.pause(); activeAudio.removeAttribute('src'); activeAudio.load(); } } catch (e) { /* ignore */ }
    try { if (activeUrl) URL.revokeObjectURL(activeUrl); } catch (e) { /* ignore */ }
    activeAudio = null;
    activeUrl = null;
    playing = false;
    queue = [];
  }

  function playNext() {
    if (playing) return;
    var seg = queue.shift();
    if (!seg) return;
    playing = true;
    var url = null;
    var audio = null;
    var vol = Number(seg.volume);
    var volume = Number.isFinite(vol) ? Math.max(0, Math.min(1, vol / 100)) : 1;
    var fin = function () {
      try { if (audio) { audio.pause(); audio.removeAttribute('src'); audio.load(); } } catch (e) { /* ignore */ }
      try { if (url) URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      if (activeAudio === audio) { activeAudio = null; activeUrl = null; }
      playing = false;
      if (!queue.length) {
        reportSpeechPhase('end');
        playNext();
      } else {
        // 句间留一点气口；阿里云流式块之间几乎不留缝，避免一顿一顿
        setTimeout(playNext, seg && seg.streaming ? 15 : 120);
      }
    };
    try {
      url = URL.createObjectURL(new Blob([toBytes(seg.b64)], { type: seg.mime || 'audio/webm' }));
      audio = new Audio(url);
      audio.volume = volume;
      activeAudio = audio;
      activeUrl = url;
      audio.addEventListener('playing', function () {
        reportSpeechPhase('start');
        if (utterance.reported) return;
        utterance.reported = true;
        report(true, '', utterance.text || seg.text || '');
      });
      audio.addEventListener('ended', fin);
      audio.addEventListener('error', function () {
        if (!utterance.reported) { utterance.reported = true; report(false, 'audio error', utterance.text || ''); }
        fin();
      });
      var p = audio.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function (e) {
          if (!utterance.reported) { utterance.reported = true; report(false, 'play failed: ' + (e && e.message ? e.message : e), utterance.text || ''); }
          fin();
        });
      }
    } catch (e) {
      if (!utterance.reported) { utterance.reported = true; report(false, 'play exception: ' + (e && e.message ? e.message : e), utterance.text || ''); }
      fin();
    }
  }

  // ---- dsh-pet-voice: 阿里云流式音频（裸 PCM16 @24k）用 Web Audio 无缝拼接 ----
  var pcm = { ctx: null, gain: null, nextTime: 0, active: false, sources: [], endTimer: null };

  function ensurePcmCtx() {
    if (pcm.ctx) return pcm.ctx;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    pcm.ctx = new AC();
    return pcm.ctx;
  }

  function stopPcm() {
    if (pcm.endTimer) { clearTimeout(pcm.endTimer); pcm.endTimer = null; }
    for (var i = 0; i < pcm.sources.length; i += 1) {
      try { pcm.sources[i].stop(); } catch (e) { /* ignore */ }
    }
    pcm.sources = [];
    try { if (pcm.gain) pcm.gain.disconnect(); } catch (e) { /* ignore */ }
    pcm.gain = null;
    pcm.nextTime = 0;
    pcm.active = false;
  }

  function pcmBegin(volume) {
    stopPcm();
    var ctx = ensurePcmCtx();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(function () { /* ignore */ });
    pcm.gain = ctx.createGain();
    var vol = Number(volume);
    pcm.gain.gain.value = Number.isFinite(vol) ? Math.max(0, Math.min(1, vol / 100)) : 1;
    pcm.gain.connect(ctx.destination);
    pcm.nextTime = ctx.currentTime + 0.06;
    pcm.active = true;
    reportSpeechPhase('start');
  }

  function pcmPush(b64, sampleRate, rate) {
    var ctx = ensurePcmCtx();
    if (!ctx || !pcm.gain) return;
    var bytes = toBytes(b64);
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var count = Math.floor(bytes.byteLength / 2);
    if (!count) return;
    var buffer = ctx.createBuffer(1, count, sampleRate || 24000);
    var channel = buffer.getChannelData(0);
    for (var i = 0; i < count; i += 1) channel[i] = view.getInt16(i * 2, true) / 32768;
    var src = ctx.createBufferSource();
    src.buffer = buffer;
    var speed = Number(rate);
    if (!Number.isFinite(speed) || speed <= 0) speed = 1;
    try { src.playbackRate.value = speed; } catch (e) { /* ignore */ }
    src.connect(pcm.gain);
    var startAt = Math.max(pcm.nextTime, ctx.currentTime + 0.02);
    src.start(startAt);
    pcm.nextTime = startAt + buffer.duration / speed;
    pcm.sources.push(src);
    src.onended = function () {
      var idx = pcm.sources.indexOf(src);
      if (idx >= 0) pcm.sources.splice(idx, 1);
    };
    if (pcm.endTimer) clearTimeout(pcm.endTimer);
    var remainMs = Math.max(0, (pcm.nextTime - ctx.currentTime) * 1000);
    pcm.endTimer = setTimeout(function () {
      if (pcm.active) {
        pcm.active = false;
        reportSpeechPhase('end');
      }
    }, remainMs + 200);
  }
  function onSpeakAudio(payload) {
    if (!payload) return;
    if (payload.phase === 'begin') {
      stopActive();
      stopPcm();
      utterance = { text: payload.text || '', reported: false };
      return;
    }
    if (payload.phase === 'audio') {
      if (payload.streaming && payload.pcm) {
        if (!pcm.active) pcmBegin(payload.volume);
        pcmPush(payload.pcm, payload.sampleRate, payload.rate);
        return;
      }
      queue.push(payload);
      playNext();
    }
  }

  if (window.petBridge && typeof window.petBridge.onSpeakAudio === 'function') {
    window.petBridge.onSpeakAudio(onSpeakAudio);
  }
})();
// 收起说话气泡（POST /bubble/clear 的落点）。**只动气泡**：正在播的动画、余额气泡、
// 工作状态气泡都不碰——气泡与动作是两把锁、分别释放（issue #122 第 5 条）。
// 与浏览器端 clearWhisperBubble 同一语义。
PetSprite.prototype.clearWhisper = function clearWhisper() {
  if (this.whisperTimer !== null) window.clearTimeout(this.whisperTimer);
  this.whisperTimer = null;
  this.whisperOn = false;
  this.whisperView = null;
  this.whisperImage = '';
  this.whisperUrl = '';
  this.renderBubble();
};

// 碎碎念展示（本宠物）：随机抽 events.whisper 动画 + 弹文本气泡（与余额同一套定时语义）
// image：host 随机抽定的配图名称（未开配图/池为空则空串，与浏览器端同一契约）
// url：配图的另一种形态——第三方自带的完整地址（POST /broadcast 的 url 参数，issue #122 第 1 条）。
//   与 image **二选一**（host 判定层保证），由字段名区分，不靠嗅探。
// duration / anim：POST /broadcast 的两个新参数（issue #122 第 5 条）。两者**互相独立**：
//   - anim === false 时整段跳过动画联动——不查池、不换源，也不 stopMove()
//     （stopMove 属于"开始播这段动画"的一部分，不是弹气泡的副作用）。
//     于是配置里缺 events.whisper 时，只弹气泡这条路照样走得通。
//   - duration === 0 表示"这一条不显示"：**不动当前已在显示的气泡**
//     （要收起它请用 POST /bubble/clear，两件事不重叠）。
PetSprite.prototype.showWhisper = function showWhisper(text, image, url, duration, anim) {
  let name = null;
  if (anim !== false) {
    const pool = this.animations.events?.whisper;
    if (!pool || pool.length === 0) {
      console.error('[dsh-pet] 配置缺少 animations.events.whisper，无法播放碎碎念动画');
      return;
    }
    // 整池随机抽 1 槽（避开当前正播动画，避免连续重复）；槽位若为数组候选再档内随机（与浏览器一致）
    name = S.pickSlot(S.pick(pool, this.anim), this.anim);
  }
  console.log(
    '[dsh-pet] ' +
      new Date().toTimeString().slice(0, 8) +
      ' whisper pet=' +
      this.pet.id +
      (name === null ? ' （不联动动画）' : ' -> [' + name + ']') +
      ' 「' +
      text +
      '」' +
      (image ? ' [' + image + ']' : ''),
  );
  // 先起动画：它与气泡时长是两个独立参数（duration=0 时动画照播、只是不弹泡）
  if (name !== null) {
    this.stopMove();
    this.playOnce(name);
  }
  if (duration === 0) return;
  this.whisperOn = true;
  this.whisperView = S.whisperBubbleView({ ok: true, text, ts: 0 });
  speakPetVoice(text, this.pet.id); // dsh-pet-voice
  this.whisperImage = typeof image === 'string' ? image : '';
  this.whisperUrl = typeof url === 'string' ? url : '';
  this.renderBubble();
  // 气泡定时消失（与动画解耦，与余额同一语义；重复触发先清旧定时器）
  if (this.whisperTimer !== null) window.clearTimeout(this.whisperTimer);
  this.whisperTimer = window.setTimeout(() => {
    this.whisperOn = false;
    this.renderBubble();
  }, duration ?? BUBBLE_DURATION_MS);
};

// 余额展示（气泡 + 档位动画）：周期轮询与菜单点播共用同一展示路径，视觉/行为严格一致。
// 两条门控分得很清楚：
//  - 弹气泡：手动请求（manual）**无条件**弹——用户问了就得有答复，哪怕这只宠物关了 balanceEnabled、
//    哪怕服务商没有百分比语义（纯余额金额也照样显示）；自动轮询则要求有百分比依据。
//  - 档位动画：只属于启用余额的宠物，且要有百分比依据（关掉开关的宠物不该因为被点一次菜单就突然演一遍）。
PetSprite.prototype.showBalanceNow = function showBalanceNow(state, manual) {
  if (!state || !state.ok) return;
  const p = S.balancePercent(state);
  if (!manual && p === undefined) return; // 自动轮询没有百分比语义：没有档位依据，不弹（手动仍要给答复）
  this.bubbleOn = true;
  this.balanceWrap = false; // 正常余额气泡用常规尺寸，别继承上一次文字说明的紧凑变体
  this.balanceView = S.balanceBubbleView(state);
  this.balanceState = state; // 展开态要拿完整读数现算三窗口行（balanceView 只是收起态那两行）
  this.balanceExpanded = false; // 新一轮查询一律从收起态开始（与浏览器一致）
  this.renderBubble();
  // 气泡 10s 定时消失（与动画解耦：即使动画被点击/拖拽打断，气泡也按时收起；重复触发先清旧定时器）
  if (this.bubbleTimer !== null) window.clearTimeout(this.bubbleTimer);
  this.bubbleTimer = window.setTimeout(() => {
    this.bubbleOn = false;
    this.renderBubble();
  }, BUBBLE_DURATION_MS);
  // 档位动画：开关关闭的宠物不演；没有百分比语义（纯余额金额）也没有档位可映射
  if (!this.pet.balanceEnabled) return;
  if (p === undefined) return;
  const pool = this.animations.events?.balance;
  if (!pool || pool.length === 0) {
    console.error('[dsh-pet] 配置缺少 animations.events.balance，无法播放余额事件动画');
    return;
  }
  const idx = S.balanceEventIndex(p);
  const slot = pool[idx];
  if (!slot) {
    console.error('[dsh-pet] balance 档位索引越界：p=' + p + ' idx=' + idx);
    return;
  }
  const name = S.pickSlot(slot, this.anim); // 数组槽位档内随机抽 1，且避开当前正播动画（避免连续重复，与浏览器一致）
  this.stopMove();
  this.playOnce(name);
};

// 点余额气泡：展开/收起三窗口完整读数（与浏览器 src/client/bubble.ts 同一套语义）。
// 两件事一起做：
//  - 淡出 → 换内容 → 淡入：先在 .is-fading 里把 opacity 降到 0，250ms 后才重绘内容，
//    否则内容会在半透明时被替换 = 看得见的硬切；
//  - 重置 10s 气泡定时器：不重置的话，第 8 秒才点开就只剩 2 秒，"看完整信息"这个目的就落空了。
// 命中区由 renderBubble 末尾的 syncInputBusy() 重报（is-clickable 变化会连带控件矩形变化）。
PetSprite.prototype.toggleBalanceDetail = function toggleBalanceDetail() {
  if (!this.balanceClickable()) return;
  this.balanceExpanded = !this.balanceExpanded;
  this.bubble.classList.add('is-fading');
  if (this.balanceFadeTimer !== null) window.clearTimeout(this.balanceFadeTimer);
  this.balanceFadeTimer = window.setTimeout(() => {
    this.balanceFadeTimer = null;
    this.bubble.classList.remove('is-fading');
    this.renderBubble(); // 重绘内容 + 重报控件矩形（展开态宽度变了，矩形也得跟着变）
  }, BALANCE_FADE_MS);
  if (this.bubbleTimer !== null) window.clearTimeout(this.bubbleTimer);
  this.bubbleTimer = window.setTimeout(() => {
    this.bubbleOn = false;
    this.renderBubble();
  }, BUBBLE_DURATION_MS);
};

// ---------- 轮询组装（容器统一拉取/触发，与浏览器 PetMulti 同一套路径；boot 成功后调用） ----------

// 余额不可用 → 文字说明气泡（周期轮询与手动 /balance 触发共用这一条路径；判定在 shared，与浏览器同一份）：
// explicit=true（手动触发）一律弹——用户问了就该有答复，包括"服务商不支持"这件事；
// 自动轮询仅在原因（含服务商）变化时弹一次，避免每 30 分钟反复刷同一句话。
function applyBalanceNotice(state, explicit) {
  const notice = S.decideBalanceNotice(state, balanceNoticeKey, explicit);
  balanceNoticeKey = notice.key;
  if (notice.show) for (const s of sprites) s.showBalanceNotice(state, explicit);
  // 未登记服务商是配置事实（已由气泡说明），不再刷 console；其余原因照旧显式报错，绝不伪造余额
  if (state.reason !== 'unsupported') {
    console.error('[dsh-pet] 余额查询失败 reason=' + state.reason + (state.message ? ' ' + state.message : ''));
  }
}

// ---------- 统一轮询（GET /state，长轮询）：与浏览器同一份数据来源与渲染入口 ----------
// 每个叶子 = { counter, data }：首拉只记基线（不渲染），之后 counter 变了才渲染。
// 各功能逐个接入，旧的独立轮询循环随迁随删。
let stateBaseline = null;
/** 我手里这份 S 的版本号（undefined = 首拉，不带参数 → 立刻拿全量） */
let stateSince;
/** 宿主支持长轮询吗？响应带 counter = 支持；不带 = 老宿主（会立刻返回全量，必须退避） */
let stateLongPoll = true;

/** 余额叶子 → 展示（成功播档位动画 + 气泡；不可用按 shared 判定弹文字说明） */
function applyBalanceLeaf(leaf) {
  const hit = S.readBalance(leaf);
  if (!hit) return;
  balance = hit.state;
  window.__dshPetDebug.lastBalanceOk = hit.state && hit.state.ok === true;
  if (hit.state.ok) {
    balanceTick++;
    for (const s of sprites) s.onBalanceTick(hit.state, balanceTick, hit.manual);
  } else {
    // 不可用：manual（用户主动要的）一律弹，周期刷新只在原因变化时弹一次
    applyBalanceNotice(hit.state, hit.manual);
  }
}

/** 说话叶子 → 对应宠物播说话动画 + 气泡（碎碎念/命令气泡/对话回复/清空四合一）。
 *  `kind: 'clear'`（POST /bubble/clear）= 收起气泡；其余 = 弹一个气泡。
 *  petId 由路径解析出来（pets.<id>.say）；本窗口只装一只宠物，按 id 命中即可。 */
function applySayLeaf(petId, leaf) {
  const said = S.readSay(leaf);
  if (!said) return;
  for (const s of sprites) {
    if (s.pet.id !== petId) continue;
    if (said.kind === 'clear') s.clearWhisper();
    else s.showWhisper(said.text, said.image, said.url, said.duration, said.anim);
  }
}

/** 工作状态叶子 → 各宠物切档位动画 + 气泡（含回到空闲：state=null 用于收起常驻气泡） */
function applyWorkStatusLeaf(leaf) {
  const snap = S.toWorkStatus(leaf.data);
  if (!snap) return;
  workTick++;
  for (const s of sprites) s.onWorkTick(snap, workTick);
}

/** 点播动画叶子 → 对应宠物播该动画（其他插件经 POST /anim 写进 S）。
 *  两种形态（issue #122 第 1 条）：
 *    name = 池内名字，复用**右键菜单同一个处理函数** onMenuAction，所以镜像修正 / 移动类走真实
 *      位移 / 其余播一遍的语义与菜单点一下完全一致，这里不重写一遍；
 *    url  = 第三方自带的完整地址，**不走 onMenuAction**（裸地址没有菜单语义），只换源播一次。
 *  `facing`（可选）= 调用方显式指定的朝向：**换源之前**赋给 sprite——switchTo 是在 onReady 里按
 *  this.facing 贴 scaleX(-1) 的，晚一步就赶不上这一趟。没给就一个字都不动（保持宠物当前朝向，
 *  而不是回落 left）；给了就跳过"文字类动画点播前强制朝左"那条修正（显式值优先）。
 *  petId 由路径解析出来（pets.<id>.anim）；本窗口只装一只宠物，按 id 命中即可。 */
function applyAnimLeaf(petId, leaf) {
  const hit = S.readAnim(leaf);
  if (!hit) return;
  for (const s of sprites) {
    if (s.pet.id !== petId) continue;
    const explicitFacing = hit.facing !== undefined;
    if (explicitFacing) s.facing = hit.facing; // 必须在换源前：switchTo 里按它贴 scaleX(-1)
    if (hit.url !== undefined) s.playUrlOnce(hit.url, hit.playbackId);
    else if (hit.name !== undefined)
      s.onMenuAction({ label: hit.name, anim: hit.name, playbackId: hit.playbackId }, explicitFacing);
  }
}

/** 位置指令叶子 → 对应宠物挪过去（其他插件经 POST /position 写进 S）。
 *  复用 sprite.moveToCenter（instant / spring / line 三条路都在那儿），与 /anim 同一族：只分发，
 *  不重写运动学。petId 由路径解析出来（pets.<id>.position）；本窗口只装一只宠物，按 id 命中即可。 */
function applyPositionLeaf(petId, leaf) {
  const hit = S.readPosition(leaf);
  if (!hit) return;
  for (const s of sprites) {
    if (s.pet.id === petId) s.moveToCenter(hit.x, hit.y, hit.mode, hit.duration);
  }
}

/** 抛掷指令叶子 → 对应宠物按给定角度/力度飞出去（其他插件经 POST /throw 写进 S）。
 *  初速换算在 shared（S.throwVelocity），下游全是既有抛掷物理（重力/反弹/摩擦/落地 Q 弹）。 */
function applyThrowLeaf(petId, leaf) {
  const hit = S.readThrow(leaf);
  if (!hit) return;
  for (const s of sprites) {
    if (s.pet.id === petId) s.throwWith(hit.angle, hit.power);
  }
}

/** 占用锁叶子 → 对应宠物冻结 / 解冻（其他插件经 POST /lock 写进 S，issue #122 第 4 项）。
 *  与上面四个**指令**不同，这是**状态**：sprite 读它决定要不要冻结自己（随机链停、暂停自播、
 *  忽略自动来源），并按叶子里的 expiresAt **自己**定时解除——宿主侧过期是懒判的，不会推"锁没了"。
 *  petId 由路径解析（pets.<id>.lock）；本窗口只装一只宠物，按 id 命中即可。 */
function applyLockLeaf(petId, leaf) {
  const hit = S.readLock(leaf);
  if (!hit) return;
  for (const s of sprites) {
    if (s.pet.id === petId) s.setLock(hit);
  }
}

/** 第三方菜单快照叶子 → 灌进各宠物（右键菜单据此拼「更多」）。
 *  与上面那些"指令"不同，这是**当前状态**：注册/覆盖时写一次，所有窗口共用同一份快照。 */
function applyMenuLeaf(leaf) {
  const items = S.readMenuItems(leaf ? leaf.data : null);
  for (const s of sprites) s.menuItems = items;
}

/** 跑一拍 /state。返回 true = "按长轮询命中"（宿主支持长轮询，可以立刻再请求） */
async function pollStateOnce() {
  try {
    const s = await S.fetchState(
      STATE_URL,
      stateLongPoll && stateSince !== undefined ? { since: stateSince, timeoutMs: STATE_WAIT_MS } : undefined,
    );
    if (!s) return false;
    // 响应带 counter = 宿主支持长轮询；不带 = 老宿主（不认识 since/timeout，会立刻返回全量），
    // 这时必须退回固定间隔轮询，否则这个循环就是忙等。
    stateLongPoll = typeof s.counter === 'number';
    if (stateLongPoll) stateSince = s.counter;
    if (stateBaseline === null) {
      stateBaseline = S.flattenCounters(s); // 首拉：只记基线，不渲染（避免启动/重载时重放旧气泡）
      // 第三方菜单项是**当前状态**不是事件：首拉就要装上，否则 helper 重启后要等下次注册才出现
      applyMenuLeaf(s.sections ? s.sections.menu : null);
      return true;
    }
    for (const change of S.takeChanged(s, stateBaseline)) {
      if (change.leaf.data === null) continue;
      if (change.path === 'sections.balance') applyBalanceLeaf(change.leaf);
      else if (change.path === 'sections.workStatus') applyWorkStatusLeaf(change.leaf);
      else if (change.path === 'sections.menu') applyMenuLeaf(change.leaf);
      else if (change.path.startsWith('pets.') && change.path.endsWith('.say')) {
        // 宠物 id **允许含点号**：按前缀/后缀切片，绝不 split('.')
        applySayLeaf(change.path.slice('pets.'.length, -'.say'.length), change.leaf);
      } else if (change.path.startsWith('pets.') && change.path.endsWith('.anim')) {
        // 点播动画：同样按前缀/后缀切片（counter 每次写入都递增，连点两次也会分发两次）
        applyAnimLeaf(change.path.slice('pets.'.length, -'.anim'.length), change.leaf);
      } else if (change.path.startsWith('pets.') && change.path.endsWith('.position')) {
        // 位置指令：同样按前缀/后缀切片，绝不 split('.')
        applyPositionLeaf(change.path.slice('pets.'.length, -'.position'.length), change.leaf);
      } else if (change.path.startsWith('pets.') && change.path.endsWith('.throw')) {
        // 抛掷指令：同上
        applyThrowLeaf(change.path.slice('pets.'.length, -'.throw'.length), change.leaf);
      } else if (change.path.startsWith('pets.') && change.path.endsWith('.lock')) {
        // 占用锁：同上切片，绝不 split('.')。它是**状态**不是指令（见 applyLockLeaf）
        applyLockLeaf(change.path.slice('pets.'.length, -'.lock'.length), change.leaf);
      }
    }
    return true;
  } catch {
    /* 轻量轮询失败静默：下一拍再试 */
    return false;
  }
}

function startLoops() {
  if (loopsStarted) return;
  loopsStarted = true;

  // 统一轮询：**自调度长轮询**（请求 → 处理 → 立刻再请求）。宿主在版本没变时挂起，所以
  // 空闲时是 1 请求/秒（与改造前一致），叶子一变立刻收到——不需要"前端动作后叫醒一拍"了
  // （动作端点都会写叶子 → 版本变 → 挂着的这一拍自己就返回）。本窗口只装一只宠物，
  // 所以每个窗口各跑一份；全局计数器意味着任意写入会唤醒所有窗口（有意为之，见 host ./state）。
  const stateLoop = async () => {
    const hit = await pollStateOnce();
    setTimeout(() => void stateLoop(), hit && stateLongPoll ? 0 : 1000);
  };
  void stateLoop();
}
