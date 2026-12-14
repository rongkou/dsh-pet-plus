'use strict';
/**
 * 全量情绪素材表（动画 / 表情包）—— 由 _materials/emotion-materials.json 硬编码生成。
 *
 * 为什么硬编码：源 json 所在的 _materials 目录不随插件分发，运行时读外部文件必然踩空。
 * 数据来源：情绪模块 _materials 目录下的 emotion-materials.json（一次性生成本文件，运行时不读它）。
 *
 * 池子语义：每个情绪一个池子；同名素材**允许出现在多个情绪池**（例如「被吓一跳」同属惊讶与害怕），
 * 因此逐池遍历得到 111 个槽位、去重后 106 个不重复动画名。去重会清空「害怕」池，所以**不做全局去重**。
 *
 * 导出：ANIM_BY_EMOTION / MEME_BY_EMOTION / ANIM_EXTRA / MEME_EXTRA / pickFrom
 */

/** 8 类情绪（与 anchors.LABELS 同序） */
const EMOTIONS = ['开心', '难过', '生气', '惊讶', '害怕', '厌恶', '中性', '关心'];

/** 情绪 -> 动画名池（8 类，逐池保留源数据的重复项） */
const ANIM_BY_EMOTION = {
  '开心': [
    '拆礼物',
    '点击回应-开心跃动',
    '点击回应-挠痒咯咯笑',
    '点击回应-元气挥手',
    '工作状态-雀跃庆祝',
    '蝴蝶蜜蜂环绕头顶开花',
    '可爱宅舞',
    '撸猫',
    '轻快摇摆舞',
    '优雅女仆舞',
    '收红包',
    '悠闲哼歌',
    '余额-金袋叮当',
    '余额-钱袋满溢',
    '凭空生花',
  ],
  '难过': [
    '工作状态-垂头叹气冒汗',
    '余额-袋空如洗',
    '余额-分文不剩',
  ],
  '生气': [
    '点击回应-傲娇生气',
    '玩游戏气急败坏',
    '用鲸鱼尾巴拍打地面',
  ],
  '惊讶': [
    '被吓一跳',
    '打瞌睡被惊醒',
    '点击回应-害羞惊讶',
    '偷吃零食被抓住',
  ],
  '害怕': [
    '被吓一跳',
    '工作状态-垂头叹气冒汗',
    '偷吃零食被抓住',
  ],
  '厌恶': [
    '余额-数金皱眉',
  ],
  '中性': [
    '超大伸懒腰',
    '工作状态-忙碌点按',
    '工作状态-清点归档',
    '工作状态-思考冒泡',
    '工作状态-原地踱步张望',
    '哈欠连天',
    '轻快记录',
    '深度思考碎碎念',
    '是啊，吃什么',
    '碎碎念-擦桌碎碎念',
    '碎碎念-对屏碎碎念',
    '碎碎念-发呆碎碎念',
    '写代码',
    '余额-钱袋如常',
    '原地小憩沉眠',
  ],
  '关心': [
    '撸猫',
    '女仆屈膝礼仪',
    '凭空生花',
  ],
};

