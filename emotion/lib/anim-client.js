'use strict';
/**
 * 动画客户端：用 node:http 手写 HTTP 请求，调用 dsh-chatting-pet 插件的动画接口。
 *
 * 铁律：任何异常/超时/非 2xx 都返回 {ok:false, reason}，绝不 throw，
 *       绝不阻塞调用方超过 animTimeoutMs。
 */

const http = require('http');
const { execFile } = require('child_process');
const { EMOTION_TO_ANIM } = require('./anchors');
const { pickFrom } = require('./materials.js');

const PET_PATH_PREFIX = '/dsh-pet-7340';
const DISCOVER_TIMEOUT_MS = 800;
const DISCOVER_BUDGET_MS = 5000;
const NETSTAT_TIMEOUT_MS = 3000;
const SURFACE_CACHE_MS = 60000;

/** 单次 HTTP 请求，Promise 永不会 reject */
function httpRequest(opts, bodyStr, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    let timer = null;
    const done = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (req) req.destroy(); } catch (_) { /* ignore */ }
      resolve(val);
    };
    try {
      const headers = { Accept: 'application/json' };
      let payload = null;
      if (bodyStr != null) {
        payload = Buffer.from(bodyStr, 'utf8');
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['Content-Length'] = payload.length;
      }
      timer = setTimeout(() => done({ ok: false, reason: 'timeout' }), Math.max(1, timeoutMs));
      if (timer.unref) timer.unref();
      req = http.request({ ...opts, headers }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= 4 * 1024 * 1024) chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (_) { /* 非 JSON 容忍 */ }
          done({ ok: true, status: res.statusCode, text, json });
        });
        res.on('error', (e) => done({ ok: false, reason: 'res-error:' + e.message }));
      });
      req.on('error', (e) => done({ ok: false, reason: 'req-error:' + (e.code || e.message) }));
      req.on('timeout', () => done({ ok: false, reason: 'req-timeout' }));
      if (payload) req.write(payload);
      req.end();
    } catch (e) {
      done({ ok: false, reason: 'throw:' + e.message });
    }
  });
}

