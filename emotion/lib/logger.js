'use strict';
/**
 * 日志：写 data/service.log，格式 [ISO] [LEVEL] msg，同时输出 stdout。
 * 超过 logMaxBytes（默认 1MB）轮转为 service.log.1（覆盖旧 .1）。
 * 单条消息截断 120 字符。
 */

const fs = require('fs');
const path = require('path');

function createLogger(dataDir, opts = {}) {
  const maxBytes = Number(opts.logMaxBytes) > 0 ? Number(opts.logMaxBytes) : 1048576;
  const file = path.join(dataDir, 'service.log');
  const rotated = file + '.1';
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch (_) { /* ignore */ }

  function rotateIfNeeded() {
    try {
      const st = fs.statSync(file);
      if (st.size >= maxBytes) {
        try { fs.rmSync(rotated, { force: true }); } catch (_) { /* ignore */ }
        fs.renameSync(file, rotated);
      }
    } catch (_) { /* 文件不存在，无需轮转 */ }
  }

  function clamp(v) {
    let s;
    if (typeof v === 'string') s = v;
    else { try { s = JSON.stringify(v); } catch (_) { s = String(v); } }
    s = String(s).replace(/[\r\n]+/g, ' ');
    return s.length > 120 ? s.slice(0, 120) + '…' : s;
  }

  function write(level, msg) {
    const line = '[' + new Date().toISOString() + '] [' + level + '] ' + clamp(msg) + '\n';
    rotateIfNeeded();
    try { fs.appendFileSync(file, line, 'utf8'); } catch (_) { /* ignore */ }
    try { process.stdout.write(line); } catch (_) { /* ignore */ }
  }

  return {
    info: (m) => write('INFO', m),
    warn: (m) => write('WARN', m),
    error: (m) => write('ERROR', m),
    log: (level, m) => write(String(level).toUpperCase(), m),
    file,
  };
}

module.exports = { createLogger };
