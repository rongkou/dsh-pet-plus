'use strict';
/**
 * 情绪模块 HTTP 服务。
 *
 * 启动：node emotion-service.js
 * 接口：
 *   POST /emotion/classify  {"text"} -> {ok,emotion,score,elapsedMs}
 *   POST /emotion/observe   {"text"} -> {ok,emotion,score,state,anim}
 *   GET  /emotion/state              -> {ok,current,scores,updatedAt,shifts,decayed}
 *   GET  /emotion/pick?kind=anim|meme[&emotion=X][&key=Y]
 *                                    -> {ok,kind,emotion,name,poolSize,explicit}（只挑素材，不改状态）
 *   POST /emotion/reset              -> {ok,...新状态}
 *   GET  /health                     -> {ok,ready,port,pluginPort,uptimeSec,...}
 *
 * fail-open：插件不可用不影响 classify/observe 的正常返回。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const CONFIG_PATH = path.join(ROOT, 'config.json');

/**
 * 包内默认资源位置（全部以 __dirname 为根，**不依赖 D 盘任何目录**）。
 * 三个 *Path 配置写成空字符串即表示「用这里」。用户写非空绝对路径则按其生效（便于自备模型）。
 */
const DEFAULT_PATHS = {
  modelPath: path.join(ROOT, 'model', 'bge-small-zh-emotion.onnx'),
  vocabPath: path.join(ROOT, 'model', 'vocab.txt'),
  ortPath: path.join(ROOT, 'node_modules', 'onnxruntime-node'),
};

const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  port: 7788,
  modelPath: '',
  vocabPath: '',
  ortPath: '',
  maxLength: 64,
  confidenceThreshold: 0.4,
  halfLifeHours: 0.5,
  neutralRatio: 1.15,
  scoreSharpness: 2,
  animEnabled: true,
  animTimeoutMs: 3000,
  classifyTimeoutMs: 5000,
  pluginPort: null,
  pluginPorts: [3668, 13878, 8271, 4602],
  logMaxBytes: 1048576,
};

const { createLogger } = require(path.join(ROOT, 'lib', 'logger.js'));
const { createDetector } = require(path.join(ROOT, 'lib', 'detector.js'));
const { createAnimClient } = require(path.join(ROOT, 'lib', 'anim-client.js'));
const { EmotionState } = require(path.join(ROOT, 'lib', 'state.js'));
const { LABELS } = require(path.join(ROOT, 'lib', 'anchors.js'));
const {
  ANIM_BY_EMOTION,
  MEME_BY_EMOTION,
  pickFrom,
  poolSize,
} = require(path.join(ROOT, 'lib', 'materials.js'));

/**
 * 空/缺失的路径配置 -> 包内默认值。
 * 只改路径三项，其余配置原样透传；绝不静默改写磁盘上的 config.json。
 */
function resolvePaths(config, log) {
  const out = { ...config };
  for (const key of Object.keys(DEFAULT_PATHS)) {
    const raw = config[key];
    const isEmpty = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
    if (isEmpty) {
      out[key] = DEFAULT_PATHS[key];
      if (log) log('INFO', key + ' 未配置，使用包内默认：' + DEFAULT_PATHS[key]);
      continue;
    }
    if (typeof raw !== 'string') {
      out[key] = DEFAULT_PATHS[key];
      if (log) log('WARN', key + ' 不是字符串，已回落包内默认：' + DEFAULT_PATHS[key]);
      continue;
    }
    out[key] = raw;
  }
  return out;
}

function loadConfig(log) {
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf8');
      if (log) log('WARN', 'config.json 缺失，已写出内置默认配置');
      return { ...DEFAULT_CONFIG };
    }
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const obj = JSON.parse(raw);
    return { ...DEFAULT_CONFIG, ...obj };
  } catch (e) {
    if (log) log('ERROR', 'config.json 解析失败，使用内置默认值：' + e.message);
    return { ...DEFAULT_CONFIG };
  }
}

function writePid(pid) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'service.pid'), String(pid), 'utf8');
  } catch (_) { /* ignore */ }
}

function removePidIfMine() {
  try {
    const f = path.join(DATA_DIR, 'service.pid');
    if (!fs.existsSync(f)) return;
    const cur = fs.readFileSync(f, 'utf8').trim();
    if (cur === String(process.pid)) fs.rmSync(f, { force: true });
  } catch (_) { /* ignore */ }
}

