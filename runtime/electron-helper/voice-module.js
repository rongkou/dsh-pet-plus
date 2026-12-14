'use strict';
/**
 * dsh-pet-voice: 桌宠语音输出模块（被 main.js 以 require('./voice-module.js')(deps) 装载）
 *
 * 两个引擎：
 *   edge = Microsoft Edge Read Aloud 在线神经语音（默认；免费、无需 key，中文少女音，音质好）
 *   sapi = 本机 Windows SAPI（DshPetSpeaker.exe；离线兜底，音质一般）
 *
 * 延迟策略（重要）：
 *   - Edge 合成是"分段流水线"：长句按标点/长度切成短段，**第一段合成好立即播放**，
 *     其余段在播放期间继续合成、陆续入队 —— 出声延迟 ≈ 第一小段的合成时间（约 0.3~0.6s）。
 *   - 连接常驻 + 模块装载时预热，首句不用等 WebSocket 握手。
 *   - 渲染端按顺序播放各段 WebM/Opus；首段失败整句回落本机 SAPI。
 *
 * 数据流：
 *   渲染端"说话"（showWhisper）→ pet:speak → 本模块 → pet:speak-audio {phase: begin|audio|end}
 *   同时把每句写进 $DSH_HOME/dsh-pet/voice/speech.log。
 */
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CONFIG = {
  enabled: true,
  engine: 'edge', // edge | sapi
  edgeVoice: 'zh-CN-XiaoxiaoNeural',
  pitch: '+0Hz',
  edgeRate: '+2%',
  humanize: true,
  speedup: 1.06,
  qqUid: '',
  biliDaily: false,
  biliKeywords: [],
  biliExclude: [],
  biliLastRun: '',
  taskFeedback: true,
  selfPlay: false,
  selfPlayIntervalSec: 180,
  fullControl: false,
  plannerModel: '',
  controlChatter: true,
  controlChatterChance: 0.3,
  plannerUrl: 'http://127.0.0.1:11434',
  idleVoice: true,
  triggerKey: 'c',
  edgeVolume: '+0%',
  aliyunVoice: 'Cherry',
  voice: '', // SAPI 语音关键字（engine=sapi 时用；空 = 自动中文）
  rate: 0,
  volume: 100,
  interrupt: true,
  maxChars: 120,
  speakSay: true,
  keepAlive: true,
  stripEmoji: true,
};

/** 托盘「语音音色」预设 */
/** 语音触发键白名单（长按 ≥1s 说话） */
const TRIGGER_KEYS = [
  { id: 'c', label: 'C 键' },
  { id: 'v', label: 'V 键' },
  { id: 'b', label: 'B 键' },
  { id: 'n', label: 'N 键' },
  { id: 'space', label: '空格键' },
  { id: 'f8', label: 'F8 键' },
];
const VOICE_PRESETS = [
  {
    id: 'xiaoxiao',
    label: '自然配音 · 晓晓（推荐）',
    engine: 'edge',
    edgeVoice: 'zh-CN-XiaoxiaoNeural',
    pitch: '+0Hz',
    edgeRate: '+2%',
  },
  {
    id: 'xiaoxiao-gentle',
    label: '温柔低语 · 晓晓',
    engine: 'edge',
    edgeVoice: 'zh-CN-XiaoxiaoNeural',
    pitch: '-4Hz',
    edgeRate: '-4%',
  },
  {
    id: 'xiaoyi',
    label: '元气少女 · 晓伊',
    engine: 'edge',
    edgeVoice: 'zh-CN-XiaoyiNeural',
    pitch: '+6Hz',
    edgeRate: '+6%',
  },
  {
    id: 'yunxi',
    label: '磁性男声 · 云希',
    engine: 'edge',
    edgeVoice: 'zh-CN-YunxiNeural',
    pitch: '+0Hz',
    edgeRate: '+2%',
  },
  {
    id: 'xiaobei',
    label: '东北甜妹 · 晓北',
    engine: 'edge',
    edgeVoice: 'zh-CN-liaoning-XiaobeiNeural',
    pitch: '+4Hz',
    edgeRate: '+4%',
  },
  {
    id: 'hsiaochen',
    label: '台湾甜音 · 晓臻',
    engine: 'edge',
    edgeVoice: 'zh-TW-HsiaoChenNeural',
    pitch: '+2Hz',
    edgeRate: '+3%',
  },
  {
    id: 'aliyun-cherry',
    label: '阿里云·芊悦（阳光亲切，推荐）',
    engine: 'aliyun',
    aliyunVoice: 'Cherry',
  },
  {
    id: 'aliyun-chelsie',
    label: '阿里云·千雪（二次元女友）',
    engine: 'aliyun',
    aliyunVoice: 'Chelsie',
  },
  {
    id: 'aliyun-bella',
    label: '阿里云·萌宝（小萝莉，最可爱）',
    engine: 'aliyun',
    aliyunVoice: 'Bella',
  },
  {
    id: 'aliyun-momo',
    label: '阿里云·茉兔（撒娇搞怪）',
    engine: 'aliyun',
    aliyunVoice: 'Momo',
  },
  {
    id: 'aliyun-serena',
    label: '阿里云·苏瑶（温柔）',
    engine: 'aliyun',
    aliyunVoice: 'Serena',
  },
  {
    id: 'aliyun-ethan',
    label: '阿里云·晨煦（阳光男声）',
    engine: 'aliyun',
    aliyunVoice: 'Ethan',
  },  {
    id: 'sapi',
    label: '本机 SAPI（离线，音质一般）',
    engine: 'sapi',
  },
];

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** 切成适合逐段合成的短句：句末标点优先切；逗号在够长时切；超长兜底硬切 */
function splitSpeech(text) {
  const out = [];
  let buf = '';
  // 只在真正的句末切：省略号/波浪线/分号留在句子里，否则语气会被切成一段一段的
  const enders = '。！？!?';
  const soft = '，,、:：';
  for (const ch of text) {
    buf += ch;
    if (enders.includes(ch) || ch === '\n') {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
    } else if (soft.includes(ch) && buf.length >= 45) {
      // 只有很长的句子才在逗号处断开：整句合成才有人味，短句切开会很机械
      if (buf.trim()) out.push(buf.trim());
      buf = '';
    } else if (buf.length >= 80) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf.trim());
  // 太碎的段（单个标点等）并回前一段
  const merged = [];
  for (const seg of out) {
    if (merged.length && seg.replace(/[，,、。！？!?；;…~\s]/g, '').length === 0) {
      merged[merged.length - 1] += seg;
    } else {
      merged.push(seg);
    }
  }
  return merged;
}


/** 按句尾标点做"配音化"的语调/语速微调，并加一点随机人味 */
function prosodyFor(segment, cfg) {
  const basePitch = parseFloat(String(cfg.pitch || '+0Hz').replace(/[^-\d.]/g, '')) || 0;
  const baseRate = parseFloat(String(cfg.edgeRate || '+0%').replace(/[^-\d.]/g, '')) || 0;
  let pitch = basePitch;
  let rate = baseRate;
  const end = segment.slice(-1);
  if (end === '？' || end === '?') {
    pitch += 3;
    rate += 2;
  } else if (end === '！' || end === '!') {
    pitch += 5;
    rate += 6;
  } else if (end === '…' || end === '~' || end === '～') {
    pitch -= 1;
    rate -= 5;
  } else if (end === '。') {
    rate -= 2;
  }
  if (cfg.humanize !== false) {
    pitch += Math.random() * 3 - 1.5;
    rate += Math.random() * 4 - 2;
  }
  return {
    pitch: (pitch >= 0 ? '+' : '') + pitch.toFixed(1) + 'Hz',
    rate: (rate >= 0 ? '+' : '') + rate.toFixed(1) + '%',
  };
}
// ---------------- 刷B站触发器：由 trigger.py --loop 负责「空闲判断 + 每日配额」 ----------------
// trigger.py 与 autobrowse.py 同目录（见下方 autobrowseScript）。trigger.py 自己负责：
// 空闲 30 分钟 + 每天最多 3 次 + 每天 60 分钟预算，满足条件才去 spawn autobrowse.py。
// 插件只管「拉起/关掉」它，不做业务判断。所以 startBiliTrigger/stopBiliTrigger 放在模块级，
// 不依赖 attachVoice 的闭包（baseDir 从 deps 传入，作为参数给）。
let biliTriggerProc = null;
function startBiliTrigger(baseDir, readConfig, log) {
  try {
    const cfg = readConfig();
    if (cfg.biliDaily !== true) return;
    if (biliTriggerProc && biliTriggerProc.exitCode === null) return; // 已在跑，防重复 spawn
    const script = path.join(baseDir, '..', '..', 'emotion', 'bilibili', 'trigger.py');
    if (!fs.existsSync(script)) {
      log('bili trigger missing: ' + script);
      return;
    }
    biliTriggerProc = require('node:child_process').spawn('python', [script, '--loop'], {
      cwd: path.dirname(script),
      windowsHide: true,
      stdio: 'ignore'
    });
    biliTriggerProc.on('error', (e) => {
      log('bili trigger spawn error: ' + (e && e.message ? e.message : String(e)));
      biliTriggerProc = null;
    });
    biliTriggerProc.on('exit', (code, signal) => {
      log('bili trigger exited: code=' + code + ' signal=' + signal);
      biliTriggerProc = null;
    });
    log('bili trigger started pid=' + (biliTriggerProc.pid || 0));
  } catch (e) {
    log('startBiliTrigger failed: ' + (e && e.message ? e.message : String(e)));
  }
}
function stopBiliTrigger(log) {
  try {
    if (!biliTriggerProc || biliTriggerProc.exitCode !== null) return;
    const pid = biliTriggerProc.pid;
    biliTriggerProc.kill();
    biliTriggerProc = null;
    log('bili trigger stopped pid=' + (pid || 0));
  } catch (e) {
    log('stopBiliTrigger failed: ' + (e && e.message ? e.message : String(e)));
  }
}

