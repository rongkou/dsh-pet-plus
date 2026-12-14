'use strict';
/**
 * 情绪检测器：词表贪心最大匹配分词 + BGE ONNX 句向量 + 策略 C 类内最大相似度。
 *
 * API:
 *   const det = await createDetector(config);
 *   det.embed(text)    -> Float32Array(512)
 *   det.classify(text) -> { emotion, score, classScores, threshold }
 *   det.stats          -> { loadMs, anchorMs, avgInferMs }
 */

const fs = require('fs');
const path = require('path');
const { LABELS, ANCHORS } = require('./anchors');

const PAD = 0;
const UNK = 100;
const CLS = 101;
const SEP = 102;

/** 读词表：0 基行号就是 token id；空行跳过但不改变 id（id 由行号决定） */
function buildVocab(vocabPath) {
  const raw = fs.readFileSync(vocabPath, 'utf8');
  const lines = raw.split('\n');
  const vocab = new Map();
  let maxWordLen = 1;
  let maxId = -1;
  for (let i = 0; i < lines.length; i++) {
    const w = lines[i].replace(/\r$/, '');
    if (!w) continue; // 空行不建词，但行号 i 仍是后续词的 id
    vocab.set(w, i);
    if (w.length > maxWordLen) maxWordLen = w.length;
    if (i > maxId) maxId = i;
  }
  return { vocab, maxWordLen, maxId };
}

function makeTokenizer(vocab, maxWordLen) {
  const cls = vocab.get('[CLS]') ?? CLS;
  const sep = vocab.get('[SEP]') ?? SEP;
  const unk = vocab.get('[UNK]') ?? UNK;

  // 严格照 SPEC 第 4 节：按 UTF-16 code unit 切分
  function tokenize(text, maxLen = 64) {
    const ids = [cls];
    let i = 0;
    while (i < text.length && ids.length < maxLen - 1) {
      let matched = false;
      for (let ln = Math.min(maxWordLen, text.length - i); ln > 0; ln--) {
        const sub = text.slice(i, i + ln);
        if (vocab.has(sub)) {
          ids.push(vocab.get(sub));
          i += ln;
          matched = true;
          break;
        }
      }
      if (!matched) {
        ids.push(unk);
        i += 1;
      }
    }
    ids.push(sep);
    return ids;
  }

  return { tokenize, specials: { cls, sep, unk } };
}

function dot(a, aOff, b, bOff, dim) {
  let s = 0;
  for (let i = 0; i < dim; i++) s += a[aOff + i] * b[bOff + i];
  return s;
}