/** 带超时地等一个 promise，超时返回 fallback（不 throw） */
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(fallback);
    }, Math.max(1, ms));
    if (t.unref) t.unref();
    promise.then(
      (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } },
      (e) => { if (!done) { done = true; clearTimeout(t); resolve({ __error: e }); } },
    );
  });
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  cors(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > limit) {
        aborted = true;
        resolve({ ok: false, reason: 'too-large' });
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      resolve({ ok: true, text: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', (e) => {
      if (aborted) return;
      aborted = true;
      resolve({ ok: false, reason: 'read-error:' + e.message });
    });
  });
}

async function main() {
  const boot0 = Date.now();
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) { /* ignore */ }

  const cfgPeek = loadConfig(null);
  const log = createLogger(DATA_DIR, { logMaxBytes: cfgPeek.logMaxBytes });
  const config = resolvePaths(loadConfig((lv, m) => log.log(lv, m)), (lv, m) => log.log(lv, m));
  const L = {
    info: (m) => log.info(m),
    warn: (m) => log.warn(m),
    error: (m) => log.error(m),
    log: (lv, m) => log.log(lv, m),
  };

  L.info('=== emotion-service 启动 ===');
  L.info('node=' + process.version + ' cwd=' + process.cwd() + ' pid=' + process.pid);
  L.info('config: port=' + config.port + ' maxLen=' + config.maxLength
    + ' threshold=' + config.confidenceThreshold + ' halfLife=' + config.halfLifeHours
    + 'h neutralRatio=' + config.neutralRatio + ' sharpness=' + config.scoreSharpness
    + ' pluginPorts=' + JSON.stringify(config.pluginPorts));

  // ---- 模型 ----
  let detector = null;
  try {
    detector = await createDetector(config);
    L.info('模型加载完成 loadMs=' + detector.stats.loadMs
      + ' 输入=' + detector.session.inputNames.join(',')
      + ' 输出=' + detector.session.outputNames.join(',')
      + ' vocab=' + detector.stats.vocabSize + ' maxWordLen=' + detector.stats.maxWordLen);
    L.info('锚句向量完成 anchorMs=' + detector.stats.anchorMs + ' 条数=' + detector.stats.anchorCount
      + ' dim=' + detector.stats.dim);
  } catch (e) {
    L.error('模型/词表加载失败，服务进入降级（仅能读状态）：' + e.message);
    detector = null;
  }

  // ---- 状态 ----
  const state = new EmotionState({ ...config, log: (lv, m) => log.log(lv, m) }, DATA_DIR);
  L.info('状态加载完成 current=' + state.data.current + ' updatedAt=' + state.data.updatedAt + ' shifts=' + state.data.shifts);

  // ---- 动画客户端 ----
  const anim = await createAnimClient(config, (lv, m) => log.log(lv, m));
  let pluginPort = null;
  // ---- 端口来源（只新增，供 /health 诊断）：记下探测到的端口是怎么来的，不介入探测过程 ----
  let lastPortSource = '';
  // 判据与 anim-client 的探测优先级同序：① 手动配置 → ② 环境变量 → ④ 候选列表 → ③ 父进程监听（兜底）。
  // 说明：父进程端口若恰好也在候选列表里，会被记为「候选列表」，此字段只作诊断参考，不参与任何判定。
  function pluginPortSourceOf(p) {
    if (!p) return 'none';
    const explicit = Number(config.pluginPort);
    if (Number.isInteger(explicit) && explicit > 0 && Number(p) === explicit) return '手动配置';
    try {
      const pl = Number(new URL(String(process.env.DSH_WEB_URL || '')).port);
      if (Number.isInteger(pl) && pl > 0 && pl === Number(p)) return '环境变量';
    } catch (_) { /* ignore */ }
    if (Array.isArray(config.pluginPorts) && config.pluginPorts.map(Number).includes(Number(p))) return '候选列表';
    return '父进程监听';
  }
  try {
    pluginPort = await withTimeout(anim.discoverPort(true), 6000, null);
  } catch (_) { pluginPort = null; }
  if (pluginPort) {
    lastPortSource = pluginPortSourceOf(pluginPort);
    L.info('插件端口探测成功 pluginPort=' + pluginPort);
  } else {
    const triedReal = (anim.lastDiscover && Array.isArray(anim.lastDiscover.tried)) ? anim.lastDiscover.tried : [];
    L.warn('插件端口探测失败（classify/observe 仍可用，anim 将返回 ok:false）tried='
      + JSON.stringify(triedReal)
      + ' 候选=' + JSON.stringify(config.pluginPorts)
      + (config.pluginPort ? ' explicit=' + config.pluginPort : ''));
  }

  // ---- HTTP 服务 ----
  const startedAt = Date.now();

  async function handleClassify(req, res) {
    const t0 = Date.now();
    if (!detector) return sendJson(res, 503, { ok: false, error: 'model-not-ready' });
    const body = await readBody(req);
    if (!body.ok) return sendJson(res, 400, { ok: false, error: body.reason });
    let parsed;
    try { parsed = JSON.parse(body.text); } catch (_) { return sendJson(res, 400, { ok: false, error: 'invalid json' }); }
    const text = parsed && parsed.text;
    if (typeof text !== 'string' || !text.trim()) return sendJson(res, 400, { ok: false, error: 'text required' });
    const r = await withTimeout(detector.classify(text), config.classifyTimeoutMs, { __timeout: true });
    if (r && r.__timeout) {
      L.warn('classify 超时 ' + config.classifyTimeoutMs + 'ms text=' + text.slice(0, 40));
      return sendJson(res, 200, { ok: false, emotion: '中性', score: 0, elapsedMs: Date.now() - t0, error: 'classify-timeout' });
    }
    if (r && r.__error) {
      L.error('classify 异常：' + r.__error.message);
      return sendJson(res, 200, { ok: false, emotion: '中性', score: 0, elapsedMs: Date.now() - t0, error: 'classify-error' });
    }
    return sendJson(res, 200, {
      ok: true, emotion: r.emotion, score: r.score,
      elapsedMs: Date.now() - t0,
      classScores: r.classScores,
    });
  }

  async function handleObserve(req, res) {
    const t0 = Date.now();
    if (!detector) return sendJson(res, 503, { ok: false, error: 'model-not-ready' });
    const body = await readBody(req);
    if (!body.ok) return sendJson(res, 400, { ok: false, error: body.reason });
    let parsed;
    try { parsed = JSON.parse(body.text); } catch (_) { return sendJson(res, 400, { ok: false, error: 'invalid json' }); }
    const text = parsed && parsed.text;
    if (typeof text !== 'string' || !text.trim()) return sendJson(res, 400, { ok: false, error: 'text required' });

    const r = await withTimeout(detector.classify(text), config.classifyTimeoutMs, { __timeout: true });
    if (r && (r.__timeout || r.__error)) {
      L.warn('observe 分类失败，anim 跳过：' + (r.__timeout ? 'timeout' : r.__error.message));
      return sendJson(res, 200, {
        ok: false, error: r.__timeout ? 'classify-timeout' : 'classify-error',
        emotion: '中性', score: 0, elapsedMs: Date.now() - t0,
        state: state.snapshot(), anim: { ok: false, reason: r.__timeout ? 'classify-timeout' : 'classify-error' },
      });
    }

    const snap = state.observe(r);
    const animRes = await withTimeout(anim.play(r.emotion), config.animTimeoutMs + 500, { ok: false, reason: 'anim-timeout' });
    L.info('observe emotion=' + r.emotion + ' score=' + r.score + ' current=' + snap.current
      + ' anim=' + JSON.stringify(animRes) + ' ms=' + (Date.now() - t0));
    return sendJson(res, 200, {
      ok: true,
      emotion: r.emotion,
      score: r.score,
      elapsedMs: Date.now() - t0,
      classScores: r.classScores,
      state: snap,
      anim: animRes,
    });
  }

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://' + (req.headers.host || '127.0.0.1')); } catch (_) { url = null; }
    const pathname = url ? url.pathname.replace(/\/+$/, '') || '/' : '/';
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      cors(res);
      res.writeHead(204);
      res.end();
      return;
    }

    const routes = {
      '/emotion/classify': { method: 'POST', fn: handleClassify },
      '/emotion/observe': { method: 'POST', fn: handleObserve },
      '/emotion/state': { method: 'GET', fn: handleState },
      '/emotion/pick': { method: 'GET', fn: handlePick },
      '/emotion/reset': { method: 'POST', fn: handleReset },
      '/health': { method: 'GET', fn: handleHealth },
    };
    const route = routes[pathname];
    if (!route) {
      L.warn('404 ' + method + ' ' + pathname);
      return sendJson(res, 404, { ok: false, error: 'not found', path: pathname });
    }
    if (route.method !== method) {
      return sendJson(res, 405, { ok: false, error: 'method not allowed', allow: route.method });
    }
    Promise.resolve()
      .then(() => route.fn(req, res, url ? url.searchParams : new URLSearchParams()))
      .catch((e) => {
        L.error('handler 异常 ' + pathname + '：' + (e && e.stack ? e.stack : e));
        try { if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' }); else res.end(); } catch (_) { /* ignore */ }
      });
  });

  function handleState(req, res) {
    const snap = state.snapshot();
    return sendJson(res, 200, {
      ok: true,
      current: snap.current,
      scores: snap.scores,
      updatedAt: snap.updatedAt,
      shifts: snap.shifts,
      decayed: true,
      storedCurrent: snap.storedCurrent,
      dominance: snap.dominance,
      elapsedHours: snap.elapsedHours,
    });
  }

  function handleReset(req, res) {
    const snap = state.reset();
    L.info('reset 完成 current=' + snap.current);
    return sendJson(res, 200, {
      ok: true, current: snap.current, scores: snap.scores,
      updatedAt: snap.updatedAt, shifts: snap.shifts, decayed: true,
    });
  }

  /**
   * GET /emotion/pick?kind=anim|meme[&emotion=X][&key=Y]
   *
   * 只挑素材，**绝不改动情绪状态**（不写 emotion.json）。
   * emotion 省略 -> 用当前情绪状态；key 省略 -> kind+':'+emotion（不同情绪各自独立去重）。
   * 池子取全量素材表（lib/materials.js）。
   */
  function handlePick(req, res, query) {
    const kind = (query.get('kind') || '').trim();
    if (kind !== 'anim' && kind !== 'meme') {
      return sendJson(res, 400, { ok: false, error: 'kind 必须是 anim 或 meme' });
    }

    const table = kind === 'anim' ? ANIM_BY_EMOTION : MEME_BY_EMOTION;
    const rawEmotion = (query.get('emotion') || '').trim();
    const explicit = rawEmotion !== '';
    const emotion = explicit ? rawEmotion : state.snapshot().current;

    if (!Object.prototype.hasOwnProperty.call(table, emotion)) {
      return sendJson(res, 400, {
        ok: false, error: '未知情绪：' + emotion + '（可选：' + LABELS.join('/') + '）',
      });
    }
    const pool = table[emotion];
    if (poolSize(pool) === 0) {
      return sendJson(res, 404, { ok: false, error: '该情绪的素材池是空的' });
    }

    const key = (query.get('key') || '').trim() || (kind + ':' + emotion);
    const name = pickFrom(pool, key);
    if (!name) return sendJson(res, 404, { ok: false, error: '该情绪的素材池是空的' });

    L.info('pick kind=' + kind + ' emotion=' + emotion + ' name=' + name
      + ' pool=' + pool.length + ' explicit=' + explicit + ' key=' + key);
    return sendJson(res, 200, {
      ok: true, kind, emotion, name,
      poolSize: pool.length,
      explicit,
    });
  }

  function handleHealth(req, res) {
    return sendJson(res, 200, {
      ok: true,
      ready: !!detector,
      port: config.port,
      pluginPort: anim.port || pluginPort || null,
      pluginPortSource: lastPortSource || 'none',
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      modelLoadMs: detector ? detector.stats.loadMs : null,
      anchorMs: detector ? detector.stats.anchorMs : null,
      avgInferMs: detector ? detector.stats.avgInferMs : null,
      animEnabled: anim.enabled(),
      memMB: Math.round(process.memoryUsage().rss / 1048576),
    });
  }

  server.on('error', (e) => {
    L.error('HTTP 服务错误：' + e.message);
    if (e.code === 'EADDRINUSE') {
      L.error('端口 ' + config.port + ' 被占用，退出');
      process.exit(2);
    }
  });

  await new Promise((resolve) => server.listen(config.port, config.host, resolve));
  L.info('HTTP 监听 ' + config.host + ':' + config.port + ' 启动总耗时=' + (Date.now() - boot0) + 'ms');
  writePid(process.pid);

  let shuttingDown = false;
  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    L.info('收到 ' + sig + '，准备退出');
    removePidIfMine();
    try { server.close(); } catch (_) { /* ignore */ }
    setTimeout(() => process.exit(0), 150);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (e) => {
    L.error('uncaughtException：' + (e && e.stack ? e.stack : e));
    removePidIfMine();
    process.exit(1);
  });
  process.on('unhandledRejection', (e) => {
    L.error('unhandledRejection：' + (e && e.message ? e.message : String(e)));
  });
}

main().catch((e) => {
  try { process.stderr.write('[FATAL] ' + (e && e.stack ? e.stack : e) + '\n'); } catch (_) { /* ignore */ }
  process.exit(1);
});