/** 非情绪池（_random / _functional），不参与按情绪取用，保留备查 */
const ANIM_EXTRA = {
  '_random': [
    '被落叶淹没',
    '变鸽子',
    '插茱萸赏菊',
    '晨间刷牙',
    '吃白饭',
    '吃冰淇淋融化',
    '吃大闸蟹',
    '吃饺子',
    '吃腊八粥',
    '吃年糕',
    '吃青团',
    '吃汤圆',
    '吃糖葫芦',
    '吃晚餐',
    '吃午餐',
    '吃西瓜',
    '吃早餐',
    '吃长寿面',
    '吃重阳糕',
    '吃粽子',
    '吃Token',
    '抽陀螺',
    '穿针乞巧',
    '吹笛子',
    '吹气球',
    '大口吃零食',
    '荡秋千',
    '动物环绕',
    '堆雪人',
    '放风筝',
    '放河灯',
    '放孔明灯',
    '放烟花',
    '鲸鱼吐泡泡特效',
    '蓝鲸现世',
    '萌化小幽灵',
    '螃蟹走路',
    '扑克魔术',
    '骑木马',
    '三球抛接',
    '涮火锅',
    '讨糖南瓜灯',
    '踢毽子',
    '玩水枪',
    '舞狮头',
    '下五子棋',
    '小提琴演奏',
    '写福字',
    '摇扇纳凉',
    '原地蹲下玩玩具汽车',
    '原地专心玩魔方',
    '原地跳跃抓碎头顶物品',
    '照镜子',
    '中秋赏月吃月饼',
    '装点圣诞树',
  ],
  '_functional': [
    '被鼠标拖拽悬空反馈',
    '待机呼吸休闲',
    '东张西望',
    '小幅度原地360度旋转展示',
    '原地漂浮踏步',
    '原地敲击桌面互动',
    '原地重力下蹲压缩',
    '原地左转奔跑',
    '整体换装试色',
  ],
};

/** 情绪 -> 表情包（meme）名池 */
const MEME_BY_EMOTION = {
  '开心': [
    '吃饱饱摸肚子',
    '可爱',
    '厉害了我的鲸',
    'Ciallo',
  ],
  '难过': [
    '死掉了',
    '假如给我三天多模态',
    '压力一只大肥鱼',
    '黎曼猜想没证明喵',
  ],
  '生气': [
    '要不直接骂他',
    '电死你',
    '我不更新你们用什么',
    '就骚了怎么滴吧',
  ],
  '惊讶': [
    '大的要来啦',
    '大的药来了',
    '大师这个区是什么意思',
  ],
  '害怕': [
    '完蛋了把黄油删了',
  ],
  '厌恶': [
    '大烧货',
    '哪来的电脑病毒',
  ],
  '中性': [
    '吃白饭的大肥鱼',
    '深度睡眠',
    '誓死践行开源精神',
    '哦鲸鲸',
    '除了调情没啥用',
    '鱼片有资源吗',
    '就一碗',
  ],
  '关心': [
    '先养着吧',
    'token给妈妈保管',
  ],
};

/** meme 的非情绪池（本版为 _random: []） */
const MEME_EXTRA = {
  '_random': [
  ],
};

/** 上一轮挑中的名字，key -> name（避免连续重复，不落盘、进程内有效） */
const lastPicked = new Map();

/**
 * 从池子里随机挑一个，避免与上一次（同一 key）重复。
 * @param {string[]} pool 候选池
 * @param {string} key 去重键（不同 key 各自独立记账）
 * @returns {string|null} 池子为空返回 null
 */
function pickFrom(pool, key) {
  if (!Array.isArray(pool) || pool.length === 0) return null;
  if (pool.length === 1) {
    lastPicked.set(key, pool[0]);
    return pool[0];
  }
  const prev = lastPicked.get(key);
  const candidates = prev === undefined ? pool.slice() : pool.filter((x) => x !== prev);
  const usable = candidates.length ? candidates : pool.slice();
  const name = usable[Math.floor(Math.random() * usable.length)];
  lastPicked.set(key, name);
  return name;
}

/** 池子大小（找不到返回 0） */
function poolSize(pool) {
  return Array.isArray(pool) ? pool.length : 0;
}

/** 遍历所有池子的槽位总数（含跨池重复） */
function countSlots(table) {
  let n = 0;
  for (const k of Object.keys(table)) if (Array.isArray(table[k])) n += table[k].length;
  return n;
}

/** 遍历所有池子后的不重复名字数 */
function countUnique(table) {
  const s = new Set();
  for (const k of Object.keys(table)) if (Array.isArray(table[k])) for (const v of table[k]) s.add(v);
  return s.size;
}

module.exports = {
  EMOTIONS,
  ANIM_BY_EMOTION,
  MEME_BY_EMOTION,
  ANIM_EXTRA,
  MEME_EXTRA,
  pickFrom,
  poolSize,
  countSlots,
  countUnique,
  _lastPicked: lastPicked,
};
