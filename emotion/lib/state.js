'use strict';
/**
 * 情绪状态：+ 时间衰减（读取时计算，绝不写回）+ 归一化 + 中性回落判定。
 *
 * 落盘结构 data/emotion.json：
 *   { "current": "中性", "scores": {"开心":0.125, ...}, "updatedAt": 1796792684626, "shifts": 0 }
 */

const fs = require('fs');
const path = require('path');
const { LABELS } = require('./anchors');

const NEUTRAL = '中性';

function uniformScores() {
  const u = 1 / LABELS.length;
  const o = {};
  for (const l of LABELS) o[l] = u;
  return o;
}

class EmotionState {
  constructor(config = {}, dataDir) {
    this.config = config;
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'emotion.json');
    this.halfLifeHours = typeof config.halfLifeHours === 'number' && config.halfLifeHours > 0
      ? config.halfLifeHours : 0.5;
    this.neutralRatio = typeof config.neutralRatio === 'number' ? config.neutralRatio : 1.15;
    this.scoreSharpness = typeof config.scoreSharpness === 'number' && config.scoreSharpness > 0
      ? config.scoreSharpness : 2;
    this.log = typeof config.log === 'function' ? config.log : () => {};
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (_) { /* ignore */ }
    this._lastStatKey = null;
    this.data = this._load();
  }

  _fresh() {
    return { current: NEUTRAL, scores: uniformScores(), updatedAt: Date.now(), shifts: 0 };
  }

  /**
   * 外部改动指纹：mtimeMs + size。文件不存在/stat 抛错返回 null（静默）。
   */
  _statKey() {
    try {
      const st = fs.statSync(this.file);
      return st.mtimeMs + ':' + st.size;
    } catch (_) {
      return null;
    }
  }

  /**
   * 若磁盘上的 emotion.json 被外部改动过，则重新载入到内存。
   * 只在 snapshot()/observe() 入口调用一次 stat，无轮询、无定时器。
   * 任何异常都静默跳过，绝不抛。
   */
  _maybeReload() {
    try {
      const key = this._statKey();
      if (key === this._lastStatKey) return false;
      const before = this.data ? this.data.updatedAt : null;
      this.data = this._load(); // _load 内部会写回 _lastStatKey
      this.log('INFO', 'emotion.json 检测到外部改动，已重新载入（updatedAt ' + before
        + ' -> ' + this.data.updatedAt + '）');
      return true;
    } catch (_) {
      return false; // 静默：读不到就沿用内存状态
    }
  }

  _load() {
    // 先取指纹再读内容：保证 _lastStatKey 对应的是本次读到的这一版内容
    const key = this._statKey();
    const data = this._readAndParse();
    this._lastStatKey = key;
    return data;
  }

  _readAndParse() {
    try {
      if (!fs.existsSync(this.file)) return this._fresh();
      const raw = fs.readFileSync(this.file, 'utf8');
      const obj = JSON.parse(raw);
      const cur = typeof obj.current === 'string' && LABELS.includes(obj.current) ? obj.current : NEUTRAL;
      const scores = {};
      for (const l of LABELS) {
        const v = obj.scores && typeof obj.scores[l] === 'number' && isFinite(obj.scores[l]) ? obj.scores[l] : NaN;
        scores[l] = v;
      }
      let bad = Object.values(scores).some((v) => !isFinite(v));
      let sum = 0;
      if (!bad) { for (const l of LABELS) sum += scores[l]; if (!(sum > 0)) bad = true; }
      if (bad) {
        this.log('WARN', 'emotion.json scores 非法，已重建为均匀分布');
        return { current: cur, scores: uniformScores(), updatedAt: Number(obj.updatedAt) || Date.now(), shifts: Number(obj.shifts) || 0 };
      }
      for (const l of LABELS) scores[l] = scores[l] / sum;
      const updatedAt = Number(obj.updatedAt) > 0 ? Number(obj.updatedAt) : Date.now();
      return { current: cur, scores, updatedAt, shifts: Number(obj.shifts) || 0 };
    } catch (e) {
      this.log('ERROR', 'emotion.json 读取/解析失败，重建：' + e.message);
      return this._fresh();
    }
  }

  _atomicWrite(obj) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
      fs.renameSync(tmp, this.file);
      // 自己写完也要同步指纹，避免下一次 snapshot 触发一次多余 reload
      this._lastStatKey = this._statKey();
      return true;
    } catch (e) {
      this.log('ERROR', 'emotion.json 写入失败：' + e.message);
      return false;
    }
  }

  /** 衰减后的分数（归一化总和=1），不落盘 */
  _decayed() {
    const elapsedHours = Math.max(0, (Date.now() - this.data.updatedAt) / 3600000);
    const k = Math.pow(0.5, elapsedHours / this.halfLifeHours);
    const raw = {};
    let sum = 0;
    for (const l of LABELS) {
      const before = typeof this.data.scores[l] === 'number' ? this.data.scores[l] : 1 / LABELS.length;
      const after = 0.5 + (before - 0.5) * k;
      raw[l] = after;
      sum += after;
    }
    const scores = {};
    if (sum > 0) {
      for (const l of LABELS) scores[l] = raw[l] / sum;
    } else {
      for (const l of LABELS) scores[l] = 1 / LABELS.length;
    }
    return { scores, elapsedHours, factor: k };
  }

  /** 只读快照：含衰减，不含写盘 */
  snapshot() {
    this._maybeReload(); // 读之前先感知外部对 emotion.json 的改动
    const { scores, elapsedHours } = this._decayed();
    const uniform = 1 / LABELS.length;
    let max = -Infinity;
    for (const l of LABELS) if (scores[l] > max) max = scores[l];
    const dominance = uniform > 0 ? max / uniform : 1;
    const stored = this.data.current;
    const current = (stored === NEUTRAL || dominance < this.neutralRatio) ? NEUTRAL : stored;
    const rounded = {};
    for (const l of LABELS) rounded[l] = Math.round(scores[l] * 1e6) / 1e6;
    return {
      current,
      scores: rounded,
      updatedAt: this.data.updatedAt,
      shifts: this.data.shifts,
      decayed: true,
      storedCurrent: stored,
      dominance: Math.round(dominance * 1e4) / 1e4,
      elapsedHours: Math.round(elapsedHours * 1e4) / 1e4,
    };
  }

  /** 用分类结果更新状态并落盘 */
  observe(result) {
    this._maybeReload(); // 先对齐磁盘，避免外部改动被本次写入覆盖
    const classScores = (result && result.classScores) || {};
    const raw = {};
    let sum = 0;
    for (const l of LABELS) {
      let x = classScores[l];
      x = typeof x === 'number' && isFinite(x) ? Math.max(0, x) : 0;
      x = Math.pow(x, this.scoreSharpness);
      raw[l] = x;
      sum += x;
    }
    const scores = {};
    for (const l of LABELS) scores[l] = sum > 0 ? raw[l] / sum : 1 / LABELS.length;

    const emotion = result && LABELS.includes(result.emotion) ? result.emotion : NEUTRAL;
    const oldCurrent = this.data.current;
    const shifts = this.data.shifts + (oldCurrent !== emotion ? 1 : 0);

    this.data = { current: emotion, scores, updatedAt: Date.now(), shifts };
    this._atomicWrite(this.data);
    return this.snapshot();
  }

  reset() {
    this.data = { current: NEUTRAL, scores: uniformScores(), updatedAt: Date.now(), shifts: 0 };
    this._atomicWrite(this.data);
    return this.snapshot();
  }

  /** 仅供自测/调试：强制改写 updatedAt（仍不改公式，正常流程不会调用） */
  _debugSetUpdatedAt(ts) {
    this.data.updatedAt = ts;
    this._atomicWrite(this.data);
  }
}

module.exports = { EmotionState, NEUTRAL, uniformScores, LABELS };