async function createDetector(config) {
  const ort = require(config.ortPath);
  const maxLength = config.maxLength || 64;
  const threshold = typeof config.confidenceThreshold === 'number' ? config.confidenceThreshold : 0.4;
  const clampTimeoutMs = typeof config.classifyTimeoutMs === 'number' ? config.classifyTimeoutMs : 5000;

  // ---- 词表 ----
  if (!fs.existsSync(config.vocabPath)) throw new Error('vocab not found: ' + config.vocabPath);
  const { vocab, maxWordLen } = buildVocab(config.vocabPath);
  const tok = makeTokenizer(vocab, maxWordLen);

  // ---- 模型 ----
  if (!fs.existsSync(config.modelPath)) throw new Error('model not found: ' + config.modelPath);
  const tLoad0 = Date.now();
  // 注意：外部权重 .onnx.data 与 .onnx 同目录，ORT 按 .onnx 路径解析，与 cwd 无关（已实测）
  const session = await ort.InferenceSession.create(config.modelPath, {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
  });
  const loadMs = Date.now() - tLoad0;

  const inputNames = session.inputNames;
  const useTokenTypeIds = inputNames.includes('token_type_ids');

  // ---- 单句推理（不 padding）----
  async function embed(text) {
    const ids = tok.tokenize(String(text ?? ''), maxLength);
    const seq = ids.length;
    const idsBig = new BigInt64Array(seq);
    const maskBig = new BigInt64Array(seq);
    const typeBig = new BigInt64Array(seq);
    for (let i = 0; i < seq; i++) {
      idsBig[i] = BigInt(ids[i]);
      maskBig[i] = 1n;
      typeBig[i] = 0n;
    }
    const feeds = {
      input_ids: new ort.Tensor('int64', idsBig, [1, seq]),
      attention_mask: new ort.Tensor('int64', maskBig, [1, seq]),
    };
    if (useTokenTypeIds) feeds.token_type_ids = new ort.Tensor('int64', typeBig, [1, seq]);
    const out = await session.run(feeds);
    const data = out[session.outputNames[0]].data;
    return data instanceof Float32Array ? data : Float32Array.from(data);
  }

  // ---- 锚句矩阵：逐条 embed，拼成 (N*512) ----
  const tAnchor0 = Date.now();
  const anchorTexts = [];
  const labelRanges = {};
  for (const label of LABELS) {
    const start = anchorTexts.length;
    for (const a of ANCHORS[label]) anchorTexts.push(a);
    labelRanges[label] = [];
    for (let k = start; k < anchorTexts.length; k++) labelRanges[label].push(k);
  }
  const DIM = 512;
  const anchorMat = new Float32Array(anchorTexts.length * DIM);
  for (let k = 0; k < anchorTexts.length; k++) {
    const v = await embed(anchorTexts[k]);
    anchorMat.set(v.subarray(0, Math.min(DIM, v.length)), k * DIM);
  }
  const anchorMs = Date.now() - tAnchor0;
  const anchorCount = anchorTexts.length;

  // ---- 滑动平均推理耗时 ----
  let inferSamples = 0;
  let inferAvg = 0;
  function noteInfer(ms) {
    inferSamples++;
    inferAvg = inferSamples === 1 ? ms : inferAvg * 0.8 + ms * 0.2;
  }

  const toJson = (m) => {
    const o = {};
    for (const k of Object.keys(m)) o[k] = Math.round(m[k] * 1e6) / 1e6;
    return o;
  };

  async function classify(text) {
    const t0 = Date.now();
    const v = await embed(text);
    const classScores = {};
    let best = LABELS[0];
    let bestScore = -Infinity;
    const sims = new Float32Array(anchorCount);
    for (let k = 0; k < anchorCount; k++) sims[k] = dot(anchorMat, k * DIM, v, 0, DIM);
    // 策略 C：类内取最大相似度
    for (const label of LABELS) {
      let mx = -Infinity;
      for (const idx of labelRanges[label]) if (sims[idx] > mx) mx = sims[idx];
      classScores[label] = mx;
      if (mx > bestScore) { bestScore = mx; best = label; }
    }
    noteInfer(Date.now() - t0);
    let emotion = best;
    let score = bestScore;
    if (bestScore < threshold) { emotion = '中性'; score = bestScore; }
    return {
      emotion,
      score: Math.round(score * 1e6) / 1e6,
      classScores: toJson(classScores),
      threshold,
      argmaxLabel: best,
    };
  }

  const stats = {
    loadMs,
    anchorMs,
    anchorCount,
    dim: DIM,
    maxLength,
    vocabSize: vocab.size,
    maxWordLen,
    get avgInferMs() { return Math.round(inferAvg * 100) / 100; },
  };

  // 预热一次，把首个 kernel 初始化成本排除在真实请求之外
  try { await embed('预热'); } catch (_) { /* ignore */ }

  return {
    session,
    ready: true,
    embed,
    classify,
    stats,
    tokenize: (t, ml) => tok.tokenize(t, ml),
    labelRanges,
    anchorTexts,
    _clampTimeoutMs: clampTimeoutMs,
  };
}

module.exports = { createDetector, buildVocab, PAD, UNK, CLS, SEP };