async function createAnimClient(config = {}, log = () => {}) {
  const ports = Array.isArray(config.pluginPorts) && config.pluginPorts.length
    ? config.pluginPorts.slice()
    : [3668, 13878, 8271, 4602];
  const explicitPort = Number(config.pluginPort) > 0 ? Number(config.pluginPort) : null;
  const animTimeoutMs = Number(config.animTimeoutMs) > 0 ? Number(config.animTimeoutMs) : 3000;
  const host = '127.0.0.1';

  let portCache = explicitPort; // 命中过的端口
  let surfaceCache = null;      // {pet, surface, at}
  let lastDiscover = { port: null, at: 0, tried: [] };

  function enabled() {
    return config.animEnabled !== false;
  }

  /**
   * 判定「这个端口是插件端口」：
   *   ① 主判据 GET /dsh-pet-7340/state —— 2xx 且 JSON 里带 pets（实测 /state 恒 200）
   *   ② 备用   GET /dsh-pet-7340/config —— 2xx 且 JSON 里带 pets
   * 两条路都走，任一命中即算（某条路由将来变了，另一条还能兜住）。
   *
   * 为什么不再只认 /config：实测当前版本 /config 返回 500（插件内置 assets/config.jsonc 缺失），
   * 只认 /config 会让探测恒失败。
   */
  async function probePort(p, deadline) {
    const timeLeft = () => Math.max(1, Math.min(DISCOVER_TIMEOUT_MS, deadline - Date.now()));
    const paths = [PET_PATH_PREFIX + '/state', PET_PATH_PREFIX + '/config'];
    for (const path of paths) {
      if (Date.now() >= deadline) return null;
      const res = await httpRequest({ host, port: p, method: 'GET', path }, null, timeLeft());
      if (!res.ok) continue;                                  // 超时/连接失败：换下一条路径
      if (!(res.status >= 200 && res.status < 300)) continue;  // 非 2xx：换下一条路径
      const json = res.json;
      // 必须是 JSON（排除 1344/8767 这类也回 200 的普通网页）且带 pets
      if (json && typeof json === 'object' && json.pets) {
        return { port: p, via: path.slice(PET_PATH_PREFIX.length), json };
      }
    }
    return null;
  }

  /**
   * 枚举「父进程正在 LISTENING 的端口」。
   * 用 execFile('netstat', ...) 而不是 PowerShell（后者启动就要几百 ms，太慢）。
   * 任何异常/超时都返回 []，绝不 throw。
   */
  function listeningPortsOf(pid) {
    return new Promise((resolve) => {
      if (!pid || pid <= 0) return resolve([]);
      try {
        execFile('netstat', ['-ano', '-p', 'TCP'], {
          windowsHide: true, timeout: NETSTAT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
        }, (err, stdout) => {
          if (err || !stdout) return resolve([]);
          const out = [];
          const seen = new Set();
          for (const line of String(stdout).split(/\r?\n/)) {
            // 形如：  TCP    127.0.0.1:8897    0.0.0.0:0    LISTENING    12232
            const m = line.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
            if (!m) continue;
            if (Number(m[2]) !== pid) continue;
            const port = Number(m[1]);
            if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
            if (seen.has(port)) continue;
            seen.add(port);
            out.push(port);
          }
          resolve(out);
        });
      } catch (_) {
        resolve([]);
      }
    });
  }

  /**
   * 从环境变量取宿主端口提示。
   * DSH 自己会导出 DSH_WEB_URL（如 http://127.0.0.1:8897），插件 spawn 出来的子进程继承它，
   * 所以本服务即使不是宿主直系子进程（例如从 shell 手动 `node emotion-service.js`）也能秒中。
   */
  function portFromEnv() {
    const raw = process.env.DSH_WEB_URL;
    if (!raw) return null;
    try {
      const u = new URL(raw);
      const p = Number(u.port);
      if (Number.isInteger(p) && p > 0 && p < 65536) return p;
    } catch (_) { /* ignore */ }
    return null;
  }

  /**
   * 端口发现：① 显式 pluginPort → ② DSH_WEB_URL 环境提示 → ③ 父进程 LISTENING 端口
   *          → ④ config.pluginPorts → ⑤ null
   * skip：本轮要跳过的端口（动画失败后重探时，跳过刚失败的那个）。
   * 总预算 DISCOVER_BUDGET_MS；成功才写 portCache（失败不缓存）。
   */
  async function discoverPort(force = false, skip = []) {
    const skipSet = new Set((Array.isArray(skip) ? skip : []).map(Number).filter((n) => n > 0));
    if (!force && portCache && !skipSet.has(portCache)) return portCache;
    const deadline = Date.now() + DISCOVER_BUDGET_MS;
    const tried = [];

    const attempt = async (candidates) => {
      for (const p of candidates) {
        if (!Number.isInteger(p) || p <= 0 || p > 65535) continue;
        if (skipSet.has(p) || tried.includes(p)) continue;
        if (Date.now() >= deadline) break;
        tried.push(p);
        const hit = await probePort(p, deadline);
        if (hit) return hit;
      }
      return null;
    };

    let hit = null;

    // ① 手动配置的 pluginPort 优先
    if (explicitPort) hit = await attempt([explicitPort]);

    // ② DSH_WEB_URL 环境提示（宿主导出，子进程继承；手动启动也能命中）
    if (!hit) {
      const envPort = portFromEnv();
      if (envPort) hit = await attempt([envPort]);
    }

    // ③ 父进程（通常是宿主 DSH）自身在 listen 的端口 —— 成功即记日志，便于排障
    if (!hit) {
      const ppid = process.ppid;
      const ppidPorts = await listeningPortsOf(ppid);
      if (ppidPorts.length) {
        log('INFO', '端口探测：父进程 pid=' + ppid + ' 的 LISTENING 端口=' + JSON.stringify(ppidPorts));
        hit = await attempt(ppidPorts);
      } else {
        log('INFO', '端口探测：父进程 pid=' + ppid + ' 未取到 LISTENING 端口（netstat 无结果/被拒）');
      }
    }

    // ④ 配置里的候选列表兜底
    if (!hit) hit = await attempt(ports);

    if (hit) {
      portCache = hit.port;
      lastDiscover = { port: hit.port, at: Date.now(), tried, via: hit.via };
      log('INFO', '端口探测命中 port=' + hit.port + ' 判据=' + hit.via + ' 尝试=' + JSON.stringify(tried));
      return portCache;
    }

    portCache = null;
    lastDiscover = { port: null, at: Date.now(), tried, via: null };
    return null;
  }

  /**
   * 从插件 JSON 里取 petId/display。
   * 兼容两种形状：/config 的 main.pets 是**数组**；/state 的 pets 是**对象**（pets.main）。
   */
  function surfaceFrom(json) {
    const mainPets = json && json.main ? json.main.pets : undefined;
    if (Array.isArray(mainPets) && mainPets.length) {
      const p0 = mainPets[0];
      return {
        pet: typeof p0.id === 'string' && p0.id ? p0.id : 'main',
        surface: typeof p0.display === 'string' && p0.display ? p0.display : 'web',
      };
    }
    const pets = json && json.pets;
    if (pets && typeof pets === 'object' && !Array.isArray(pets)) {
      const first = pets.main ?? pets[Object.keys(pets)[0]];
      if (first && typeof first === 'object') {
        const display = first.display;
        return {
          pet: 'main',
          surface: typeof display === 'string' && display ? display : 'web',
        };
      }
    }
    return { pet: 'main', surface: 'web' };
  }

  async function getSurface(force = false) {
    const now = Date.now();
    if (!force && surfaceCache && now - surfaceCache.at < SURFACE_CACHE_MS) {
      return { pet: surfaceCache.pet, surface: surfaceCache.surface };
    }
    let p = portCache;
    if (!p) p = await discoverPort();
    if (!p) {
      surfaceCache = { pet: 'main', surface: 'web', at: now };
      return { pet: 'main', surface: 'web' };
    }
    const res = await httpRequest({ host, port: p, method: 'GET', path: PET_PATH_PREFIX + '/state' }, null, DISCOVER_TIMEOUT_MS);
    const cfg = (res.ok && res.status >= 200 && res.status < 300) ? surfaceFrom(res.json) : { pet: 'main', surface: 'web' };
    surfaceCache = { pet: cfg.pet, surface: cfg.surface, at: now };
    return cfg;
  }

  /**
   * 播放某情绪对应动画。
   * @returns {Promise<{ok:boolean, playbackId?:string, anim?:string, reason?:string}>}
   */
  async function play(emotion) {
    const t0 = Date.now();
    const budget = () => Math.max(1, animTimeoutMs - (Date.now() - t0));
    try {
      if (!enabled()) return { ok: false, reason: 'anim-disabled' };
      const list = EMOTION_TO_ANIM[emotion];
      // 全量池：从该情绪所有动画里随机挑，避免连续重复（key 按情绪独立记账）
      const animName = pickFrom(list, 'play:' + emotion);
      if (!animName) return { ok: false, reason: 'no-anim' };

      let p = portCache || await discoverPort();
      if (!p) return { ok: false, reason: 'plugin-unreachable' };

      const surf = await getSurface(false);
      const qs = '?pet=' + encodeURIComponent(surf.pet) + '&surface=' + encodeURIComponent(surf.surface);
      const body = JSON.stringify({ name: animName });
      let res = await httpRequest({
        host, port: p, method: 'POST', path: PET_PATH_PREFIX + '/anim' + qs,
      }, body, budget());

      if (!res.ok || !(res.status >= 200 && res.status < 300)) {
        // 端口可能变了：清缓存重探一次（跳过刚失败的这个端口）
        const failedPort = p;
        portCache = null;
        surfaceCache = null;
        const p2 = await discoverPort(true, [failedPort]);
        if (!p2 || p2 === failedPort) {
          return { ok: false, reason: res.ok ? 'http-' + res.status : res.reason, anim: animName };
        }
        p = p2;
        const surf2 = await getSurface(true);
        const qs2 = '?pet=' + encodeURIComponent(surf2.pet) + '&surface=' + encodeURIComponent(surf2.surface);
        res = await httpRequest({
          host, port: p, method: 'POST', path: PET_PATH_PREFIX + '/anim' + qs2,
        }, body, budget());
        if (!res.ok || !(res.status >= 200 && res.status < 300)) {
          portCache = null;
          return { ok: false, reason: res.ok ? 'http-' + res.status : res.reason, anim: animName };
        }
      }

      const j = res.json || {};
      if (j.ok === true && j.playbackId) {
        return { ok: true, playbackId: j.playbackId, anim: animName };
      }
      portCache = null;
      // 把插件自己的 reason/message 透出来（否则只剩一个 bad-response，排障时看不出是哪坏了）
      const why = j.error || j.reason || (j.message ? 'message' : null);
      let reason = 'bad-response';
      if (why) {
        reason = 'plugin:' + String(why).slice(0, 80);
        if (j.message) {
          return { ok: false, reason, message: String(j.message).slice(0, 240), anim: animName };
        }
      }
      return { ok: false, reason, anim: animName };
    } catch (e) {
      // 双保险：绝不 throw
      return { ok: false, reason: 'exception:' + (e && e.message ? e.message : 'unknown') };
    }
  }

  return {
    discoverPort,
    getSurface,
    play,
    enabled,
    get port() { return portCache; },
    get lastDiscover() { return lastDiscover; },
  };
}

module.exports = { createAnimClient, httpRequest };