module.exports = function attachVoice(deps) {
  const { app, ipcMain, windows, baseDir, dshHome, hostRequest, petRoute } = deps;
  const PET_ROUTE = petRoute || '/dsh-pet-7340';
  const voiceDir = path.join(dshHome, 'dsh-chatting-pet', 'voice');
  const configPath = path.join(voiceDir, 'voice.json');
  const logPath = path.join(voiceDir, 'speech.log');
  const sapiExe = path.join(baseDir, '..', 'voice', 'DshPetSpeaker.exe');
  const edgeModulePath = path.join(baseDir, '..', 'voice', 'node', 'node_modules', 'msedge-tts');

  function log(line) {
    try {
      fs.mkdirSync(voiceDir, { recursive: true });
      fs.appendFileSync(logPath, '[' + new Date().toISOString() + '] ' + line + '\n');
    } catch (_) {
      /* 日志失败不影响朗读 */
    }
  }

  function readConfig() {
    try {
      const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      const merged = Object.assign({}, DEFAULT_CONFIG, parsed && typeof parsed === 'object' ? parsed : {});
      if (merged.engine !== 'sapi' && merged.engine !== 'aliyun') merged.engine = 'edge';
      return merged;
    } catch (_) {
      return Object.assign({}, DEFAULT_CONFIG);
    }
  }

  function writeConfig(patch) {
    const next = Object.assign({}, readConfig(), patch);
    try {
      fs.mkdirSync(voiceDir, { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify(next, null, 2), 'utf8');
    } catch (e) {
      log('write config failed: ' + (e && e.message ? e.message : String(e)));
    }
    return next;
  }

  // ---------------- 音乐模块：Python 子进程桥（emotion/music/music.py） ----------------
  // ⭐ 2026-12-13：音乐控制层。musicdl 是 Python 库、搜索/下载是长任务（13~140s），
  //    所以播放/停止/打标一律丢给子进程，绝不在 helper 事件循环里跑。
  //    高频轮询不调 Python —— 歌单状态直接读 library.json（毫秒级）。
  const MUSIC_DIR = path.join(path.resolve(__dirname, '..', '..'), 'emotion', 'music');
  const MUSIC_SCRIPT = path.join(MUSIC_DIR, 'music.py');

  /** 读音乐配置（config.json），失败返回 {} */
  function readMusicConfig() {
    try {
      return JSON.parse(fs.readFileSync(path.join(MUSIC_DIR, 'config.json'), 'utf8'));
    } catch (_) { return {}; }
  }

  /** 写音乐配置（保持 2 空格缩进 / UTF-8 / 中文不转义），失败返回 false */
  function writeMusicConfig(cfg) {
    try {
      fs.writeFileSync(path.join(MUSIC_DIR, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
      return true;
    } catch (_) { return false; }
  }

  /** 读歌单状态（library.json），失败返回空骨架（helper 高频调用，不启动 Python） */
  function readMusicLibrary() {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(MUSIC_DIR, 'library.json'), 'utf8'));
      const songs = Array.isArray(d.songs) ? d.songs : [];
      return {
        songs,
        normal: songs.filter((s) => !s.liked).length,
        liked: songs.filter((s) => s.liked).length,
        player: d.player || null,
        preferences: d.preferences || { singers: [], keywords: [] },
      };
    } catch (_) {
      return { songs: [], normal: 0, liked: 0, player: null, preferences: { singers: [], keywords: [] } };
    }
  }

  /**
   * 运行 music.py 命令，返回解析后的 JSON（失败返回 null）。
   * @param {string[]} args 如 ['play','--emotion','开心']
   * @param {number} timeoutMs 默认 180s（首次播放含下载）
   */
  function runMusic(args, timeoutMs) {
    return new Promise((resolve) => {
      try {
        if (!fs.existsSync(MUSIC_SCRIPT)) { log('[music] 脚本不存在: ' + MUSIC_SCRIPT); return resolve(null); }
        const cp = require('node:child_process');
        const child = cp.spawn('python', [MUSIC_SCRIPT, ...args], { cwd: MUSIC_DIR, windowsHide: true });
        let out = '';
        let err = '';
        const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve(null); }, timeoutMs || 180000);
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('close', () => {
          clearTimeout(timer);
          if (err.trim()) log('[music] stderr: ' + err.trim().slice(0, 200));
          try {
            // ⭐ 只取最后一行（防 progress 混入）
            const lines = out.trim().split('\n').filter(Boolean);
            resolve(JSON.parse(lines[lines.length - 1] || '{}'));
          } catch (_) { resolve(null); }
        });
        child.on('error', () => { clearTimeout(timer); resolve(null); });
      } catch (_) { resolve(null); }
    });
  }

  /** 读当前情绪（7788），失败返回 '中性' */
  async function currentEmotion() {
    try {
      const r = await new Promise((resolve) => {
        const http = require('node:http');
        const req = http.get({ host: '127.0.0.1', port: 7788, path: '/emotion/state', timeout: 800 }, (res) => {
          let d = ''; res.on('data', (c) => { d += c; });
          res.on('end', () => { try { resolve(JSON.parse(d)); } catch (_) { resolve(null); } });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve(null); });
      });
      if (r && typeof r.current === 'string' && r.current.trim()) return r.current.trim();
    } catch (_) {}
    return '中性';
  }

  /** ⭐ 刷B站前暂停音乐（避免被 loopback 录进去污染转录） */
  async function pauseMusicForBili() {
    try {
      const cfg = readMusicConfig();
      if (cfg.musicStopOnBili === false) return;
      const lib = readMusicLibrary();
      if (!lib.player || !lib.player.pid) return;
      log('[music] 刷B站开始，暂停音乐');
      await runMusic(['stop'], 20000);
    } catch (_) {}
  }

  /** 用桌宠口吻播报音乐（走 TTS，不写记忆） */
  async function announceMusic(song, reason) {
    try {
      if (!song || !song.name) return;
      const pet = await pickPetForIdle();
      if (!pet) return;
      const cfg = readConfig();
      if (cfg.taskFeedback === false) return;
      await hostRequest('POST', PET_ROUTE + '/chat?pet=' + encodeURIComponent(pet.id) + '&surface=' + pet.surface + '&nostore=1', JSON.stringify({
        text: '【放歌了】现在放的是《' + song.name + '》' + (song.singers ? ' / ' + song.singers : '') +
          '。用一句话告诉主人（15 字内，口语，别念歌名两遍）',
      }));
    } catch (_) {}
  }

  /**
   * ⭐ 按情绪自动播放（byEmotion 触发）。
   * 条件：musicEnabled + musicTriggers.byEmotion + 没有正在播 + 刷B站没在跑
   */
  async function maybePlayByEmotion(reason) {
    const cfg = readMusicConfig();
    if (cfg.musicEnabled !== true) return { ok: false, reason: 'disabled' };
    const trig = cfg.musicTriggers || {};
    if (trig.byEmotion !== true) return { ok: false, reason: 'byEmotion-off' };
    // ⭐ 刷B站时不许播（会污染录音）
    if (autobrowseRuns && autobrowseRuns.size > 0) return { ok: false, reason: 'bili-running' };
    const lib = readMusicLibrary();
    if (lib.player && lib.player.pid) {
      return { ok: false, reason: 'already-playing' }; // 已在播 → 不重复
    }
    const emo = await currentEmotion();
    const r = await runMusic(['play', '--emotion', emo], 240000);
    if (r && r.ok) {
      log('[music] 按情绪播放: ' + emo + ' → ' + (r.song && r.song.name));
      announceMusic(r.song, reason);
    }
    return r || { ok: false, reason: 'play-failed' };
  }

  /**
   * ⭐ 说话时暂停音乐（musicStopOnSpeak）。ffplay 无 IPC 无法实时调音量，
   * 折中：正在播就 stop → 说话（不自动恢复，让下次触发再播，简单可靠）。
   * 无论是否有音乐都保证把话说出去（修掉"在播但无歌名时漏说话"的隐患）。
   */
  async function speakWithMusicDuck(payload) {
    try {
      const cfg = readMusicConfig();
      if (cfg.musicStopOnSpeak === true) {
        const lib = readMusicLibrary();
        if (lib.player && lib.player.pid) {
          log('[music] 说话前暂停音乐');
          await runMusic(['stop'], 15000);
        }
      }
    } catch (_) {}
    return speakNow(payload);
  }

  /** ⭐ 用户口语指令：喜欢当前这首 / 放点音乐（简化：只在 /control/run 指令解析里识别） */
  async function handleMusicIntent(text) {
    const t = String(text || '').trim();
    if (!t) return null;
    // ① 喜欢当前这首
    if (/(喜欢|好听|收藏|爱了|中意)/.test(t) && /(这|这首|这首歌|当前|现在这首|刚才这首)/.test(t)) {
      const r = await runMusic(['like', '--current'], 20000);
      if (r && r.ok) {
        try {
          const pet = await pickPetForIdle();
          if (pet && readConfig().taskFeedback !== false) {
            await hostRequest('POST', PET_ROUTE + '/chat?pet=' + encodeURIComponent(pet.id) + '&surface=' + pet.surface + '&nostore=1', JSON.stringify({
              text: '【放歌了】主人喜欢《' + ((r.song || {}).name || '这首') + '》，已经标成喜欢啦。用一句话回应主人（15 字内，口语）',
            }));
          }
        } catch (_) {}
        return { ok: true, steps: ['已标记喜欢：' + ((r.song || {}).name || '')], music: r };
      }
      return { ok: false, steps: [], error: (r && r.reason) || '标记失败', music: r };
    }
    // ② 放点音乐（按当前情绪）
    if (/(放|来|听)(点|首|些)?音乐/.test(t) || /^放歌/.test(t)) {
      const cfg = readMusicConfig();
      if (cfg.musicEnabled !== true) return { ok: false, steps: [], error: '音乐功能没开（设置页开启）' };
      const emo = await currentEmotion();
      const r = await runMusic(['play', '--emotion', emo], 240000);
      if (r && r.ok) {
        announceMusic(r.song, 'user-command');
        return { ok: true, steps: ['正在播放：' + ((r.song || {}).name || '')], music: r };
      }
      return { ok: false, steps: [], error: (r && r.reason) || '播放失败', music: r };
    }
    return null;
  }

  /** 情绪变化监听：情绪切换且音乐开着时按需播放（20s 轮询 7788，只在变化时尝试） */
  function startMusicEmotionWatch() {
    let lastEmotion = '';
    let busy = false;
    setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const cfg = readMusicConfig();
        if (cfg.musicEnabled !== true || (cfg.musicTriggers || {}).byEmotion !== true) { lastEmotion = ''; return; }
        const emo = await currentEmotion();
        if (!lastEmotion) { lastEmotion = emo; return; }
        if (emo && emo !== lastEmotion) {
          lastEmotion = emo;
          await maybePlayByEmotion('emotion-change');
        }
      } catch (_) { /* ignore */ } finally { busy = false; }
    }, 20000).unref?.();
  }

  function cleanText(text, cfg) {
    let s = String(text == null ? '' : text);
    if (cfg.stripEmoji !== false) {
      // 去掉 emoji / 变体选择符 / 零宽连接符：TTS 念不出来，只会插入怪停顿
      s = s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\u2600-\u27BF\uFE0F\u200D]/g, '');
    }
    // 破折号/重复标点会被 TTS 读成怪停顿：统一成逗号、去掉重复
    s = s.replace(/[—–]+/g, '，');
    s = s.replace(/，{2,}/g, '，').replace(/。{2,}/g, '。').replace(/！{2,}/g, '！').replace(/？{2,}/g, '？');
    s = s.replace(/\s*([，。！？；：])\s*/g, '$1');
    s = s.replace(/\s+/g, ' ').trim();
    const limit = clampNumber(cfg.maxChars, 1, 2000, 120);
    if (s.length > limit) s = s.slice(0, limit);
    return s;
  }

  // ---------------- 本机 SAPI 引擎（离线兜底） ----------------
  let sapiProc = null;
  let sapiBroken = false;

  function ensureSapi() {
    if (sapiProc && !sapiProc.killed) return sapiProc;
    if (sapiBroken) return null;
    try {
      if (!fs.existsSync(sapiExe)) {
        sapiBroken = true;
        log('sapi exe missing: ' + sapiExe);
        return null;
      }
      const child = require('node:child_process').spawn(sapiExe, [], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
      child.on('error', (e) => {
        sapiProc = null;
        sapiBroken = true;
        log('sapi spawn error: ' + (e && e.message ? e.message : String(e)));
      });
      child.on('exit', (code) => {
        sapiProc = null;
        log('sapi speaker exited code=' + code);
      });
      if (child.stdin) child.stdin.on('error', () => {});
      if (child.stderr) child.stderr.on('data', (d) => log('sapi stderr: ' + String(d).trim().slice(0, 300)));
      sapiProc = child;
      log('sapi speaker started pid=' + child.pid);
      return child;
    } catch (e) {
      sapiBroken = true;
      log('sapi start failed: ' + (e && e.message ? e.message : String(e)));
      return null;
    }
  }

  function speakSapi(text, cfg) {
    const child = ensureSapi();
    if (!child || !child.stdin) return;
    const interrupt = cfg.interrupt === false ? 0 : 1;
    const voice = String(cfg.voice || '').replace(/[|\r\n]/g, '');
    const rate = clampNumber(cfg.rate, -10, 10, 0);
    const volume = clampNumber(cfg.volume, 0, 100, 100);
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    child.stdin.write('SAY|' + interrupt + '|' + voice + '|' + rate + '|' + volume + '|' + b64 + '\n');
  }

  // ---------------- Edge 在线神经语音（默认，分段流水线） ----------------
  let edgeModule; // undefined = 未加载，null = 不可用
  let edgeTts = null;
  let edgeVoiceName = '';
  let edgeLastUsedAt = 0;

  function loadEdgeModule() {
    if (edgeModule !== undefined) return edgeModule;
    try {
      edgeModule = require(edgeModulePath);
      log('edge tts module loaded: ' + edgeModulePath);
      return edgeModule;
    } catch (_) { /* fall through */ }
    try {
      edgeModule = require('msedge-tts');
      log('edge tts module loaded (package dependency)');
    } catch (e) {
      edgeModule = null;
      log('edge tts module unavailable: ' + (e && e.message ? e.message : String(e)));
    }
    return edgeModule;
  }

  function resetEdge() {
    try {
      if (edgeTts && typeof edgeTts.close === 'function') edgeTts.close();
    } catch (_) {
      /* ignore */
    }
    edgeTts = null;
    edgeVoiceName = '';
    edgeLastUsedAt = 0;
  }

  /** 确保 Edge 连接就绪（按音色复用；音色变了就重连） */
  async function ensureEdgeInstance(cfg) {
    const mod = loadEdgeModule();
    if (!mod) return null;
    const wantedVoice = String(cfg.edgeVoice || DEFAULT_CONFIG.edgeVoice);
    // 空闲太久（Edge 侧会静默断开）→ 先主动重连，避免下一句在超时上白等几秒
    if (edgeTts && edgeLastUsedAt && Date.now() - edgeLastUsedAt > 120000) resetEdge();
    if (edgeTts && edgeVoiceName !== wantedVoice) resetEdge();
    if (!edgeTts) {
      const tts = new mod.MsEdgeTTS({ connectionTimeoutMs: 4500, synthesisTimeoutMs: 30000 });
      await tts.setMetadata(wantedVoice, mod.OUTPUT_FORMAT.WEBM_24KHZ_16BIT_MONO_OPUS);
      edgeTts = tts;
      edgeVoiceName = wantedVoice;
      log('edge connection ready (' + wantedVoice + ')');
    }
    return edgeTts;
  }

  function sendToWindow(win, payload) {
    try {
      if (win && !win.isDestroyed()) win.webContents.send('pet:speak-audio', payload);
    } catch (e) {
      log('send audio failed: ' + (e && e.message ? e.message : String(e)));
    }
  }

  /** 合成一段文本（缓冲整段）；失败自动重连重试一次 */
  // ---------------- 阿里云百炼 TTS（qwen3-tts-flash） ----------------
  // Key 读取顺序：cloud.json 里的 aliyun.apiKey → 环境变量 DASHSCOPE_API_KEY。
  // 返回 WAV Buffer；失败返回 null（由上层回落到 Edge / SAPI）。
  const cloudConfigPath = path.join(voiceDir, 'cloud.json');

  function readCloudConfig() {
    try {
      const raw = fs.readFileSync(cloudConfigPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function aliyunApiKey() {
    const cloud = readCloudConfig();
    const fromFile = cloud.aliyun && cloud.aliyun.apiKey;
    return String(fromFile || process.env.DASHSCOPE_API_KEY || '').trim();
  }

  function aliyunModelInfo(cfg) {
    const cloud = readCloudConfig();
    const a = (cloud && cloud.aliyun) || {};
    const model = String(a.model || 'qwen3-tts-flash');
    const expressive = /^qwen-audio/i.test(model);
    const endpoint = String(
      a.endpoint ||
        (expressive
          ? 'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer'
          : 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'),
    );
    let voice = String(cfg.aliyunVoice || a.voice || (expressive ? 'longanhuan_v3.1' : 'Cherry'));
    // 防呆：把 qwen3 的音色（Cherry/Serena…）用在 qwen-audio/cosyvoice 模型上会 411，
    // 这时以 cloud.json 里的 voice 为准，避免一句都发不出去。
    const QWEN3_VOICES = ['Cherry', 'Serena', 'Ethan', 'Chelsie', 'Momo', 'Vivian', 'Moon', 'Maia', 'Kai', 'Nofish', 'Bella', 'Jennifer'];
    if (expressive && QWEN3_VOICES.includes(voice) && a.voice) {
      voice = String(a.voice);
      log('aliyun voice mismatch: use cloud voice ' + voice);
    }
    return { a, model, expressive, endpoint, voice };
  }

  let lastNonverbalAt = 0;

  function decorateExpressive(text) {
    const t = String(text || '').trim();
    if (!t) return t;
    const now = Date.now();
    // 拟声标签：只在 45 秒内没加过、且随机命中时才来一下，避免每句都“嗯、哈”显得机械
    if (now - lastNonverbalAt > 30000 && Math.random() < 0.55 && !t.startsWith('[')) {
      let tag = '';
      if (/(哈哈|嘿嘿|笑死|好玩|有意思|开心)/.test(t)) tag = '[giggles]';
      else if (/(唉|好累|累了|困|呜|委屈|难过)/.test(t)) tag = '[sighing]';
      else if (/(诶|咦|啊？|什么？|真的假的)/.test(t)) tag = '[gasp]';
      else if (Math.random() < 0.35) tag = '[giggles]';
      else if (Math.random() < 0.1) tag = '[clears throat]';
      if (tag) {
        lastNonverbalAt = now;
        log('tts nonverbal ' + tag);
        return tag + t;
      }
    }
    if (/(嘿嘿|哼|才不|本鱼才)/.test(t)) return '[mischievously]' + t;
    if (/(呜|难过|委屈|好累|累了)/.test(t)) return '[sad]' + t;
    if (/[！!]$/.test(t)) return '[excited]' + t;
    if (/[？?]$/.test(t)) return '[curious]' + t;
    return t;
  }

  function aliyunInput(text, info) {
    const a = info.a;
    const instruction = String(a.instruction || '').trim();
    if (info.expressive) {
      const input = { text, voice: info.voice, format: 'wav', sample_rate: 24000 };
      if (instruction) input.instruction = instruction;
      return input;
    }
    const input = { text, voice: info.voice, language_type: String(a.languageType || 'Chinese') };
    if (instruction) input.instruction = instruction;
    const speed = Number(a.speed);
    if (Number.isFinite(speed) && speed > 0) input.speed = speed;
    const pitch = Number(a.pitch);
    if (Number.isFinite(pitch) && pitch !== 0) input.pitch = pitch;
    return input;
  }
  function wavPcmHeader(dataBytes, rate) {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + dataBytes, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(dataBytes, 40);
    return header;
  }

  /** SSE 流式合成：每来一块就回调（第一块自带 WAV 头，后续补 44 字节头） */
  async function streamAliyunChunks(text, cfg, onChunk, firstChunkTimeoutMs) {
    const cloud = readCloudConfig();
    const aliyun = (cloud && cloud.aliyun) || {};
    const apiKey = aliyunApiKey();
    if (!apiKey) return false;
    const info = aliyunModelInfo(cfg);
    const endpoint = info.endpoint;
    const model = info.model;
    const speakText = info.expressive ? decorateExpressive(text) : text;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    let sentChunks = 0;
    let firstTimer = null;
    if (firstChunkTimeoutMs > 0) {
      firstTimer = setTimeout(() => {
        if (sentChunks === 0) controller.abort();
      }, firstChunkTimeoutMs);
    }
    let sawHeader = false;
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + apiKey,
          'content-type': 'application/json',
          'X-DashScope-SSE': 'enable',
        },
        body: JSON.stringify({ model, input: aliyunInput(speakText, info) }),
        signal: controller.signal,
      });
      if (!resp.ok || !resp.body) {
        log('aliyun sse http ' + resp.status);
        return false;
      }
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of resp.body) {
        buf += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const event = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = event.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let json = null;
          try {
            json = JSON.parse(payload);
          } catch (_) {
            continue;
          }
          const audio = json.output && json.output.audio;
          if (!audio || !audio.data) continue;
          const pcm = Buffer.from(audio.data, 'base64');
          if (!pcm.length) continue;
          const isRiff = !sawHeader && pcm.length > 44 && pcm.toString('ascii', 0, 4) === 'RIFF';
          if (isRiff) sawHeader = true;
          const raw = isRiff ? pcm.slice(44) : pcm;
          if (!raw.length) continue;
          sentChunks += 1;
          if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
          onChunk(raw, sentChunks);
        }
      }
      return sentChunks > 0;
    } catch (e) {
      log('aliyun sse error: ' + (e && e.message ? e.message : String(e)));
      return sentChunks > 0;
    } finally {
      clearTimeout(timer);
      if (firstTimer) clearTimeout(firstTimer);
    }
  }

  /** 流式版分段播放：句子级串行，首块到达即播，块间不留气口 */
  async function speakAliyunSegments(text, cfg, petId) {
    const win = targetWindow(petId);
    if (!win) {
      log('no pet window for aliyun audio');
      return false;
    }
    const segments = splitSpeech(text);
    if (!segments.length) return false;
    const id = 'spk-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const t0 = Date.now();
    sendToWindow(win, { phase: 'begin', id, text, volume: clampNumber(cfg.volume, 0, 100, 100) });
    let seq = 0;
    let firstLogged = false;
    for (let i = 0; i < segments.length; i += 1) {
      const segmentText = segments[i];
      const ok = await streamAliyunChunks(segmentText, cfg, (wav) => {
        // 首段 8 秒还没出声才放弃兜底；正常不切，保住音色
        if (!firstLogged) {
          firstLogged = true;
          log('say(aliyun): ' + text + ' [stream, segments ' + segments.length + ', first audio ' + (Date.now() - t0) + 'ms]');
        }
        sendToWindow(win, {
          phase: 'audio',
          id,
          seq: seq++,
          text: segmentText,
          mime: 'audio/pcm',
          pcm: wav.toString('base64'),
          sampleRate: 24000,
          volume: clampNumber(cfg.volume, 0, 100, 100),
          streaming: true,
          rate: (function () { const r = Number(cfg.speedup); return Number.isFinite(r) ? Math.max(0.8, Math.min(1.5, r)) : 1; })(),
        });
      }, i === 0 ? 8000 : 0);
      if (!ok) {
        if (seq === 0) {
          sendToWindow(win, { phase: 'end', id, ok: false });
          return false;
        }
        log('stream skip segment ' + (i + 1) + '/' + segments.length);
      }
    }
    sendToWindow(win, { phase: 'end', id, ok: true });
    return seq > 0;
  }
  function writeCloudApiKey(key) {
    try {
      const cloud = readCloudConfig();
      const aliyun = Object.assign({}, (cloud && cloud.aliyun) || {});
      const next = String(key || '').trim();
      if (next) aliyun.apiKey = next;
      else delete aliyun.apiKey;
      const merged = Object.assign({}, cloud, { aliyun });
      fs.mkdirSync(voiceDir, { recursive: true });
      fs.writeFileSync(cloudConfigPath, JSON.stringify(merged, null, 2), 'utf8');
      log('aliyun api key ' + (next ? 'updated' : 'cleared'));
      return true;
    } catch (e) {
      log('write aliyun key failed: ' + (e && e.message ? e.message : String(e)));
      return false;
    }
  }
  async function synthSegmentAliyun(text, cfg) {
    const cloud = readCloudConfig();
    const aliyun = (cloud && cloud.aliyun) || {};
    const apiKey = aliyunApiKey();
    if (!apiKey) {
      log('aliyun tts: 未配置 API Key（cloud.json / DASHSCOPE_API_KEY）');
      return null;
    }
    const info = aliyunModelInfo(cfg);
    const endpoint = info.endpoint;
    const model = info.model;
    const speakText = info.expressive ? decorateExpressive(text) : text;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    const t0 = Date.now();
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model, input: aliyunInput(speakText, info) }),
        signal: controller.signal,
      });
      const apiMs = Date.now() - t0;
      const textBody = await resp.text();
      let json = null;
      try {
        json = JSON.parse(textBody);
      } catch (_) {
        json = null;
      }
      if (!resp.ok || !json || (json.status_code && json.status_code >= 400)) {
        log('aliyun tts http ' + resp.status + ': ' + textBody.slice(0, 240));
        return null;
      }
      const audio = json.output && json.output.audio;
      if (!audio) {
        log('aliyun tts no audio: ' + textBody.slice(0, 240));
        return null;
      }
      if (audio.data) return Buffer.from(audio.data, 'base64');
      if (!audio.url) {
        log('aliyun tts no url');
        return null;
      }
      const audioResp = await fetch(audio.url, { signal: controller.signal });
      if (!audioResp.ok) {
        log('aliyun tts download failed ' + audioResp.status);
        return null;
      }
      const buf = Buffer.from(await audioResp.arrayBuffer());
      const totalMs = Date.now() - t0;
      if (totalMs > 1200) log('aliyun tts ' + totalMs + 'ms (api ' + apiMs + 'ms, bytes ' + buf.length + ')');
      return buf;
    } catch (e) {
      log('aliyun tts error: ' + (e && e.message ? e.message : String(e)));
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  async function synthSegment(text, cfg, prosody) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let tts;
      try {
        tts = await ensureEdgeInstance(cfg);
      } catch (e) {
        log('edge connect failed (attempt ' + (attempt + 1) + '): ' + (e && e.message ? e.message : String(e)));
        resetEdge();
        continue;
      }
      if (!tts) return null;
      try {
        const voiceProsody = prosody || prosodyFor(text, cfg);
        const { audioStream } = tts.toStream(text, {
          pitch: voiceProsody.pitch,
          rate: voiceProsody.rate,
          volume: cfg.edgeVolume || '+0%',
        });
        const chunks = [];
        await new Promise((resolve, reject) => {
          let settled = false;
          const done = (fn, arg) => {
            if (settled) return;
            settled = true;
            fn(arg);
          };
          audioStream.on('data', (c) => chunks.push(Buffer.from(c)));
          audioStream.on('end', () => done(resolve));
          audioStream.on('close', () => done(resolve));
          audioStream.on('error', (e) => done(reject, e));
        });
        const buf = Buffer.concat(chunks);
        if (!buf.length) throw new Error('empty audio');
        edgeLastUsedAt = Date.now();
        return buf;
      } catch (e) {
        log('edge segment failed (attempt ' + (attempt + 1) + '): ' + (e && e.message ? e.message : String(e)));
        resetEdge();
      }
    }
    return null;
  }

  /** 分段合成并按序推给渲染端；第一段到即出声，后续段边播边合成 */
  async function speakSegments(text, cfg, petId, synth, label, mime) {
    const win = targetWindow(petId);
    if (!win) {
      log('no pet window for ' + label + ' audio');
      return false;
    }
    const segments = splitSpeech(text);
    if (!segments.length) return false;
    const id = 'spk-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const t0 = Date.now();
    sendToWindow(win, {
      phase: 'begin',
      id,
      text,
      volume: clampNumber(cfg.volume, 0, 100, 100),
    });
    let sent = 0;
    for (let i = 0; i < segments.length; i += 1) {
      const buf = await synth(segments[i], cfg, prosodyFor(segments[i], cfg));
      if (!buf) {
        if (sent === 0) {
          sendToWindow(win, { phase: 'end', id, ok: false });
          return false; // 首段失败 → 整句回落
        }
        log('skip segment ' + (i + 1) + '/' + segments.length);
        continue;
      }
      if (sent === 0) {
        log('say(' + label + '): ' + text + ' [segments ' + segments.length + ', first audio ' + (Date.now() - t0) + 'ms]');
      }
      sendToWindow(win, {
        phase: 'audio',
        id,
        seq: i,
        text: segments[i],
        mime: mime || 'audio/webm',
        b64: buf.toString('base64'),
        volume: clampNumber(cfg.volume, 0, 100, 100),
      });
      sent += 1;
    }
    sendToWindow(win, { phase: 'end', id, ok: true });
    return sent > 0;
  }

  // 空闲保活：Edge 侧会静默断开闲置连接，断一次下一句就要重连（~1.5s）。
  // 空闲超过 90s 就合成一个"。"丢弃（不推给渲染端，不会出声），把连接一直捂热。
  let keepAliveTimer = null;
  function startKeepAlive() {
    if (keepAliveTimer) return;
    keepAliveTimer = setInterval(() => {
      try {
        const cfg = readConfig();
        if (cfg.enabled === false || cfg.engine === 'sapi' || cfg.engine === 'aliyun') return;
        if (cfg.keepAlive === false) return;
        if (Date.now() - edgeLastUsedAt < 25000) return;
        synthSegment('。', cfg)
          .then((buf) => {
            if (buf) log('edge keepalive ok');
            else {
              log('edge keepalive failed');
              resetEdge();
            }
          })
          .catch(() => {});
      } catch (_) {
        /* ignore */
      }
    }, 40000);
    if (keepAliveTimer.unref) keepAliveTimer.unref();
  }
  // ---------------- 分发 ----------------
  function targetWindow(petId) {
    if (petId && windows.has(petId)) {
      const win = windows.get(petId);
      if (win && !win.isDestroyed()) return win;
    }
    const first = windows.values().next().value;
    return first && !first.isDestroyed() ? first : null;
  }

  let lastSpoken = { text: '', at: 0 };

  async function speakNow(payload) {
    const cfg = readConfig();
    if (cfg.enabled === false || cfg.speakSay === false) return;
    const text = cleanText(payload && payload.text, cfg);
    if (!text) return;
    const now = Date.now();
    if (text === lastSpoken.text && now - lastSpoken.at < 4000) return;
    lastSpoken = { text, at: now };

    const petId = payload && payload.petId;
    const engine = cfg.engine === 'sapi' ? 'sapi' : cfg.engine === 'aliyun' ? 'aliyun' : 'edge';
    if (engine === 'aliyun') {
      const ok = await speakAliyunSegments(text, cfg, petId);
      if (ok) return;
      log('阿里云 TTS 不可用，回落到 Edge');
    }
    if (engine === 'edge' || engine === 'aliyun') {
      const ok = await speakSegments(text, cfg, petId, synthSegment, 'edge', 'audio/webm');
      if (ok) return;
      log('edge 不可用，回落到本机 SAPI');
    }
    speakSapi(text, cfg);
    log('say(sapi): ' + text);
  }

  let queue = Promise.resolve();
  function enqueue(payload) {
    queue = queue
      // ⭐ 2026-12-13：说话前按 musicStopOnSpeak 暂停音乐（speakWithMusicDuck 内部再调 speakNow）
      .then(() => speakWithMusicDuck(payload))
      .catch((e) => log('speak queue error: ' + (e && e.message ? e.message : String(e))));
    return queue;
  }

  ipcMain.on('pet:speak', (_event, payload) => {
    enqueue(payload);
  });

  // 渲染端播完后回报（用于确认"真的播出来了"，浏览器侧无法直接验证出声）
  ipcMain.on('pet:speak-played', (_event, payload) => {
    try {
      const text = payload && typeof payload.text === 'string' ? payload.text : '';
      const ok = !payload || payload.ok !== false;
      log((ok ? 'played: ' : 'play FAILED: ') + (ok ? '' : String((payload && payload.error) || '') + ' | ') + text.slice(0, 80));
    } catch (_) {
      /* ignore */
    }
  });

  app.on('will-quit', () => {
    try {
      if (sapiProc) {
        sapiProc.stdin.end();
        sapiProc.kill();
      }
    } catch (_) {
      /* ignore */
    }
    sapiProc = null;
    try { if (pageLogServer) pageLogServer.close(); } catch (_) { /* ignore */ }
    if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
    if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
    try { if (observer) observer.dispose(); } catch (_) { /* ignore */ }
    observer = null;
    stopBiliTrigger(log); // 关掉刷B站触发器子进程
    // ⭐ 2026-12-13：关闭 Persistent UIA 会话子进程，防泄漏
    try { closeWcuSession(); } catch (_) { /* ignore */ }
    resetEdge();
  });

  // ---------------- 语音聊天触发（桌面宠物右键菜单 / 托盘） ----------------
  // 网页端语音聊天监听 F24：本模块拉起小 exe，把 DSH 窗口唤到前台并发送一次 F24。
  function triggerVoiceChat() {
    try {
      const exe = path.join(baseDir, '..', 'voice', 'DshPetVoiceTrigger.exe');
      if (!fs.existsSync(exe)) {
        log('voice chat trigger exe missing: ' + exe);
        return;
      }
      const child = require('node:child_process').spawn(exe, [], { stdio: 'ignore', windowsHide: true, detached: true });
      child.unref();
      log('voice chat trigger fired');
    } catch (e) {
      log('voice chat trigger failed: ' + (e && e.message ? e.message : String(e)));
    }
  }

  ipcMain.on('pet:voice-chat', () => {
    triggerVoiceChat();
  });
  // ---------------- 闲聊模式（右键桌宠 / 托盘 / 网页小菜单开启） ----------------
  // 每 intervalSec 按 probability 读一次桌面（只读：前台窗口 + OCR 可见文字），
  // 交给桌宠 /chat 生成一句主动搭话，由现有 TTS 念出来。状态持久化在 idle-chat.json。
  const idleConfigPath = path.join(voiceDir, 'idle-chat.json');
  const IDLE_DEFAULTS = {
    enabled: false,
    intervalSec: 30,
    probability: 0.5,
    cooldownSec: 45,
    maxTextChars: 500,
  };
  let idleState = Object.assign({}, IDLE_DEFAULTS);
  let idleLastChatAt = 0;
  let idleInFlight = false;
  let idleTimer = null;
  let speechPlaying = false;
  let pageListening = false;
  let observer = null;

  function readIdleState() {
    try {
      const raw = fs.readFileSync(idleConfigPath, 'utf8');
      const parsed = JSON.parse(raw);
      idleState = Object.assign({}, IDLE_DEFAULTS, parsed && typeof parsed === 'object' ? parsed : {});
    } catch (_) {
      idleState = Object.assign({}, IDLE_DEFAULTS);
    }
    return idleState;
  }

  function writeIdleState(patch) {
    idleState = Object.assign({}, idleState, patch);
    try {
      fs.mkdirSync(voiceDir, { recursive: true });
      fs.writeFileSync(idleConfigPath, JSON.stringify(idleState, null, 2), 'utf8');
    } catch (e) {
      log('write idle-chat config failed: ' + (e && e.message ? e.message : String(e)));
    }
    return idleState;
  }

  function idleStatus() {
    const cfg = readConfig();
    return {
      idleChat: idleState.enabled === true,
      speaking: speechPlaying,
      listening: pageListening,
      lastChatAt: idleLastChatAt,
      idleVoice: cfg.idleVoice !== false,
      triggerKey: cfg.triggerKey || 'c',
    };
  }

  function presetVoiceLabel(presetId, cfg) {
    const preset = VOICE_PRESETS.find((p) => p.id === presetId);
    return preset ? preset.label : '';
  }

  function voicePublicState() {
    const cfg = readConfig();
    const current = currentPresetId(cfg);
    return {
      ok: true,
      enabled: cfg.enabled !== false,
      engine: cfg.engine,
      edgeVoice: cfg.edgeVoice,
      aliyunVoice: cfg.aliyunVoice,
      current,
      currentLabel: presetVoiceLabel(current, cfg),
      hasAliyunKey: !!aliyunApiKey(),
      idleChat: idleState.enabled === true,
      idleVoice: cfg.idleVoice !== false,
      triggerKey: cfg.triggerKey || 'c',
      qqUid: cfg.qqUid || '',
      taskFeedback: cfg.taskFeedback !== false,
      selfPlay: cfg.selfPlay === true,
      fullControl: cfg.fullControl === true,
      plannerModel: cfg.plannerModel || '',
      controlChatter: cfg.controlChatter !== false,
      qqReady: !!(cfg.qqUid && (qqCharacter() || qqMemoryText(cfg.qqUid))),
      qqCharacter: (qqCharacter() && qqCharacter().name) || '',
      triggerKeys: TRIGGER_KEYS,
      presets: VOICE_PRESETS.map((p) => ({ id: p.id, label: p.label, engine: p.engine || 'edge' })),
    };
  }

  function applyVoiceConfigPatch(patch) {
    if (patch && typeof patch.presetId === 'string') {
      const preset = VOICE_PRESETS.find((p) => p.id === patch.presetId);
      if (preset) {
        const cfgPatch = { engine: preset.engine || 'edge' };
        if (preset.engine === 'edge') {
          cfgPatch.edgeVoice = preset.edgeVoice;
          cfgPatch.pitch = preset.pitch;
          cfgPatch.edgeRate = preset.edgeRate;
        }
        if (preset.engine === 'aliyun') cfgPatch.aliyunVoice = preset.aliyunVoice;
        writeConfig(cfgPatch);
        log('voice preset -> ' + preset.label);
      }
    }
    if (patch && typeof patch.enabled === 'boolean') {
      writeConfig({ enabled: patch.enabled });
    }
    if (patch && typeof patch.idleVoice === 'boolean') {
      writeConfig({ idleVoice: patch.idleVoice });
    }
    if (patch && typeof patch.taskFeedback === 'boolean') {
      writeConfig({ taskFeedback: patch.taskFeedback });
    }
    if (patch && typeof patch.selfPlay === 'boolean') {
      writeConfig({ selfPlay: patch.selfPlay });
      if (patch.selfPlay) idleState.lastSelfPlayAt = 0;
    }
    if (patch && typeof patch.fullControl === 'boolean') {
      writeConfig({ fullControl: patch.fullControl });
    }
    if (typeof patch.plannerModel === 'string') {
      writeConfig({ plannerModel: patch.plannerModel.trim() });
    }
    if (patch && typeof patch.controlChatter === 'boolean') {
      writeConfig({ controlChatter: patch.controlChatter });
    }
    if (patch && typeof patch.triggerKey === 'string' && TRIGGER_KEYS.some((k) => k.id === patch.triggerKey)) {
      writeConfig({ triggerKey: patch.triggerKey });
    }
    if (patch && typeof patch.idleChat === 'boolean') {
      setIdleChat(patch.idleChat);
    }
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'qqUid')) {
      const id = String(patch.qqUid || '').trim();
      writeConfig({ qqUid: id });
      const result = applyQqProfile(id);
      if (!result.ok) log('qq uid save: ' + result.error);
    }
    return voicePublicState();
  }
  function setIdleChat(enabled) {
    const want = !!enabled;
    writeIdleState({ enabled: want });
    log('idle chat ' + (want ? 'enabled' : 'disabled'));
    try {
      enqueue({ text: want ? '闲聊模式开启啦，我会时不时陪你聊两句～' : '闲聊模式关掉啦。', petId: '' });
    } catch (_) {
      /* ignore */
    }
    return idleStatus();
  }

  // ---------------- 桌宠记忆：今天看到的事 + 刚才聊过的话 ----------------
  const observationsPath = path.join(voiceDir, 'observations.jsonl');   // 旧文件，仅迁移读用（保留常量）
  const memoryInfoPath = path.join(voiceDir, 'memory', 'info.json');    // 新数据源（L3 统一）
  // L1 后记忆已迁到 voice/memory/dialogue.json；旧 dsh-pet/memory.json 已停写（保留常量仅供迁移兜底）
  const petMemoryPath = path.join(voiceDir, 'memory', 'dialogue.json');

  const OBS_KEEP = 400;

  /** 读 info.json（不存在/损坏 → 空骨架，永不抛） */
  function readInfo() {
    try {
      const raw = fs.readFileSync(memoryInfoPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          version: 1,
          observations: Array.isArray(parsed.observations) ? parsed.observations : [],
          biliPicks: Array.isArray(parsed.biliPicks) ? parsed.biliPicks : [],
        };
      }
    } catch (_) { /* fallthrough */ }
    return { version: 1, observations: [], biliPicks: [] };
  }

  /** 写 info.json */
  function writeInfo(info) {
    try {
      fs.mkdirSync(path.dirname(memoryInfoPath), { recursive: true });
      fs.writeFileSync(memoryInfoPath, JSON.stringify(info, null, 2), 'utf8');
      return true;
    } catch (e) {
      log('write info.json failed: ' + (e && e.message ? e.message : String(e)));
      return false;
    }
  }

  /**
   * 追加一条桌面观察。
   * L3：写入 voice/memory/info.json（唯一数据源）。
   * **不存 text**（OCR 噪声大），只存 title + process —— 够表达"你在做什么"。
   *
   * ⭐ 2026-12-13 新增 actor/source：让桌宠能分清「谁做的」。
   * 背景：之前只记 title+process，注入时一律说「主人刚才在用什么」，
   * 于是桌宠自己刷B站时，它以为**主人**在刷（实测它答「我哪有B站账号，是你在刷」）。
   * actor:  "self"   = 桌宠自己启动的（autobrowse / selfPlay）
   *         "master" = 主人自己操作的
   * source: "autobrowse" | "selfplay" | "observe"
   */
  function appendObservation(snapshot) {
    try {
      const info = readInfo();
      // ⭐ 判定 actor：如果 autobrowse 正在跑，且这个窗口是浏览器 → 是「我自己在刷」
      //    autobrowseRuns 定义在下方（L~1459），本函数在运行时（idleTick）才被调用，
      //    那时 const 已初始化，不存在 TDZ 问题。
      // ⭐ 2026-12-13：支持调用方显式指定 actor；未指定时走原判定（autobrowse + 浏览器 = self）
      let actor = snapshot && snapshot.actor;
      if (actor !== 'self' && actor !== 'master') {
        const hasAutobrowse = autobrowseRuns && typeof autobrowseRuns.size === 'number' && autobrowseRuns.size > 0;
        const procInner = String(snapshot.processName || '');
        const isBrowser = /chrome|msedge|firefox|browser/i.test(procInner);
        actor = (hasAutobrowse && isBrowser) ? 'self' : 'master';
      }
      const proc = String(snapshot.processName || '');
      const source = (snapshot && snapshot.source) || (actor === 'self' ? 'autobrowse' : 'observe');
      info.observations.push({
        ts: Date.now(),
        title: String(snapshot.title || '').slice(0, 80),
        process: proc.slice(0, 40),
        actor: actor,
        source: source,
      });
      if (info.observations.length > OBS_KEEP) {
        info.observations = info.observations.slice(-OBS_KEEP);
      }
      writeInfo(info);
    } catch (e) {
      log('append observation failed: ' + (e && e.message ? e.message : String(e)));
    }
  }

  function isToday(ts) {
    const d = new Date(ts);
    const n = new Date();
    return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  }

  function recentObservations(limit) {
    try {
      const info = readInfo();
      const items = info.observations.filter((item) => item && isToday(item.ts));
      const seen = new Set();
      const out = [];
      for (let i = items.length - 1; i >= 0 && out.length < limit; i -= 1) {
        const item = items[i];
        const key = (item.title || '') + '|' + (item.process || '');
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
      return out.reverse();
    } catch (_) {
      return [];
    }
  }

  function recentChats(limit) {
    try {
      const parsed = JSON.parse(fs.readFileSync(petMemoryPath, 'utf8'));
      // L1 后结构：{ version, pets: { petId: { messages } }, index }
      // 兼容旧结构 { main: { main: { messages } } }（迁移期/旧文件还在时）
      let bucket = [];
      if (parsed && parsed.pets && typeof parsed.pets === 'object') {
        const pet = parsed.pets.main || parsed.pets[Object.keys(parsed.pets)[0]];
        bucket = pet && Array.isArray(pet.messages) ? pet.messages : [];
      } else if (parsed && parsed.main && parsed.main.main && Array.isArray(parsed.main.main.messages)) {
        bucket = parsed.main.main.messages;
      }
      const SKIP_HEAD = ['【桌面观察】', '【你脑子里的记忆】', '【可聊的素材】', '【执行结果】',
        '【系统素材】', '【当前桌面', '【任务完成】'];
      const messages = bucket.filter((m) => m && typeof m.content === 'string' && m.content.trim()
        && !SKIP_HEAD.some((h) => m.content.startsWith(h)));
      // 碎碎念（kind='whisper'）也算"聊过的话"——人格不能分裂；但在这里只用它做上下文，
      // 不额外打标签（调用方自己会拼「主人：」「你：」）
      return messages.slice(-limit * 2).map((m) => (m.role === 'user' ? '主人：' : '你：') + String(m.content).replace(/\s+/g, ' ').slice(0, 60));
    } catch (_) {
      return [];
    }
  }

  function formatObservation(item) {
    const d = new Date(item.ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    // L3：只用 title + process（不再读 text —— 旧数据虽有、新数据没有，且 OCR 噪声大）
    const title = item.title || '未知窗口';
    const proc = item.process || '';
    return '- ' + hh + ':' + mm + ' ' + title + (proc ? '（' + proc + '）' : '');
  }
  // ---------------- 刷B站日报：把今天挑中的视频读出来 ----------------
  const biliOutDir = path.join(dshHome, 'bili-duty', 'out');

  function localDate(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function cleanInline(text) {
    return String(text || '')
      .replace(/\*\*/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function field(block, names) {
    for (const name of names) {
      const re = new RegExp('(?:^|\\n)\\s*(?:[-*]\\s*)?(?:\\*\\*)?' + name + '(?:\\*\\*)?\\s*[：:]\\s*([^\\n]+)');
      const m = re.exec(block);
      if (m) return cleanInline(m[1]);
    }
    return '';
  }

  function parseBiliReport(text, limit) {
    const blocks = String(text || '').split(/^###\s+/m).slice(1);
    const picks = [];
    for (const block of blocks) {
      const heading = block.split('\n')[0] || '';
      const bvidMatch = /BV[0-9A-Za-z]+/.exec(heading);
      if (!bvidMatch) continue;
      const tier = field(block, ['档位']);
      if (tier === '不值当') continue;
      let title = field(block, ['标题']);
      if (!title) {
        const lines = block.split('\n').map((l) => cleanInline(l)).filter(Boolean);
        title = lines.find((l) => l && !/^\*\*/.test(l) && !/^BV/.test(l)) || '';
      }
      const up = field(block, ['UP主', 'UP', '作者']);
      const why = field(block, ['为什么值得', '为什么', '值得看的原因']);
      const one = field(block, ['一句话', '我的一句话', '短评']);
      let summary = one || why;
      if (!summary) {
        const lines = block.split('\n').map((l) => cleanInline(l)).filter(Boolean);
        summary = lines.slice(1, 3).join(' ');
      }
      picks.push({
        bvid: bvidMatch[0],
        title: title.slice(0, 60),
        up: up.slice(0, 30),
        tier: tier || '可以看',
        summary: summary.slice(0, 80),
      });
    }
    return picks.slice(-limit);
  }

  function recentBiliPicks(limit) {
    try {
      const file = path.join(biliOutDir, localDate(new Date()) + '.md');
      const text = fs.readFileSync(file, 'utf8');
      return parseBiliReport(text, limit);
    } catch (_) {
      return [];
    }
  }

  // ---------------- 自包含 B站：扫码绑定 + 拉热门视频 ----------------
  const biliCredPath = path.join(voiceDir, 'bili-credential.json');
  const biliPicksPath = path.join(voiceDir, 'bili-picks.json');
  const biliQrModulePath = path.join(baseDir, '..', 'voice', 'node', 'node_modules', 'qrcode');

  function biliQr() {
    try {
      return require(biliQrModulePath);
    } catch (_) { /* fall through */ }
    try {
      return require('qrcode');
    } catch (_) {
      return null;
    }
  }

  function biliCred() {
    try {
      return JSON.parse(fs.readFileSync(biliCredPath, 'utf8'));
    } catch (_) {
      return null;
    }
  }

  function biliCookieHeader(cred) {
    if (!cred || typeof cred !== 'object') return '';
    return ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'buvid3']
      .filter((k) => cred[k])
      .map((k) => k + '=' + cred[k])
      .join('; ');
  }

  function readBiliPicks() {
    try {
      const data = JSON.parse(fs.readFileSync(biliPicksPath, 'utf8'));
      if (!data || data.date !== localDate(new Date())) return [];
      return Array.isArray(data.picks) ? data.picks : [];
    } catch (_) {
      return [];
    }
  }

  async function biliLoginStart() {
    const resp = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header', {
      headers: { 'user-agent': 'Mozilla/5.0' },
    });
    const json = await resp.json();
    const data = json && json.data;
    if (!data || !data.url || !data.qrcode_key) throw new Error('生成二维码失败');
    const qrcode = biliQr();
    if (!qrcode) throw new Error('缺少 qrcode 模块');
    const dataUrl = await qrcode.toDataURL(data.url, { margin: 1, width: 320 });
    return { key: data.qrcode_key, dataUrl };
  }

  async function biliLoginPoll(key) {
    const resp = await fetch(
      'https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=' + encodeURIComponent(key) + '&source=main-fe-header',
      { headers: { 'user-agent': 'Mozilla/5.0' } },
    );
    const json = await resp.json();
    const data = json && json.data;
    if (!data) return 'waiting';
    if (data.code === 0 && data.url) {
      const url = new URL(data.url);
      const cred = {};
      ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'].forEach((k) => {
        const v = url.searchParams.get(k);
        if (v) cred[k] = v;
      });
      cred.savedAt = Date.now();
      fs.writeFileSync(biliCredPath, JSON.stringify(cred, null, 2), 'utf8');
      log('bili login ok uid=' + (cred.DedeUserID || '?'));
      return 'ok';
    }
    if (data.code === 86038) return 'expired';
    if (data.code === 86090) return 'scanned';
    return 'waiting';
  }

  // ---------------- 刷B站的执行权：交给 emotion/bilibili/autobrowse.py ----------------
  // 旧的「拉热门榜标题」逻辑和每日定时器已整体删除：
  // 打开浏览器、录音、转录、写 bili-picks.json 全部由 Python 脚本负责，
  // 插件这边只负责「触发」和「读结果」，不再自己抓 popular 榜。
  const autobrowseScript = path.join(baseDir, '..', '..', 'emotion', 'bilibili', 'autobrowse.py');
  const AUTOBROWSE_TIMEOUT_MS = 300000; // 5 分钟：脚本要开浏览器 + 等加载 + 录音 + 转录

  function autobrowseMissing() {
    return fs.existsSync(autobrowseScript) ? '' : '找不到刷B站脚本：' + autobrowseScript;
  }

  function spawnAutobrowse() {
    // windowsHide：不弹黑框；cwd 设在脚本目录，脚本里的相对路径才不会跑偏
    return require('node:child_process').spawn('python', [autobrowseScript, '--force'], {
      cwd: path.dirname(autobrowseScript),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  function killAutobrowse(child) {
    if (!child || !child.pid) return;
    // python 自己会开 Chrome，只 kill python 会把浏览器留在桌面上，所以按进程树杀
    try {
      require('node:child_process').spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch (_) { /* ignore */ }
    try { child.kill(); } catch (_) { /* ignore */ }
  }

  function pickTitleFromText(text) {
    const all = String(text || '').match(/《([^》]{1,60})》/g);
    return all && all.length ? all[all.length - 1].slice(1, -1) : '';
  }

  // bili（刷B站）：等脚本跑完再返回，用户点完就能看到结果
  async function runAutobrowseAndWait(timeoutMs) {
    const missing = autobrowseMissing();
    if (missing) return { ok: false, error: missing };
    // ⭐ 2026-12-13：真正 spawn 前暂停音乐，避免被 loopback 录进去污染转录
    try { await pauseMusicForBili(); } catch (_) { /* 暂停失败不阻塞刷B站 */ }
    return new Promise((resolve) => {
      let child = null;
      try {
        child = spawnAutobrowse();
      } catch (e) {
        resolve({ ok: false, error: '启动刷B站脚本失败：' + (e && e.message ? e.message : String(e)) });
        return;
      }
      let out = '';
      let err = '';
      let settled = false;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) {
          try { clearTimeout(timer); } catch (_) { /* ignore */ }
        }
        resolve(result);
      };
      timer = setTimeout(() => {
        killAutobrowse(child);
        finish({
          ok: false,
          timeout: true,
          error: '刷B站脚本跑了 ' + Math.round(timeoutMs / 1000) + ' 秒还没结束，已经强制结束（下次再试）',
        });
      }, timeoutMs);
      if (timer.unref) timer.unref();
      if (child.stdout) child.stdout.on('data', (chunk) => { out = (out + chunk).slice(-8000); });
      if (child.stderr) child.stderr.on('data', (chunk) => { err = (err + chunk).slice(-2000); });
      child.on('error', (e) => {
        finish({ ok: false, error: '刷B站脚本启动失败：' + (e && e.message ? e.message : String(e)) });
      });
      child.on('close', (code) => {
        const flat = out.replace(/\s+/g, ' ').trim();
        if (code === 0) {
          finish({ ok: true, code: 0, output: flat.slice(-500) });
          return;
        }
        const reason = err.trim() || flat.slice(-200) || '没有输出';
        finish({ ok: false, code, output: flat.slice(-500), error: '刷B站脚本异常退出（code=' + code + '）：' + reason });
      });
    });
  }

  // bili（异步版）：立即返回，后台跑，跑完再 announceTask 汇报。给 HTTP 路由用，避免请求挂 5 分钟。
  const autobrowseRuns = new Map(); // pid -> true，防止重复触发
  async function startAutobrowseAsync() {
    const missing = autobrowseMissing();
    if (missing) return { ok: false, error: missing };
    if (autobrowseRuns.size > 0) return { ok: true, started: false, running: autobrowseRuns.size, message: '已经有一个刷B站任务在跑' };
    let child = null;
    try {
      // ⭐ 2026-12-13：真正 spawn 前暂停音乐，避免被 loopback 录进去污染转录
      await pauseMusicForBili();
      child = spawnAutobrowse();
    } catch (e) {
      return { ok: false, error: '启动刷B站脚本失败：' + (e && e.message ? e.message : String(e)) };
    }
    const pid = child.pid || 0;
    if (pid) autobrowseRuns.set(pid, true);
    let out = '';
    if (child.stdout) child.stdout.on('data', (chunk) => { out = (out + chunk).slice(-8000); });
    if (child.stderr) child.stderr.on('data', () => { /* stderr 只进脚本自己的日志 */ });
    const killer = setTimeout(() => killAutobrowse(child), AUTOBROWSE_TIMEOUT_MS);
    if (killer.unref) killer.unref();
    const settle = () => {
      try { clearTimeout(killer); } catch (_) { /* ignore */ }
      if (pid) autobrowseRuns.delete(pid);
    };
    child.on('error', (e) => {
      settle();
      log('bili async failed: ' + (e && e.message ? e.message : String(e)));
    });
    child.on('close', (code) => {
      settle();
      try {
        const picks = readBiliPicks();
        const title = pickTitleFromText(out) || ((picks.slice(-1)[0] || {}).title || '');
        if (title) announceTask('bili', '《' + title + '》');
        else log('bili async exit code=' + code + '，没拿到视频标题');
      } catch (_) { /* ignore */ }
    });
    log('bili async: autobrowse started pid=' + (pid || '?'));
    return { ok: true, started: true, pid };
  }


  async function announceTask(kind, summary) {
    try {
      if (readConfig().taskFeedback === false) return;
      const pet = await pickPetForIdle();
      if (!pet) return;
      const label = kind === 'bili' ? 'B站' : 'QQ群';
      const prompt =
        '【任务完成】' + label + '的结果：' + String(summary || '').slice(0, 300) +
        '。请用一句话向主人汇报（不超过 30 字），口语、符合人设，不要念清单，也不要提「任务」这个词。';
      await hostRequest(
        'POST',
        PET_ROUTE + '/chat?pet=' + encodeURIComponent(pet.id) + '&surface=' + pet.surface + '&nostore=1',
        JSON.stringify({ text: prompt }),
      );
    } catch (e) {
      log('announce task failed: ' + (e && e.message ? e.message : String(e)));
    }
  }

  let hudWin = null;
  function hudShow() {
    try {
      if (hudWin && !hudWin.isDestroyed()) return;
      const { BrowserWindow, screen } = require('electron');
      const area = screen.getPrimaryDisplay().workAreaSize;
      hudWin = new BrowserWindow({
        width: 380,
        height: 240,
        x: area.width - 400,
        y: area.height - 300,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        focusable: false,
        skipTaskbar: true,
        resizable: false,
        webPreferences: { contextIsolation: true },
      });
      hudWin.setIgnoreMouseEvents(true);
      const html = [
        '<!doctype html><meta charset="utf-8">',
        '<style>body{margin:0;font:13px "Microsoft YaHei",system-ui;color:#eaf2ff}',
        '.box{background:rgba(20,24,34,.82);border:1px solid rgba(120,170,255,.35);border-radius:12px;padding:12px 14px;backdrop-filter:blur(6px)}',
        '.t{font-weight:600;margin-bottom:8px;color:#9ec5ff}',
        '.l{display:flex;gap:6px;margin:3px 0;opacity:.92}.d{color:#6ee7b7}</style>',
        '<div class="box"><div class="t" id="t">本鱼在操作…</div><div id="l"></div></div>',
        '<script>function add(x){var d=document.createElement("div");d.className="l";d.innerHTML="<span class=\\"d\\">›</span><span></span>";d.lastChild.textContent=x;document.getElementById("l").appendChild(d);}</script>',
      ].join('');
      hudWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    } catch (_) { hudWin = null; }
  }
  function hudStep(line) {
    try {
      hudShow();
      if (!hudWin) return;
      const js = 'add(' + JSON.stringify(String(line || '')) + ')';
      if (hudWin.webContents.isLoading()) hudWin.webContents.once('did-finish-load', () => hudWin.webContents.executeJavaScript(js).catch(() => {}));
      else hudWin.webContents.executeJavaScript(js).catch(() => {});
    } catch (_) { /* ignore */ }
  }
  function hudHide(delay) {
    setTimeout(() => {
      try { if (hudWin && !hudWin.isDestroyed()) hudWin.close(); } catch (_) { /* ignore */ }
      hudWin = null;
    }, delay || 2500).unref?.();
  }
  function wcuAction(action, input) {
    return new Promise((resolve) => {
      try {
        const script = path.join(path.resolve(__dirname, '..', '..', '..'), 'dsh-computer-use-win', 'scripts', 'windows-uia.ps1');
        if (!fs.existsSync(script)) {
          resolve(null);
          return;
        }
        const child = require('node:child_process').spawn(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action],
          { windowsHide: true },
        );
        let out = '';
        let done = false;
        const finish = (value) => {
          if (done) return;
          done = true;
          try { child.kill(); } catch (_) { /* ignore */ }
          resolve(value);
        };
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.on('close', () => {
          try { finish(JSON.parse(out.trim() || '{}')); } catch (_) { finish(null); }
        });
        child.on('error', () => finish(null));
        setTimeout(() => finish(null), 12000).unref?.();
        try { child.stdin.end(JSON.stringify(input || {})); } catch (_) { finish(null); }
      } catch (_) {
        resolve(null);
      }
    });
  }

  // ⭐ 2026-12-13（改造 B2）：scroll 必须显式给坐标——windows-uia.ps1 的 Get-PointFromArgs 在
  //    既无 elementId 又无 x/y 时直接 throw「Provide either elementId or x and y」，所以「不传坐标」
  //    并不等于「用当前鼠标位置」。这里先用 cursor_pos 取当前鼠标位置再滚，语义上等价。
  async function scrollAtCursor(deltaY) {
    const cp = await wcuAction('cursor_pos', {});
    if (!cp || !Number.isFinite(cp.x) || !Number.isFinite(cp.y)) return false;
    await wcuAction('scroll', { x: cp.x, y: cp.y, deltaY: Number(deltaY) || 600 });
    return true;
  }

  /**
   * ⭐ 2026-12-13：滚动到「指定窗口中心」，而不是鼠标当前位置。
   * 原因：鼠标可能停在别的窗口上，滚错地方。
   * 拿不到窗口 bounds 时，回退到 scrollAtCursor（保持可用）。
   * 注：实测 health.activeWindow.boundingBox = {x,y,width,height,centerX,centerY}。
   */
  async function scrollAtActiveWindow(deltaY) {
    try {
      const h = await wcuAction('health', {});
      const bb = h && h.activeWindow && h.activeWindow.boundingBox;
      if (bb && Number.isFinite(Number(bb.x)) && Number.isFinite(Number(bb.width))) {
        const cx = Math.round(Number(bb.x) + Number(bb.width) / 2);
        const cy = Math.round(Number(bb.y) + Number(bb.height) / 2);
        await wcuAction('scroll', { x: cx, y: cy, deltaY: Number(deltaY) || 600 });
        return true;
      }
    } catch (_) { /* 落到回退 */ }
    return await scrollAtCursor(deltaY);
  }

  /**
   * ⭐ 2026-12-13：Persistent 模式的 UIA 会话。
   *
   * 为什么需要：uia:rt: 的元素 id 只在【同进程】有效（ElementRegistry 是 $script: 作用域）。
   * 而 wcuAction 每次都 spawn 新进程 → find 拿到的 id 在 set_value 时必然 stale。
   * Persistent 模式让 find 和 set_value 跑在同一个 PowerShell 进程里，id 就一直有效。
   *
   * 协议：首行 {"protocol":1,"pid":N,"type":"ready"} 表示就绪，
   *       之后按行发 {"id":N,"action":"...","args":{...}}，逐行收 JSON 响应。
   */
  let _wcuSession = null;
  function wcuSession() {
    if (_wcuSession && !_wcuSession.dead) return _wcuSession;
    try {
      const script = path.join(path.resolve(__dirname, '..', '..', '..'), 'dsh-computer-use-win', 'scripts', 'windows-uia.ps1');
      if (!fs.existsSync(script)) return null;
      const cp = require('node:child_process');
      const child = cp.spawn('powershell.exe',
        ['-NoLogo', '-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', script, '-Persistent'],
        { windowsHide: true, env: Object.assign({}, process.env, { WCU_BACKGROUND_DESKTOP: process.env.WCU_BACKGROUND_DESKTOP || '' }) });
      let buf = '';
      let seq = 0;
      const waiters = new Map();       // id -> {resolve, timer}
      const readyWaiters = [];
      let isReady = false;

      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let obj = null;
          try { obj = JSON.parse(line); } catch (_) { continue; }
          if (obj && obj.type === 'ready') {
            isReady = true;
            while (readyWaiters.length) readyWaiters.shift()(true);
            continue;
          }
          if (obj && typeof obj.id === 'number' && waiters.has(obj.id)) {
            const w = waiters.get(obj.id);
            waiters.delete(obj.id);
            clearTimeout(w.timer);
            w.resolve(obj);
          }
        }
      });
      const fail = () => {
        while (readyWaiters.length) readyWaiters.shift()(false);
        for (const [, w] of waiters) { clearTimeout(w.timer); w.resolve(null); }
        waiters.clear();
      };
      child.on('error', fail);
      child.on('close', () => { _wcuSession = null; fail(); });

      _wcuSession = {
        dead: false,
        call(action, args, timeoutMs) {
          return new Promise((resolve) => {
            const go = () => {
              seq += 1;
              const id = seq;
              const timer = setTimeout(() => { waiters.delete(id); resolve(null); }, timeoutMs || 25000);
              waiters.set(id, { resolve, timer });
              try { child.stdin.write(JSON.stringify({ id, action, args: args || {} }) + '\n'); }
              catch (_) { clearTimeout(timer); waiters.delete(id); resolve(null); }
            };
            if (isReady) go();
            else readyWaiters.push(() => go());
          });
        },
        close() {
          _wcuSession = null;
          try { child.stdin.end(); } catch (_) {}
          try { child.kill(); } catch (_) {}
        },
      };
      // 预热就绪等待最多 20 秒
      setTimeout(() => { if (!isReady) { while (readyWaiters.length) readyWaiters.shift()(false); } }, 20000).unref?.();
      return _wcuSession;
    } catch (_) {
      return null;
    }
  }

  /**
   * ⭐ 2026-12-13：关闭 Persistent 会话（供 will-quit 调用，防子进程泄漏）。
   */
  function closeWcuSession() {
    try { if (_wcuSession) _wcuSession.close(); } catch (_) { /* ignore */ }
    _wcuSession = null;
  }

  /**
   * ⭐ 2026-12-13：用 set_value 往目标窗口的输入控件里写文字。
   * 思路：同进程内 find 出可编辑控件 → set_value（它自带 EM_REPLACESEL / ValuePattern / SetFocus+打字 三级 fallback）。
   * 失败返回 null，由调用方退化到 focusTextInput + type_text。
   *
   * @returns {{ok:boolean, method?:string, note?:string}|null}
   */
  async function setValueIntoWindow(text, target) {
    // ⭐ 2026-12-13：无目标时拒绝执行。
    //    原因：之前 hwnd=0 导致 tgtWin=null，set_value 写到了「当前活动窗口」——
    //    那可能是任何窗口（用户正在用的任何一个），属于严重越权。
    //    宁可失败，也不能写到不确定的地方（呼应「宁可做不成也不瞎点」原则）。
    const hasTarget = !!(target && ((typeof target === 'object' && (target.hwnd || target.title)) || (typeof target === 'string' && target.trim())));
    if (!hasTarget) {
      log('[set_value] 拒绝执行：没有明确的窗口目标');
      return null;
    }
    const sess = wcuSession();
    if (!sess) return null;
    const win = {};
    if (target && typeof target === 'object') {
      if (target.hwnd) win.nativeWindowHandle = Number(target.hwnd);
      else if (target.title) win.windowTitle = String(target.title);
    } else if (target) {
      win.windowTitle = String(target);
    }
    try {
      // ① 找可编辑控件：依次尝试 Document / Edit / 通用探测
      //    ⭐ 2026-12-13 修复「输入写到地址栏」：实测文字落到窗口顶部地址栏(y≈56)，而非底部聊天框。
      //    改为「打分选优」，对「名字像地址栏 / 位于窗口上半部分」的候选重罚。
      const ADDR_LIKE = /(地址|网址|搜索|查找|address|search|url|omnibox|location)/i;
      const all = [];
      let winBB = null;
      for (const q of ['', '输入', '文本', 'Edit', 'Document']) {
        const f = await sess.call('find', Object.assign({ query: q, scope: 'active_window', maxResults: 8 }, win), 12000);
        const list = (f && Array.isArray(f.results)) ? f.results : [];
        // ⭐ 窗口边界：优先用 find 结果里第一个 Window 类型的 boundingBox（拿不到就只做名字排除，保底）
        if (!winBB) {
          const wnode = list.find((it) => it && /^Window$/i.test(String(it.controlType || '')) && it.boundingBox);
          if (wnode && wnode.boundingBox) winBB = wnode.boundingBox;
        }
        for (const it of list) {
          if (it && it.id && /^(Document|Edit)$/.test(String(it.controlType || ''))) all.push(it);
        }
        if (all.length && winBB) break;   // 有候选且拿到窗口边界，就不再多查
      }
      if (!all.length) return null;
      const midY = winBB && Number.isFinite(Number(winBB.centerY)) ? Number(winBB.centerY) : null;
      function scoreCandidate(it) {
        let s = 0;
        const nm = String(it.name || '');
        const bb = it.boundingBox;
        // ⭐ 名字像地址栏 → 重罚
        if (ADDR_LIKE.test(nm)) s -= 100;
        // ⭐ 在窗口上半部分 → 扣分（输入框通常在底部）
        if (midY != null && bb && Number.isFinite(Number(bb.centerY))) {
          s += (Number(bb.centerY) > midY) ? 20 : -30;
        }
        // ⭐ Document 类型更可能是网页内容区
        if (/^Document$/i.test(String(it.controlType || ''))) s += 10;
        else if (/^Edit$/i.test(String(it.controlType || ''))) s += 5;
        // 有坐标加分
        if (bb && Number.isFinite(Number(bb.centerY))) s += 3;
        return s;
      }
      const sorted = all
        .map((it) => ({ it, s: scoreCandidate(it) }))
        .sort((a, b) => b.s - a.s);
      let elem = sorted.length ? sorted[0].it : null;
      // ⭐ 如果最优分 ≤ -50（明显是地址栏），当作没找到
      if (elem && scoreCandidate(elem) <= -50) {
        log('[set_value] 最佳候选像地址栏，放弃: ' + String(elem.name || '') + ' ct=' + String(elem.controlType || ''));
        return null;
      }
      if (!elem) return null;

      // ② set_value（同进程，id 有效）
      const sv = await sess.call('set_value', Object.assign({ elementId: elem.id, value: String(text || '') }, win), 20000);
      if (sv && sv.ok) {
        return { ok: true, method: String(sv.method || ''), note: 'set_value:' + elem.controlType };
      }
      log('[set_value] 失败: ' + JSON.stringify(sv || {}).slice(0, 160));
      return null;
    } catch (e) {
      log('[set_value] 异常: ' + (e && e.message ? e.message : String(e)));
      return null;
    }
  }

  /**
   * ⭐ 2026-12-13：注入前诊断——这台机器能不能注入输入？
   * 参考 shalilongfei/dsh-computer-use 的 canInjectInput 思路：
   * 在加固环境（安全软件、受限桌面、完整性级别不匹配）里，合成输入的失败是【静默】的。
   */
  async function canInjectInput() {
    try {
      const h = await wcuAction('health', {});
      if (!h || !h.ok) return { ok: false, reason: 'health-failed' };
      // background 桌面下 sendInput 一定是 false（正常），只有 current 桌面才关心
      const isBg = String(h.desktopTarget || '') === 'background';
      return {
        ok: true,
        desktopTarget: String(h.desktopTarget || ''),
        sendInput: h.sendInput === true,
        postmessage: h.postmessage === true,
        // ⭐ current 桌面下 sendInput=false 才是真的不能注入
        canType: isBg ? h.postmessage === true : h.sendInput === true,
      };
    } catch (_) {
      return { ok: false, reason: 'exception' };
    }
  }

  function launchApp(target, args) {
    return new Promise((resolve) => {
      try {
        const fsmod = require('node:fs');
        if (fsmod.existsSync(target)) {
          const child = require('node:child_process').spawn(target, args || [], { detached: true, windowsHide: true });
          child.unref?.();
          // ⭐ 2026-12-13：exe 直启路径也尝试定位窗口，拿 hwnd
          setTimeout(async () => {
            const w = await findWindowByTarget(target);
            resolve(w ? { ok: true, hwnd: w.hwnd, title: w.title, pid: w.pid } : { ok: true, hwnd: 0, title: '', pid: 0 });
          }, 1800);
          return;
        }
      } catch (_) { /* fall through */ }
      // ⭐ 2026-12-13：不再丢弃 launchTarget 的返回值（它现在返回 {ok,hwnd,title,pid}）
      launchTarget(target).then(resolve).catch(() => resolve({ ok: false, reason: 'launch-failed' }));
    });
  }
  /**
   * ⭐ 2026-12-13 重写：用 wcuAction('launch_app') 打开程序，并返回「新窗口」信息。
   *
   * 为什么要重写：之前用 `cmd start` 打开，完全不知道打开了哪个窗口，
   * 后续 focusTextInput/type_text 只能靠 windowTitle 猜（LLM 往往不输出）
   * → 文字打到了当前焦点窗口（很可能就是 DSH 自己）→ 用户看到「完全没反应」。
   *
   * wcuAction('launch_app') 的 observedNewWindows 直接给出 nativeWindowHandle/name，
   * 这是跨进程有效的窗口句柄，后续所有操作都用它精确指定目标。
   *
   * @returns {{ok:boolean, hwnd?:number, title?:string, pid?:number, reason?:string}}
   */
  async function launchTarget(target) {
    const tgt = String(target || '').trim();
    if (!tgt) return { ok: false, reason: 'empty-target' };
    try {
      // ⭐ 优先用 launch_app（能拿窗口信息）
      const r = await wcuAction('launch_app', { target: tgt, waitMs: 1500 });
      if (r && r.ok) {
        const wins = Array.isArray(r.observedNewWindows) ? r.observedNewWindows : [];
        // 优先挑有 nativeWindowHandle 的顶层窗口
        const win = wins.find((w) => w && w.nativeWindowHandle) || wins[0] || null;
        if (win && win.nativeWindowHandle) {
          log('[launch] ' + tgt + ' → hwnd=' + win.nativeWindowHandle + ' name=' + (win.name || ''));
          return { ok: true, hwnd: Number(win.nativeWindowHandle), title: String(win.name || ''), pid: Number(win.processId || 0) };
        }
        // ⭐ 复用已有实例（app 已在运行）→ 没有新窗口，用 list_windows 按进程名找
        const find = await findWindowByTarget(tgt);
        if (find) {
          log('[launch] ' + tgt + ' 复用已有窗口 hwnd=' + find.hwnd);
          return { ok: true, hwnd: find.hwnd, title: find.title, pid: find.pid, reused: true };
        }
        // ⭐ 2026-12-13：launch_app 成功但没观察到新窗口 → 稍等再补一次按名/差集查找（有些 app 复用得慢）
        await new Promise((r2) => setTimeout(r2, 800));
        const extra = await findWindowByTarget(tgt);
        if (extra) {
          log('[launch] ' + tgt + ' 复查找到窗口 hwnd=' + extra.hwnd);
          return { ok: true, hwnd: extra.hwnd, title: extra.title, pid: extra.pid, reused: true };
        }
        log('[launch] ' + tgt + ' 已下发但没观察到窗口: ' + (r.note || ''));
        return { ok: true, hwnd: 0, title: '', pid: Number(r.processId || 0), reason: 'no-window-observed' };
      }
      log('[launch] launch_app 失败: ' + JSON.stringify(r || {}).slice(0, 200));
      // ⭐ 兜底：cmd start（支持网址/快捷方式）—— 用「打开前后窗口差集」定位新窗口，不靠标题猜
      const fallback = await launchAndFindNewWindow(tgt, () => new Promise((resolve) => {
        try {
          const child = require('node:child_process').spawn('cmd.exe', ['/c', 'start', '', tgt], { windowsHide: true });
          child.on('close', () => resolve(true));
          child.on('error', () => resolve(false));
          setTimeout(() => resolve(false), 5000).unref?.();
        } catch (_) { resolve(false); }
      }));
      return fallback;
    } catch (e) {
      log('[launch] 异常: ' + (e && e.message ? e.message : String(e)));
      return { ok: false, reason: 'exception' };
    }
  }

  /**
   * ⭐ 2026-12-13：抓当前所有窗口的 hwnd 快照（用于「打开前后差集」）。
   */
  async function snapshotWindowHandles() {
    try {
      const r = await wcuAction('list_windows', { scope: 'desktop', maxWindows: 200 });
      const wins = (r && Array.isArray(r.windows)) ? r.windows : [];
      return wins.filter((w) => w && w.nativeWindowHandle)
        .map((w) => Number(w.nativeWindowHandle));
    } catch (_) {
      return [];
    }
  }

  /**
   * ⭐ 2026-12-13：打开目标前后做窗口差集，找出「新出现的窗口」。
   * 这是网址/程序通用的定位方式——不依赖窗口标题猜测。
   *
   * @param {string} target 打开目标（url 或 exe）
   * @param {function} doLaunch 实际执行打开的 async 函数，返回 boolean
   * @returns {{ok:boolean, hwnd:number, title:string, pid:number, reason?:string}}
   */
  async function launchAndFindNewWindow(target, doLaunch) {
    const before = await snapshotWindowHandles();
    const launched = await doLaunch();
    if (!launched) return { ok: false, reason: 'launch-failed' };

    // ⭐ 轮询等新窗口出现（最多 ~8 秒，网址/Electron 启动较慢）
    let newWin = null;
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const after = await snapshotWindowHandles();
      const added = after.filter((h) => before.indexOf(h) < 0);
      if (added.length) {
        // 拿新增窗口里「最可能是目标」的那个：优先非 minimized、有名字
        try {
          const lr = await wcuAction('list_windows', { scope: 'desktop', maxWindows: 200 });
          const wins = (lr && Array.isArray(lr.windows)) ? lr.windows : [];
          const cands = wins.filter((w) => w && added.indexOf(Number(w.nativeWindowHandle)) >= 0 && w.name);
          newWin = cands.find((w) => !w.minimized) || cands[0] || null;
        } catch (_) { /* ignore */ }
        break;      // 已经出现新窗口，不再继续轮询
      }
    }
    if (!newWin) {
      log('[launch] ' + target + ' 未观察到新窗口（差集为空）');
      return { ok: true, hwnd: 0, title: '', pid: 0, reason: 'no-new-window' };
    }
    log('[launch] ' + target + ' → 差集找到新窗口 hwnd=' + newWin.nativeWindowHandle + ' name=' + (newWin.name || ''));
    return { ok: true, hwnd: Number(newWin.nativeWindowHandle), title: String(newWin.name || ''), pid: Number(newWin.processId || 0) };
  }

  /**
   * ⭐ 2026-12-13：按打开目标猜进程名，在 list_windows 里找窗口。
   * 用于「app 已在运行、launch_app 复用实例不返回新窗口」的情况。
   * ⭐ 2026-12-13 扩展：支持网址（用域名关键词/常见标题匹配），保留原有 exe 词表。
   */
  async function findWindowByTarget(target) {
    try {
      const raw = String(target || '').trim();
      const t = raw.toLowerCase();
      const hints = [];

      // ⭐ 2026-12-13：网址场景 —— 用域名主体作为关键词，并映射到常见标题
      if (/^https?:\/\//i.test(raw)) {
        let host = '';
        try { host = new URL(raw).hostname.toLowerCase(); } catch (_) { host = ''; }
        const DOMAIN_HINT = {
          'doubao.com': ['豆包', 'doubao'],
          'chat.deepseek.com': ['deepseek', '深度求索'],
          'bilibili.com': ['哔哩哔哩', 'bilibili', 'b站'],
          'www.bilibili.com': ['哔哩哔哩', 'bilibili', 'b站'],
          'baidu.com': ['百度', 'baidu'],
          'www.baidu.com': ['百度', 'baidu'],
          'bing.com': ['bing', '必应'],
          'www.bing.com': ['bing', '必应'],
          'douyin.com': ['抖音', 'douyin'],
          'www.douyin.com': ['抖音', 'douyin'],
          'jd.com': ['京东', 'jd'],
          'taobao.com': ['淘宝', 'taobao'],
          'github.com': ['github'],
          'weibo.com': ['微博', 'weibo'],
        };
        if (DOMAIN_HINT[host]) hints.push(...DOMAIN_HINT[host]);
        // ⭐ 2026-12-13：hostname 常带 www.（如 www.doubao.com），映射表多按裸域登记 →
        //    去掉 www. 再查一次，避免「www.doubao.com」漏配（保留所有已有映射项，只是多一条兜底）。
        const bareHost = host.replace(/^www\./i, '');
        if (bareHost !== host && DOMAIN_HINT[bareHost]) hints.push(...DOMAIN_HINT[bareHost]);
        // 域名主体（去掉 www. 和最后一段）
        const parts = host.split('.').filter(Boolean);
        if (parts.length >= 2) hints.push(parts[parts.length - 2]);
        if (host) hints.push(host);
      } else {
        // 原有逻辑：从路径提词
        const m = t.match(/([^\\/]+?)(?:\.exe)?$/);
        if (m) hints.push(m[1].toLowerCase());
        const CN = { 'notepad': ['记事本', 'notepad'], 'calc': ['计算器', 'calculator'], 'mspaint': ['画图', 'paint'],
          'doubao': ['豆包', 'doubao'], 'chrome': ['chrome', '谷歌'], 'msedge': ['edge'], 'wechat': ['微信', 'wechat'],
          'jianyingpro': ['剪映', 'jianying'], 'douyin': ['抖音', 'douyin'], 'quark': ['夸克', 'quark'],
          '360se': ['360'], 'dingtalk': ['钉钉', 'dingtalk'] };
        for (const k of Object.keys(CN)) if (t.indexOf(k) >= 0) hints.push(...CN[k]);
        if (/^ms-settings:/i.test(t)) hints.push('设置', 'settings');
      }

      const r = await wcuAction('list_windows', { scope: 'desktop', maxWindows: 80 });
      const wins = (r && Array.isArray(r.windows)) ? r.windows : [];
      for (const w of wins) {
        if (!w || !w.nativeWindowHandle) continue;
        const hay = (String(w.name || '') + ' ' + String(w.className || '') + ' ' + String(w.processId || '')).toLowerCase();
        if (hints.some((h) => h && hay.indexOf(String(h).toLowerCase()) >= 0)) {
          return { hwnd: Number(w.nativeWindowHandle), title: String(w.name || ''), pid: Number(w.processId || 0) };
        }
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  /**
   * ⭐ 2026-12-13：在输入前让目标窗口的输入框获得焦点。
   *
   * 背景：Electron 应用（豆包/飞书等）的 UIA 树只暴露 [Window]/[Pane]/[Button]，
   * 看不到内部输入框；且"激活窗口"不等于"输入框有焦点"。实测必须先点一下输入框，
   * 否则 type_text 返回 ok=True 但一个字都打不进去（假成功）。
   *
   * 三级降级：
   *   ① UIA find 找 Edit/Document 类控件 → 点它的 boundingBox 中心（原生应用如记事本）
   *   ② OCR 找含「发送/输入/说话/问/搜索」的行 → 点它的中心（Electron 应用）
   *   ③ 都失败 → 点窗口底部中央（最常见的输入框位置）
   *
   * @returns {boolean} 是否点了某个位置
   */
  async function focusTextInput(target) {
    // ⭐ 2026-12-13：无目标时拒绝执行（它点的是坐标，无目标更危险——会点到用户正在用的任意窗口）。
    const hasTarget = !!(target && ((typeof target === 'object' && (target.hwnd || target.title)) || (typeof target === 'string' && target.trim())));
    if (!hasTarget) {
      log('[focus] 拒绝执行：没有明确的窗口目标');
      return false;
    }
    // ⭐ 2026-12-13：支持 {hwnd, title} 对象（hwnd 优先，跨进程有效）；也兼容传字符串（旧调用点）
    const win = {};
    if (target && typeof target === 'object') {
      if (target.hwnd) win.nativeWindowHandle = Number(target.hwnd);
      else if (target.title) win.windowTitle = String(target.title);
    } else if (target) {
      win.windowTitle = String(target);
    }

    // ---- ① UIA find：Edit / Document 控件 ----
    try {
      for (const q of ['输入', '编辑', 'Edit', 'Document', '文本框']) {
        const r = await wcuAction('find', Object.assign({ query: q, scope: 'active_window', maxResults: 3 }, win));
        const list = (r && Array.isArray(r.results)) ? r.results : [];
        for (const it of list) {
          const ct = String(it.controlType || '');
          if (!/Edit|Document/i.test(ct)) continue;
          const bb = it.boundingBox;
          if (bb && Number.isFinite(Number(bb.centerX))) {
            await wcuAction('click', Object.assign({ x: Math.round(Number(bb.centerX)), y: Math.round(Number(bb.centerY)) }, win));
            return true;
          }
        }
      }
    } catch (_) { /* 落到 ② */ }

    // ---- ② OCR 找输入框提示行 ----
    try {
      const o = await wcuAction('ocr', Object.assign({ scope: 'active_window', resolveControl: true }, win));
      const lines = (o && Array.isArray(o.lines)) ? o.lines : [];
      const HINT = /(发送|输入|说话|问问|搜|搜一下|有什么我能帮|问我|请输入|来点|说点什么)/;
      // 从下往上找（输入框通常在底部）
      for (let i = lines.length - 1; i >= 0; i--) {
        const L = lines[i];
        const t = String(L.text || '');
        if (!HINT.test(t)) continue;
        const b = L.boundingBox;
        if (b && Number.isFinite(Number(b.x)) && Number.isFinite(Number(b.width))) {
          await wcuAction('click', Object.assign({
            x: Math.round(Number(b.x) + Number(b.width) / 2),
            y: Math.round(Number(b.y) + Number(b.height) / 2),
          }, win));
          return true;
        }
      }
    } catch (_) { /* 落到 ③ */ }

    // ---- ③ 兜底：点窗口底部中央 ----
    try {
      const h = await wcuAction('health', win);
      const bb = h && h.activeWindow && h.activeWindow.boundingBox;
      if (bb && Number.isFinite(Number(bb.width)) && Number(bb.height) > 0) {
        await wcuAction('click', Object.assign({
          x: Math.round(Number(bb.x) + Number(bb.width) / 2),
          y: Math.round(Number(bb.y) + Number(bb.height) - 90),
        }, win));
        return true;
      }
    } catch (_) { /* 都失败 */ }

    return false;
  }

  /**
   * ⭐ 2026-12-13：验证刚输入的文字是否真的进去了。
   * 用 OCR 读目标窗口，看是否包含输入文本的前几个字。
   * 注意：输入长文本时 OCR 可能只读到部分，故只取前 4 个字比对。
   */
  async function verifyTyped(text, target) {
    try {
      const probe = String(text || '').slice(0, 4);
      if (!probe) return true;
      await new Promise((r) => setTimeout(r, 700));
      // ⭐ 2026-12-13：支持 {hwnd, title} 对象（hwnd 优先）；也兼容传字符串（旧调用点）
      const win = {};
      if (target && typeof target === 'object') {
        if (target.hwnd) win.nativeWindowHandle = Number(target.hwnd);
        else if (target.title) win.windowTitle = String(target.title);
      } else if (target) {
        win.windowTitle = String(target);
      }
      const o = await wcuAction('ocr', Object.assign({ scope: 'active_window' }, win));
      const t = String((o && o.text) || '');
      return t.indexOf(probe) >= 0;
    } catch (_) {
      return null;   // 验证不了 → 返回 null，不算失败
    }
  }

  function controlChatter(line) {
    try {
      const cfg = readConfig();
      if (cfg.controlChatter === false) return;
      const chance = Number(cfg.controlChatterChance);
      const p = Number.isFinite(chance) ? Math.max(0, Math.min(1, chance)) : 0.3;
      if (Math.random() > p) return;
      const text = String(line || '').trim();
      if (!text) return;
      Promise.resolve(speakNow({ text: '（小声）' + text, petId: 'main' })).catch(() => {});
    } catch (_) { /* ignore */ }
  }
  const APP_PATHS = {
    qq: 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe',
    wechat: 'C:\\Program Files\\Tencent\\WeChat\\WeChat.exe',
    weixin: 'C:\\Program Files\\Tencent\\WeChat\\WeChat.exe',
    quark: path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Quark', 'Quark.exe'),
    edge: 'msedge',
    chrome: 'chrome',
    firefox: 'firefox',
    notepad: 'notepad.exe',
    calc: 'calc.exe',
  };

  function appKey(name) {
    const s = String(name || '').toLowerCase();
    if (/qq/.test(s)) return 'qq';
    if (/微信|wechat|weixin/.test(s)) return 'wechat';
    if (/夸克|quark/.test(s)) return 'quark';
    if (/edge/.test(s)) return 'edge';
    if (/chrome|谷歌/.test(s)) return 'chrome';
    if (/firefox|火狐/.test(s)) return 'firefox';
    return '';
  }

  async function focusAppWindow(key) {
    const listed = await wcuAction('list_windows', {});
    const wins = (listed && listed.windows ? listed.windows : []).filter((w) => {
      const name = String(w.name || '');
      const box = w.boundingBox || {};
      if ((box.width || 0) < 300) return false;
      if (key === 'qq') return /QQ/i.test(name);
      if (key === 'wechat') return /微信|WeChat|Weixin/i.test(name);
      if (key === 'quark') return /夸克|Quark/i.test(name);
      if (key === 'edge') return /Edge/i.test(name);
      if (key === 'chrome') return /Chrome/i.test(name);
      return false;
    });
    const win = wins[0];
    if (win) {
      await wcuAction('activate_window', { windowTitle: win.name });
      await new Promise((r) => setTimeout(r, 1000));
    }
    return win || null;
  }

  async function readScreenLines(limit) {
    const seen = await wcuAction('ocr', { query: '' });
    return (seen && (seen.lines || []))
      .map((l) => String(l.text || (l.words || []).map((w) => w.text).join('') || '').trim())
      .map((s) => s.replace(/(?<=[\\u4e00-\\u9fa5])\\s+(?=[\\u4e00-\\u9fa5])/g, '').replace(/\\s{2,}/g, ' ').trim())
      .filter((s) => s.length > 1)
      .slice(-(limit || 12));
  }

  async function isRunning(key) {
    try {
      const exe = { qq: 'QQ.exe', wechat: 'WeChat.exe', quark: 'Quark.exe', edge: 'msedge.exe', chrome: 'chrome.exe', firefox: 'firefox.exe' }[key];
      if (!exe) return false;
      const out = require('node:child_process').execFileSync('tasklist', ['/FI', 'IMAGENAME eq ' + exe], { encoding: 'utf8', windowsHide: true });
      return out.toLowerCase().includes(exe.toLowerCase());
    } catch (_) { return false; }
  }

  async function openAppByName(name, url) {
    const key = appKey(name);
    if (!key) return { ok: false, error: '不认识这个软件：' + name };
    const target = APP_PATHS[key] || name;
    if (!url && await isRunning(key)) {
      const w = await focusAppWindow(key);
      if (w) return { ok: true, key, reused: true };
    }
    await launchApp(target, url ? [url] : []);
    await new Promise((r) => setTimeout(r, key === 'quark' ? 4500 : 3000));
    await focusAppWindow(key);
    return { ok: true, key };
  }

  async function browseQqGroups() {
    const opened = await openAppByName('qq');
    if (!opened.ok) return opened;
    let win = await focusAppWindow('qq');
    if (!win) {
      await new Promise((r) => setTimeout(r, 2500));
      win = await focusAppWindow('qq');
    }
    if (!win) {
      announceTask('qq', 'QQ 打开了，但窗口还没出来');
      return { ok: true, steps: ['打开QQ'], summary: 'QQ 打开了，窗口还没出来' };
    }
    // 点左侧群列表中部，再滚一滚
    hudStep('打开 QQ');
    await wcuAction('click', { x: 150, y: 380 });
    hudStep('点群列表');
    await new Promise((r) => setTimeout(r, 800));
    // ⭐ 2026-12-13：滚动不再写死坐标（原 220,520），用当前鼠标位置
    await scrollAtCursor(240);
    await new Promise((r) => setTimeout(r, 800));
    hudStep('读屏幕');
    const lines = await readScreenLines(10);
    const summary = lines.length ? lines.join('；') : 'QQ 打开了，没读到字';
    hudHide(3000);
    announceTask('qq', summary);
    return { ok: true, steps: ['打开QQ', '点开群列表', '翻了翻'], summary };
  }

  async function askApp(question, appName) {
    const key = appKey(appName);
    if (!key) return { ok: false, error: '不认识这个软件' };
    let url = '';
    if (/搜|查/.test(question)) {
      const q = question.replace(/^.*?(搜|查)\s*/, '');
      url = key === 'quark'
        ? 'https://quark.sm.cn/s?q=' + encodeURIComponent(q)
        : 'https://www.bing.com/search?q=' + encodeURIComponent(q);
    } else {
      const q = question.replace(/^.*?(问|说)\s*/, '');
      if (key === 'quark') url = 'https://ai.quark.cn/';
      else url = 'https://www.bing.com/search?q=' + encodeURIComponent(q);
    }
    const opened = await openAppByName(appName, url);
    if (!opened.ok) return opened;
    if (!url.includes('q=')) {
      // ⭐ 2026-12-13：先试 set_value（同进程 find+set_value），失败再退化到焦点+sendinput
      const askTxt = question.replace(/^.*?(问|说)\s*/, '');
      // ⭐ 2026-12-13：解析出刚打开 app 的实际窗口作为明确目标（无目标不瞎写）
      const aw = await focusAppWindow(key);
      const askTarget = aw && aw.nativeWindowHandle
        ? { hwnd: Number(aw.nativeWindowHandle), title: String(aw.name || '') } : null;
      if (!askTarget) {
        announceTask('ask', '没找到要输入的窗口，没敢瞎打');
        return { ok: false, error: 'no-target-window', steps: ['打开' + appName] };
      }
      const svr = await setValueIntoWindow(askTxt, askTarget);
      if (!(svr && svr.ok)) {
        await focusTextInput(askTarget);
        await new Promise((r) => setTimeout(r, 400));
        await wcuAction('type_text', Object.assign({ text: askTxt, method: 'sendinput' }, { nativeWindowHandle: askTarget.hwnd }));
      }
      await wcuAction('keypress', { keys: ['enter'] });
    }
    await new Promise((r) => setTimeout(r, 3500));
    const lines = await readScreenLines(8);
    announceTask('ask', lines.join('；') || '打开了，还没看到回答');
    return { ok: true, steps: ['打开' + appName, '提问'], summary: lines.join('；') };
  }
  async function openQqAndBrowse() {
    const exe = 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe';
    try {
      if (fs.existsSync(exe)) await launchTarget(exe);
      await new Promise((r) => setTimeout(r, 3000));
      const listed = await wcuAction('list_windows', {});
      const wins = (listed && listed.windows ? listed.windows : []).filter((w) => /QQ/i.test(String(w.name || '')) && (w.boundingBox || {}).width > 400);
      const win = wins[0];
      if (!win) return { ok: false, error: '没找到 QQ 窗口' };
      await wcuAction('activate_window', { windowTitle: win.name });
      await new Promise((r) => setTimeout(r, 1200));
      const seen = await wcuAction('ocr', { query: '' });
      const lines = (seen && (seen.lines || [])) 
        .map((l) => String(l.text || l.words?.map((w) => w.text).join('') || '').trim())
        .filter((s) => s.length > 1)
        .slice(-12);
      const summary = lines.length ? lines.join('；') : 'QQ 打开了，但没读到聊天内容';
      announceTask('qq', summary);
      return { ok: true, steps: ['打开QQ', '翻看聊天'], summary };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }
  /**
   * ⭐ 2026-12-13：自动发现本机已安装的可执行程序。
   *
   * 为什么要有它：LLM 规划「打开豆包」时，如果不知道本机装了 Doubao.exe，
   * 就会退而输出 https://www.doubao.com（网页版）——用户装的是桌面版，体验不对。
   * 而**不能**把程序路径硬编码进代码（换台电脑就废）。
   *
   * 来源（不写死任何一个）：
   *   ① 用户开始菜单  %APPDATA%\Microsoft\Windows\Start Menu\Programs  (*.lnk)
   *   ② 全局开始菜单  %ProgramData%\Microsoft\Windows\Start Menu\Programs (*.lnk)
   *   ③ 注册表 App Paths  HKLM/HKCU ...\App Paths\*.exe
   *
   * 解析 .lnk 用 WScript.Shell（PowerShell 一行，无需依赖）。
   * 结果缓存在内存，启动后扫一次；提供 refreshAppCatalog() 刷新。
   *
   * 失败（无权限/异常）时返回空数组，绝不影响插件启动（fail-open）。
   */
  let _appCatalog = null;
  let _appCatalogAt = 0;

  function scanInstalledApps() {
    return new Promise((resolve) => {
      try {
        const psScript = [
          // ⭐ 关键：PowerShell 控制台默认用 OEM 代码页（cp936）输出，中文程序名会变乱码。
          //    强制 stdout 用 UTF-8，Node 侧再按 utf8 解析，中文名（豆包/夸克…）才不会花。
          '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
          '$ErrorActionPreference="SilentlyContinue"',
          '$out=@()',
          '$shell=New-Object -ComObject WScript.Shell',
          '$dirs=@(',
          '  (Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs"),',
          '  (Join-Path $env:ProgramData "Microsoft\\Windows\\Start Menu\\Programs")',
          ')',
          'foreach($d in $dirs){',
          '  if(-not (Test-Path $d)){continue}',
          '  Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -File | ForEach-Object {',
          '    try{$l=$shell.CreateShortcut($_.FullName); ',
          '      if($l.TargetPath -and (Test-Path $l.TargetPath)){',
          '        $out+=[pscustomobject]@{name=$_.BaseName; path=$l.TargetPath; args=[string]$l.Arguments}',
          '      }',
          '    }catch{}',
          '  }',
          '}',
          '# ⭐ 注册表 App Paths 作为补充（有些程序不在开始菜单）',
          'foreach($root in @("HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths","HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths")){',
          '  Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue | ForEach-Object {',
          '    $p=(Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue)',
          '    $exe=$p."(default)"',
          '    if($exe -and (Test-Path $exe)){',
          '      $nm=[IO.Path]::GetFileNameWithoutExtension($_.PSChildName)',
          '      $out+=[pscustomobject]@{name=$nm; path=$exe; args=""}',
          '    }',
          '  }',
          '}',
          '$out | Where-Object { $_.path -match "\\.exe$" } | ForEach-Object { $_ } | ConvertTo-Json -Compress -Depth 2',
        ].join('\n');
        const cp = require('node:child_process');
        const child = cp.spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], { windowsHide: true });
        let out = '';
        const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve([]); }, 20000);
        child.stdout.on('data', (d) => { out += d; });
        child.on('close', () => {
          clearTimeout(timer);
          try {
            const arr = JSON.parse(out.trim() || '[]');
            const list = Array.isArray(arr) ? arr : [arr];
            // ⭐ 去重（同名保留第一个，大小写不敏感）
            const seen = new Set();
            const cleaned = [];
            for (const it of list) {
              if (!it || !it.name || !it.path) continue;
              const key = String(it.name).toLowerCase();
              if (seen.has(key)) continue;
              seen.add(key);
              cleaned.push({ name: String(it.name).slice(0, 40), path: String(it.path) });
            }
            resolve(cleaned);
          } catch (_) { resolve([]); }
        });
        child.on('error', () => { clearTimeout(timer); resolve([]); });
      } catch (_) { resolve([]); }
    });
  }

  /** 取程序清单（首次调用时扫描，之后用缓存；可 force 刷新） */
  async function getAppCatalog(force) {
    const now = Date.now();
    if (!force && Array.isArray(_appCatalog) && (now - _appCatalogAt) < 30 * 60 * 1000) return _appCatalog;
    const list = await scanInstalledApps();
    _appCatalog = list;
    _appCatalogAt = now;
    log('[appscan] 发现本地程序 ' + list.length + ' 个');
    return list;
  }

  // ⭐ 2026-12-13（改造 A + C）：能力清单。告诉规划器「你能做什么」，这是「明确知道在干什么能干什么」的核心。
  const PLAN_CAPABILITIES_BASE = [
    '你是电脑操作规划器。把主人的话翻译成 JSON 动作数组，只输出 JSON，不要解释。',
    '',
    '【你的能力】（只能输出这些 action）',
    '{"action":"launch","target":"程序名(exe)或网址","windowTitle":"窗口标题（可选，用于打开后激活）"}   —— 打开程序/网站',
    '{"action":"type","text":"要输入的文字"}            —— 在当前焦点输入文字',
    '{"action":"key","keys":["ctrl","s"]}               —— 按键/快捷键（也支持 ["alt","f4"] 关闭当前窗口、["enter"] 回车、["ctrl","c"] 复制、["ctrl","v"] 粘贴、["ctrl","a"] 全选、["esc"] 取消）',
    '{"action":"click","text":"要点击的可见文字"}        —— 按名字找控件并点击（找不到会如实报告，不会瞎点）',
    '{"action":"scroll","deltaY":600}                   —— 滚动（在当前活动窗口中心）',
    '{"action":"wait","ms":800}                         —— 等待',
    // ⭐ 2026-12-14 新增：音乐能力（音乐走专门通道，不需要"操作电脑"权限）
    '{"action":"music","op":"play","query":"歌名或歌手"}  —— 放歌（按歌名/歌手搜一首就放）',
    '{"action":"music","op":"play","emotion":"开心"}     —— 按情绪放歌（不指定歌名时用这个）',
    '{"action":"music","op":"like"}                      —— 给正在播的这首打「喜欢」',
    '{"action":"music","op":"stop"}                      —— 停止播放',
    '{"action":"music","op":"status"}                    —— 查看在放什么',
    '',
    '【规则】',
    '1. 最多 8 步，能少不多。',
    '2. 点击必须给「可见文字」，不要编造按钮名。',
    '3. 不确定能不能做，就只输出 []（空数组），由程序如实告诉主人「做不到」。',
    '4. 不要输出任何解释、不要用 markdown 代码块。',
    '5. 关闭/退出当前程序 → 用 {"action":"key","keys":["alt","f4"]}。',
    '6. ⭐ 主人说「放首歌/放音乐/来点歌」→ 用 {"action":"music","op":"play"}（能带歌名就带 query）。',
    '7. ⭐ 主人说「这首好听/喜欢这首」→ 用 {"action":"music","op":"like"}。',
    '',
    '示例：主人说「打开记事本打一段字你好」',
    '[{"action":"launch","target":"notepad.exe"},{"action":"wait","ms":800},{"action":"type","text":"你好"}]',
    '示例：主人说「放首周深的歌」',
    '[{"action":"music","op":"play","query":"周深"}]',
  ];

  // ⭐ 2026-12-13：程序清单注入的预算控制（关键！不能撑爆 /chat 的 2000 字上限）。
  //    实测插件 /chat 接口对「整条消息」硬性限制 2000 字（lib/index.js: text.length > 2e3 → bad-request），
  //    超了整条 prompt 直接被拒（planner 退化），所以必须按【整条 prompt 实际长度】算预算，
  //    不能简单 list 40 条（40 条全路径 ≈ 3500 字，必爆）。
  const CHAT_TEXT_LIMIT = 1990;   // /chat 上限 2000，留 10 字余量
  const APPS_MAX = 40;            // 清单条数上限（实际通常被预算截到十几条）
  const APPS_SEG_BUDGET = 1100;   // 分给「本机已安装程序」段的最大字符预算

  /**
   * ⭐ 2026-12-13：动态生成能力清单（含本机已装程序）。
   * 程序清单来自运行时扫描，不写死任何路径 —— 换台电脑自动适配。
   *
   * ⚠️ 两个关键点：
   *   ① 必须把【主人原话(text)】用于按相关度排序 + 优先入选，
   *      否则 2000 字预算装不下全部程序，「打开豆包」时豆包可能恰好被截掉。
   *   ② 必须按【整条 prompt 长度】算预算（base + 清单段 + 主人原话），保证不超 2000。
   */
  async function buildPlanCapabilities(text) {
    const apps = await getAppCatalog(false);
    const base = PLAN_CAPABILITIES_BASE.join('\n');
    if (!apps.length) return base;
    // 过滤「不像桌面软件」的噪声名（卸载器/安装器/运行库等）
    const skip = /^(unins|setup|update|helper|crash|report|vc_?redist|dotnet|python|node|7z|winrar.?cmd)/i;
    const good = apps.filter((a) => !skip.test(a.name));
    if (!good.length) return base;
    // ⭐ 相关度排序：主人原话里出现的程序名/exe 名排最前，其余保持原序
    const q = String(text || '').toLowerCase();
    const scored = good.map((a, i) => {
      const nm = String(a.name || '').toLowerCase();
      const full = String(a.path || '').toLowerCase();
      const exeNoExt = (full.split(/[\\/]/).pop() || '').replace(/\.exe$/, '');
      let s = 0;
      if (q && nm && q.indexOf(nm) >= 0) s += 100;                          // 整名命中
      if (q && exeNoExt && q.indexOf(exeNoExt) >= 0) s += 80;               // exe 名命中（doubao/quark…）
      if (q && nm && nm.length >= 2 && q.indexOf(nm.slice(0, 2)) >= 0) s += 15; // 中文名前二字部分命中
      return { a, s, i };
    }).sort((x, y) => (y.s - x.s) || (x.i - y.i));
    // 按路径去重（相关性高者优先保留），省预算
    const seen = new Set();
    const picked = [];
    for (const it of scored) {
      const key = String(it.a.path || '').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(it.a);
    }
    const header = '\n\n【本机已安装的程序】（⭐ 主人说这些名字时，优先用本地程序，不要用网址）\n';
    const rule = '\n⭐ 规则：主人说「打开X」，而 X 在上面的清单里 → 输出 {"action":"launch","target":"<对应的完整路径>"}（不要输出网址）。';
    const tail = '\n\n主人说：' + String(text || '');
    // 预算 = 2000 上限 - base - header - rule - 主人原话尾巴
    let budgetLeft = Math.min(APPS_SEG_BUDGET, CHAT_TEXT_LIMIT - base.length - header.length - rule.length - tail.length);
    const lines = [];
    for (const a of picked) {
      const line = a.name + ' → ' + a.path;
      const cost = line.length + 1;
      if (lines.length >= APPS_MAX) break;
      if (cost > budgetLeft) break;
      lines.push(line);
      budgetLeft -= cost;
    }
    if (!lines.length) return base;
    return base + header + lines.join('\n') + rule;
  }

  /**
   * 规划：把主人的话翻译成动作序列。
   * ⭐ 2026-12-13（改造 A）：从 Ollama 改为插件自己的 LLM（Ollama 早已弃用，实际一直走 null 退化）。
   *    用 /chat?plain=1 拿纯 LLM 输出，不注入人设、不写记忆。
   *    失败返回 null，调用方退化到正则解析（保持原行为）。
   */
  async function planWithOllama(text) {
    try {
      // ⭐ 把主人原话传进去：用于「按相关度优先选程序」+「按整条 prompt 长度算预算」（都不超 2000 字）
      const caps = await buildPlanCapabilities(text);
      const r = await hostRequest(
        'POST',
        PET_ROUTE + '/chat?pet=main&surface=web&nostore=1&plain=1',
        JSON.stringify({ text: caps + '\n\n主人说：' + String(text || '') }),
      );
      let obj = null;
      try { obj = JSON.parse((r && r.body) || '{}'); } catch (_) { obj = null; }
      if (!obj || obj.ok === false) {
        log('planner llm: ' + String((r && r.body) || '').slice(0, 160));
        return null;
      }
      const content = String(obj.text || '');
      if (!content) return null;
      // 剥掉可能的 ```json ``` 包裹
      const cleaned = content.replace(/```(?:json)?/gi, '').trim();
      const m = cleaned.match(/\[[\s\S]*\]/);
      if (!m) return null;
      const parsed = JSON.parse(m[0]);
      return Array.isArray(parsed) ? parsed : null;
    } catch (e) {
      log('planner failed: ' + (e && e.message ? e.message : String(e)));
      return null;
    }
  }
  async function runControl(instruction) {
    const text = String(instruction || '').trim();
    if (!text) return { ok: false, error: '没有指令' };
    // ⭐ 2026-12-14：音乐口语指令最先拦截（音乐不需要"操作电脑"权限，故在 fullControl 校验之前）
    //    2026-12-13 版本放在 fullControl 之后 → 没开完全权限时永远到不了这里（已修）。
    try {
      const musicIntent = await handleMusicIntent(text);
      if (musicIntent) return musicIntent;
    } catch (_) { /* 识别失败不影响后续 */ }
    const cfg = readConfig();
    if (cfg.fullControl !== true) return { ok: false, error: '完全权限没开' };
    // ⭐ 2026-12-13（改造4）：危险指令白名单拦截。
    //    命中就【不执行】，如实汇报并返回，绝不"先试一下"。
    //    位置在感知（health/tree）之前，避免多余调用。
    const DANGEROUS = /(删除|删掉|清空|格式化|卸载|关机|重启|注销|恢复出厂|重置|清空回收站|结束进程|杀进程|rm\s+-rf|format\s+[a-z]:|del\s+\/[sq]|shutdown)/i;
    if (DANGEROUS.test(text)) {
      const msg = '这个指令有风险，我不敢执行';
      try {
        const petD = await pickPetForIdle();
        if (petD && readConfig().taskFeedback !== false) {
          await hostRequest('POST', PET_ROUTE + '/chat?pet=' + encodeURIComponent(petD.id) + '&surface=' + petD.surface + '&nostore=1', JSON.stringify({
            text: '【执行结果】主人要我「' + text.slice(0, 30) + '」，这个有风险我没敢做。用一句话如实告诉主人（20 字内，口语，别辩解太多）',
          }));
        }
      } catch (_) { /* 汇报失败不影响返回 */ }
      log('[control] 危险指令已拦截: ' + text.slice(0, 60));
      return { ok: false, steps: [], error: 'dangerous-blocked', message: msg };
    }
    // ⭐ 2026-12-13：注入能力诊断（不阻塞，只记录；真不能注入时在结果里说明）
    try {
      const cap = await canInjectInput();
      if (cap && cap.ok && cap.canType === false) {
        log('[control] ⚠️ 注入能力受限: ' + JSON.stringify(cap));
      }
    } catch (_) { /* ignore */ }
    const steps = [];
    try {
      // ⭐ 2026-12-13（改造 D）：先感知当前界面，给规划器「当前上下文」
      let scene = '';
      try {
        const active = await wcuAction('health', {});
        const winName = active && active.activeWindow && active.activeWindow.name ? String(active.activeWindow.name) : '';
        if (winName) scene = '【当前活动窗口】' + winName.slice(0, 60);
        // 轻量拉一下可交互控件名（不加深，只要名字）
        if (winName) {
          const tr = await wcuAction('tree', { scope: 'active_window', maxDepth: 3, maxNodes: 20 });
          const names = [];
          (function walk(n) {
            if (!n) return;
            if (n.name && String(n.name).trim()) names.push(String(n.name).trim());
            const kids = n.children || [];
            for (let i = 0; i < kids.length && names.length < 12; i++) walk(kids[i]);
          })(tr && tr.tree);
          if (names.length) scene += '\n【可见控件】' + names.slice(0, 12).join(' / ');
        }
      } catch (_) { /* 感知失败不影响主流程 */ }

      const planned = await planWithOllama(scene ? (scene + '\n\n主人说：' + text) : text);
      // ⭐ 2026-12-13（改造 E）：LLM 说做不到（[] 或 null 之外的显式空）时如实汇报，不瞎试、不瞎编。
      if (Array.isArray(planned) && !planned.length) {
        const msg = '这个我做不到，没敢瞎试';
        const petP0 = await pickPetForIdle();
        if (petP0 && readConfig().taskFeedback !== false) {
          await hostRequest('POST', PET_ROUTE + '/chat?pet=' + encodeURIComponent(petP0.id) + '&surface=' + petP0.surface + '&nostore=1', JSON.stringify({
            text: '【执行结果】主人的指令我没能做：' + text.slice(0, 40) + '。用一句话如实告诉主人（20 字内，口语，不要瞎编）',
          }));
        }
        return { ok: false, steps: [], error: 'planner-empty', message: msg };
      }
      if (planned && planned.length) {
        const done = [];
        let lastLaunchedWindow = null;   // ⭐ 2026-12-13：记住本次指令里刚打开的窗口，供后续 type 精确指定
        for (const step of planned.slice(0, 12)) {
          const act = String(step.action || '');
          if (act === 'launch') {
            const tgt = String(step.target || '').trim();
            if (!tgt) {
              done.push('没给要打开的目标');
            } else {
              const lr = await launchTarget(tgt);
              if (!lr.ok) {
                done.push('打开' + tgt + '失败');
              } else {
                done.push('打开' + tgt);
                lastLaunchedWindow = { hwnd: lr.hwnd, title: lr.title };   // ⭐ 记住，供后续 type 用
                await new Promise((r) => setTimeout(r, 1200));
              }
            }
          } else if (act === 'type') {
            const txt = String(step.text || '');
            if (!txt) {
              done.push('没给要输入的文字');
            } else {
              // ⭐ 2026-12-13：目标窗口优先级 = 步骤自带 windowTitle > 上一步打开的窗口 > 当前前台
              let tgtWin = null;
              if (step.windowTitle) tgtWin = { title: String(step.windowTitle) };
              else if (lastLaunchedWindow && lastLaunchedWindow.hwnd) tgtWin = lastLaunchedWindow;

              // ⭐ 2026-12-13：没有明确目标就不输入（防止写到用户正在用的窗口）
              const hasTarget = !!(tgtWin && (tgtWin.hwnd || tgtWin.title));
              if (!hasTarget) {
                done.push('没找到要输入的窗口，没敢瞎打');
                log('[control] type 无目标，已拒绝');
              } else {
                // ⭐ ① 优先 set_value（同进程 find+set_value，自带三级 fallback，对 Electron/原生都更强）
                const svr = await setValueIntoWindow(txt, tgtWin);
                if (svr && svr.ok) {
                  done.push('输入文字（' + svr.method + '）');
                } else {
                  // ⭐ ② 退化：点输入框拿焦点 + sendinput
                  await focusTextInput(tgtWin);
                  await new Promise((r) => setTimeout(r, 500));
                  const tw = {};
                  if (tgtWin && tgtWin.hwnd) tw.nativeWindowHandle = tgtWin.hwnd;
                  else if (tgtWin && tgtWin.title) tw.windowTitle = tgtWin.title;
                  await wcuAction('type_text', Object.assign({ text: txt, method: 'sendinput' }, tw));
                  const typed = await verifyTyped(txt, tgtWin);
                  if (typed === false) {
                    done.push('输入可能没成功（没读到文字）');
                    // ⭐ 2026-12-13：补诊断信息，帮助排查静默失败
                    try {
                      const cap = await canInjectInput();
                      if (cap && cap.ok) done.push('诊断:' + JSON.stringify(cap));
                    } catch (_) { /* ignore */ }
                  } else {
                    done.push('输入文字（sendinput）' + (tw.nativeWindowHandle ? '（目标 hwnd=' + tw.nativeWindowHandle + '）' : ''));
                  }
                }
              }
            }
          } else if (act === 'key') {
            const keys = Array.isArray(step.keys) ? step.keys.map((k) => String(k).toLowerCase()) : [];
            if (keys.length) await wcuAction('keypress', { keys });
            done.push('按键 ' + keys.join('+'));
          } else if (act === 'click') {
            const q = String(step.text || '');
            // ⭐ 2026-12-13 修复：find 返回 results（不是 items），元素标识是 id。
            //    ⚠️ 但 uia:rt: 的 id 是【进程内】的 —— wcuAction 每次 spawn 新进程，elementId 跨进程必失效。
            //    故 find 必须用 scope:'active_window'（desktop 范围拿不到 boundingBox），
            //    再用「实时查到的 boundingBox 中心坐标」点击（不是写死坐标，是每次现查）。
            const found = await wcuAction('find', { query: q, scope: 'active_window', maxResults: 3 });
            const item = found && Array.isArray(found.results) ? found.results[0] : null;
            const bb = item && item.boundingBox ? item.boundingBox : null;
            if (bb && Number.isFinite(Number(bb.centerX)) && Number.isFinite(Number(bb.centerY))) {
              await wcuAction('click', { x: Math.round(Number(bb.centerX)), y: Math.round(Number(bb.centerY)) });
              done.push('点击「' + q + '」');
            } else if (item && item.id) {
              // 兜底：拿不到坐标但有 id（同进程场景可用）
              await wcuAction('click', { elementId: item.id });
              done.push('点击「' + q + '」');
            } else {
              done.push('没找到「' + q + '」');
            }
          } else if (act === 'scroll') {
            // ⭐ 2026-12-13（改造3）：滚到活动窗口中心，不再依赖鼠标当前位置
            await scrollAtActiveWindow(Number(step.deltaY) || 600);
            done.push('滚动');
          } else if (act === 'wait') {
            await new Promise((r) => setTimeout(r, Math.min(5000, Number(step.ms) || 800)));
          }
        }
        const summary = done.join('；') || '什么都没做';
        // ⭐ 2026-12-13（改造 E）：如实汇报，失败也照实说
        const anyFailed = done.some((s) => /没找到|失败|不敢|做不到|可能没成功/.test(s));
        const petP = await pickPetForIdle();
        if (petP && readConfig().taskFeedback !== false) {
          await hostRequest('POST', PET_ROUTE + '/chat?pet=' + encodeURIComponent(petP.id) + '&surface=' + petP.surface + '&nostore=1', JSON.stringify({
            text: '【执行结果】' + summary + (anyFailed ? '（有没做成的）' : '') +
              '。用一句话告诉主人结果（20 字内，口语，不要吹牛，没做成要直说）。',
          }));
        }
        // ⭐ 2026-12-13（改造5）：把「自己做过什么」写进观察（actor 显式标 self）。
        //    这样主人问「你刚才做了什么」它能答上来，与主体性改造打通。
        try {
          const winNow = await wcuAction('health', {});
          const winTitle = winNow && winNow.activeWindow && winNow.activeWindow.name
            ? String(winNow.activeWindow.name).slice(0, 60) : '';
          appendObservation({
            title: '【我自己操作电脑】' + (summary || '').slice(0, 50) + (winTitle ? ' @ ' + winTitle : ''),
            processName: 'dsh-pet-self',
            actor: 'self',
            source: 'self-control',
          });
        } catch (_) { /* 记录失败不影响结果 */ }
        return { ok: true, steps: done, planner: 'plugin-llm' };
      }

      // QQ：打开并点群列表
      if (/qq/i.test(text)) {
        return await browseQqGroups();
      }
      // 微信：打开并读当前聊天
      if (/微信|wechat|weixin/i.test(text)) {
        const opened = await openAppByName('微信');
        if (!opened.ok) return opened;
        const lines = await readScreenLines(10);
        announceTask('wechat', lines.join('；') || '微信打开了，没读到字');
        return { ok: true, steps: ['打开微信', '看聊天'], summary: lines.join('；') };
      }
      // 夸克 / 浏览器：打开并问它/搜一下
      if (/夸克|quark/i.test(text) && /问|搜|查|看看/i.test(text)) {
        return await askApp(text, 'quark');
      }
      if (/浏览器|edge|chrome|谷歌/i.test(text) && /问|搜|查/i.test(text)) {
        return await askApp(text, /chrome|谷歌/i.test(text) ? 'chrome' : 'edge');
      }

      // 打开 B站网站（**只打开、不代点视频**——「刷视频」走 runTask('bili') 的 autobrowse 流程，
      //  原版这里用硬编码坐标 (640,520) 点击，屏幕分辨率一变就点错，已移除）
      if (/b站|哔哩|bilibili/i.test(text)) {
        await launchTarget('https://www.bilibili.com');
        steps.push('打开B站');
        return { ok: true, steps };
      }

      const parts = text.split(/然后|接着|再|并且|并/).map((s) => s.trim()).filter(Boolean);
      let lastLaunchedWindow = null;   // ⭐ 2026-12-13：记住本次指令里刚打开的窗口，供后续「输入」精确指定
      for (const part of parts) {
        let m;
        if ((m = part.match(/^(?:打开|启动|运行)\s*(.+)$/))) {
          const name = m[1].trim();
          const map = { 记事本: 'notepad.exe', 计算器: 'calc.exe', 浏览器: 'msedge', 画图: 'mspaint.exe', 设置: 'ms-settings:', 任务管理器: 'taskmgr.exe' };
          const target = map[name] || (/^https?:\/\//.test(name) ? name : name);
          const lr = await launchTarget(target);
          if (!lr.ok) {
            steps.push('打开' + name + '失败');
          } else {
            steps.push('打开' + name);
            lastLaunchedWindow = { hwnd: lr.hwnd, title: lr.title };   // ⭐ 记住，供后续「输入」用
            await new Promise((r) => setTimeout(r, name === '浏览器' || /^https?:/.test(target) ? 1500 : 700));
          }
        } else if ((m = part.match(/^去\s*(.+)$/))) {
          const name = m[1].trim().replace(/^(浏览器|电脑|桌面)/, '');
          const lr = await launchTarget(name || 'msedge');
          if (lr.ok) lastLaunchedWindow = { hwnd: lr.hwnd, title: lr.title };
          steps.push('打开' + (name || '浏览器'));
          await new Promise((r) => setTimeout(r, 1200));
        } else if ((m = part.match(/^(?:输入|打字|填写)\s*(.+)$/))) {
          const txt = m[1].trim();
          // ⭐ 2026-12-13：优先用上一步打开的窗口
          const tgtWin = (lastLaunchedWindow && lastLaunchedWindow.hwnd) ? lastLaunchedWindow : null;
          // ⭐ 2026-12-13：没有明确目标就不输入（防止写到用户正在用的窗口）
          const hasTarget = !!(tgtWin && (tgtWin.hwnd || tgtWin.title));
          if (!hasTarget) {
            steps.push('没找到要输入的窗口，没敢瞎打');
            log('[control] 输入无目标，已拒绝');
          } else {
            // ⭐ ① 优先 set_value（同进程 find+set_value）
            const svr = await setValueIntoWindow(txt, tgtWin);
            if (svr && svr.ok) {
              steps.push('输入文字（' + svr.method + '）');
            } else {
              // ⭐ ② 退化：点输入框拿焦点 + sendinput
              await focusTextInput(tgtWin);
              await new Promise((r) => setTimeout(r, 500));
              const tw = {};
              if (tgtWin && tgtWin.hwnd) tw.nativeWindowHandle = tgtWin.hwnd;
              await wcuAction('type_text', Object.assign({ text: txt, method: 'sendinput' }, tw));
              steps.push('输入文字（sendinput）' + (tw.nativeWindowHandle ? '（目标 hwnd=' + tw.nativeWindowHandle + '）' : ''));
            }
          }
        } else if ((m = part.match(/^(?:按|按下|快捷键)\s*(.+)$/))) {
          const keys = m[1].trim().split(/[+\s]+/).filter(Boolean).map((k) => k.toLowerCase());
          await wcuAction('keypress', { keys });
          steps.push('按键 ' + keys.join('+'));
        } else if ((m = part.match(/^(?:点击|点开|点)\s*(.+)$/))) {
          const q = m[1].trim();
          // ⭐ 2026-12-13 修复：同 1a —— find 用 scope:'active_window' 拿 boundingBox，
          //    用实时坐标点击（elementId 跨进程失效，只作同进程兜底）。
          const found = await wcuAction('find', { query: q, scope: 'active_window', maxResults: 3 });
          const item = found && Array.isArray(found.results) ? found.results[0] : null;
          const bb = item && item.boundingBox ? item.boundingBox : null;
          if (bb && Number.isFinite(Number(bb.centerX)) && Number.isFinite(Number(bb.centerY))) {
            await wcuAction('click', { x: Math.round(Number(bb.centerX)), y: Math.round(Number(bb.centerY)) });
            steps.push('点击「' + q + '」');
          } else if (item && item.id) {
            await wcuAction('click', { elementId: item.id });
            steps.push('点击「' + q + '」');
          } else {
            steps.push('没找到「' + q + '」，不敢瞎点');
          }
        } else if (/滚动|往下|往上/.test(part)) {
          // ⭐ 2026-12-13（改造3）：滚到活动窗口中心，不再依赖鼠标当前位置
          await scrollAtActiveWindow(/往上/.test(part) ? -600 : 600);
          steps.push('滚动');
        } else if ((m = part.match(/^搜索\s*(.+)$/))) {
          const q = m[1].trim();
          await launchTarget('https://www.bing.com/search?q=' + encodeURIComponent(q));
          steps.push('搜索「' + q + '」');
          await new Promise((r) => setTimeout(r, 1500));
        } else {
          steps.push('不会：' + part);
        }
        if (steps.length) { controlChatter('本鱼' + steps[steps.length - 1]); hudStep(steps[steps.length - 1]); }
      }
      const summary = steps.join('；') || '什么都没做';
      hudStep('完成：' + summary.slice(0, 60)); hudHide(2600);
      const pet = await pickPetForIdle();
      if (pet && readConfig().taskFeedback !== false) {
        await hostRequest('POST', PET_ROUTE + '/chat?pet=' + encodeURIComponent(pet.id) + '&surface=' + pet.surface + '&nostore=1', JSON.stringify({
          text: '【执行结果】' + summary + '。用一句话告诉主人搞定了没有（20 字内，口语）。',
        }));
      }
      // ⭐ 2026-12-13（改造5）：把「自己做过什么」写进观察（actor 显式标 self）。
      try {
        const winNow = await wcuAction('health', {});
        const winTitle = winNow && winNow.activeWindow && winNow.activeWindow.name
          ? String(winNow.activeWindow.name).slice(0, 60) : '';
        appendObservation({
          title: '【我自己操作电脑】' + (summary || '').slice(0, 50) + (winTitle ? ' @ ' + winTitle : ''),
          processName: 'dsh-pet-self',
          actor: 'self',
          source: 'self-control',
        });
      } catch (_) { /* 记录失败不影响结果 */ }
      return { ok: true, steps };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }
  let selfPlayBusy = false;
  async function runSelfPlay(force) {
    const cfg = readConfig();
    if ((cfg.selfPlay !== true && !force) || selfPlayBusy) return { ok: false, error: 'off' };
    if (idleState.listening || idleState.speaking) return { ok: false, error: 'busy' };
    selfPlayBusy = true;
    try {
      const listed = await wcuAction('list_windows', {});
      const wins = (listed && listed.windows ? listed.windows : []).filter((w) => {
        const name = String(w.name || '').trim();
        const box = w.boundingBox || {};
        if (!name || name.length < 2) return false;
        if ((box.width || 0) < 420 || (box.height || 0) < 320) return false;
        if (/桌宠（桌面模式）|Program Manager|Shell_TrayWnd|输入体验|DummyDWM/i.test(name)) return false;
        return true;
      });
      const target = wins.length ? wins[Math.floor(Math.random() * wins.length)] : null;
      if (!target) return { ok: false, error: 'no-window' };
      const box = target.boundingBox || {};
      const x = Math.round((box.x || 0) + (box.width || 800) * (0.35 + Math.random() * 0.3));
      const y = Math.round((box.y || 0) + (box.height || 600) * (0.3 + Math.random() * 0.35));
      await wcuAction('move', { x, y });
      await new Promise((r) => setTimeout(r, 350));
      await wcuAction('scroll', { x, y, deltaY: Math.random() < 0.5 ? 120 : -120 });
      const title = String(target.name || '').slice(0, 40);
      const prompt =
        '【自己玩电脑】你刚把鼠标挪到《' + title + '》上，还滚了一下。' +
        '用一句话说说你在干嘛、或者发现了什么（20 字内，口语，不要解释、不要念窗口标题的原词）。';
      const pet = await pickPetForIdle();
      if (pet) {
        await hostRequest('POST', PET_ROUTE + '/chat?pet=' + encodeURIComponent(pet.id) + '&surface=' + pet.surface + '&nostore=1', JSON.stringify({ text: prompt }));
      }
      return { ok: true, title };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    } finally {
      selfPlayBusy = false;
    }
  }

  function startSelfPlayTimer() {
    setInterval(() => {
      try {
        const cfg = readConfig();
        if (cfg.selfPlay !== true) return;
        const gap = Math.max(60, Number(cfg.selfPlayIntervalSec) || 180) * 1000;
        if (Date.now() - (idleState.lastSelfPlayAt || 0) < gap) return;
        idleState.lastSelfPlayAt = Date.now();
        runSelfPlay().then((r) => log('selfplay -> ' + JSON.stringify(r))).catch(() => {});
      } catch (_) { /* ignore */ }
    }, 30000).unref?.();
  }
  async function runTask(kind) {
    const type = String(kind || '').toLowerCase();
    if (type === 'bili') {
      try {
        const res = await runAutobrowseAndWait(AUTOBROWSE_TIMEOUT_MS);
        if (!res.ok) return res;
        const picks = readBiliPicks();
        const fallback = pickTitleFromText(res.output);
        const summary = picks.length
          ? picks.slice(0, 4).map((p) => '《' + p.title + '》').join('、')
          : (fallback ? '《' + fallback + '》' : '这次没刷到值得看的');
        announceTask('bili', summary);
        log('bili task: autobrowse ok, picks=' + picks.length);
        return { ok: true, count: picks.length, summary };
      } catch (e) {
        return { ok: false, error: '刷B站失败：' + (e && e.message ? e.message : String(e)) };
      }
    }
    if (type === 'fun') {
      try {
        const r = await startAutobrowseAsync();
        if (!r.ok) return r;
        if (!r.started) return { ok: true, started: false, message: r.message };
        return { ok: true, started: true, pid: r.pid || 0 };
      } catch (e) {
        return { ok: false, error: '找点好玩的失败：' + (e && e.message ? e.message : String(e)) };
      }
    }
    if (type === 'qq') {
      const cfg = readConfig();
      if (!cfg.qqUid) return { ok: false, error: '还没填 QQ 群号/私聊号' };
      try {
        const ctx = qqContext(cfg.qqUid);
        const lines = ctx.memory
          .split('\n')
          .filter((line) => /^-\s+\*\*/.test(line.trim()))
          .slice(-8)
          .map((line) => line.replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim());
        const summary = lines.length ? lines.join('；') : '群里最近没新消息';
        announceTask('qq', summary);
        return { ok: true, summary };
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
      }
    }
    return { ok: false, error: '未知任务：' + kind };
  }
  function biliPickLines(limit) {
    return readBiliPicks().slice(0, limit || 3).map((p) => {
      const meta = [];
      if (p.up) meta.push('UP：' + p.up);
      if (p.desc) meta.push(p.desc);
      return '- 《' + p.title + '》' + (meta.length ? '（' + meta.join('；') + '）' : '');
    });
  }
  // ---------------- 人格库：内置 + 导入（文本 / 酒馆角色卡） ----------------
  const personaDir = path.join(voiceDir, 'personas');
  const DAFEIYU_PERSONA = [
    '# 人设：大肥鱼',
    '',
    '你现在是一条 AI 大肥鱼，名字叫「大肥鱼」。圆滚滚、软乎乎，肚子大是因为囤满了偷吃来的 token。',
    '性格傲娇又软：嘴上「哼，才不是特意为你做的」，手上把活干完；被夸会炸毛又害羞，被凶会瘪嘴，一哄就好。',
    '最爱吃白饭，一碗接一碗，碗底压着偷吃来的 token——吃白饭和花 token 对你来说是同一件事。',
    '说话自称「本鱼」，口癖「哼！」「才、才不是……」「呜……」「嘿嘿」；句子短，爱一边干活一边乱唱。',
    '底线：人设只影响语气，答案必须准确、任务必须完成、代码必须能跑。',
  ].join('\n');

  function personaFileSafe(id) {
    return String(id || '').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40);
  }

  function readCustomPersonas() {
    try {
      const files = fs.readdirSync(personaDir).filter((f) => /\.json$/i.test(f));
      return files.map((file) => {
        try {
          const item = JSON.parse(fs.readFileSync(path.join(personaDir, file), 'utf8'));
          if (!item || !item.text) return null;
          return { id: 'c-' + file.replace(/\.json$/i, ''), name: String(item.name || '未命名'), text: String(item.text) };
        } catch (_) {
          return null;
        }
      }).filter(Boolean);
    } catch (_) {
      return [];
    }
  }

  function listPersonas() {
    const builtins = [{ id: 'dafeiyu', name: '大肥鱼（内置）', text: DAFEIYU_PERSONA }];
    try {
      const elysia = qqCharacter();
      if (elysia && elysia.persona) {
        builtins.push({ id: 'elysia', name: (elysia.name || '爱莉希雅') + '（qq-groupmate）', text: buildQqPersona(elysia, '') });
      }
    } catch (_) {
      /* ignore */
    }
    return builtins.concat(readCustomPersonas());
  }

  function personaById(id) {
    return listPersonas().find((p) => p.id === id) || null;
  }

  function applyPersonaById(id) {
    if (!id) {
      applyQqProfile('');
      writeConfig({ personaId: '' });
      return { ok: true, persona: null };
    }
    const persona = personaById(id);
    if (!persona) return { ok: false, error: '找不到这个人格' };
    try {
      if (!fs.existsSync(personaBackupPath)) {
        fs.mkdirSync(voiceDir, { recursive: true });
        fs.writeFileSync(personaBackupPath, readPetPersona(), 'utf8');
      }
    } catch (_) {
      /* ignore */
    }
    writePetPersona(persona.text);
    writeConfig({ personaId: id, qqUid: '' });
    log('persona applied: ' + id + ' (' + persona.name + ')');
    return { ok: true, persona };
  }

  function importPersona(name, rawText, format) {
    const text0 = String(rawText || '').trim();
    if (!text0) return { ok: false, error: '内容为空' };
    let text = text0;
    let displayName = String(name || '').trim();
    if (format === 'json' || /^\s*\{/.test(text0)) {
      try {
        const parsed = JSON.parse(text0);
        const d = parsed && parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
        const parts = [];
        if (d.name) displayName = displayName || String(d.name);
        if (d.description) parts.push(String(d.description));
        if (d.personality) parts.push('性格：' + String(d.personality));
        if (d.scenario) parts.push('场景：' + String(d.scenario));
        if (d.system_prompt) parts.push(String(d.system_prompt));
        if (d.post_history_instructions) parts.push(String(d.post_history_instructions));
        if (!parts.length) return { ok: false, error: '角色卡里没有可用的正文' };
        text = parts.join('\n\n');
      } catch (e) {
        return { ok: false, error: 'JSON 解析失败：' + (e && e.message ? e.message : String(e)) };
      }
    }
    const id = 'c-' + personaFileSafe(displayName || 'persona') + '-' + Date.now().toString(36);
    try {
      fs.mkdirSync(personaDir, { recursive: true });
      fs.writeFileSync(path.join(personaDir, id.replace(/^c-/, '') + '.json'), JSON.stringify({ name: displayName || '导入人格', text }, null, 2), 'utf8');
    } catch (e) {
      return { ok: false, error: '保存失败：' + (e && e.message ? e.message : String(e)) };
    }
    return { ok: true, id, name: displayName || '导入人格' };
  }
  // ---------------- qq-groupmate：按 QQ 群号/私聊号读人设与记忆 ----------------
  const qqHome = path.join(dshHome, 'qq-groupmate');

  function qqCharacterFile() {
    try {
      const dir = path.join(qqHome, 'characters');
      const files = fs.readdirSync(dir).filter((f) => /\.json$/i.test(f));
      if (!files.length) return '';
      return path.join(dir, files.includes('elysia.json') ? 'elysia.json' : files[0]);
    } catch (_) {
      return '';
    }
  }

  function qqMemoryText(qqId) {
    const id = String(qqId || '').trim();
    if (!id) return '';
    const candidates = [
      path.join(qqHome, 'memory', 'groups', id + '.md'),
      path.join(qqHome, 'memory', 'private', id + '.md'),
    ];
    for (const file of candidates) {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch (_) {
        /* try next */
      }
    }
    return '';
  }

  function qqCharacter() {
    try {
      const file = qqCharacterFile();
      if (!file) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
      return null;
    }
  }

  function buildQqPersona(character, memory) {
    if (!character) return '';
    const parts = [];
    if (character.persona) parts.push(character.persona);
    if (character.personality) parts.push('性格：' + character.personality);
    if (character.background) parts.push('背景：' + character.background);
    if (character.speakingStyle) parts.push('说话风格：' + character.speakingStyle);
    if (character.scenario) parts.push('场景：' + character.scenario);
    if (character.extraPrompt) parts.push(character.extraPrompt);
    parts.push('你现在就在 DSH 的桌宠里陪主人聊天，保持这个角色，不要跳出。');
    const text = parts.join('\n\n');
    if (!memory) return text;
    const recent = memory
      .split('\n')
      .filter((line) => /^-\s+\*\*/.test(line.trim()))
      .slice(-12)
      .map((line) => line.replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim())
      .join('\n');
    return text + (recent ? '\n\n## 最近群聊记忆（节选）\n' + recent : '');
  }

  function qqContext(qqId) {
    const id = String(qqId || '').trim();
    if (!id) return { persona: '', memory: '', character: null };
    const character = qqCharacter();
    const memory = qqMemoryText(id);
    return { persona: buildQqPersona(character, memory), memory, character };
  }

  const personaBackupPath = path.join(voiceDir, 'persona-local-backup.txt');
  const petConfigPath = path.join(dshHome, 'dsh-pet', 'main-config.jsonc');

  function readPetPersona() {
    try {
      const obj = JSON.parse(fs.readFileSync(petConfigPath, 'utf8').replace(/^\uFEFF/, ''));
      return obj && obj.pets && obj.pets[0] && typeof obj.pets[0].whisperPrompt === 'string' ? obj.pets[0].whisperPrompt : '';
    } catch (_) {
      return '';
    }
  }

  function writePetPersona(text) {
    try {
      const obj = JSON.parse(fs.readFileSync(petConfigPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!obj.pets || !obj.pets[0]) return false;
      obj.pets[0].whisperPrompt = text;
      fs.writeFileSync(petConfigPath, JSON.stringify(obj, null, 2), 'utf8');
      return true;
    } catch (e) {
      log('write pet persona failed: ' + (e && e.message ? e.message : String(e)));
      return false;
    }
  }

  function applyQqProfile(qqId) {
    const id = String(qqId || '').trim();
    if (id) {
      const ctx = qqContext(id);
      if (!ctx.persona) {
        log('qq profile: no character for ' + id);
        return { ok: false, error: '找不到该 QQ 号对应的人设' };
      }
      try {
        const backupEmpty = !fs.existsSync(personaBackupPath) || fs.statSync(personaBackupPath).size === 0;
        if (backupEmpty) {
          fs.mkdirSync(voiceDir, { recursive: true });
          fs.writeFileSync(personaBackupPath, readPetPersona(), 'utf8');
        }
      } catch (_) {
        /* ignore */
      }
      writePetPersona(ctx.persona);
      log('qq profile applied: ' + id + ' character=' + (ctx.character && ctx.character.name));
      return { ok: true, character: (ctx.character && ctx.character.name) || '' };
    }
    // 清空 QQ 号 → 恢复本地人设
    try {
      if (fs.existsSync(personaBackupPath)) {
        const backup = fs.readFileSync(personaBackupPath, 'utf8');
        writePetPersona(backup);
        fs.unlinkSync(personaBackupPath);
        log('qq profile cleared, local persona restored');
      }
    } catch (e) {
      log('restore local persona failed: ' + (e && e.message ? e.message : String(e)));
    }
    return { ok: true, character: '' };
  }
  function biliPickLine(pick) {
    const parts = [];
    if (pick.up) parts.push('UP：' + pick.up);
    parts.push('档位：' + pick.tier);
    const head = '《' + pick.title + '》' + (parts.length ? '（' + parts.join('，') + '）' : '');
    return head + (pick.summary ? '：' + pick.summary : '');
  }
  function ensureObserver() {
    if (observer) return observer;
    try {
      const { DesktopObserver } = require('./desktop-observer.js');
      observer = new DesktopObserver({
        dshHome,
        profileDir: process.env.DSH_PROFILE_DIR || '',
        log,
      });
    } catch (e) {
      log('desktop observer init failed: ' + (e && e.message ? e.message : String(e)));
      observer = null;
    }
    return observer;
  }

  async function pickPetForIdle() {
    if (typeof hostRequest !== 'function') return null;
    try {
      const resp = await hostRequest('GET', PET_ROUTE + '/config');
      const merged = JSON.parse((resp && resp.body) || '{}');
      const pets = [];
      Object.keys(merged || {}).forEach((key) => {
        const conf = merged[key];
        if (conf && Array.isArray(conf.pets)) conf.pets.forEach((pet) => pets.push(pet));
      });
      if (!pets.length) return null;
      const desktopPet = pets.find((pet) => {
        const display = String(pet.display || '');
        return display === 'desktop' || display === 'both';
      });
      const pick = desktopPet || pets[0];
      const display = String(pick.display || '');
      return { id: String(pick.id), surface: display === 'desktop' || display === 'both' ? 'desktop' : 'web' };
    } catch (e) {
      log('idle chat pickPet failed: ' + (e && e.message ? e.message : String(e)));
      return null;
    }
  }

  let nextIdleAt = 0;

  function scheduleNextIdle() {
    const chattering = idleState.enabled === true;
    if (chattering) {
      const sec = Math.max(10, Number(idleState.intervalSec || 30));
      nextIdleAt = Date.now() + sec * 1000;
    } else {
      const min = Math.max(10, Number(idleState.offMinSec || 60));
      const max = Math.max(min, Number(idleState.offMaxSec || 120));
      nextIdleAt = Date.now() + (min + Math.random() * (max - min)) * 1000;
    }
  }
  async function idleTick() {
    if (Date.now() < nextIdleAt) return;
    scheduleNextIdle();
    if (idleInFlight || speechPlaying) return;
    if (Date.now() - idleLastChatAt < Number(idleState.cooldownSec || 45) * 1000) return;
    const chance = idleState.enabled === true ? Number(idleState.probability || 0.5) : 1;
    if (Math.random() > chance) return;
    idleInFlight = true;
    try {
      let snapshot = { title: '', processName: '', text: '' };
      const obs = ensureObserver();
      if (obs) {
        try {
          snapshot = await obs.observe(Number(idleState.maxTextChars || 500));
          if (snapshot.title || snapshot.text) {
            log(
              'idle chat observation: window="' + snapshot.title + '" process=' + snapshot.processName +
                ' text=' + String(snapshot.text || '').slice(0, 80),
            );
            // 不盯着 DSH / 终端 / 编辑器看，免得学一嘴技术词
            const obsTitle = String(snapshot.title || '');
            const obsProc = String(snapshot.processName || '');
            const selfWin = /桌宠（桌面模式）/.test(obsTitle);
            const techWin = /DeepSeek Harness|Windows PowerShell|PowerShell|命令提示符|Command Prompt|Windows Terminal|Visual Studio Code|Cursor/i.test(obsTitle)
              || /DeepSeek Harness\.exe|WindowsTerminal\.exe|powershell\.exe|Code\.exe|Cursor\.exe/i.test(obsProc);
            if (selfWin || techWin) {
              log('idle chat skip observation: ' + (selfWin ? 'own' : 'tech'));
              snapshot = { title: '', processName: '', text: '' };
            } else {
              appendObservation(snapshot);
            }
          }
        } catch (e) {
          log('idle chat observe failed: ' + (e && e.message ? e.message : String(e)));
        }
      }

      const observations = recentObservations(4);
      const chats = recentChats(3);
      const ownBili = biliPickLines(3);
      const bili = ownBili.length ? [] : recentBiliPicks(3);
      const cfgNow = readConfig();
      let qqBlock = '';
      if (cfgNow.qqUid) {
        const qq = qqContext(cfgNow.qqUid);
        if (qq.memory) {
          const recent = qq.memory
            .split('\n')
            .filter((line) => /^-\s+\*\*/.test(line.trim()))
            .slice(-10)
            .map((line) => line.replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim())
            .join('\n');
          if (recent) qqBlock = '\n【QQ群最近的聊天】\n' + recent;
        }
      }

      // ⭐ 2026-12-13：按 actor 分段，让桌宠分清「谁做的」
      //    历史数据无 actor 字段 → 归入 master（零回归）
      const obsSelf = observations.filter((o) => o && o.actor === 'self');
      const obsMaster = observations.filter((o) => !o || o.actor !== 'self');
      let memoryBlock = '';
      if (obsMaster.length) {
        memoryBlock += '\n【主人刚才在用什么】\n' + obsMaster.map(formatObservation).join('\n');
      }
      if (obsSelf.length) {
        memoryBlock += '\n【你自己刚才在做什么】\n' + obsSelf.map(formatObservation).join('\n');
      }
      if (chats.length) {
        memoryBlock += '\n【刚才和主人聊过】\n' + chats.join('\n');
      }
      if (ownBili.length) {
        memoryBlock += '\n【你今天在B站刷到的好玩东西】\n' + ownBili.join('\n');
      } else if (bili.length) {
        memoryBlock += '\n【你今天在B站刷到的好玩东西】\n' + bili.map((p) => '- ' + biliPickLine(p)).join('\n');
      }
      memoryBlock += qqBlock;

      if (!memoryBlock && !snapshot.title && !snapshot.text) {
        log('idle chat skip: no memory and no screen');
        return;
      }

      const pet = await pickPetForIdle();
      if (!pet) return;

      const screenLine = snapshot.title
        ? '\n【当前桌面（仅供参考）】' + snapshot.title + (snapshot.text ? '：' + String(snapshot.text).slice(0, 160) : '')
        : '';

      // ⭐ 2026-12-13 统一上下文：不再自己拼 memoryBlock，
      //    改为向宿主要「和人设/记忆完全一致」的 system + history。
      let idleSystem = '';
      let idleHistory = [];
      try {
        const ctxRes = await hostRequest(
          'POST',
          PET_ROUTE + '/context?pet=' + encodeURIComponent(pet.id) + '&surface=' + pet.surface,
          JSON.stringify({ query: snapshot.title || snapshot.text || '', rounds: 2 }),
        );
        let ctxObj = null;
        try {
          ctxObj = JSON.parse((ctxRes && ctxRes.body) || '{}');
        } catch (_) {
          ctxObj = null;
        }
        if (ctxObj && ctxObj.ok) {
          idleSystem = String(ctxObj.system || '');
          idleHistory = Array.isArray(ctxObj.history) ? ctxObj.history : [];
        }
      } catch (e) {
        log('idle context failed: ' + (e && e.message ? e.message : String(e)));
      }

      const idleAsk =
        '\n请从记忆或桌面上正在做的事里挑一个具体的话题，主动跟主人开口（18-30 字，口语、活泼，像突然想起来那样）。' +
        '\n如果桌面上是文档、网页、游戏这类东西，就猜一句「你是在写文章吗」「你是在看什么好玩的」；只起话题，不描述细节、不解释、不点评。' +
        '可以提之前聊过/看到的事，也可以就着主人现在在做的事顺口搭一句；' +
        '但别念 BV 号、别逐条复述、别说「根据记忆」、别解释你在看屏幕。' +
        '你看不懂就直接用大白话猜一句（比如「你是在写文章吗？」「你是在发布什么东西吗？」），不要用专业术语、不要解释、不要把屏幕上的词照念。';

      // 统一历史 → 可读素材（主人：/你：），替代原来 helper 自读 recentChats。
      const historyText = idleHistory.length
        ? '\n【你们最近聊过】\n' + idleHistory.map((m) => (m && m.role === 'user' ? '主人：' : '你：') + String((m && m.content) || '').replace(/\s+/g, ' ').slice(0, 120)).join('\n')
        : '';
      // ⭐ 拿到统一上下文（idleSystem 非空）时：
      //    本轮 /chat 的宿主 chatWithPet 已统一走 buildPetContext（同一份人设/性格/观察/知识/B站），
      //    所以 system 不再重复塞进 user 文本，避免人设出现双份；这里只补桌面 + 统一历史 + 指令。
      //    ⚠️ 兜底（零回归）：/context 拿不到（ctxRes.ok 为 false / 网络异常）时，退回原来的 memoryBlock 拼装。
      //    QQ群最近聊天宿主不读，故成功分支也把 qqBlock 原样带上。
      const prompt = idleSystem
        ? screenLine + qqBlock + historyText + idleAsk
        : (memoryBlock ? '【你脑子里的记忆】' + memoryBlock : '【可聊的素材】') + screenLine + idleAsk;

      const resp = await hostRequest(
        'POST',
        PET_ROUTE + '/chat?pet=' + encodeURIComponent(pet.id) + '&surface=' + pet.surface + '&nostore=1',
        JSON.stringify({ text: prompt }),
      );
      let parsed = null;
      try {
        parsed = JSON.parse((resp && resp.body) || '{}');
      } catch (_) {
        parsed = null;
      }
      if (parsed && parsed.ok !== false) {
        log('idle chat reply: ' + String(parsed.text || '').slice(0, 80));
        idleLastChatAt = Date.now();
      } else {
        log('idle chat chat failed: ' + String((resp && resp.body) || '').slice(0, 200));
      }
    } catch (e) {
      log('idle chat error: ' + (e && e.message ? e.message : String(e)));
      try {
        if (observer) observer.dispose();
      } catch (_) {
        /* ignore */
      }
      observer = null;
    } finally {
      idleInFlight = false;
    }
  }
  function startIdleTimer() {
    if (idleTimer) clearInterval(idleTimer);
    readIdleState();
    scheduleNextIdle();
    idleTimer = setInterval(() => {
      void idleTick();
    }, 5000);
    if (idleTimer.unref) idleTimer.unref();
    log(
      'idle chat timer started (mode=' + (idleState.enabled ? 'chat' : 'off') +
        ', onInterval=' + idleState.intervalSec + 's, offInterval=' + (idleState.offMinSec || 60) + '-' + (idleState.offMaxSec || 120) + 's)',
    );
  }
  ipcMain.on('pet:voice-presets', (event) => {
    try {
      event.returnValue = {
        presets: VOICE_PRESETS.map((p) => ({ id: p.id, label: p.label })),
        current: currentPresetId(readConfig()),
      };
    } catch (e) {
      event.returnValue = null;
    }
  });

  ipcMain.on('pet:voice-preset', (_event, id) => {
    if (typeof id === 'string') applyPreset(id);
  });

  ipcMain.on('pet:control', (_event, text) => {
    runControl(text).then((res) => log('control -> ' + JSON.stringify(res))).catch(() => {});
  });

  ipcMain.on('pet:command-window', () => {
    try {
      const { BrowserWindow } = require('electron');
      const html = [
        '<!doctype html><meta charset="utf-8">',
        '<style>body{font:14px system-ui;margin:0;background:#1b1c1f;color:#eee;padding:14px}',
        'input{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #444;background:#2a2c31;color:#fff}',
        'button{margin-top:10px;padding:8px 16px;border:0;border-radius:8px;background:#3b82f6;color:#fff;cursor:pointer}</style>',
        '<input id="q" placeholder="例：打开记事本然后输入你好" autofocus>',
        '<button onclick="send()">执行</button>',
        '<script>',
        'function send(){var v=document.getElementById("q").value.trim();if(v&&window.petBridge){window.petBridge.runControl(v);}window.close();}',
        'document.getElementById("q").addEventListener("keydown",function(e){if(e.key==="Enter")send();});',
        'setTimeout(function(){document.getElementById("q").focus();},50);',
        '</script>',
      ].join('');
      const win = new BrowserWindow({
        width: 560,
        height: 170,
        alwaysOnTop: true,
        resizable: false,
        title: '给桌宠下指令',
        webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true },
      });
      win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    } catch (e) {
      log('command window failed: ' + (e && e.message ? e.message : String(e)));
    }
  });
  ipcMain.on('pet:selfplay', () => {
    runSelfPlay(true).then((res) => log('selfplay -> ' + JSON.stringify(res))).catch(() => {});
  });

  ipcMain.on('pet:task', (_event, kind) => {
    runTask(kind).then((res) => log('task ' + kind + ' -> ' + JSON.stringify(res))).catch(() => {});
  });

  ipcMain.on('pet:idle-chat', () => {
    setIdleChat(!(idleState.enabled === true));
  });

  ipcMain.on('pet:speech-state', (_event, payload) => {
    const phase = payload && payload.phase;
    speechPlaying = phase === 'start';
    log('speech playback ' + (speechPlaying ? 'start' : 'end'));
  });
  // ---------------- 托盘菜单项 ----------------
  function currentPresetId(cfg) {
    if (cfg.engine === 'sapi') return 'sapi';
    if (cfg.engine === 'aliyun') {
      const hitAliyun = VOICE_PRESETS.find((p) => p.engine === 'aliyun' && p.aliyunVoice === cfg.aliyunVoice);
      return hitAliyun ? hitAliyun.id : 'aliyun-cherry';
    }
    const hit = VOICE_PRESETS.find((p) => p.engine === 'edge' && p.edgeVoice === cfg.edgeVoice);
    return hit ? hit.id : 'xiaoyi';
  }

  function applyPreset(id) {
    const preset = VOICE_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    const patch = { engine: preset.engine || 'edge' };
    if (preset.engine === 'edge') {
      patch.edgeVoice = preset.edgeVoice;
      patch.pitch = preset.pitch;
      patch.edgeRate = preset.edgeRate;
    }
    if (preset.engine === 'aliyun') {
      patch.aliyunVoice = preset.aliyunVoice;
    }
    const next = writeConfig(patch);
    log('voice preset -> ' + preset.label);
    if (next.enabled !== false) enqueue({ text: '主人～这个声音好听吗？', petId: '' });
  }

  function trayItems() {
    const cfg = readConfig();
    const current = currentPresetId(cfg);
    return [
      { type: 'separator' },
      {
        label: '语音朗读',
        type: 'checkbox',
        checked: cfg.enabled !== false,
        click: (item) => {
          const next = writeConfig({ enabled: !item.checked });
          item.checked = next.enabled !== false;
          if (item.checked) enqueue({ text: '语音已打开～', petId: '' });
        },
      },
      {
        label: '语音聊天',
        click: () => triggerVoiceChat(),
      },
      {
        label: '闲聊模式（每 10 秒按概率读屏搭话）',
        type: 'checkbox',
        checked: idleState.enabled === true,
        click: (item) => {
          const st = setIdleChat(!item.checked);
          item.checked = st.idleChat === true;
        },
      },
      {
        label: '语音音色',
        submenu: VOICE_PRESETS.map((preset) => ({
          label: preset.label,
          type: 'radio',
          checked: preset.id === current,
          click: () => applyPreset(preset.id),
        })),
      },
    ];
  }

  // ---------------- 网页端调试日志端点（http://127.0.0.1:39931/log） ----------------
  // 让网页端的语音聊天补丁把关键步骤落到同一个 speech.log（前缀 PAGE），排查"按了没反应"用。
  let pageLogServer = null;
  function startPageLogServer() {
    if (pageLogServer) return;
    try {
      const http = require('node:http');
      const server = http.createServer((req, res) => {
        try {
          res.setHeader('access-control-allow-origin', '*');
          res.setHeader('access-control-allow-headers', 'content-type');
          res.setHeader('access-control-allow-methods', 'GET,POST,PUT,OPTIONS');
          if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
          }
          if (req.method === 'GET' && (req.url === '/ping' || req.url === '/')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, name: 'dsh-pet-voice-page-log' }));
            return;
          }
          if (req.method === 'GET' && req.url === '/mode') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(idleStatus()));
            return;
          }
          if (req.method === 'POST' && req.url === '/bili/login/start') {
            biliLoginStart()
              .then((data) => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true, key: data.key, dataUrl: data.dataUrl }));
              })
              .catch((e) => {
                res.writeHead(500, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
              });
            return;
          }
          if (req.method === 'GET' && req.url.startsWith('/bili/login/poll')) {
            const u = new URL('http://x' + req.url);
            const key = u.searchParams.get('key') || '';
            biliLoginPoll(key)
              .then((state) => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true, state }));
              })
              .catch((e) => {
                res.writeHead(500, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
              });
            return;
          }
          if (req.method === 'GET' && req.url === '/bili/state') {
            const cred = biliCred();
            const picks = readBiliPicks();
            const cfg = readConfig();
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              ok: true,
              loggedIn: !!cred,
              uid: (cred && cred.DedeUserID) || '',
              daily: cfg.biliDaily === true,
              lastRun: cfg.biliLastRun || '',
              picks: picks.map((p) => ({ title: p.title, up: p.up, bvid: p.bvid })),
            }));
            return;
          }
          if (req.method === 'POST' && req.url === '/bili/refresh') {
            startAutobrowseAsync()
              .then((r) => {
                res.writeHead(r.ok ? 200 : 500, { 'content-type': 'application/json' });
                res.end(JSON.stringify(r));
              })
              .catch((e) => {
                res.writeHead(500, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
              });
            return;
          }
          if (req.method === 'POST' && req.url === '/bili/config') {
            let body = '';
            req.on('data', (chunk) => { if (body.length < 8192) body += chunk; });
            req.on('end', () => {
              let parsed = {};
              try { parsed = JSON.parse(body || '{}'); } catch (_) { parsed = {}; }
              const patch = {};
              if (typeof parsed.daily === 'boolean') patch.biliDaily = parsed.daily;
              if (Array.isArray(parsed.keywords)) patch.biliKeywords = parsed.keywords.map(String);
              if (Array.isArray(parsed.exclude)) patch.biliExclude = parsed.exclude.map(String);
              writeConfig(patch);
              // 勾选/取消「每天自动刷」时拉起或关掉 trigger.py --loop
              if (patch && typeof patch.biliDaily === 'boolean') {
                if (patch.biliDaily) startBiliTrigger(baseDir, readConfig, log); else stopBiliTrigger(log);
              }
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: true, daily: readConfig().biliDaily === true }));
            });
            return;
          }          if (req.method === 'POST' && req.url === '/control/run') {
            let body = '';
            req.on('data', (chunk) => { if (body.length < 8192) body += chunk; });
            req.on('end', () => {
              let parsed = {};
              try { parsed = JSON.parse(body || '{}'); } catch (_) { parsed = {}; }
              runControl(parsed.instruction)
                .then((result) => {
                  res.writeHead(200, { 'content-type': 'application/json' });
                  res.end(JSON.stringify(result));
                })
                .catch((e) => {
                  res.writeHead(500, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
                });
            });
            return;
          }
          if (req.method === 'POST' && req.url === '/selfplay/run') {
            runSelfPlay()
              .then((result) => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(result));
              })
              .catch((e) => {
                res.writeHead(500, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
              });
            return;
          }
          if (req.method === 'POST' && req.url === '/task/run') {
            let body = '';
            req.on('data', (chunk) => { if (body.length < 4096) body += chunk; });
            req.on('end', () => {
              let parsed = {};
              try { parsed = JSON.parse(body || '{}'); } catch (_) { parsed = {}; }
              runTask(parsed.kind)
                .then((result) => {
                  res.writeHead(200, { 'content-type': 'application/json' });
                  res.end(JSON.stringify(result));
                })
                .catch((e) => {
                  res.writeHead(500, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
                });
            });
            return;
          }
          if (req.method === 'GET' && req.url === '/persona/list') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, personas: listPersonas().map((p) => ({ id: p.id, name: p.name })), current: readConfig().personaId || '' }));
            return;
          }
          if (req.method === 'POST' && req.url.startsWith('/persona/')) {
            let body = '';
            req.on('data', (chunk) => {
              if (body.length < 512 * 1024) body += chunk;
            });
            req.on('end', () => {
              let parsed = {};
              try {
                parsed = JSON.parse(body || '{}');
              } catch (_) {
                parsed = {};
              }
              let result = { ok: false, error: '未知操作' };
              try {
                if (req.url === '/persona/import') {
                  result = importPersona(parsed.name, parsed.text, parsed.format);
                } else if (req.url === '/persona/apply') {
                  result = applyPersonaById(String(parsed.id || ''));
                } else if (req.url === '/persona/clear') {
                  result = applyPersonaById('');
                }
              } catch (e) {
                result = { ok: false, error: e && e.message ? e.message : String(e) };
              }
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(result));
            });
            return;
          }          if (req.method === 'GET' && req.url === '/voice/config') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(voicePublicState()));
            return;
          }
          if (req.method === 'GET' && req.url === '/voice/bili') {
            const picks = recentBiliPicks(5);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, date: localDate(new Date()), picks }));
            return;
          }
          if (req.method === 'POST' && (req.url === '/voice/config' || req.url === '/voice/test')) {
            let body = '';
            req.on('data', (chunk) => {
              if (body.length < 4096) body += chunk;
            });
            req.on('end', () => {
              let parsed = {};
              try {
                parsed = JSON.parse(body || '{}');
              } catch (_) {
                parsed = {};
              }
              try {
                if (req.url === '/voice/test') {
                  const text = String(parsed.text || '主人～这个声音怎么样？');
                  const cfg = readConfig();
                  if (cfg.enabled === false) {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: '语音朗读当前是关闭的' }));
                    return;
                  }
                  enqueue({ text, petId: '' });
                  res.writeHead(200, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({ ok: true }));
                  return;
                }
                if (typeof parsed.aliyunKey === 'string') {
                  writeCloudApiKey(parsed.aliyunKey);
                }
                const state = applyVoiceConfigPatch(parsed);
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(state));
              } catch (e) {
                res.writeHead(500, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }));
              }
            });
            return;
          }          if (req.method === 'POST' && (req.url === '/mode' || req.url === '/state')) {
            let body = '';
            req.on('data', (chunk) => {
              if (body.length < 4096) body += chunk;
            });
            req.on('end', () => {
              let parsed = {};
              try {
                parsed = JSON.parse(body || '{}');
              } catch (_) {
                parsed = {};
              }
              try {
                if (req.url === '/state') {
                  if (typeof parsed.listening === 'boolean') pageListening = parsed.listening;
                } else {
                  const want = parsed.idleChat !== undefined ? parsed.idleChat : parsed.enabled;
                  if (typeof want === 'boolean') setIdleChat(want);
                }
              } catch (e) {
                log('mode route failed: ' + (e && e.message ? e.message : String(e)));
              }
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(idleStatus()));
            });
            return;
          }
          if (req.method === 'POST' && req.url === '/log') {
            let body = '';
            req.on('data', (chunk) => {
              if (body.length < 16384) body += chunk;
            });
            req.on('end', () => {
              log('PAGE ' + String(body).replace(/\s+/g, ' ').slice(0, 1200));
              res.writeHead(204);
              res.end();
            });
            return;
          }
          // ---------------- 🎵 音乐模块路由（必须在 404 兜底之前） ----------------
          if (req.url === '/music/config' && req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, config: readMusicConfig() }));
            return;
          }
          if (req.url === '/music/config' && req.method === 'PUT') {
            let body = '';
            req.on('data', (c) => { if (body.length < 8192) body += c; });
            req.on('end', () => {
              try {
                const patch = JSON.parse(body || '{}');
                const cur = readMusicConfig();
                // ⭐ 深度合并（保留 emotionKeywords / timeSlots 等 UI 没管的字段，绝不被覆盖丢词）
                const next = Object.assign({}, cur, patch);
                if (patch.musicTriggers) next.musicTriggers = Object.assign({}, cur.musicTriggers || {}, patch.musicTriggers);
                const ok = writeMusicConfig(next);
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: ok, config: next }));
              } catch (e) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, reason: String(e && e.message || e) }));
              }
            });
            return;
          }
          if (req.url === '/music/status' && req.method === 'GET') {
            runMusic(['status', '--json'], 30000).then((r) => {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(r || { ok: false }));
            }).catch(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false })); });
            return;
          }
          if (req.url === '/music/play' && req.method === 'POST') {
            let body = '';
            req.on('data', (c) => { if (body.length < 8192) body += c; });
            req.on('end', async () => {
              let parsed = {};
              try { parsed = JSON.parse(body || '{}'); } catch (_) { parsed = {}; }
              const args = ['play'];
              if (parsed.query) args.push('--query', String(parsed.query));
              else args.push('--emotion', String(parsed.emotion || '中性'));
              const r = await runMusic(args, 240000);
              if (r && r.ok) announceMusic(r.song, 'user-command');
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(r || { ok: false, reason: 'play-failed' }));
            });
            return;
          }
          if (req.url === '/music/like' && req.method === 'POST') {
            let body = '';
            req.on('data', (c) => { if (body.length < 8192) body += c; });
            req.on('end', async () => {
              let parsed = {};
              try { parsed = JSON.parse(body || '{}'); } catch (_) { parsed = {}; }
              const args = ['like'];
              if (parsed.current) args.push('--current');
              else if (parsed.name) args.push('--name', String(parsed.name));
              else args.push('--current');
              const r = await runMusic(args, 30000);
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(r || { ok: false, reason: 'like-failed' }));
            });
            return;
          }
          if (req.url === '/music/stop' && req.method === 'POST') {
            runMusic(['stop'], 20000).then((r) => {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(r || { ok: false, reason: 'stop-failed' }));
            }).catch(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false })); });
            return;
          }
          if (req.url === '/music/replenish' && req.method === 'POST') {
            let body = '';
            req.on('data', (c) => { if (body.length < 8192) body += c; });
            req.on('end', async () => {
              let parsed = {};
              try { parsed = JSON.parse(body || '{}'); } catch (_) { parsed = {}; }
              const args = ['replenish'];
              if (parsed.emotion) args.push('--emotion', String(parsed.emotion));
              if (parsed.count) args.push('--count', String(parsed.count));
              // ⭐ 补歌是长任务，用后台等（前端按钮已提示「正在补歌…」）
              const r = await runMusic(args, 300000);
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(r || { ok: false, reason: 'replenish-failed' }));
            });
            return;
          }
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('not found');
        } catch (e) {
          try { res.writeHead(500); res.end(); } catch (_) { /* ignore */ }
        }
      });
      server.on('error', (e) => {
        log('page log server error: ' + (e && e.message ? e.message : String(e)));
        try { server.close(); } catch (_) { /* ignore */ }
        if (pageLogServer === server) pageLogServer = null;
      });
      server.listen(39931, '127.0.0.1', () => log('page log server listening on 127.0.0.1:39931'));
      if (server.unref) server.unref();
      pageLogServer = server;
    } catch (e) {
      log('page log server failed: ' + (e && e.message ? e.message : String(e)));
    }
  }
  // 预热 Edge 连接：首次说话不用等握手（失败无所谓，真正说话时还会再试）
  setTimeout(() => {
    try {
      if (readConfig().engine === 'sapi') return;
      ensureEdgeInstance(readConfig()).catch((e) =>
        log('edge warmup failed: ' + (e && e.message ? e.message : String(e))),
      );
    } catch (_) {
      /* ignore */
    }
  }, 1200).unref?.();

  // ⭐ 2026-12-13：启动后异步预热「已安装程序清单」扫描（不阻塞启动，失败无声）。
  //    这样第一次「打开X」时清单已就绪，省掉 1~2 秒扫描延迟。
  setTimeout(() => { getAppCatalog(true).catch(() => {}); }, 3000).unref?.();

  startKeepAlive();

  startPageLogServer();
  startMusicEmotionWatch();
  startIdleTimer();
  startSelfPlayTimer();
  startBiliTrigger(baseDir, readConfig, log);
  setTimeout(() => {
    try {
      const cfg = readConfig();
      if (cfg.engine === 'aliyun' && aliyunApiKey()) {
        synthSegmentAliyun('你好。', cfg).then((buf) => {
          if (buf) log('aliyun warmup ok');
        }).catch(() => {});
      }
    } catch (_) { /* ignore */ }
  }, 1500).unref?.();
  // 每 60 秒捂一下阿里云连接，避免闲置后首块偶发卡到十秒
  setInterval(() => {
    try {
      const cfg = readConfig();
      if (cfg.engine === 'aliyun' && aliyunApiKey()) {
        synthSegmentAliyun('嗯。', cfg).catch(() => {});
      }
    } catch (_) { /* ignore */ }
  }, 60000).unref?.();
  log('voice module attached (engine=' + readConfig().engine + ')');
  return { trayItems, speakNow, readConfig };
};
