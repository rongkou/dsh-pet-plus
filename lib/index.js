import { createReadStream, existsSync, fstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { BlockAssembler, ReasoningEffortId, createAssistantMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { downloadArtifact } from "@electron/get";

//#endregion
//#region src/host/emotion-bridge.ts
/**
 * 情绪模块桥（**只新增，不改动任何原有碎碎念逻辑**）。
 *
 * 职责：碎碎念生成前问一下本地情绪服务 127.0.0.1:<port>，把「当前情绪」变成两样东西——
 *   ① system 的一句情绪指令（拼在人设后面）
 *   ② 从该情绪的全量素材池里挑出的**表情包名**（挑法带「避免连续重复」，由情绪模块记账）
 * 生成后再取一个**动画名**，由同一块代码写进 anim 叶子播放。
 *
 * 铁律：情绪服务不可用 / 超时 / 返回不合法 → 全部返回 null，后面原有代码**一字不动**地照跑
 *      （即完全等于没有情绪模块时的行为）。总预算 EMOTION_BRIDGE_TIMEOUT_MS，绝不拖慢碎碎念。
 *
 * 为什么用「改入参」而不是改原函数：本文件对原逻辑只能插入、不能删改，
 *   所以把情绪注入到 `found.pet.whisperPrompt`（人设）与 `found.conf.memes`（表情包池）上，
 *   让原有的 petSystemPrompt / pickMeme 自己读到情绪化后的输入——原行全部保留、仍按原样执行。
 *   `found` 来自 readAllConfig 每次现读现建的对象，改它不会落到磁盘、也不会串到下一次。
 *
 * 端口：本块**自己解析** emotion/config.json（与插件里已有的 emotionServicePort 同一口径：
 *   读顶层 port 字段、非法回落 7788），不依赖原文件里那些在本区之后才声明的 const，
 *   免掉「引用位置早于声明位置」的隐蔽顺序依赖。
 */
const EMOTION_BRIDGE_TIMEOUT_MS = 500;
/** 情绪服务默认端口（与 emotion/config.json 的内置默认值一致） */
const EMOTION_BRIDGE_DEFAULT_PORT = 7788;
/** 情绪 → 语气提示（只影响措辞，不改变任何判定） */
const EMOTION_TONE_HINT = {
	"开心": "语气轻快，带点雀跃",
	"难过": "语气低沉，有点提不起劲",
	"生气": "语气冲，有点不耐烦",
	"惊讶": "语气里带着意外",
	"害怕": "语气发怵，心虚没底",
	"厌恶": "语气嫌弃，有点排斥",
	"中性": "语气平实，像平常随口一句",
	"关心": "语气温柔，有点体贴"
};
/** 读情绪服务端口：emotion/config.json 的 port，读不到/非法回落 7788（绝不抛） */
function emotionBridgePort() {
	try {
		const cfg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "emotion", "config.json"), "utf8"));
		const port = Number(cfg?.port);
		if (Number.isInteger(port) && port > 0 && port < 65536) return port;
	} catch {}
	return EMOTION_BRIDGE_DEFAULT_PORT;
}
/** 带总预算的 GET JSON：任何异常/超时/非 2xx/非 JSON 一律 null（不 throw） */
async function emotionBridgeGetJson(port, pathAndQuery, deadline) {
	const left = deadline - Date.now();
	if (!(port > 0) || left <= 0) return null;
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), Math.max(1, left));
	try {
		const res = await fetch(`http://127.0.0.1:${port}${pathAndQuery}`, { signal: ac.signal });
		if (!res.ok) return null;
		const json = await res.json();
		return json && typeof json === "object" ? json : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}
/**
 * 碎碎念生成前的情绪注入。
 * @param found findPetInstance 的命中结果（会**就地**改它的 pet.whisperPrompt / conf.memes）
 * @param memePoolThunk 返回该宠物**当前真实可用**的表情包池（名称+描述），用于校验挑中的名字
 * @param port 情绪服务端口（省略/非法则自己读 config.json）
 * @returns {{emotion:string, animName:string|null, memeName:string|null}|null} null = 情绪不可用，调用方什么都不做
 */
async function emotionBridgeApply(found, memePoolThunk, port) {
	try {
		const svcPort = Number(port) > 0 ? Number(port) : emotionBridgePort();
		const deadline = Date.now() + EMOTION_BRIDGE_TIMEOUT_MS;
		const state = await emotionBridgeGetJson(svcPort, "/emotion/state", deadline);
		const emotion = state && typeof state.current === "string" ? state.current : null;
		if (!emotion) return null;
		const petKey = encodeURIComponent(String(found.pet?.id ?? "main"));
		// ① 人设后面追加一句情绪指令（人设本身原样保留，只追加）
		const persona = petPersona(found.conf, found.pet);
		const hint = EMOTION_TONE_HINT[emotion] || "";
		const line = `【当前情绪】${emotion}${hint ? "（" + hint + "）" : ""}。这句碎碎念要自然带上这个情绪，别出现“情绪”二字，也别解释自己。`;
		if (found.pet && typeof found.pet === "object") {
			found.pet.whisperPrompt = persona ? persona + "\n" + line : line;
		}
		// ② 表情包：按情绪挑一张，把池子收窄成那一张，原 pickMeme 自然只会抽到它
		let memeName = null;
		if (found.conf && found.conf.whisperImageEnabled === true && typeof memePoolThunk === "function") {
			const picked = await emotionBridgeGetJson(svcPort, "/emotion/pick?kind=meme&key=" + petKey, deadline);
			const name = picked && picked.ok === true && typeof picked.name === "string" ? picked.name : null;
			if (name) {
				const pool = memePoolThunk();
				const hit = Array.isArray(pool) ? pool.find((m) => m && m.name === name) : void 0;
				if (hit) {
					memeName = name;
					found.conf.memes = { [name]: hit.desc };
				}
			}
		}
		// ③ 动画：同样按情绪挑（此时只挑名字，真正播放在生成成功后）
		let animName = null;
		const anim = await emotionBridgeGetJson(svcPort, "/emotion/pick?kind=anim&key=" + petKey, deadline);
		if (anim && anim.ok === true && typeof anim.name === "string") animName = anim.name;
		return { emotion, animName, memeName };
	} catch {
		return null;
	}
}
/**
 * 生成成功后按情绪动画播放（写 pets.<id>.anim 叶子，前端 animCue 消费）。
 * 动画名必须在该宠物的动画池里（否则 decideAnim 会拒），所以先校验再写。
 * 任何异常都吞掉：情绪联动失败不能影响碎碎念本身。
 * @param ctx {{playback:any, state:any, petId:string, conf:any, animName:string}}
 * @returns {boolean} 是否真的发出了一次动画
 */
function emotionBridgePlayAnim(ctx) {
	try {
		const animName = ctx && ctx.animName;
		if (typeof animName !== "string" || animName === "") return false;
		if (!ctx.playback || typeof ctx.playback.create !== "function") return false;
		if (!ctx.state || typeof ctx.state.writePet !== "function") return false;
		if (!animationNames(ctx.conf?.animations).includes(animName)) return false;
		const rec = ctx.playback.create(ctx.petId, animName);
		ctx.state.writePet(ctx.petId, "anim", {
			name: animName,
			playbackId: rec.playbackId
		});
		return true;
	} catch {
		return false;
	}
}
//#endregion
//#region src/host/balance/internal.ts
/**
* 余额查询的**内部工具**（host 侧）：网络策略 + 响应校验 + 金额处理。
*
* 只给 ./providers/* 用。所有服务商共用同一套口径：
* - 网络：20s 超时 + 3 次重试（实测该环境对境外端点间歇性超时）；
* - 校验：必填字段缺失/非法一律 `throw`，**绝不静默当 0**（失败要显式暴露成 fetch-error）；
* - 可选字段：缺失就是缺失（`undefined`），不补默认值。
*/
/** 抓取超时（ms） */
const FETCH_TIMEOUT_MS = 2e4;
/** 单次抓取失败后的重试次数（失败间隔 0.8s 线性退避） */
const RETRIES = 3;
/** fetch 一次，带超时；失败抛错（调用方决定是否重试） */
async function fetchOnce(url, key) {
	return fetch(url, {
		headers: {
			Authorization: "Bearer " + key,
			"User-Agent": "dsh-pet-balance"
		},
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
	});
}
async function fetchWithRetry(url, key) {
	let last;
	for (let i = 0; i <= RETRIES; i++) try {
		return await fetchOnce(url, key);
	} catch (e) {
		last = e;
		if (i < RETRIES) await new Promise((r) => setTimeout(r, 800));
	}
	throw last instanceof Error ? last : new Error(String(last));
}
function num(value, what) {
	const n = Number(value);
	if (!Number.isFinite(n)) throw new Error("dsh-pet: 余额数据非法字段 " + what);
	return n;
}
function str(value, what) {
	if (typeof value !== "string" || value.length === 0) throw new Error("dsh-pet: 余额数据非法字段 " + what);
	return value;
}
function looseNum(value) {
	if (value === void 0 || value === null || value === "") return void 0;
	const n = Number(value);
	return Number.isFinite(n) ? n : void 0;
}
function obj(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
/**
* 重置时间：字符串原样（ISO 8601）；数字时间戳按秒/毫秒自动识别转 ISO；0 / 负数 / 非法 → undefined。
* 真实报文里空闲窗口是 `resetAt: 0`（占位值，不是 1970 年重置）→ 视为「无重置时间」。
*/
function resetTime(value) {
	if (typeof value === "string") return value.length > 0 ? value : void 0;
	const n = looseNum(value);
	if (n === void 0 || n <= 0) return void 0;
	const ms = n < 1e12 ? n * 1e3 : n;
	const d = new Date(ms);
	return Number.isNaN(d.getTime()) ? void 0 : d.toISOString();
}
function readWindow(value) {
	const w = obj(value);
	if (!w) return void 0;
	const used = looseNum(w.used);
	const cap = looseNum(w.cap);
	if (used === void 0 || cap === void 0 || cap <= 0) return void 0;
	return {
		percent: Math.max(0, used / cap * 100),
		capUsd: cap,
		resetsAt: resetTime(w.resetAt)
	};
}
function queryString(params) {
	const pairs = Object.entries(params).filter(([, v]) => v !== void 0);
	return pairs.length > 0 ? "?" + pairs.map(([k, v]) => k + "=" + encodeURIComponent(v)).join("&") : "";
}
function money(value, what) {
	const raw = str(value, what);
	const n = Number(raw);
	if (!Number.isFinite(n)) throw new Error("dsh-pet: 账号余额金额非法 " + what);
	return n.toFixed(2);
}
function sumMoney(a, b) {
	return ((Math.round(Number(a) * 100) + Math.round(Number(b) * 100)) / 100).toFixed(2);
}

//#endregion
//#region src/host/balance/providers/commandcode.ts
/** 控制面基址（`/alpha/*` 固定在根域名） */
const API_BASE = "https://api.commandcode.ai";
/** 滚动窗时长（展示名）：本服务商的 5h 窗口就是 `windowLimits.fiveHour` */
const ROLLING_LABEL$1 = "5h";
/** 抓一次 JSON（GET + Bearer），HTTP 非 2xx 抛错；`label` 是接口路径，只进错误信息（便于自查哪一个失败） */
async function fetchJson(url, key, label) {
	const res = await fetchWithRetry(url, key);
	if (!res.ok) throw new Error("commandcode " + label + " HTTP " + res.status);
	return await res.json();
}
function parseCommandCode(creditsBody, subscriptionBody, summaryBody, provider) {
	const root = obj(creditsBody);
	const credits = obj(root?.credits);
	if (!credits) throw new Error("dsh-pet: commandcode 响应缺少 credits");
	const creditFields = [
		credits.monthlyCredits,
		credits.purchasedCredits,
		credits.freeCredits
	];
	if (creditFields.every((v) => looseNum(v) === void 0)) throw new Error("dsh-pet: commandcode credits 响应缺少额度字段");
	const remaining = creditFields.reduce((sum, v) => sum + Math.max(0, looseNum(v) ?? 0), 0);
	const summary = obj(summaryBody);
	const spentRaw = summary?.totalCost;
	if (spentRaw === void 0 || spentRaw === null) throw new Error("dsh-pet: commandcode usage 响应缺少 totalCost");
	const spent = Math.max(0, num(spentRaw, "totalCost"));
	const pool = spent + remaining;
	const data = { monthly: pool > 0 ? spent / pool * 100 : 0 };
	if (pool > 0) data.monthlyCapUsd = pool;
	const subscription = obj(obj(subscriptionBody)?.data);
	const periodEnd = subscription?.currentPeriodEnd;
	if (typeof periodEnd === "string" && periodEnd.length > 0) data.monthlyResetsAt = periodEnd;
	const limits = obj(root?.windowLimits) ?? obj(credits.windowLimits);
	if (limits?.limited === true) {
		const fiveHour = readWindow(limits.fiveHour);
		if (fiveHour) {
			data.rolling = fiveHour.percent;
			data.rollingCapUsd = fiveHour.capUsd;
			data.rollingLabel = ROLLING_LABEL$1;
			if (fiveHour.resetsAt) data.rollingResetsAt = fiveHour.resetsAt;
		}
		const weekly = readWindow(limits.weekly);
		if (weekly) {
			data.weekly = weekly.percent;
			data.weeklyCapUsd = weekly.capUsd;
			if (weekly.resetsAt) data.weeklyResetsAt = weekly.resetsAt;
		}
	}
	return {
		ok: true,
		provider,
		shape: "windows",
		data
	};
}
const commandCode = {
	id: "commandcode",
	credential: {
		mode: "ref",
		ref: "COMMANDCODE_API_KEY"
	},
	async fetch({ key, provider }) {
		const whoami = obj(await fetchJson(API_BASE + "/alpha/whoami" + queryString({ limits: "1" }), key, "/alpha/whoami"));
		const org = obj(whoami?.org);
		const orgId = typeof org?.id === "string" && org.id.length > 0 ? org.id : void 0;
		const credits = await fetchJson(API_BASE + "/alpha/billing/credits" + queryString({ orgId }), key, "/alpha/billing/credits");
		let subscription;
		try {
			subscription = await fetchJson(API_BASE + "/alpha/billing/subscriptions" + queryString({ orgId }), key, "/alpha/billing/subscriptions");
		} catch {
			subscription = void 0;
		}
		const periodStart = obj(obj(subscription)?.data)?.currentPeriodStart;
		const summary = await fetchJson(API_BASE + "/alpha/usage/summary" + queryString({
			since: typeof periodStart === "string" ? periodStart : void 0,
			orgId
		}), key, "/alpha/usage/summary");
		return parseCommandCode(credits, subscription, summary, provider);
	}
};

//#endregion
//#region src/host/balance/deepseek-common.ts
const DEEPSEEK_FULL_BALANCE = {
	CNY: "20",
	USD: "5"
};
function deepseekFullBalance(currency) {
	return DEEPSEEK_FULL_BALANCE[currency];
}
function deepseekPricingTier(now = new Date()) {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: "Asia/Shanghai",
		weekday: "short",
		hour: "2-digit",
		hourCycle: "h23"
	}).formatToParts(now);
	const pick = (type) => parts.find((p) => p.type === type)?.value;
	const weekday = pick("weekday");
	const hour = Number(pick("hour"));
	if (weekday === "Sat" || weekday === "Sun") return "idle";
	return hour >= 9 && hour < 12 || hour >= 14 && hour < 18 ? "peak" : "idle";
}

//#endregion
//#region src/host/balance/providers/deepseek-account.ts
function parseAccountBalance(snapshot, provider) {
	if (!snapshot) throw new Error("dsh-pet: 账号未登录（deepseek-account）");
	if (snapshot.status !== "ready") throw new Error("dsh-pet: 账号余额查询失败");
	const wallets = Array.isArray(snapshot.value) ? snapshot.value : [];
	if (wallets.length === 0) throw new Error("dsh-pet: 账号没有充值钱包余额");
	const candidates = wallets.map((w) => obj(w)).filter((w) => w !== void 0);
	if (candidates.length === 0) throw new Error("dsh-pet: 账号钱包结构非法");
	const toppedUpBy = new Map();
	for (const w of candidates) {
		const currency = typeof w.currency === "string" && w.currency.length > 0 ? w.currency : "CNY";
		const amount = money(w.balance, "balance");
		const prev = toppedUpBy.get(currency);
		toppedUpBy.set(currency, prev === void 0 ? amount : sumMoney(prev, amount));
	}
	const grantedBy = new Map();
	for (const raw of Array.isArray(snapshot.bonusWallets) ? snapshot.bonusWallets : []) {
		const w = obj(raw);
		if (!w || typeof w.currency !== "string" || w.currency.length === 0) continue;
		const amount = money(w.balance, "bonus balance");
		const prev = grantedBy.get(w.currency);
		grantedBy.set(w.currency, prev === void 0 ? amount : sumMoney(prev, amount));
	}
	for (const currency of grantedBy.keys()) if (!toppedUpBy.has(currency)) toppedUpBy.set(currency, "0.00");
	const walletsOut = [...toppedUpBy.entries()].map(([currency, toppedUp]) => {
		const granted = grantedBy.get(currency) ?? "0.00";
		const fullBalance = deepseekFullBalance(currency);
		return {
			currency,
			total: sumMoney(granted, toppedUp),
			granted,
			toppedUp,
			...fullBalance === void 0 ? {} : { fullBalance }
		};
	});
	return {
		ok: true,
		provider,
		shape: "money",
		data: {
			wallets: walletsOut,
			tier: deepseekPricingTier()
		}
	};
}
const deepseekAccount = {
	id: "deepseek-account",
	credential: { mode: "none" },
	async fetch({ provider, resolveAccount }) {
		if (!resolveAccount) throw new Error("dsh-pet: 缺少账号服务（" + provider + "）");
		return parseAccountBalance(await resolveAccount(), provider);
	}
};

//#endregion
//#region src/host/balance/providers/deepseek-official.ts
const deepseekOfficial = {
	id: "deepseek-official",
	credential: {
		mode: "ref",
		ref: "DEEPSEEK_API_KEY"
	},
	async fetch({ key, provider }) {
		const res = await fetchWithRetry("https://api.deepseek.com/user/balance", key);
		if (!res.ok) throw new Error("deepseek balance HTTP " + res.status);
		const body = await res.json();
		const infos = body?.balance_infos;
		if (!Array.isArray(infos) || infos.length === 0) throw new Error("dsh-pet: deepseek balance 响应缺少 balance_infos");
		const wallets = infos.map((raw) => {
			const w = obj(raw) ?? {};
			const currency = str(w.currency, "currency");
			const fullBalance = deepseekFullBalance(currency);
			return {
				currency,
				total: str(w.total_balance, "total_balance"),
				granted: str(w.granted_balance, "granted_balance"),
				toppedUp: str(w.topped_up_balance, "topped_up_balance"),
				...fullBalance === void 0 ? {} : { fullBalance }
			};
		});
		return {
			ok: true,
			provider,
			shape: "money",
			data: {
				wallets,
				tier: deepseekPricingTier()
			}
		};
	}
};

//#endregion
//#region src/host/balance/providers/opencode-go.ts
/** 各窗口满额度金额（USD）。业务常量：12 = 5h（5 小时滚动窗口）、30 = 周、60 = 月 */
const QUOTA_USD = {
	rolling: 12,
	weekly: 30,
	monthly: 60
};
/** 滚动窗时长（展示名）：本服务商是 5 小时 */
const ROLLING_LABEL = "5h";
const opencodeGo = {
	id: "opencode-go",
	credential: {
		mode: "ref",
		ref: "OPENCODE_GO_API_KEY"
	},
	async fetch({ key, provider }) {
		const res = await fetchWithRetry("https://opencode.ai/zen/go/v1/usage", key);
		if (!res.ok) throw new Error("opencode usage HTTP " + res.status);
		const body = await res.json();
		const usage = body?.usage;
		if (!usage || typeof usage !== "object") throw new Error("dsh-pet: opencode usage 响应缺少 usage");
		const u = usage;
		const rolling = u.rolling, weekly = u.weekly, monthly = u.monthly;
		if (!rolling || !weekly || !monthly) throw new Error("dsh-pet: opencode usage 响应缺少窗口");
		return {
			ok: true,
			provider,
			shape: "windows",
			data: {
				rolling: num(rolling.percent, "rolling.percent"),
				weekly: num(weekly.percent, "weekly.percent"),
				monthly: num(monthly.percent, "monthly.percent"),
				rollingCapUsd: QUOTA_USD.rolling,
				weeklyCapUsd: QUOTA_USD.weekly,
				monthlyCapUsd: QUOTA_USD.monthly,
				rollingLabel: ROLLING_LABEL,
				rollingResetsAt: str(rolling.resetsAt, "rolling.resetsAt"),
				weeklyResetsAt: str(weekly.resetsAt, "weekly.resetsAt"),
				monthlyResetsAt: str(monthly.resetsAt, "monthly.resetsAt")
			}
		};
	}
};

//#endregion
//#region src/host/balance/registry.ts
const BUILTIN_PROVIDERS = [
	opencodeGo,
	commandCode,
	deepseekOfficial,
	deepseekAccount
];
/** 第三方运行时注册：provider id → 定义。 */
const external = new Map();
function registerBalanceProvider(def) {
	if (!def || typeof def !== "object") throw new TypeError("provider 定义必须是对象");
	if (typeof def.id !== "string" || def.id.length === 0) throw new TypeError("id 必须是非空字符串");
	if (typeof def.fetch !== "function") throw new TypeError("fetch 必须是函数");
	if (BUILTIN_PROVIDERS.some((p) => p.id === def.id)) throw new Error("不能覆盖内置服务商: " + def.id);
	if (external.has(def.id)) throw new Error("该服务商 id 已被注册: " + def.id);
	external.set(def.id, def);
	return () => {
		if (external.get(def.id) === def) external.delete(def.id);
	};
}
function listBalanceProviders() {
	return {
		builtin: BUILTIN_PROVIDERS.map((p) => p.id),
		external: [...external.keys()]
	};
}
function matchBalanceProvider(provider) {
	return BUILTIN_PROVIDERS.find((p) => p.id === provider) ?? external.get(provider);
}

//#endregion
//#region src/host/balance/index.ts
/**
* 失败结果（三种 reason 一个出口，避免各处手写字段）。
* `message` 缺省时**不写这个键** —— 叶子的形状是对外契约，多一个 `undefined` 键会让
* `deepStrictEqual` 一类的严格比对失败（消费端也按「有/无」判断）。
*/
function failed(provider, reason, message) {
	return message === void 0 ? {
		ok: false,
		provider,
		reason
	} : {
		ok: false,
		provider,
		reason,
		message
	};
}
/** provider 取数抛错 → 统一的 `fetch-error` 结果（内置与第三方同一口径）。 */
function fetchFailed(provider, e) {
	return failed(provider, "fetch-error", e instanceof Error ? e.message : String(e));
}
async function queryBalance(provider, resolveKey, resolveAccount) {
	const def = matchBalanceProvider(provider);
	if (!def) return failed(provider, "unsupported");
	if (!("credential" in def)) try {
		return await def.fetch({ provider });
	} catch (e) {
		return fetchFailed(provider, e);
	}
	let key = "";
	if (def.credential.mode === "ref") {
		const resolved = await resolveKey(def.credential.ref);
		if (!resolved) return failed(provider, "credential-missing", "缺少凭证 " + def.credential.ref);
		key = resolved;
	} else if (!resolveAccount) return failed(provider, "credential-missing", "缺少账号服务（" + provider + "）");
	try {
		return await def.fetch({
			provider,
			key,
			resolveAccount
		});
	} catch (e) {
		return fetchFailed(provider, e);
	}
}

//#endregion
//#region src/host/llm-call.ts
const PET_CALL_IDENTITY = "dsh-pet";
/** 走 WorkBuddy 连接器、必须省略 sessionId 的 provider 系列（规范化后比较） */
const WORKBUDDY_PROVIDERS = /* @__PURE__ */ new Set(["workbuddy", "workbuddy-global"]);
/**
 * 单次模型调用的会话字段。
 * - WorkBuddy 系列（workbuddy / workbuddy-global，忽略大小写与首尾空白）：返回 {}，不带 sessionId——
 *   适配器按 sessionId 查找真实 DSH 会话，假 id "dsh-pet" 会被判成账号会话不可用（403 account_unavailable）；
 *   省略后适配器走全局账号回退。
 * - 其他 provider：返回 { sessionId: PET_CALL_IDENTITY }（opencode-go 等缺这个身份会 400）。
 */
function petSessionField(provider) {
	const name = String(provider || "").trim().toLowerCase();
	return WORKBUDDY_PROVIDERS.has(name) ? {} : { sessionId: PET_CALL_IDENTITY };
}
function noTextReason(finish) {
	const { kind, failure } = finish ?? {};
	if (kind === "aborted") return "生成已取消";
	if (kind === "max-tokens") return "输出达到上限，未产出正文";
	if (kind !== "error") return "模型未返回文本";
	const { message, code } = failure ?? {};
	if (typeof message === "string" && message.trim() !== "") return message;
	if (typeof code === "string" && code.trim() !== "") return code;
	return "未提供失败原因";
}

//#endregion
//#region src/host/llm-reasoning.ts
async function supportsReasoningOff(ctx, provider, model) {
	const llm = ctx.llm;
	if (!llm || typeof llm.resolveModelInfo !== "function") return false;
	try {
		const info = await llm.resolveModelInfo(provider, model);
		return info?.reasoning?.efforts?.some((e) => e.id === "off") ?? false;
	} catch {
		return false;
	}
}

//#endregion
//#region src/host/model-selection.ts
function configuredModel(conf, key) {
	const raw = conf?.[key];
	if (!raw || typeof raw !== "object") return void 0;
	const m = raw;
	if (typeof m.provider !== "string" || typeof m.model !== "string") return void 0;
	const provider = m.provider.trim();
	const model = m.model.trim();
	return provider && model ? {
		provider,
		model
	} : void 0;
}
function currentModel(ctx) {
	try {
		const sel = ctx.agentDefaultModel?.currentSelection();
		return sel?.provider && sel?.model ? {
			provider: sel.provider,
			model: sel.model
		} : void 0;
	} catch {
		return void 0;
	}
}
function modelCandidates(ctx, preferred) {
	const out = [];
	const push = (m) => {
		if (!m) return;
		if (out.some((x) => x.provider === m.provider && x.model === m.model)) return;
		out.push(m);
	};
	push(preferred);
	push(currentModel(ctx));
	return out;
}
function modelLabel(m) {
	return m.provider + "/" + m.model;
}

//#endregion
//#region src/host/whisper.ts
/** 单次生成超时（ms）：骈骈念不需要长输出，30s 足够 */
const TIMEOUT_MS$1 = 3e4;
/** 碎碎念指令：纯文本（原行为） */
const USER_TEXT = "随便说一句日常碎碎念，一句就好，20 字以内。";
/**
* 碎碎念指令：带表情包（用户开启 whisperImageEnabled 时）——要求模型配合作画说一句。
* 明确「正文仍是一句话」：图是配图，不是让模型描述画面本身。
*/
function userTextWithMeme(meme) {
	return "随便说一句日常碎碎念，一句就好，20 字以内。\n这次会配一张表情包一起显示，图的内容是：" + meme.name + "（" + meme.desc + "）。\n请让这句话和这张图的情绪/场景自然契合，像是配合画面说出来的；不要描述画面本身。";
}
/**
* 碎碎念三种模式（伪自主性）：按情境实时选，不是固定比例。
* followup = 接着刚才聊的往下说（引用最近对话）
* recall   = 突然想起以前的旧事（检索召回）
* musing   = 自言自语自己的状态（人设 + 观察）
*/
const WHISPER_MODE_PROMPTS = {
	followup: "接着刚才和主人聊的内容，自然地说一句（像是还在想着那件事）。一句就好，20 字以内。不要复述原话，说你的看法或感受。",
	recall: "你突然想起了以前的一件事，自然地说一句。一句就好，20 字以内。像是不经意想起来的，不要问『你还记得吗』这种话。",
	musing: "随便说一句日常碎碎念，一句就好，20 字以内。"
};
function whisperPromptFor(mode, meme, askPrompt) {
	let base;
	if (mode === "ask" && typeof askPrompt === "string" && askPrompt) base = askPrompt;
	else base = WHISPER_MODE_PROMPTS[mode] || WHISPER_MODE_PROMPTS.musing;
	if (!meme) return base;
	return base + "\n这次会配一张表情包一起显示，图的内容是：" + meme.name + "（" + meme.desc + "）。\n请让这句话和这张图的情绪/场景自然契合，像是配合画面说出来的；不要描述画面本身。";
}
async function generateWhisper(ctx, system, meme, preferred, history, userTextOverride) {
	const candidates = modelCandidates(ctx, preferred);
	if (candidates.length === 0) return {
		ok: false,
		reason: "provider-missing",
		message: "当前对话未配置模型"
	};
	const llm = ctx.llm;
	if (!llm || typeof llm.stream !== "function") return {
		ok: false,
		reason: "generate-error",
		message: "LLM 服务不可用"
	};
	let last = {
		ok: false,
		reason: "generate-error",
		message: noTextReason(void 0)
	};
	for (const [i, sel] of candidates.entries()) {
		const result = await generateWith$1(ctx, llm, sel, system, meme, history, userTextOverride);
		if (result.ok) return result;
		last = result;
		if (i + 1 < candidates.length) console.warn(`dsh-pet: 碎碎念用 ${modelLabel(sel)} 生成失败（${result.message ?? result.reason}），回落到 ${modelLabel(candidates[i + 1])}`);
	}
	return last;
}
/** 用**一个**确定的 provider/model 跑一次生成（候选链的一环；失败原样返回结构化原因，不吞） */
async function generateWith$1(ctx, llm, sel, system, meme, history, userTextOverride) {
	const deadline = AbortSignal.timeout(TIMEOUT_MS$1);
	const supportsOff = await supportsReasoningOff(ctx, sel.provider, sel.model);
	// history 是 [{role, content}]；转成 LLM 消息（user → createUserMessage / assistant → createAssistantMessage）
	const hist = Array.isArray(history) ? history.slice(-12) : [];
	const histMsgs = hist.map((m) => m.role === "user" ? createUserMessage({
		content: [{ type: "text", text: String(m.content || "") }],
		source: { kind: "user" }
	}) : createAssistantMessage({
		content: [{ type: "text", text: String(m.content || "") }],
		source: { provider: sel.provider, model: sel.model }
	}));
	const userText = typeof userTextOverride === "string" && userTextOverride ? userTextOverride : (meme ? userTextWithMeme(meme) : USER_TEXT);
	const options = {
		provider: sel.provider,
		model: sel.model,
		...petSessionField(sel.provider),
		messages: [...histMsgs, createUserMessage({
			content: [{
				type: "text",
				text: userText
			}],
			source: { kind: "user" }
		})],
		system,
		temperature: 1,
		...supportsOff ? { reasoningEffort: ReasoningEffortId("off") } : {},
		signal: deadline
	};
	const assembler = new BlockAssembler();
	try {
		for await (const chunk of llm.stream(options)) assembler.push(chunk);
	} catch (e) {
		return {
			ok: false,
			reason: "generate-error",
			message: e instanceof Error ? e.message : String(e)
		};
	}
	const text = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("").trim();
	if (!text) return {
		ok: false,
		reason: "generate-error",
		message: noTextReason(assembler.finish)
	};
	return meme ? {
		ok: true,
		text,
		image: meme.name
	} : {
		ok: true,
		text
	};
}

//#endregion
//#region src/host/whisper-policy.ts
function automaticWhisperSchedule(policy, petEnabled, configuredPeriodSec) {
	if (!policy) return {
		enabled: petEnabled,
		periodSec: configuredPeriodSec
	};
	const period = policy.whisperIntervalSec();
	return {
		enabled: petEnabled && policy.isReady() && policy.canWhisper(),
		periodSec: Number.isFinite(period) ? Math.max(60, period) : 300
	};
}

//#endregion
//#region src/host/memes.ts
function readMemePool(memes, dirs) {
	if (!memes || typeof memes !== "object" || Array.isArray(memes)) return [];
	if (dirs.length === 0) return [];
	const out = [];
	for (const [name$1, desc] of Object.entries(memes)) {
		const text = typeof desc === "string" ? desc.trim() : "";
		if (!name$1 || !text) continue;
		if (!dirs.some((dir) => existsSync(join(dir, name$1 + ".png")))) continue;
		out.push({
			name: name$1,
			desc: text
		});
	}
	return out;
}
function pickMeme(pool, random = Math.random) {
	if (pool.length === 0) return void 0;
	const idx = Math.floor(random() * pool.length) % pool.length;
	return pool[idx];
}
function matchMeme(pool, name$1) {
	const key = String(name$1 ?? "").trim();
	return key ? pool.find((m) => m.name === key) : void 0;
}
/** 配图选择标记：`[图:名称]` 附在回复末尾（容忍全角冒号与前后空白） */
const IMG_TAG = /\[图[:：]\s*([^\]\n]+?)\s*\]\s*$/;
function extractChatImage(text, pool) {
	const m = IMG_TAG.exec(text);
	if (!m) return { text };
	const hit = matchMeme(pool, m[1] ?? "");
	const body = text.slice(0, m.index).trim();
	if (!hit || !body) return { text };
	return {
		text: body,
		image: hit.name
	};
}
function memeCatalog(pool) {
	return pool.map((m) => "- " + m.name + "：" + m.desc).join("\n");
}
function limitPool(pool, limit) {
	const n = Math.floor(Number(limit));
	if (!Number.isFinite(n) || n <= 0) return pool;
	return pool.slice(0, n);
}

//#endregion
//#region src/host/chat.ts
/** 单次生成超时（ms）：对话等 LLM 回复，60s 足够 */
const TIMEOUT_MS = 6e4;
/** 配图指令：附在 user 正文之后（紧邻回答位置，模型更容易遵守） */
function imageInstruction(pool) {
	return "\n\n[配图] 回复结尾可选附一张表情包给用户看，从下列清单里挑最贴合当前语境的：\n" + memeCatalog(pool) + "\n挑中就在回复最后另起一行写 [图:名称]（名称原样照抄）；没有合适的就完全不要写这个标记。";
}
async function maybeRunControlCommand(text) {
	try {
		const base = "http://127.0.0.1:39931";
		const cfgRes = await fetch(base + "/voice/config", { signal: AbortSignal.timeout(1200) });
		if (!cfgRes.ok) return null;
		const cfg = await cfgRes.json();
		if (cfg.fullControl !== true) return null;
		if (!/^(帮我|去|打开|启动|运行|点击|点开|输入|打字|按|按下|滚动|搜索|刷|看|找|上网)/.test(text)) return null;
		const runRes = await fetch(base + "/control/run", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: JSON.stringify({ instruction: text }),
			signal: AbortSignal.timeout(60000)
		});
		const out = await runRes.json();
		if (out && out.ok) return {
			ok: true,
			text: "办好了：" + (out.steps || []).join("；"),
			image: ""
		};
		return {
			ok: false,
			reason: "control-error",
			message: (out && out.error) || "没办成"
		};
	} catch (_) {
		return null;
	}
}
//#region src/host/music-command.ts
/**
 * ⭐ 2026-12-14：宿主侧音乐口语指令（对话/闲聊时用户说的话都走 /chat，所以接在这里）。
 *
 * 用户澄清：「对话和闲聊，指"都要能响应放歌指令"，而不是"都要主动放"」
 *   ⇒ 这里只做【被动响应】：主人说了才动，绝不主动放歌（主动放歌属碎碎念，第二批）。
 *
 * 为什么宿主自己 spawn music.py：宿主已有 PACKAGE_ROOT，/chat 在宿主里，
 *   而 helper 的 handleMusicIntent 只服务 /control/run 那一路。
 * Python 端只向 stdout 输出单行 JSON（日志走 stderr），所以取最后一行解析即可。
 */
/** ⚠️ PACKAGE_ROOT 在本模块后半段才声明（TDZ），所以这里只能惰性求值，不能在模块顶层算常量 */
const musicDirHost = () => join(PACKAGE_ROOT, "emotion", "music");
const musicScriptHost = () => join(musicDirHost(), "music.py");
/** 音乐命令超时：搜歌+下载首播较慢，给足 240s；查询类 30s */
const MUSIC_TIMEOUT_QUERY_MS = 3e4;
const MUSIC_TIMEOUT_PLAY_MS = 24e4;
/** ⭐ 2026-12-14 第二批：碎碎念「预告」概率 —— 不是每次碎碎念都放歌（用户要求 20%） */
const MUSIC_PREVIEW_CHANCE = 0.2;
/** 反应调度器轮询间隔（毫秒）：60s 一次 */
const MUSIC_REACTION_TICK_MS = 60 * 1000;
/**
 * ⭐ 2026-12-14 第二批：碎碎念「说完再播」的估计时延。
 *
 * ⭐ 2026-12-14 更新（用户选 A：音乐和说话共存）：
 *   config.musicStopOnSpeak 已改为 false —— TTS 说话时**不再**打断音乐。
 *   所以这里不再需要「等 TTS 把整句念完」那么久，只需要给 TTS 一点抢麦的缓冲
 *   （ffplay 起播本身有 0.5~1s 延迟，TTS 也需要时间开口），固定 2 秒即可。
 *
 * 历史（保留说明）：musicStopOnSpeak=true 时必须按字数估朗读时长再播，
 *   否则 TTS 一开口就把刚起的歌停掉。现在该开关已关，逻辑相应简化。
 */
const musicSpeakDelayMs = (text) => {
	return 2000;
};
function readMusicCfgHost() {
	try {
		return JSON.parse(readFileSync(join(musicDirHost(), "config.json"), "utf8"));
	} catch {
		return {};
	}
}
function runMusicPyHost(args, timeoutMs) {
	const dir = musicDirHost();
	const script = musicScriptHost();
	return new Promise((resolve2) => {
		let child;
		let timer;
		let settled = false;
		const done = (value) => {
			if (settled) return;
			settled = true;
			if (timer !== void 0) clearTimeout(timer);
			resolve2(value);
		};
		try {
			if (!existsSync(script)) return done(null);
			child = spawn("python", [script, ...args], {
				cwd: dir,
				windowsHide: true
			});
			let out = "";
			let err = "";
			timer = setTimeout(() => {
				try {
					child.kill();
				} catch {}
				if (err.trim()) console.warn("[dsh-pet] music.py stderr: " + err.trim().slice(0, 200));
				done(null);
			}, timeoutMs || MUSIC_TIMEOUT_PLAY_MS);
			child.stdout.on("data", (d) => {
				out += d;
			});
			child.stderr.on("data", (d) => {
				err += d;
			});
			child.on("close", () => {
				if (err.trim()) console.warn("[dsh-pet] music.py stderr: " + err.trim().slice(0, 200));
				try {
					const lines = out.trim().split("\n").filter(Boolean);
					done(JSON.parse(lines[lines.length - 1] || "{}"));
				} catch {
					done(null);
				}
			});
			child.on("error", () => done(null));
		} catch {
			done(null);
		}
	});
}
/** 读情绪服务当前情绪（失败回落「中性」），用于「放首歌」不带歌名时的兜底 */
async function currentEmotionHost() {
	try {
		const state = await emotionBridgeGetJson(emotionBridgePort(), "/emotion/state", Date.now() + 800);
		if (state && typeof state.current === "string" && state.current.trim()) return state.current.trim();
	} catch {}
	return "中性";
}
/** 8 种情绪词（与 emotion/config.json 的 emotions 同口径） */
const MUSIC_EMOTIONS = [
	"开心",
	"难过",
	"生气",
	"惊讶",
	"害怕",
	"厌恶",
	"中性",
	"关心"
];
/** ⭐ 内部播报/任务汇报指令的前缀（helper 用 nostore 发来的是「指令」，不是主人说的话） */
const MUSIC_INTERNAL_PROMPT_RE = /^【(?:放歌了|执行结果|任务完成|自己玩电脑|桌面观察|系统素材|你脑子里的记忆|可聊的素材|当前桌面|当前活动窗口)/;
/**
 * 从口语里提「歌名/歌手」。
 *
 * ⚠️ 必须窄：只认「放/来/听/播 + 点/首/些 + X」这一种句式，并排除「我想听你说说话」这类。
 *   「我想听你说」不是放歌 —— 所以要求 X 之后紧跟「歌」或句尾/语气词，且 X 本身不是动词短语。
 */
function extractMusicQuery(t) {
	const m = t.match(/(?:放|来|听|播)(?:点|一首|首|些|一下)?\s*([^\s，。！？、,.!?]{1,20}?)(?:这首歌|的歌|歌|曲|吧|呗|呀|啊)?$/);
	if (!m) return "";
	let q = String(m[1] || "").trim();
	q = q.replace(/^(一首|个|点|些|下)/, "");
	if (!q) return "";
	// 这些是"放歌"本身的名词/虚词，不是歌名
	if (/^(歌|歌曲|音乐|曲子|点歌|首|些|一点|点儿|些歌|首歌|音乐吧)$/.test(q)) return "";
	// 「我想听你说说话 / 听你的 / 听一下」这类是把"听"当动词，不是放歌
	if (/^(你|我|他|她|它|这|那|一下|一遍|听说|懂|明白)/.test(q)) return "";
	return q;
}
/** 是否为「放歌」句式 */
function isMusicPlayRequest(t) {
	if (/(放|来|听|播)(点|一首|首|些|一下)?\s*(歌|音乐|曲子)/.test(t)) return true;
	if (/^(放歌|来首歌|来点音乐|放点音乐|放首音乐)\s*$/.test(t)) return true;
	// 「放首周深的歌」「来一首起风了」
	if (/(放|来|播)(一首|首)\s*[^\s，。！？]{1,20}\s*(歌|$)/.test(t)) return true;
	return false;
}
/** 是否为「喜欢当前这首」 */
function isMusicLikeRequest(t) {
	if (!/(喜欢|好听|收藏|爱了|中意|不错)/.test(t)) return false;
	return /(这|这首|这首歌|当前|现在这首|刚才这首|这一首)/.test(t);
}
/**
 * ⭐ 识别「音乐相关的口语指令」并执行。
 * @returns {{handled:true, reply:string}|null} null = 不是音乐指令，交回正常对话
 */
async function handleMusicCommandHost(text) {
	const t = String(text || "").trim();
	if (!t) return null;
	if (t.length > 200) return null;
	// ⭐ 内部指令不拦：helper 的内部播报本身就可能含「放歌了」，拦了会变成放歌死循环。
	if (MUSIC_INTERNAL_PROMPT_RE.test(t)) return null;
	// ① 放歌（带歌名/歌手 或 按情绪）
	if (isMusicPlayRequest(t)) {
		const cfg = readMusicCfgHost();
		if (cfg.musicEnabled !== true) return {
			handled: true,
			reply: "音乐功能还没开呢，去设置页「🎵 音乐」开一下～"
		};
		const st = await runMusicPyHost(["status", "--json"], MUSIC_TIMEOUT_QUERY_MS);
		if (st && st.playing) return {
			handled: true,
			reply: "已经在放啦" + (st.currentSong && st.currentSong.name ? "《" + st.currentSong.name + "》，这首不喜欢吗？" : "")
		};
		const query = extractMusicQuery(t);
		let args;
		if (query && MUSIC_EMOTIONS.indexOf(query) >= 0) args = [
			"play",
			"--emotion",
			query
		];
		else if (query) args = [
			"play",
			"--query",
			query
		];
		else args = [
			"play",
			"--emotion",
			await currentEmotionHost()
		];
		const pr = await runMusicPyHost(args, MUSIC_TIMEOUT_PLAY_MS);
		if (pr && pr.ok) {
			const s = pr.song || {};
			return {
				handled: true,
				reply: "好嘞，放《" + (s.name || "一首") + "》" + (s.singers ? "（" + s.singers + "）" : "") + "～"
			};
		}
		return {
			handled: true,
			reply: "没放成，可能网络不给力（" + (pr && pr.reason || "未知") + "）"
		};
	}
	// ② 喜欢当前这首（⭐ 只标正在播的 —— 用户选 A）
	if (isMusicLikeRequest(t)) {
		const st = await runMusicPyHost(["status", "--json"], MUSIC_TIMEOUT_QUERY_MS);
		if (!st || !st.playing) return {
			handled: true,
			reply: "现在没在放歌呀，想听的话跟我说「放首歌」"
		};
		const lr = await runMusicPyHost(["like", "--current"], 2e4);
		if (lr && lr.ok) return {
			handled: true,
			reply: "记下啦，《" + ((lr.song || {}).name || "这首") + "》我也喜欢～"
		};
		return {
			handled: true,
			reply: "没记成（" + (lr && lr.reason || "未知") + "）"
		};
	}
	// ③ 停止播放
	//    ⚠️ 前两条要求「停/关」后面带「歌/音乐」；「停了吧/停了」这种裸指令必须靠第三条整句匹配，
	//       并且**必须锚定整句**，否则「关门吧」「关了吗」会被当成停音乐。
	if (/(停|关)(了|掉)?(歌|音乐)|别放了|不要放了|停止播放/.test(t) || /^(停|关)(一下|了|掉|下)?(吧|呗|啊|呀)?$/.test(t)) {
		const sr = await runMusicPyHost(["stop"], 2e4);
		if (sr && sr.ok) return {
			handled: true,
			reply: "好，停啦"
		};
		return {
			handled: true,
			reply: "现在没在放呀"
		};
	}
	// ④ 问在放什么
	if (/(在放|放的|听的是)(什么歌|啥歌|哪首)/.test(t)) {
		const st = await runMusicPyHost(["status", "--json"], MUSIC_TIMEOUT_QUERY_MS);
		if (st && st.playing && st.currentSong && st.currentSong.name) return {
			handled: true,
			reply: "在放《" + st.currentSong.name + "》" + (st.currentSong.singers ? "（" + st.currentSong.singers + "）" : "")
		};
		return {
			handled: true,
			reply: "现在没在放歌"
		};
	}
	return null;
}
//#endregion
async function generateChat(ctx, system, history, userText, pool = [], preferred) {
	const candidates = modelCandidates(ctx, preferred);
	if (candidates.length === 0) return {
		ok: false,
		reason: "provider-missing",
		message: "当前对话未配置模型"
	};
	const llm = ctx.llm;
	if (!llm || typeof llm.stream !== "function") return {
		ok: false,
		reason: "generate-error",
		message: "LLM 服务不可用"
	};
	let last = {
		ok: false,
		reason: "generate-error",
		message: noTextReason(void 0)
	};
	for (const [i, sel] of candidates.entries()) {
		const result = await generateWith(ctx, llm, sel, system, history, userText, pool);
		if (result.ok) return result;
		last = result;
		if (i + 1 < candidates.length) console.warn(`dsh-pet: 对话用 ${modelLabel(sel)} 生成失败（${result.message ?? result.reason}），回落到 ${modelLabel(candidates[i + 1])}`);
	}
	return last;
}
/** 用**一个**确定的 provider/model 跑一次对话生成（候选链的一环；失败原样返回结构化原因，不吞） */
async function generateWith(ctx, llm, sel, system, history, userText, pool) {
	const historyMessages = history.map((m) => m.role === "user" ? createUserMessage({
		content: [{
			type: "text",
			text: m.content
		}],
		source: { kind: "user" }
	}) : createAssistantMessage({
		content: [{
			type: "text",
			text: m.content
		}],
		source: {
			provider: sel.provider,
			model: sel.model
		}
	}));
	const deadline = AbortSignal.timeout(TIMEOUT_MS);
	const supportsOff = await supportsReasoningOff(ctx, sel.provider, sel.model);
	const wantImage = pool.length > 0;
	const options = {
		provider: sel.provider,
		model: sel.model,
		...petSessionField(sel.provider),
		messages: [...historyMessages, createUserMessage({
			content: [{
				type: "text",
				text: wantImage ? userText + imageInstruction(pool) : userText
			}],
			source: { kind: "user" }
		})],
		system,
		temperature: 1,
		...supportsOff ? { reasoningEffort: ReasoningEffortId("off") } : {},
		signal: deadline
	};
	const assembler = new BlockAssembler();
	try {
		for await (const chunk of llm.stream(options)) assembler.push(chunk);
	} catch (e) {
		return {
			ok: false,
			reason: "generate-error",
			message: e instanceof Error ? e.message : String(e)
		};
	}
	const text = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("").trim();
	if (!text) return {
		ok: false,
		reason: "generate-error",
		message: noTextReason(assembler.finish)
	};
	if (!wantImage) return {
		ok: true,
		text
	};
	const picked = extractChatImage(text, pool);
	return picked.image ? {
		ok: true,
		text: picked.text,
		image: picked.image
	} : {
		ok: true,
		text: picked.text
	};
}

//#endregion
//#region src/host/config.ts
/** 位置角落白名单 */
const CORNERS = [
	"top-left",
	"top-right",
	"bottom-left",
	"bottom-right"
];
const CORNER_SET = new Set(CORNERS);
/** display 白名单（导出：宿主路由 POST /pet-display 写单只宠物的显示位置时复用同一份枚举，
*  读写两侧必须同一份规则，不在路由里另写一个 Set） */
const PET_DISPLAYS = [
	"web",
	"desktop",
	"both",
	"none"
];
const PET_DISPLAY_SET = new Set(PET_DISPLAYS);
/** font.family 白名单（预设 id）——**必须与 src/shared/fonts.ts 的 FONT_PRESETS 保持一致**：
*  host 不能 import src/shared（见文件头注释的 DSH 单文件加载约束），这里是那份清单的自包含副本，
*  所以加/删字体预设时两边都要改。 */
const FONT_FAMILY_SET = new Set([
	"candy",
	"yahei",
	"youyuan",
	"kaiti",
	"simsun",
	"comic",
	"system"
]);
/** font.size 合法区间（px，含端点）——与 src/shared/fonts.ts 的 FONT_SIZE_MIN / FONT_SIZE_MAX 同一口径 */
const FONT_SIZE_MIN = 4;
const FONT_SIZE_MAX = 200;
const ID_FORBIDDEN = /[\\/:\x00-\x1f]/;
/**
* 「全局默认 + 种类可覆盖」的顶层字段白名单 —— 用户层（main-config.jsonc）里写下的值会成为
* **所有条目**的默认值；种类文件 `pet/<名>-config.json` 仍可在自己顶层覆盖（写了就用自己那份）。
*
* 判据：这几个是**用户级「成本 / 偏好 / 环境 / 节奏」参数**，不是「这个种类长什么样」——
*   - `chatMemoryRounds`：带多少历史进上下文 = token 成本
*   - `whisperModel` / `chatModel`：碎碎念 / 对话用哪个模型 = 成本与能力偏好
*   - `whisperImageEnabled` / `chatImageEnabled`：要不要把表情包清单附进请求 = token 成本
*   - `chatImageLimit`：对话那张清单**最多几张**——同属 token 成本（清单每条消息都附）
*   - `eventsRefreshSec`：多久调一次模型 / 拉一次余额 = 成本与节奏。注意它内部两个键的**消费端**
*     不同：`.whisper` 按宠物所属条目读（种类可覆盖）；`.balance` 只读 main 条目
*     （余额数据一份 + host 只有一个定时器，架构上给不了每种类一个周期）
*   - `physics`：拖拽抛掷手感；`petCollision` 更是**跨宠物**行为（相撞按动量守恒弹开），
*     按种类分在语义上站不住：两只不同种类的宠物相撞时用谁的系数？
*   - `confineToScreen`：多屏是用户环境 / 使用习惯，不是宠物属性
*   - `font`：字体种类 / 字号 / 是否随宠物缩放是**看的人**的偏好，不是某个种类的属性——
*     同一套字体偏好用在所有宠物（含 pet pack）才符合预期
*
* 不在名单里的顶层字段基座仍是**内置默认**：`whisperPrompt`（人设）、`memes`（表情包）、
* `animations` / `animationWeights`（与素材根绑定）、`workStatusTexts`（文案）——一个种类一份
* 动画池 / 一份人设 / 一个表情包目录，各写一份才是 pet pack 的意义。
*
* 例外：**人设有实例级覆盖**。`pets[].whisperPrompt`（可选）写了就取代所属条目顶层那一份，
* 没写则回落条目——回落本身由消费端做（./persona 的 petPersona），合并不填生效值（见 petPersonaField 注释）。
* 其余实例级字段仍是固定白名单（id/name/size/4 个开关/display/position + whisperPrompt）。
*/
const GLOBAL_DEFAULT_KEYS = [
	"physics",
	"font",
	"confineToScreen",
	"whisperImageEnabled",
	"chatImageEnabled",
	"chatImageLimit",
	"chatMemoryRounds",
	"whisperModel",
	"chatModel",
	"eventsRefreshSec"
];
/** 已告警过的 文件:字段（进程内去重：同一问题只告警一次，避免每请求刷屏；重启重置） */
const warnedKeys = new Set();
function warnOnce(key, message) {
	if (warnedKeys.has(key)) return;
	warnedKeys.add(key);
	console.warn("dsh-pet: " + message);
}
/** 剥除 JSONC 注释（行注释 // 与块注释）得到纯 JSON */
function stripJsonc(src) {
	return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^\\:])\/\/.*$/gm, "$1").trim();
}
/** 读取并解析 JSONC 文件；不存在/解析失败 → undefined（调用方决定处理） */
function readJsonc(path) {
	try {
		const raw = JSON.parse(stripJsonc(readFileSync(path, "utf8")));
		return raw && typeof raw === "object" ? raw : void 0;
	} catch {
		return void 0;
	}
}
function readUserConfig(paths) {
	const file = effectiveUserFile(paths);
	return file ? readJsonc(file) : void 0;
}
function userConfigUnparsable(paths) {
	const file = effectiveUserFile(paths);
	return file !== void 0 && readJsonc(file) === void 0;
}
/** 实际生效的用户层文件：优先 .jsonc；不存在则回落到旧的 .json（迁移前的老用户）；
*  两者都不存在 → undefined（首次使用，无用户层）。 */
function effectiveUserFile(paths) {
	if (existsSync(paths.userFile)) return paths.userFile;
	if (paths.legacyUserFile && existsSync(paths.legacyUserFile)) return paths.legacyUserFile;
	return void 0;
}
function migrateUserConfig(paths, log) {
	const legacy = paths.legacyUserFile;
	if (!legacy || !existsSync(legacy) || existsSync(paths.userFile)) return false;
	try {
		renameSync(legacy, paths.userFile);
	} catch {
		return false;
	}
	log?.(`用户配置已迁移到 JSONC：${legacy} → ${paths.userFile}`);
	return true;
}
/** 扫描 pet/ 目录：<名>-config.(json|jsonc) → 条目（按文件名排序） */
function scanPetFiles(petDir) {
	let entries;
	try {
		entries = readdirSync(petDir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.filter((e) => e.isFile()).map((e) => e.name).filter((name$1) => /^.+?-config\.(json|jsonc)$/.test(name$1)).sort().map((name$1) => ({
		prefix: name$1.replace(/-config\.(json|jsonc)$/, ""),
		path: join(petDir, name$1)
	}));
}
function readPetConfigEntry(paths, entry) {
	const hit = scanPetFiles(paths.petDir).find((f) => f.prefix === entry);
	return hit ? {
		path: hit.path,
		raw: readJsonc(hit.path)
	} : void 0;
}
/** animations 段完整性校验（与旧 assertAnimationsHost 同一套规则；不 throw，非法返回 false） */
function animationsValid(a) {
	if (!a || typeof a !== "object") return false;
	const anims = a;
	for (const key of [
		"idle",
		"turn",
		"drag",
		"clicks"
	]) if (!Array.isArray(anims[key])) return false;
	const moves = anims.moves;
	if (!moves || typeof moves !== "object" || typeof moves.default !== "object" || moves.default === null || !Array.isArray(moves.actions)) return false;
	if (!Array.isArray(anims.categories)) return false;
	const ev = anims.events;
	if (!ev || typeof ev !== "object" || Array.isArray(ev)) return false;
	const evEntries = ev;
	for (const pool of Object.values(evEntries)) {
		if (!Array.isArray(pool) || pool.length === 0) return false;
		for (const slot of pool) if (typeof slot === "string") {
			if (slot.length === 0) return false;
		} else if (Array.isArray(slot)) {
			if (slot.length === 0) return false;
			for (const name$1 of slot) if (typeof name$1 !== "string" || name$1.length === 0) return false;
		} else return false;
	}
	const balance = evEntries.balance;
	return Array.isArray(balance) && balance.length > 0;
}
/** animationWeights 段校验（idle/turn/move 三个非负数字） */
function weightsValid(w) {
	if (!w || typeof w !== "object") return false;
	const weights = w;
	for (const key of [
		"idle",
		"turn",
		"move"
	]) {
		const v = Number(weights[key]);
		if (!Number.isFinite(v) || v < 0) return false;
	}
	return true;
}
/** physics 段校验：gravity ≥ 0（0 = 无重力，合法）、restitution ∈ [0,1]、groundFriction ≥ 0（均为有限数字）、
*  ceilingBounce 为布尔、throwPower > 0（有限数字）、petCollision 为布尔 */
function physicsValid(value) {
	if (!value || typeof value !== "object") return false;
	const p = value;
	const g = Number(p.gravity);
	const r = Number(p.restitution);
	const f = Number(p.groundFriction);
	const tp = Number(p.throwPower);
	return Number.isFinite(g) && g >= 0 && Number.isFinite(r) && r >= 0 && r <= 1 && Number.isFinite(f) && f >= 0 && typeof p.ceilingBounce === "boolean" && Number.isFinite(tp) && tp > 0 && typeof p.petCollision === "boolean";
}
/** font 段校验：family ∈ 预设白名单、size 为区间内的有限数字、followPet 为布尔。
*  与 physics 同口径：**整段校验**——任一子键缺失/非法即整段非法（告警 + 取默认），
*  不做「缺子键逐个补默认」；对象字段一律整段替换（见文件头合并规则）。 */
function fontValid(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const f = value;
	if (typeof f.family !== "string" || !FONT_FAMILY_SET.has(f.family)) return false;
	const size = Number(f.size);
	if (!Number.isFinite(size) || size < FONT_SIZE_MIN || size > FONT_SIZE_MAX) return false;
	return typeof f.followPet === "boolean";
}
/** whisperModel / chatModel 段校验：{ provider, model } 两个字符串，
*  **要么都留空（= 跟随当前对话的模型）要么都非空**——只填一半（选了服务商没选模型，或反之）
*  会拼出"用 A 家的模型名去问 B 家"这种必然失败的组合，按非法处理（告警 + 取默认）。 */
function modelSelectionValid(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const m = value;
	if (typeof m.provider !== "string" || typeof m.model !== "string") return false;
	return m.provider.trim() === "" === (m.model.trim() === "");
}
/** workStatusTexts 段校验：二维数组——外层每项都是非空字符串数组（档位文案，每档可多句随机）；空数组不可用 */
function workStatusTextsValid(value) {
	if (!Array.isArray(value) || value.length === 0) return false;
	for (const group of value) {
		if (!Array.isArray(group) || group.length === 0) return false;
		for (const text of group) if (typeof text !== "string" || text.length === 0) return false;
	}
	return true;
}
/** 顶层标量字段的合法性（非法与缺失同处理：取默认值 + 告警） */
function topFieldValid(key, value) {
	switch (key) {
		case "whisperPrompt": return typeof value === "string" && value.length > 0;
		case "chatMemoryRounds": {
			const n = Number(value);
			return Number.isFinite(n) && n >= 0;
		}
		case "chatImageLimit": {
			const n = Number(value);
			return Number.isFinite(n) && n >= 0;
		}
		case "notificationsEnabled": return typeof value === "boolean";
		case "whisperImageEnabled": return typeof value === "boolean";
		case "chatImageEnabled": return typeof value === "boolean";
		case "confineToScreen": return typeof value === "boolean";
		case "animations": return animationsValid(value);
		case "animationWeights": return weightsValid(value);
		case "eventsRefreshSec": return eventsRefreshSecValid(value);
		case "physics": return physicsValid(value);
		case "font": return fontValid(value);
		case "whisperModel":
		case "chatModel": return modelSelectionValid(value);
		case "workStatusTexts": return workStatusTextsValid(value);
		default: return true;
	}
}
/**
* eventsRefreshSec 段校验：事件名 → 间隔秒（正的有限数字）。
*
* 只校验「写下的每个值都合法」，**不**要求键集合与内置默认一致——这个字段和别的顶层字段
* 一样是**整段替换**：缺的键就是缺（消费端各自兜底 1800 / 300），多写的键原样保留
* （不再像旧的逐键深合并那样静默丢弃不认识的键）。空对象合法（等于全走消费端兜底）。
*/
function eventsRefreshSecValid(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	for (const v of Object.values(value)) {
		const n = Number(v);
		if (!Number.isFinite(n) || n <= 0) return false;
	}
	return true;
}
/**
* 文件宠物条目的合并基座：内置默认 + 白名单字段改用**用户层**的值。
*
* 为什么：那 9 个字段是用户级成本/偏好/环境/节奏参数，不是种类属性——用户在设置页改一次，
* 期望所有宠物（含 pet pack）都生效。没有这一步，文件宠物只能拿到内置默认值，
* 于是"设置页写着全局、实际只影响主宠物"（见 GLOBAL_DEFAULT_KEYS 的判据）。
*
* 语义仍是「种类可覆盖」：种类文件顶层写了自己的值 → 走 overlay 覆盖（mergeEntry 负责）。
* 用户层写了但非法的值直接跳过（main 条目那边合并时已告警过一次，这里不再重复刷屏）。
*/
function packBase(base, mainOverlay) {
	if (!mainOverlay) return base;
	let out;
	for (const key of GLOBAL_DEFAULT_KEYS) {
		const own = mainOverlay[key];
		if (own === void 0 || !topFieldValid(key, own)) continue;
		out ?? (out = { ...base });
		out[key] = own;
	}
	return out ?? base;
}
/** 一个覆盖文件 → 完整条目：顶层逐字段合并（没写/非法 → 内置默认 + 告警），pets 逐实例 */
function mergeEntry(base, overlay, label, basePets, seenIds) {
	const out = {};
	for (const key of Object.keys(base)) {
		if (key === "pets") {
			out.pets = mergePets(basePets, overlay?.[key], label, seenIds);
			continue;
		}
		const own = overlay ? overlay[key] : void 0;
		if (own === void 0) {
			out[key] = base[key];
			continue;
		}
		if (!topFieldValid(key, own)) {
			warnOnce(`${label}:${key}`, `「${label}」的 ${key} 非法，已取默认值`);
			out[key] = base[key];
			continue;
		}
		out[key] = own;
	}
	return out;
}
/** pets 数组合并：文件没写/空 → 默认列表；逐实例合并（缺字段 → 内置默认 pets[0]，静默）。 */
function mergePets(basePets, raw, label, seenIds) {
	const basePet = basePets[0] ?? {};
	if (!Array.isArray(raw) || raw.length === 0) {
		warnOnce(`${label}:pets`, `「${label}」的 pets 缺失或为空，已取默认宠物列表`);
		return basePets;
	}
	const out = [];
	for (const item of raw) {
		const pet = mergePet(basePet, item, label, seenIds);
		if (pet) out.push(pet);
	}
	if (out.length === 0) {
		warnOnce(`${label}:pets`, `「${label}」的 pets 全部被跳过（id 非法/重复/冲突），已取默认宠物列表`);
		return basePets;
	}
	return out;
}
/** 宠物实例字段取数字；缺失 → 静默取默认（结构性常态）；显式写但非法 → 告警 + 默认 */
function petNumber(own, def, min, label, field, id) {
	const n = Number(own);
	if (own !== void 0 && own !== null && Number.isFinite(n) && n >= min) return n;
	if (own !== void 0 && own !== null) warnOnce(`${label}:${field}:${id}`, `宠物「${id}」的 ${field} 非法，已取默认值`);
	return Number(def);
}
/** 宠物实例字段取布尔；缺失 → 静默取默认；显式写但非法 → 告警 + 默认 */
function petBool(own, def, label, field, id) {
	if (typeof own === "boolean") return own;
	if (own !== void 0 && own !== null) warnOnce(`${label}:${field}:${id}`, `宠物「${id}」的 ${field} 非法，已取默认值`);
	return Boolean(def);
}
/** 宠物实例字段取白名单枚举；缺失 → 静默取默认；显式写但非法 → 告警 + 默认 */
function petEnum(own, set, def, label, field, id) {
	if (typeof own === "string" && set.has(own)) return own;
	if (own !== void 0 && own !== null) warnOnce(`${label}:${field}:${id}`, `宠物「${id}」的 ${field} 非法，已取默认值`);
	return typeof def === "string" ? def : "";
}
/** 一只实例 → 完成品实例（id 必须自己的且全局唯一；其余字段没写/非法 → 默认 + 告警） */
function mergePet(base, raw, label, seenIds) {
	const p = raw && typeof raw === "object" ? raw : {};
	const id = typeof p.id === "string" ? p.id.trim() : "";
	if (!id || id.length > 64 || ID_FORBIDDEN.test(id) || seenIds.has(id)) {
		warnOnce(`${label}:id:${id || "(空)"}`, `「${label}」的宠物 id「${id || "(空)"}」非法、重复或已存在，已跳过该实例`);
		return null;
	}
	seenIds.add(id);
	const rawName = typeof p.name === "string" ? p.name.trim() : "";
	const name$1 = rawName || id;
	if (!rawName) warnOnce(`${label}:name:${id}`, `宠物「${id}」缺少 name，已按 id 处理`);
	const basePos = base.position && typeof base.position === "object" ? base.position : {};
	const ownPos = p.position && typeof p.position === "object" ? p.position : {};
	return {
		id,
		name: name$1,
		size: petNumber(p.size, base.size, 1, label, "size", id),
		balanceEnabled: petBool(p.balanceEnabled, base.balanceEnabled, label, "balanceEnabled", id),
		whisperEnabled: petBool(p.whisperEnabled, base.whisperEnabled, label, "whisperEnabled", id),
		workStatusEnabled: petBool(p.workStatusEnabled, base.workStatusEnabled, label, "workStatusEnabled", id),
		fixedEnabled: petBool(p.fixedEnabled, base.fixedEnabled, label, "fixedEnabled", id),
		display: petEnum(p.display, PET_DISPLAY_SET, base.display, label, "display", id),
		position: {
			corner: petEnum(ownPos.corner, CORNER_SET, basePos.corner, label, "position.corner", id),
			marginX: petNumber(ownPos.marginX, basePos.marginX, -Infinity, label, "position.marginX", id),
			marginY: petNumber(ownPos.marginY, basePos.marginY, -Infinity, label, "position.marginY", id)
		},
		...petPersonaField(p.whisperPrompt, label, id)
	};
}
/**
* 实例级 whisperPrompt 的合并：写了非空字符串 → 原样带出；否则返回空对象（该键不出现）。
* 显式写了非字符串（数字/对象/布尔）才算配置错误 → 告警一次并忽略（回落条目），与 petNumber 同口径。
*/
function petPersonaField(own, label, id) {
	if (typeof own === "string") return own.trim() === "" ? {} : { whisperPrompt: own };
	if (own !== void 0 && own !== null) warnOnce(`${label}:whisperPrompt:${id}`, `宠物「${id}」的 whisperPrompt 非法，已忽略（回落所属条目人设）`);
	return {};
}
function readAllConfig(paths) {
	const base = readJsonc(paths.defaultFile);
	if (!base) throw new Error("dsh-pet: 内置默认配置缺失或解析失败（安装损坏）：" + paths.defaultFile);
	const basePets = Array.isArray(base.pets) ? base.pets : [];
	const seenIds = new Set();
	const out = {};
	const userFile = effectiveUserFile(paths);
	const mainOverlay = userFile ? readJsonc(userFile) : void 0;
	if (userFile && !mainOverlay) warnOnce("file:" + userFile, "用户主配置解析失败，已按无用户配置处理：" + userFile);
	out.main = mergeEntry(base, mainOverlay, "main-config.jsonc", basePets, seenIds);
	const filePetBase = packBase(base, mainOverlay);
	for (const file of scanPetFiles(paths.petDir)) {
		const parsed = readJsonc(file.path);
		if (!parsed) {
			warnOnce("file:" + file.path, "文件宠物配置解析失败，已跳过：" + file.path);
			continue;
		}
		out[file.prefix] = mergeEntry(filePetBase, parsed, file.prefix + "-config.json", basePets, seenIds);
	}
	return out;
}
function flattenPetList(merged) {
	const out = [];
	for (const conf of Object.values(merged)) if (Array.isArray(conf?.pets)) out.push(...conf.pets);
	return out;
}
function findPetInstance(merged, petId) {
	for (const [entry, conf] of Object.entries(merged)) {
		const pets = Array.isArray(conf?.pets) ? conf.pets : [];
		const found = pets.find((p) => String(p.id) === petId);
		if (found) return {
			entry,
			conf,
			pet: found
		};
	}
	return void 0;
}
function saveUserConfig(raw, existing) {
	const o = raw && typeof raw === "object" ? raw : {};
	const arr = Array.isArray(o.pets) ? o.pets : null;
	if (!arr || !arr.length) return null;
	const out = [];
	for (const p of arr) {
		if (!p || typeof p !== "object") return null;
		const pp = p;
		const id = String(pp.id ?? "");
		if (!id || id.length > 64 || ID_FORBIDDEN.test(id)) return null;
		const size = Number(pp.size);
		if (!Number.isFinite(size) || size <= 0) return null;
		let name$1 = typeof pp.name === "string" ? pp.name.trim() : "";
		if (!name$1) {
			console.warn(`dsh-pet: pet「${id}」缺少 name，已按默认 ${id}（宠物 id）处理`);
			name$1 = id;
		}
		const balanceEnabled = pp.balanceEnabled;
		if (typeof balanceEnabled !== "boolean") return null;
		const whisperEnabled = pp.whisperEnabled;
		if (whisperEnabled !== void 0 && typeof whisperEnabled !== "boolean") return null;
		const workStatusEnabled = pp.workStatusEnabled;
		if (workStatusEnabled !== void 0 && typeof workStatusEnabled !== "boolean") return null;
		const fixedEnabled = pp.fixedEnabled;
		if (fixedEnabled !== void 0 && typeof fixedEnabled !== "boolean") return null;
		const display = String(pp.display ?? "");
		if (!PET_DISPLAY_SET.has(display)) return null;
		const pos = pp.position && typeof pp.position === "object" ? pp.position : {};
		const corner = String(pos.corner ?? "");
		if (!CORNER_SET.has(corner)) return null;
		const marginX = Number(pos.marginX);
		const marginY = Number(pos.marginY);
		if (!Number.isFinite(marginX) || !Number.isFinite(marginY)) return null;
		const rawPersona = pp.whisperPrompt;
		if (rawPersona !== void 0 && rawPersona !== null && typeof rawPersona !== "string") return null;
		const persona = typeof rawPersona === "string" ? rawPersona.trim() : "";
		const pet = {
			id,
			name: name$1,
			size,
			balanceEnabled,
			whisperEnabled,
			workStatusEnabled,
			fixedEnabled,
			display,
			position: {
				corner,
				marginX,
				marginY
			}
		};
		if (persona) pet.whisperPrompt = persona;
		out.push(pet);
	}
	const ne = o.notificationsEnabled;
	if (ne !== void 0 && typeof ne !== "boolean") return null;
	const wie = o.whisperImageEnabled;
	if (wie !== void 0 && typeof wie !== "boolean") return null;
	const cie = o.chatImageEnabled;
	if (cie !== void 0 && typeof cie !== "boolean") return null;
	const cts = o.confineToScreen;
	if (cts !== void 0 && typeof cts !== "boolean") return null;
	const ph = o.physics;
	if (ph !== void 0 && !physicsValid(ph)) return null;
	const fo = o.font;
	if (fo !== void 0 && !fontValid(fo)) return null;
	const wm = o.whisperModel;
	if (wm !== void 0 && !modelSelectionValid(wm)) return null;
	const cm = o.chatModel;
	if (cm !== void 0 && !modelSelectionValid(cm)) return null;
	const cmr = o.chatMemoryRounds;
	if (cmr !== void 0 && !topFieldValid("chatMemoryRounds", cmr)) return null;
	const cil = o.chatImageLimit;
	if (cil !== void 0 && !topFieldValid("chatImageLimit", cil)) return null;
	const cleanModel = (v) => ({
		provider: String(v.provider).trim(),
		model: String(v.model).trim()
	});
	const outConfig = { pets: out };
	if (ne !== void 0) outConfig.notificationsEnabled = ne;
	if (wie !== void 0) outConfig.whisperImageEnabled = wie;
	if (cie !== void 0) outConfig.chatImageEnabled = cie;
	if (cts !== void 0) outConfig.confineToScreen = cts;
	if (ph !== void 0) outConfig.physics = ph;
	if (fo !== void 0) outConfig.font = fo;
	if (wm !== void 0) outConfig.whisperModel = cleanModel(wm);
	if (cm !== void 0) outConfig.chatModel = cleanModel(cm);
	if (cmr !== void 0) outConfig.chatMemoryRounds = Number(cmr);
	if (cil !== void 0) outConfig.chatImageLimit = Number(cil);
	const bodyOwned = new Set(["pets"]);
	if (ne !== void 0) bodyOwned.add("notificationsEnabled");
	if (wie !== void 0) bodyOwned.add("whisperImageEnabled");
	if (cie !== void 0) bodyOwned.add("chatImageEnabled");
	if (cts !== void 0) bodyOwned.add("confineToScreen");
	if (ph !== void 0) bodyOwned.add("physics");
	if (fo !== void 0) bodyOwned.add("font");
	if (wm !== void 0) bodyOwned.add("whisperModel");
	if (cm !== void 0) bodyOwned.add("chatModel");
	if (cmr !== void 0) bodyOwned.add("chatMemoryRounds");
	if (cil !== void 0) bodyOwned.add("chatImageLimit");
	if (existing && typeof existing === "object") for (const key of Object.keys(existing)) {
		if (bodyOwned.has(key)) continue;
		outConfig[key] = existing[key];
	}
	return outConfig;
}
function syncUserConfigFromDefault(paths) {
	const raw = readFileSync(paths.defaultFile, "utf8");
	mkdirSync(dirname(paths.userFile), { recursive: true });
	writeFileSync(paths.userFile, raw, "utf8");
}
/**
 * bigram 分词（2 字滑窗，零依赖）。与 writeMemory 里的 bigramsOf 同一实现，
 * 但那个在 apply 闭包内、这个是顶层纯函数——两处都要有，不共享（避免跨作用域依赖）。
 */
function bigramsOfText(text) {
	const s = String(text || "").replace(/\s+/g, "");
	const out = [];
	for (let i = 0; i + 1 < s.length; i++) out.push(s.slice(i, i + 2));
	return out;
}
/** 话题标签规则：命中即打标（一条消息可多标签） */
const TAG_RULES = [
	{ tag: "工作", re: /(代码|bug|函数|项目|需求|部署|调试|报错|接口|测试)/ },
	{ tag: "生活", re: /(吃饭|睡觉|天气|累|休息|下班|周末|遛弯|运动|羽毛球)/ },
	{ tag: "情绪", re: /(开心|难过|生气|烦|郁闷|高兴|焦虑|委屈)/ },
	{ tag: "时间", re: /(今天|明天|昨天|几点|什么时候|上周|刚才|之前)/ },
	{ tag: "B站", re: /(视频|B站|bilibili|刷到|up主)/ }
];
/** 从文本提取话题标签（无命中 → 空数组） */
function tagsOfText(text) {
	const s = String(text || "");
	const out = [];
	for (const r of TAG_RULES) {
		if (r.re.test(s)) out.push(r.tag);
	}
	return out;
}
/**
 * 消息重要度打分（0.1 ~ 1.0）。
 * 基线 0.5；规则见注释。**纯函数**，同输入必同输出。
 * @param text 消息正文
 * @param role "user" | "assistant" | 其他
 */
function scoreImportance(text, role) {
	const s = String(text || "");
	let v = 0.5;
	if (role === "user") v += 0.1;                                  // 用户说的更重要
	if (s.length >= 30) v += 0.1;                                   // 长消息信息量大
	if (s.trim().length <= 5) v -= 0.2;                             // 「嗯」「好」这类压低
	if (/[?？]/.test(s)) v += 0.05;                                 // 提问
	if (/(记住|别忘了|重要|一定要|千万|务必)/.test(s)) v += 0.2;      // 明确的重要标记
	if (/(几点|什么时候|时间|日期)/.test(s)) v += 0.1;               // 时间类信息
	return Math.max(0.1, Math.min(1.0, v));
}
/** 时间词分两组：近指（几小时内）与远指（半天到几天）——加权必须按各自指向的时段差异化，不能全局乘常数 */
const TIME_WORDS_NEAR = ["刚才", "刚刚", "之前", "前面"];
const TIME_WORDS_FAR = ["昨天", "前天", "上周", "那天", "当时", "上次"];
/**
 * 三层记忆检索（替换原先的「无脑取最近 N 条」）。
 *
 * 设计见 D:\DP\插件\文档\记忆分层改造-设计文档.md §3。
 *
 * 三步策略：
 *   ① 保底：最近 rounds 轮（2*rounds 条）原样保留 —— 保证连贯，不可省
 *   ② 聚焦：对更早的消息按 score 打分，取 top-M 补进候选
 *   ③ 去重：候选按 ts 升序排列、去重
 *
 * score = 0.5 × BM25(bigram 命中) + 0.3 × 时间衰减 + 0.2 × 重要度×热度
 *
 * @param messages 全部消息（新格式，每条带 bigrams/importance/accessCount）
 * @param rounds   保底轮数（1 轮 = 1 问 1 答）
 * @param query    当前用户输入（可为空：空则退化为「只取保底」）
 * @returns 选中的消息数组（按 ts 升序）
 */
function selectMemory(messages, rounds, query, index) {
	if (!Array.isArray(messages) || messages.length === 0) return [];
	const n = Math.floor(rounds) * 2;
	if (!(n > 0)) return [];
	// 全部塞得下：原样返回（与原行为完全一致）
	if (messages.length <= n) return messages.slice();
	const keep = messages.slice(-n);
	const pool = messages.slice(0, messages.length - n);
	if (!pool.length) return keep;
	const q = String(query || "").trim();
	if (!q) return keep;
	const qBgs = bigramsOfText(q);
	if (!qBgs.length) return keep;
	// ---- L1：用倒排索引加速 BM25（结果与全表扫描逐位一致）----
	// 索引 value 是**全量 messages 下标**；pool 对应全量区间 [0, messages.length - n)。
	// 注意：score 里还有 recency/importance/时间词等**非 BM25 分项**，它们对所有 pool 文档生效，
	// 不含任何查询 bigram 的旧消息也可能靠这些分项入选。因此**不能**用索引把候选集缩窄到只含命中项
	// （那会丢掉这些消息，改变结果）。索引只用来标记「确定不命中」的文档，从而跳过其 tf/BM25 计算
	// （这类文档 bm25 恒为 0，跳过等价）；仍遍历全池以保留 recency/importance 的精确打分。
	const poolEnd = messages.length - n;          // pool 区间的开上界
	let nonHit = null;                             // null = 无可用索引 → 全量算 BM25
	if (index && typeof index === "object") {
		const hit = new Set();
		let used = false;
		for (const bg of qBgs) {
			const arr = index[bg];
			if (!Array.isArray(arr)) continue;
			used = true;
			for (const gi of arr) {
				const i = Number(gi);
				if (Number.isInteger(i) && i >= 0 && i < poolEnd) hit.add(i);
			}
		}
		// 索引完整（至少一个 bigram 有记录）时，未出现在任何 qBgs 列表里的 pool 下标 → 确定不命中，可跳过 BM25。
		// 若一个 bigram 都没记录（used=false），索引对本次 query 不可用 → nonHit 保持 null，走全量计算。
		if (used) {
			nonHit = new Set();
			for (let i = 0; i < poolEnd; i++) if (!hit.has(i)) nonHit.add(i);
		}
	}
	const isNearQuery = TIME_WORDS_NEAR.some((w) => q.includes(w));
	const isFarQuery = TIME_WORDS_FAR.some((w) => q.includes(w));
	const now = Date.now();
	const HALF_LIFE_MS = 0.5 * 3600 * 1000;
	// --- BM25 简易版：只算 df/avgdl，不做饱和参数调优 ---
	const docBgs = pool.map((m) => Array.isArray(m.bigrams) && m.bigrams.length ? m.bigrams : bigramsOfText(m.content));
	const avgdl = docBgs.reduce((s, b) => s + b.length, 0) / Math.max(1, docBgs.length) || 1;
	const df = new Map();
	for (const bgs of docBgs) for (const bg of new Set(bgs)) df.set(bg, (df.get(bg) || 0) + 1);
	const N = docBgs.length;
	const k1 = 1.2, b = 0.75;
	// 全池遍历（保留每条消息的 recency/importance 等非 BM25 分项，结果与全表扫描逐位一致）；
	// 仅当索引判定该 pool 下标「确定不命中」时跳过 tf/BM25 计算（其 bm25 恒为 0，等价）。
	const scored = pool.map((m, i) => {
		const bgs = docBgs[i];
		let bm25 = 0;
		if (!(nonHit && nonHit.has(i))) {
			const tf = new Map();
			for (const bg of bgs) tf.set(bg, (tf.get(bg) || 0) + 1);
			for (const qb of qBgs) {
				const f = tf.get(qb);
				if (!f) continue;
				const idf = Math.log(1 + (N - (df.get(qb) || 0) + 0.5) / ((df.get(qb) || 0) + 0.5));
				bm25 += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * (bgs.length / avgdl)));
			}
		}
		const dt = Math.max(0, now - (Number(m.ts) || now));
		const recency = Math.exp(-dt / HALF_LIFE_MS);
		const imp = Number.isFinite(m.importance) ? m.importance : 0.5;
		const heat = 1 + Math.log(1 + (Number(m.accessCount) || 0));
		let score = 0.5 * bm25 + 0.3 * recency + 0.2 * imp * heat;
		// tags 匹配（L2.5）：查询与消息标签有 bigram 重叠 → 小幅加成。
		// 用 bigram 重叠而非全等，因为查询是自然语言、标签是具体名词（如「抖音投放」vs 查询「投放」）。
		// 权重 0.1，与 0.2×imp×heat 量级相当但更小——不喧宾夺主，只在标签命中时加分。
		if (Array.isArray(m.tags) && m.tags.length) {
			let tagScore = 0;
			for (const t of m.tags) {
				const tb = bigramsOfText(String(t || ""));
				if (!tb.length) continue;
				let ov = 0;
				for (const b of tb) if (qBgs.indexOf(b) >= 0) ov += 1;
				tagScore += ov / tb.length;
			}
			if (tagScore > 0) score += 0.1 * Math.min(1, tagScore);
		}
		// 时间词加成**必须按每条消息各自的时间距离**差异化——对所有消息乘同一常数不改变排序（等于没加权）。
		// 近指（刚才/之前/前面）：只给落在近 3 小时内的消息加成；
		// 远指（昨天/前天/上周/…）：只给落在 12~72 小时内的消息加成。
		const ageHours = dt / (3600 * 1000); // dt 已在上面算过：now - ts
		if (isNearQuery && ageHours < 3) score *= 1.35;
		else if (isFarQuery && ageHours >= 12 && ageHours < 72) score *= 1.35;
		return { m, i, score };
	});
	scored.sort((x, y) => y.score - x.score);
	const M = Math.max(2, Math.ceil(n / 2));
	const picked = scored.slice(0, M).map((x) => x.m);
	const all = keep.concat(picked);
	const seen = new Set();
	const out = [];
	for (const m of all.sort((x, y) => (Number(x.ts) || 0) - (Number(y.ts) || 0))) {
		const key = String(m.ts) + "\u0001" + String(m.content);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(m);
	}
	return out;
}

//#endregion
//#region src/host/anim.ts
/** 字符串数组收窄（配置里的池子；非数组/空串 → 空数组） */
function strings(v) {
	return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x !== "") : [];
}
/** 朝向收窄：只认两个字面量（大小写、空白、非字符串一律不算），不认识返回 `null` */
const petFacing = (v) => v === "left" || v === "right" ? v : null;
function animationNames(animations) {
	const a = animations && typeof animations === "object" ? animations : {};
	const out = [];
	const push = (names) => {
		for (const n of names) if (!out.includes(n)) out.push(n);
	};
	push(strings(a.idle));
	push(strings(a.turn));
	push(strings(a.drag));
	push(strings(a.clicks));
	const moves = a.moves && typeof a.moves === "object" ? a.moves : {};
	push(Array.isArray(moves.actions) ? moves.actions.map((m) => m && typeof m === "object" ? m.name : void 0).filter((x) => typeof x === "string" && x !== "") : []);
	if (Array.isArray(a.categories)) {
		for (const c of a.categories) if (c && typeof c === "object") push(strings(c.actions));
	}
	const events = a.events && typeof a.events === "object" ? a.events : {};
	for (const key of Object.keys(events)) {
		const pool = events[key];
		if (!Array.isArray(pool)) continue;
		const names = [];
		for (const slot of pool) if (typeof slot === "string") names.push(slot);
		else names.push(...strings(slot));
		push(names);
	}
	return out;
}
function normalizeHttpUrl(v) {
	if (typeof v !== "string") return null;
	const raw = v.trim();
	if (!raw) return null;
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	return raw;
}
function decideAnim(args) {
	const { cfg, requested } = args;
	const name$1 = typeof args.name === "string" ? args.name.trim() : "";
	const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
	if (name$1 && rawUrl) return {
		ok: false,
		reason: "bad-request",
		message: "name 与 url 只能给一个"
	};
	if (!name$1 && !rawUrl) return {
		ok: false,
		reason: "bad-request",
		message: "name 或 url 必须给一个"
	};
	let facing;
	if (args.facing !== void 0 && args.facing !== null) {
		const f = petFacing(args.facing);
		if (f === null) return {
			ok: false,
			reason: "bad-request",
			message: "facing 必须是 left / right"
		};
		facing = f;
	}
	const petId = String(requested ?? "").trim();
	if (!petId) return {
		ok: false,
		reason: "pet-required",
		message: "pet 必填：要指定操作哪只桌宠"
	};
	const found = findPetInstance(cfg, petId);
	if (!found) return {
		ok: false,
		reason: "unknown-pet",
		message: "没有这只桌宠：" + petId
	};
	if (rawUrl) {
		const url = normalizeHttpUrl(rawUrl);
		if (url === null) return {
			ok: false,
			reason: "bad-request",
			message: "url 必须是 http/https 的完整地址"
		};
		return {
			ok: true,
			petId,
			url,
			facing
		};
	}
	const allowed = animationNames(found.conf.animations);
	if (!allowed.includes(name$1)) return {
		ok: false,
		reason: "unknown-animation",
		message: "没有这个动画：" + name$1
	};
	return {
		ok: true,
		petId,
		name: name$1,
		facing
	};
}

//#endregion
//#region src/host/broadcast.ts
/** 气泡默认显示时长（ms）——与两端消费侧的常量同值（host 不得 import src/shared，只能各写一份）。
*  这个值只用于**把缺省解析成显式值**写进叶子，让 /state 里能看到实际生效的时长。 */
const DEFAULT_BUBBLE_DURATION_MS = 10 * 1e3;
function normalizeBroadcastText(text) {
	return typeof text === "string" ? text.trim() : "";
}
function normalizeBroadcastDuration(duration) {
	if (duration === void 0 || duration === null) return DEFAULT_BUBBLE_DURATION_MS;
	if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) return null;
	return duration;
}
function normalizeBroadcastAnim(anim) {
	return anim !== false;
}
/**
* `?pet=` → 实际落点（与 ./anim、./motion-cue 同一口径）：**必填**且必须真实存在。
*
* 两种失败分开报（issue #122 第 1 条「绝不默认退到列表第一只」）：没给 → `pet-required`；
* 给了但配置里没有 → `unknown-pet`。收紧前这里是 `requested || active || 'main'`——`active`
* 是"当前桌宠" = **有效宠物列表第一只**，落点随用户 /pet 操作而变，第三方无从预期，故整条删除。
*/
function resolvePetId(cfg, requested) {
	const petId = String(requested ?? "").trim();
	if (!petId) return {
		ok: false,
		reason: "pet-required",
		message: "pet 必填：要指定操作哪只桌宠"
	};
	const found = findPetInstance(cfg, petId);
	if (!found) return {
		ok: false,
		reason: "unknown-pet",
		message: "没有这只桌宠：" + petId
	};
	return {
		ok: true,
		petId,
		entry: found.entry,
		conf: found.conf
	};
}
function decideBroadcast(args) {
	const { cfg, requested, memeDirs } = args;
	const text = normalizeBroadcastText(args.text);
	if (!text) return {
		ok: false,
		reason: "bad-request",
		message: "text 为空"
	};
	const who = resolvePetId(cfg, requested);
	if (!who.ok) return {
		ok: false,
		reason: who.reason,
		message: who.message
	};
	const petId = who.petId;
	const rawImage = typeof args.image === "string" ? args.image.trim() : "";
	const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
	if (rawImage && rawUrl) return {
		ok: false,
		reason: "bad-request",
		message: "image 与 url 只能给一个"
	};
	if (!rawImage && !rawUrl) return {
		ok: true,
		petId,
		text,
		duration: args.duration,
		anim: args.anim
	};
	if (rawUrl) {
		const url = normalizeHttpUrl(rawUrl);
		if (url === null) return {
			ok: false,
			reason: "bad-request",
			message: "url 必须是 http/https 的完整地址"
		};
		return {
			ok: true,
			petId,
			text,
			url,
			duration: args.duration,
			anim: args.anim
		};
	}
	const hit = matchMeme(readMemePool(who.conf.memes, memeDirs(who.entry)), rawImage);
	if (!hit) return {
		ok: false,
		reason: "unknown-image",
		message: "配图不在表情包池内：" + rawImage
	};
	return {
		ok: true,
		petId,
		text,
		image: hit.name,
		duration: args.duration,
		anim: args.anim
	};
}
function decideBubbleClear(args) {
	const who = resolvePetId(args.cfg, args.requested);
	if (!who.ok) return {
		ok: false,
		reason: who.reason,
		message: who.message
	};
	return {
		ok: true,
		petId: who.petId
	};
}

//#endregion
//#region src/host/lock.ts
const LOCK_DEFAULT_TTL_MS = 2 * 60 * 1e3;
const LOCK_MIN_TTL_MS = 1 * 1e3;
const LOCK_MAX_TTL_MS = 30 * 60 * 1e3;
/** cause → 给人看的一句话（回执里的 message；reason 才是机器读的那个） */
const CAUSE_TEXT = {
	expired: "占用已过期（没有及时续期）",
	released: "占用已被释放",
	preempted: "占用已被用户接管（拖拽/点击/隐藏/关闭）",
	unknown: "lock 不是当前生效的占用编号"
};
/** ttl 合法性说明（路由与决策层共用同一条规则，免得两处走样） */
const TTL_TEXT = `ttl 必须是 ${LOCK_MIN_TTL_MS}~${LOCK_MAX_TTL_MS} 之间的有限数字（毫秒）`;
function normalizeLockTtl(ttl, fallback) {
	if (ttl === void 0 || ttl === null) return fallback;
	if (typeof ttl !== "number" || !Number.isFinite(ttl)) return null;
	if (ttl < LOCK_MIN_TTL_MS || ttl > LOCK_MAX_TTL_MS) return null;
	return ttl;
}
/**
* lockId 规范化：缺省 / null → 空串（= "没给"，走新建那条路）；字符串 → trim 后原样；
* **非字符串 → null（非法）**。空串按"没给"处理是有意的（与 `image`/`url` 的宽松口径一致）。
*/
function normalizeLockId(v) {
	if (v === void 0 || v === null) return "";
	if (typeof v !== "string") return null;
	return v.trim();
}
var LockStore = class {
	constructor(opts) {
		this.locks = new Map();
		this.tombstones = new Map();
		this.seq = 0;
		this.now = opts?.now ?? Date.now;
		this.onChange = opts?.onChange ?? (() => {});
	}
	/**
	* 当前占用（**懒判过期**）。到点即视为没有：清记录、记墓碑、同步一次叶子。
	*
	* 这里会写叶子（读方法带一次副作用）是有意的：叶子是渲染端唯一能看到的信号，
	* 而宿主这一侧没有任何定时器。任一动作端点或内部来源调一次本方法，过期的锁就会被清掉并
	* 如实写进 S；即便一次都没人调，渲染端也会按叶子里的 `expiresAt` **自己**解除静止。
	*/
	current(petId) {
		const rec = this.locks.get(petId);
		if (rec === void 0) return null;
		if (this.now() < rec.expiresAt) return rec;
		this.drop(petId, rec, "expired");
		return null;
	}
	/** 这只宠物此刻是否被占用（宿主内部自动来源用它决定跳过；同样懒判过期） */
	locked(petId) {
		return this.current(petId) !== null;
	}
	/**
	* 当前是否有**任意**宠物被占用（测试 / 观测用，同 ./state 的 `waiterCount()`）。
	*
	* **生产路径上没有人调它**：占用期间要挡的两个**全局段**（`sections.balance` /
	* `sections.workStatus`）是**所有宠物共用一份**，宿主"跳过写入"会连带静音别的宠物
	* （issue #122 要的是"只控制指定 main"），所以那两处改由**渲染端按宠物忽略**——
	* 叶子照常推进，被占用那只自己不看（见 src/client/pet.ts 的冻结判定与
	* runtime/electron-helper/events.js 里同一处判断）。宿主侧只挡 per-pet 的碎碎念周期。
	*/
	anyLocked() {
		for (const petId of [...this.locks.keys()]) if (this.current(petId) !== null) return true;
		return false;
	}
	/**
	* 动作端点的门禁（`/anim`、`/broadcast`、`/position`、`/throw`、`/bubble/clear` 共用）。
	*
	* 无锁时按「有没有带编号」分两条：
	*   - **没带 `lock`** → 放行。没有占用的常态下，既有调用方一个字都不用改。
	*   - **带了 `lock` 但查不到锁** → `lock-lost`。带了编号就说明调用方以为自己还持有；这时放行
	*     等于把「你把锁丢了」悄悄抹掉，它会以为演出还在继续。`cause` 从墓碑里取，从没建过锁就是
	*     `unknown`（issue #122 第 4 点：旧租约不能继续执行迟到请求）。
	*/
	gate(petId, provided) {
		const rec = this.current(petId);
		if (rec !== null) {
			if (provided && provided === rec.lockId) return { ok: true };
			if (!provided) return {
				ok: false,
				reason: "lock-required",
				message: "这只桌宠正被占用，必须带 lock=<lockId>"
			};
			return {
				ok: false,
				reason: "lock-lost",
				cause: "unknown",
				message: CAUSE_TEXT.unknown
			};
		}
		if (!provided) return { ok: true };
		const cause = this.causeOf(petId, provided);
		return {
			ok: false,
			reason: "lock-lost",
			cause,
			message: CAUSE_TEXT[cause]
		};
	}
	/**
	* 取锁 / 续期（**二合一**：`lockId` 给了就是续期，没给就是新建）。
	*
	* 真值表（每一格都有确定结论，不替调用方猜）：
	*   | body       | 当前锁       | 结论 |
	*   | 无 lockId  | 无锁         | 新建 |
	*   | 无 lockId  | 有锁         | `locked` + `expiresAt` |
	*   | 有 lockId  | 一致         | 续期 |
	*   | 有 lockId  | 有锁但不一致 | `lock-lost` / `unknown` |
	*   | 有 lockId  | 无锁         | `lock-lost` / 墓碑里的 cause |
	*
	* **「有 id + 当前无锁」一律报错，不复活**：过期/被释放/被抢占之后拿旧编号来续期，
	* 不能借这条路把锁重新建起来——否则「我丢了锁」这件事会被悄悄抹掉，持锁者会以为演出还在继续。
	*/
	acquire(args) {
		const { petId } = args;
		const renewId = normalizeLockId(args.lockId);
		if (renewId === null) return {
			ok: false,
			reason: "bad-request",
			message: "lockId 必须是字符串"
		};
		const rec = this.current(petId);
		if (renewId) {
			if (rec === null || rec.lockId !== renewId) {
				const cause = rec === null ? this.causeOf(petId, renewId) : "unknown";
				return {
					ok: false,
					reason: "lock-lost",
					cause,
					message: CAUSE_TEXT[cause]
				};
			}
			const ttl$1 = normalizeLockTtl(args.ttl, rec.ttl);
			if (ttl$1 === null) return {
				ok: false,
				reason: "bad-request",
				message: TTL_TEXT
			};
			rec.ttl = ttl$1;
			rec.expiresAt = this.now() + ttl$1;
			this.onChange(petId, {
				locked: true,
				expiresAt: rec.expiresAt
			});
			return {
				ok: true,
				petId,
				lockId: rec.lockId,
				expiresAt: rec.expiresAt,
				renewed: true
			};
		}
		if (rec !== null) return {
			ok: false,
			reason: "locked",
			expiresAt: rec.expiresAt,
			message: "这只桌宠已被占用"
		};
		const ttl = normalizeLockTtl(args.ttl, LOCK_DEFAULT_TTL_MS);
		if (ttl === null) return {
			ok: false,
			reason: "bad-request",
			message: TTL_TEXT
		};
		const record = {
			lockId: this.newId(),
			ttl,
			expiresAt: this.now() + ttl
		};
		this.locks.set(petId, record);
		this.tombstones.delete(petId);
		this.onChange(petId, {
			locked: true,
			expiresAt: record.expiresAt
		});
		return {
			ok: true,
			petId,
			lockId: record.lockId,
			expiresAt: record.expiresAt,
			renewed: false
		};
	}
	/**
	* 释放。两种形态**二选一**：
	*   - `lockId`：持锁者收工 → `cause: released`
	*   - `force: true`：**渲染端**在用户拖拽/点击/隐藏/关闭时调 → `cause: preempted`
	*
	* 幂等：当前没有锁时回 `ok:true`（`released: false`）——"让锁消失"这个意图在空状态下已经成立。
	* 但有锁而 `lockId` 不匹配时**必须报错**（不许误放别人的锁）：这是唯一一条"释放也会失败"的路。
	*
	* `force` 只认**严格 `true`**（宽松口径会把误传当真，代价是撤掉别人的锁——宁可严格）。
	*/
	release(args) {
		const { petId } = args;
		const force = args.force === true;
		const releaseId = normalizeLockId(args.lockId);
		if (releaseId === null) return {
			ok: false,
			reason: "bad-request",
			message: "lockId 必须是字符串"
		};
		if (force && releaseId) return {
			ok: false,
			reason: "bad-request",
			message: "lockId 与 force 只能给一个"
		};
		if (!force && !releaseId) return {
			ok: false,
			reason: "bad-request",
			message: "lockId 或 force 必须给一个"
		};
		const rec = this.current(petId);
		if (rec === null) return {
			ok: true,
			petId,
			released: false
		};
		if (!force && rec.lockId !== releaseId) return {
			ok: false,
			reason: "lock-lost",
			cause: "unknown",
			message: CAUSE_TEXT.unknown
		};
		this.drop(petId, rec, force ? "preempted" : "released");
		return {
			ok: true,
			petId,
			released: true
		};
	}
	/** 撤掉全部占用（插件卸载路径）：不这样做的话，渲染端要等 TTL 到点才解除静止 */
	releaseAll() {
		for (const petId of [...this.locks.keys()]) {
			const rec = this.locks.get(petId);
			if (rec !== void 0) this.drop(petId, rec, "released");
		}
	}
	/** 撤锁并记墓碑（唯一改状态的出口：释放/抢占/过期都走它，保证叶子与墓碑不漏写） */
	drop(petId, rec, cause) {
		this.locks.delete(petId);
		this.tombstones.set(petId, {
			lockId: rec.lockId,
			cause
		});
		this.onChange(petId, { locked: false });
	}
	/** 墓碑查询：编号对得上就回它当初的 cause，否则 unknown（拿错编号 / 从来没有过） */
	causeOf(petId, lockId) {
		const stone = this.tombstones.get(petId);
		return stone !== void 0 && stone.lockId === lockId ? stone.cause : "unknown";
	}
	/** 新编号：`lk-<时间36>-<自增36>`（与 ./playback 的 playbackId 同一套，只保证一次运行内唯一） */
	newId() {
		return "lk-" + this.now().toString(36) + "-" + (++this.seq).toString(36);
	}
};

//#endregion
//#region src/host/menu.ts
/**
* 第三方右键菜单注册表（进程内存态，DSH 重启即清空；不落盘）。
*
* 用途：别的插件想在桌宠右键菜单里加自己的入口，就走这里注册；用户点了之后，注册方用它自己的
* owner 去查"我这一项被点了没有、是哪只宠物上点的"。
*
* 数据形状（两层，没有第三层）：
*
*   owners: Map<owner, Map<label, petId | null>>
*           键 = owner（身份键，同时也是一级分组名）
*           值 = label → 触发它的宠物 id；null = 没点过
*
* 语义要点（实现前先读完，都是刻意的）：
*  - **注册 = 整体覆盖**：该 owner 的菜单项 = 本次 labels 事件（不在列表里的项连同触发标记一起
*    丢弃）。没有单独的删除接口——注销就再注册一个空列表？不，空列表按非法处理（400），
*    所以"不想要了"只能注册一份新的（或等进程重启）。这是有意的：菜单项生命周期与插件一致。
*  - **同 owner 内 label 唯一**：重复 label 去重（保留第一次出现的顺序）。
*  - **点击是闩锁不是队列**：同一项连点两次，查询只看到"点过"一次；不计数、不排序。
*  - **查询即清空**（读取即消费）：返回后把这些标记全部清成 null。没有确认、没有重投——
*    查询方没处理完就崩了，这次触发就丢了（对"用户点了一下菜单"这种一次性触发是合理取舍）。
*  - **一个 owner 只该有一个消费者**：两个进程同时查会互抢（谁先返回谁拿到标记）。
*
* 限额（防本机进程把菜单/内存刷爆）：
*  - owner ≤ 64 字符、label ≤ 32 字符（都允许中文，trim 后非空，禁控制字符）
*  - 每 owner ≤ 20 项、全局 ≤ 32 个 owner
*/
/** owner 长度上限 */
const OWNER_MAX = 64;
/** 单个菜单项 label 长度上限（面板宽 150–240px，再长会被省略号截断） */
const LABEL_MAX = 32;
/** 每 owner 菜单项上限 */
const ITEMS_MAX = 20;
/** 全局 owner 上限 */
const OWNERS_MAX = 32;
const MENU_WAIT_MAX_MS = 1e4;
/** 控制字符（换行/制表等会把菜单布局搞炸，一律拒绝） */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
/** 校验一个显示用字符串：必须是 string、trim 后非空、不超长、无控制字符 */
function displayText(value, max) {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (text === "" || text.length > max || CONTROL_CHARS.test(text)) return null;
	return text;
}
var MenuRegistry = class {
	constructor() {
		this.owners = new Map();
		this.waiters = new Map();
	}
	/**
	* 注册（整体覆盖）：`{ owner, labels: string[] }`。
	*
	* 覆盖的粒度是 **owner 的全部菜单项**，不是逐项 upsert：这样注册方每次都能用一份完整列表
	* 描述"我现在有什么"，不必关心上次注册了什么，也不会留下已下线的僵尸项。
	*/
	register(raw) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {
			ok: false,
			reason: "bad-request",
			message: "body 必须是 { owner, labels }"
		};
		const body = raw;
		const owner = displayText(body.owner, OWNER_MAX);
		if (owner === null) return {
			ok: false,
			reason: "invalid-owner",
			message: `owner 必须是 1–${OWNER_MAX} 字符的字符串（禁控制字符）`
		};
		const rawLabels = body.labels;
		if (!Array.isArray(rawLabels) || rawLabels.length === 0) return {
			ok: false,
			reason: "invalid-labels",
			message: "labels 必须是非空数组"
		};
		if (rawLabels.length > ITEMS_MAX) return {
			ok: false,
			reason: "too-many-items",
			message: `每个 owner 最多 ${ITEMS_MAX} 项`
		};
		const labels = [];
		for (const rawLabel of rawLabels) {
			const label = displayText(rawLabel, LABEL_MAX);
			if (label === null) return {
				ok: false,
				reason: "invalid-label",
				message: `每个 label 必须是 1–${LABEL_MAX} 字符的字符串（禁控制字符）`
			};
			if (!labels.includes(label)) labels.push(label);
		}
		if (!this.owners.has(owner) && this.owners.size >= OWNERS_MAX) return {
			ok: false,
			reason: "too-many-owners",
			message: `最多 ${OWNERS_MAX} 个 owner`
		};
		this.owners.set(owner, new Map(labels.map((label) => [label, null])));
		return { ok: true };
	}
	/**
	* 清掉一个 owner 的全部菜单项（连它上面未取走的触发标记一起丢）。
	*
	* 幂等：owner 本来就不存在 → `removed: 0`，仍算成功——调用方重试注销时不该看到错误。
	* 挂在该 owner 上的长轮询会被叫醒，醒来后查不到 owner → `null`（路由回 `ok:false` +
	* `unknown-owner`），调用方据此知道要重新注册。
	*/
	clear(rawOwner) {
		const owner = displayText(rawOwner, OWNER_MAX);
		if (owner === null) return {
			ok: false,
			reason: "invalid-owner",
			message: `owner 必须是 1–${OWNER_MAX} 字符的字符串（禁控制字符）`
		};
		const items = this.owners.get(owner);
		if (!items) return {
			ok: true,
			removed: 0
		};
		const removed = items.size;
		this.owners.delete(owner);
		const waiters = this.waiters.get(owner);
		this.waiters.delete(owner);
		if (waiters) for (const wake of [...waiters]) wake();
		return {
			ok: true,
			removed
		};
	}
	/** 全量快照（写进 state；顺序 = 注册顺序 + 列表顺序，两端渲染顺序与它一致） */
	snapshot() {
		const out = [];
		for (const [owner, items] of this.owners) for (const label of items.keys()) out.push({
			owner,
			label
		});
		return out;
	}
	/**
	* 渲染端上报一次点击：把该项标成"被 petId 点了"，并叫醒该 owner 上挂着的长轮询。
	*
	* `delivered = false`（项不存在：菜单刚好被覆盖/还没注册）**不算错误**——渲染端拿着的是
	* 上一拍 /state 的快照，这一拍菜单已经变了，属于正常竞态，路由仍回 200。
	*/
	click(raw) {
		const body = raw && typeof raw === "object" ? raw : {};
		const owner = typeof body.owner === "string" ? body.owner : "";
		const label = typeof body.label === "string" ? body.label : "";
		const pet = typeof body.pet === "string" ? body.pet.trim() : "";
		const items = this.owners.get(owner);
		if (!items || !items.has(label) || pet === "") return {
			ok: true,
			delivered: false
		};
		items.set(label, pet);
		const waiters = this.waiters.get(owner);
		if (waiters) for (const wake of [...waiters]) wake();
		return {
			ok: true,
			delivered: true
		};
	}
	/**
	* 查询触发：返回 `{ label: petId | null }` 全量映射，**返回即清空**这些标记。
	*
	* `waitMs > 0` 且当下没有任何触发 → 挂起等待（该 owner 被点/超时/被覆盖都会唤醒），
	* 超时后照常返回全 null 的映射。owner 不存在 → null（路由回 404，调用方据此知道要重新注册）。
	*/
	async poll(owner, waitMs) {
		const items = this.owners.get(owner);
		if (!items) return null;
		if (waitMs > 0 && !hasFired(items)) await new Promise((resolve$1) => {
			const set = this.waiters.get(owner) ?? new Set();
			this.waiters.set(owner, set);
			const hold = {};
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (hold.timer !== void 0) clearTimeout(hold.timer);
				set.delete(finish);
				if (set.size === 0 && this.waiters.get(owner) === set) this.waiters.delete(owner);
				resolve$1();
			};
			hold.timer = setTimeout(finish, Math.min(waitMs, MENU_WAIT_MAX_MS));
			set.add(finish);
		});
		const current = this.owners.get(owner);
		if (!current) return null;
		const out = {};
		for (const [label, pet] of current) {
			out[label] = pet;
			current.set(label, null);
		}
		return out;
	}
};
/** 该 owner 当前有没有任意一项被点过 */
function hasFired(items) {
	for (const pet of items.values()) if (pet !== null) return true;
	return false;
}

//#endregion
//#region src/host/motion-cue.ts
const POSITION_MODES = [
	"instant",
	"spring",
	"line"
];
/** 夹到 0~1：归一化坐标的合法范围，**越界夹取而不是拒绝**（调用方拿响应里的实际值即可） */
const clamp01 = (v) => Math.min(1, Math.max(0, v));
/** 有限数字收窄：字符串 / 布尔 / NaN / Infinity 一律不算（配置里也这么判） */
const finite = (v) => typeof v === "number" && Number.isFinite(v) ? v : null;
/** 模式收窄：只认三个字面量（大小写、空白、非字符串一律不算），不认识返回 `null` */
const positionMode = (v) => typeof v === "string" && POSITION_MODES.includes(v) ? v : null;
/**
* 目标宠物解析（与 ./anim、./broadcast 同一口径）：`?pet=` **必填**且必须真实存在。
*
* 两种失败分开报（issue #122 第 1 条「绝不默认退到列表第一只」）：
* 没给 → `pet-required`；给了但配置里没有 → `unknown-pet`。
*
* 收紧前这里是 `requested || active || 'main'`：`active` 是"当前桌宠" = **有效宠物列表第一只**，
* 而那个落点是用户 /pet 操作的函数——同一句不带 pet 的调用，落点会随用户操作而变，调用方无从
* 预期。所以整条缺省链已删除，pet 与 /pet-display 的 `id` 一样是必填项。
*/
function resolvePet(cfg, requested) {
	const petId = String(requested ?? "").trim();
	if (!petId) return {
		ok: false,
		reason: "pet-required",
		message: "pet 必填：要指定操作哪只桌宠"
	};
	if (!flattenPetList(cfg).some((p) => String(p.id) === petId)) return {
		ok: false,
		reason: "unknown-pet",
		message: "没有这只桌宠：" + petId
	};
	return {
		ok: true,
		petId
	};
}
function decidePosition(args) {
	const x = finite(args.x);
	if (x === null) return {
		ok: false,
		reason: "bad-request",
		message: "x 必须是有限数字"
	};
	const y = finite(args.y);
	if (y === null) return {
		ok: false,
		reason: "bad-request",
		message: "y 必须是有限数字"
	};
	const mode = positionMode(args.mode);
	if (mode === null) return {
		ok: false,
		reason: "bad-request",
		message: "mode 必须是 instant / spring / line"
	};
	let duration = null;
	if (mode === "line") {
		const d = finite(args.duration);
		if (d === null || d < 0) return {
			ok: false,
			reason: "bad-request",
			message: "line 模式的 duration 必须是非负有限数字（毫秒）"
		};
		duration = d;
	}
	const pet = resolvePet(args.cfg, args.requested);
	if (!pet.ok) return pet;
	return {
		ok: true,
		petId: pet.petId,
		x: clamp01(x),
		y: clamp01(y),
		mode,
		duration
	};
}
const positionLeafData = (d) => d.duration === null ? {
	x: d.x,
	y: d.y,
	mode: d.mode
} : {
	x: d.x,
	y: d.y,
	mode: d.mode,
	duration: d.duration
};
function decideThrow(args) {
	const angle = finite(args.angle);
	if (angle === null) return {
		ok: false,
		reason: "bad-request",
		message: "angle 必须是有限数字"
	};
	const power = finite(args.power);
	if (power === null || power <= 0) return {
		ok: false,
		reason: "bad-request",
		message: "power 必须是大于 0 的有限数字"
	};
	const pet = resolvePet(args.cfg, args.requested);
	if (!pet.ok) return pet;
	return {
		ok: true,
		petId: pet.petId,
		angle,
		power
	};
}

//#endregion
//#region src/host/playback.ts
const TERMINAL_STATUSES = [
	"ended",
	"failed",
	"cancelled"
];
const REPORTABLE_STATUSES = [
	"playing",
	"ended",
	"failed",
	"cancelled"
];
const PLAYBACK_KEEP_MS = 60 * 1e3;
const MAX_PLAYBACK_WAIT_MS = 10 * 1e3;
/** 终态判定用集合 */
const TERMINAL = new Set(TERMINAL_STATUSES);
/** 可上报判定用集合 */
const REPORTABLE = new Set(REPORTABLE_STATUSES);
const isTerminalStatus = (s) => TERMINAL.has(s);
const isPlaybackStatus = (s) => s === "accepted" || REPORTABLE.has(s);
const isReportableStatus = (s) => REPORTABLE.has(s);
function parsePlaybackPath(rest) {
	const m = /^playback\/([^/]+)(\/report)?$/.exec(rest);
	if (!m) return void 0;
	return {
		playbackId: m[1] ?? "",
		isReport: m[2] === "/report"
	};
}
function parseWaitQuery(waitRaw, timeoutRaw) {
	if (waitRaw === null && timeoutRaw === null) return { kind: "none" };
	if (waitRaw === null || timeoutRaw === null) return {
		kind: "error",
		error: "wait and timeout must be used together"
	};
	const wait = waitRaw.split(",").map((s) => s.trim()).filter((s) => s !== "");
	const bad = wait.find((s) => !isPlaybackStatus(s));
	if (wait.length === 0 || bad !== void 0) return {
		kind: "error",
		error: `invalid wait status: ${bad ?? waitRaw}`
	};
	if (!/^\d+$/.test(timeoutRaw)) return {
		kind: "error",
		error: `invalid timeout (expect 0..${MAX_PLAYBACK_WAIT_MS})`
	};
	const timeoutMs = Number(timeoutRaw);
	if (!Number.isFinite(timeoutMs) || timeoutMs > MAX_PLAYBACK_WAIT_MS) return {
		kind: "error",
		error: `invalid timeout (expect 0..${MAX_PLAYBACK_WAIT_MS})`
	};
	return {
		kind: "ok",
		wait,
		timeoutMs
	};
}
var PlaybackStore = class {
	constructor() {
		this.records = new Map();
		this.waiters = new Map();
		this.activeByPet = new Map();
		this.seq = 0;
	}
	/**
	* 受理一次点播：建记录（accepted），并把该宠物上一场（若仍在非终态）标为 cancelled/superseded。
	* @returns 新建的记录（调用方取 playbackId 下发给调用方）
	*/
	create(petId, name$1) {
		this.sweep();
		const prev = this.activeByPet.get(petId);
		if (prev !== void 0) this.finish(prev, "cancelled", "superseded");
		const now = Date.now();
		const record = {
			playbackId: "pb-" + now.toString(36) + "-" + (++this.seq).toString(36),
			petId,
			name: name$1,
			status: "accepted",
			createdAt: now,
			updatedAt: now
		};
		this.records.set(record.playbackId, record);
		this.activeByPet.set(petId, record.playbackId);
		return record;
	}
	/** 查记录；不存在 / 已过期 → undefined（路由回 404） */
	get(playbackId) {
		this.sweep();
		return this.records.get(playbackId);
	}
	/**
	* 渲染端上报一次状态。
	*
	* 幂等与终态保护：**终态之后的上报一律 ignored**（迟到的 ended 不许覆盖 cancelled），
	* 与当前状态相同的上报同样 ignored。两种情况路由都回 200——对上报方来说"已经这样了"就是成功。
	*/
	report(playbackId, status, reason) {
		this.sweep();
		const record = this.records.get(playbackId);
		if (!record) return "unknown";
		const next = typeof status === "string" ? status : "";
		if (!isReportableStatus(next)) return "invalid";
		if (isTerminalStatus(record.status) || record.status === next) return "ignored";
		const why = typeof reason === "string" && reason !== "" ? reason : void 0;
		this.finish(playbackId, next, why);
		return "ok";
	}
	/**
	* 挂起一个等待者。
	* @returns 取消函数；编号不存在时返回 **undefined**（路由据此立刻回 404，不挂）
	*/
	wait(args) {
		this.sweep();
		const record = this.records.get(args.playbackId);
		if (!record) return void 0;
		const waiter = {
			wait: new Set(args.wait),
			onWake: args.onWake,
			record,
			timer: void 0
		};
		let set = this.waiters.get(args.playbackId);
		if (!set) {
			set = new Set();
			this.waiters.set(args.playbackId, set);
		}
		set.add(waiter);
		waiter.timer = setTimeout(() => {
			this.dropWaiter(args.playbackId, waiter);
			waiter.onWake(waiter.record, false);
		}, Math.max(0, args.timeoutMs));
		waiter.timer.unref?.();
		return () => this.dropWaiter(args.playbackId, waiter);
	}
	/**
	* 结束**所有**挂起的等待（插件卸载 / 宿主退出路径）。
	* 唤醒时 matched=false：调用方据此立刻收尾，而不是留一个悬挂的响应。
	*/
	cancelAll() {
		for (const [playbackId, set] of [...this.waiters]) for (const waiter of [...set]) {
			this.dropWaiter(playbackId, waiter);
			waiter.onWake(waiter.record, false);
		}
	}
	/**
	* 清理过期终态记录（惰性调用：create / get / report 各调一次，记录数很少，成本可忽略）。
	*
	* **必须先把还在等它的人叫醒**：等待上限（10s）通常远小于保留时长（60s），但调用方完全可以在
	* 一条终态记录的保留窗口末尾注册一个等"别的状态"的等待者——那种情况下记录会被清理，
	* 不唤醒就成了永远等不到的悬挂等待者。
	*
	* @param now 注入时间（单测用；缺省取当前时刻）
	*/
	sweep(now = Date.now()) {
		for (const [playbackId, record] of this.records) {
			if (!isTerminalStatus(record.status)) continue;
			if (now - record.updatedAt < PLAYBACK_KEEP_MS) continue;
			const set = this.waiters.get(playbackId);
			if (set) for (const waiter of [...set]) {
				this.dropWaiter(playbackId, waiter);
				waiter.onWake(waiter.record, false);
			}
			this.records.delete(playbackId);
		}
	}
	/** 当前记录数（测试 / 观测用） */
	count() {
		return this.records.size;
	}
	/** 当前等待者数（测试 / 观测用：验证不泄漏） */
	waiterCount() {
		let n = 0;
		for (const set of this.waiters.values()) n += set.size;
		return n;
	}
	/**
	* 落到一个终态：写状态、更新时间、摘掉"当前活跃"、唤醒在等这个状态的人。
	* 唯一的状态写入点——等待者唤醒只在这里发生（不需要 diff、不需要比对）。
	*/
	finish(playbackId, status, reason) {
		const record = this.records.get(playbackId);
		if (!record) return;
		record.status = status;
		record.updatedAt = Date.now();
		if (status === "ended") record.endedAt = record.updatedAt;
		if (reason !== void 0) record.reason = reason;
		if (this.activeByPet.get(record.petId) === playbackId) this.activeByPet.delete(record.petId);
		const set = this.waiters.get(playbackId);
		if (!set) return;
		for (const waiter of [...set]) {
			if (!waiter.wait.has(status)) continue;
			this.dropWaiter(playbackId, waiter);
			waiter.onWake(waiter.record, true);
		}
	}
	/** 摘掉一个等待者（清定时器 + 从集合移除 + 空集合回收） */
	dropWaiter(playbackId, waiter) {
		if (waiter.timer !== void 0) {
			clearTimeout(waiter.timer);
			waiter.timer = void 0;
		}
		const set = this.waiters.get(playbackId);
		if (!set) return;
		set.delete(waiter);
		if (set.size === 0) this.waiters.delete(playbackId);
	}
};

//#endregion
//#region src/host/pose.ts
function normalizePoseInput(raw) {
	const o = raw && typeof raw === "object" ? raw : null;
	if (!o) return {
		ok: false,
		reason: "bad-request",
		message: "请求体必须是对象：{ x, y, facing }"
	};
	if (typeof o.x !== "number" || !Number.isFinite(o.x)) return {
		ok: false,
		reason: "bad-request",
		message: "x 必须是有限数字（归一化横坐标）"
	};
	if (typeof o.y !== "number" || !Number.isFinite(o.y)) return {
		ok: false,
		reason: "bad-request",
		message: "y 必须是有限数字（归一化纵坐标）"
	};
	if (o.facing !== "left" && o.facing !== "right") return {
		ok: false,
		reason: "bad-request",
		message: "facing 必须是 left / right"
	};
	return {
		ok: true,
		pose: {
			x: o.x,
			y: o.y,
			facing: o.facing
		}
	};
}
var PoseStore = class {
	constructor(opts) {
		this.byPet = new Map();
		this.now = opts?.now ?? Date.now;
	}
	/** 覆盖一只宠物的实况（返回落定的快照，方便调用方断言） */
	set(petId, pose) {
		const snap = {
			x: pose.x,
			y: pose.y,
			facing: pose.facing,
			updatedAt: this.now()
		};
		this.byPet.set(petId, snap);
		return snap;
	}
	/** 读最近一次实况；从没上报过 → undefined（路由回 `pose-unavailable`） */
	get(petId) {
		return this.byPet.get(petId);
	}
	/** 当前快照数（测试 / 观测用） */
	count() {
		return this.byPet.size;
	}
};

//#endregion
//#region src/host/surface.ts
const SURFACES = [
	"web",
	"desktop",
	"both",
	"any"
];
const SURFACE_TEXT = "surface 必填：web / desktop / both / any";
function normalizeSurface(v) {
	return typeof v === "string" && SURFACES.includes(v) ? v : null;
}
function displayCovers(want, display) {
	switch (want) {
		case "any": return display === "web" || display === "desktop" || display === "both";
		case "web": return display === "web" || display === "both";
		case "desktop": return display === "desktop" || display === "both";
		case "both": return display === "both";
	}
}

//#endregion
//#region src/host/work-status.ts
const HOST_WORK_STATUS_STATES = [
	"thinking",
	"working",
	"result",
	"waiting",
	"success",
	"error"
];
/**
* turn/end reason.kind → 状态：
*   completed → success、错误系（error/max-tokens/timeout）→ error、blocked → waiting（回合被阻塞，等用户确认）；
*   其余（aborted 等）→ null＝该会话回合已结束，由调用方清理会话回空闲——绝不残留上一档
*   （否则回合被打断后会永远卡在 working，即当年"这一步正在进行中哦"挂死的根因）。
*/
function turnEndState(kind) {
	if (kind === "completed") return "success";
	if (kind === "error" || kind === "max-tokens" || kind === "timeout") return "error";
	if (kind === "blocked") return "waiting";
	return null;
}
/** ask_user_question 工具名：模型在等用户选择题答复 → 归为 waiting（等待确认）而非普通工作 */
const USER_QUESTION_TOOL$1 = "ask_user_question";
const GOAL_UPDATE_TOOL = "update_goal";
function goalUpdateAction(args) {
	try {
		const o = JSON.parse(args);
		const action = String(o?.action ?? "");
		if (action === "complete" || action === "blocked") return action;
	} catch {}
	return null;
}
function completedState(turn) {
	if (!turn?.goalRound) return "success";
	if (turn.closing === "blocked") return "error";
	if (turn.closing === "complete") return "success";
	return "result";
}
function reduceWorkStatus(event, turn) {
	switch (event?.type) {
		case "turn/start": return "thinking";
		case "tool/call": {
			if (String(event?.data?.name ?? "") === USER_QUESTION_TOOL$1) return "waiting";
			return "working";
		}
		case "tool/result": return "result";
		case "approval/asked": return "waiting";
		case "turn/end": {
			const reason = turnEndState(String(event?.data?.reason?.kind ?? ""));
			if (reason === "success") return completedState(turn);
			return reason;
		}
		default: return null;
	}
}
const TASK_TEXT_MAX = 40;
function currentTaskFromTodo(event) {
	const todos = Array.isArray(event?.data?.todos) ? event.data.todos : [];
	let current;
	for (const t of todos) if (t?.status === "in_progress") current = t;
	if (!current) current = todos.find((t) => t?.status === "pending");
	const content = String(current?.content ?? "").trim();
	if (!content) return null;
	const points = Array.from(content);
	return points.length > TASK_TEXT_MAX ? `${points.slice(0, TASK_TEXT_MAX).join("")}…` : content;
}
const WORK_STATUS_PRIORITY = {
	waiting: 60,
	error: 50,
	working: 40,
	thinking: 30,
	result: 25,
	success: 20
};
function pickDisplayed(entries) {
	let best;
	for (const entry of entries) if (!best || WORK_STATUS_PRIORITY[entry.state] > WORK_STATUS_PRIORITY[best.state] || WORK_STATUS_PRIORITY[entry.state] === WORK_STATUS_PRIORITY[best.state] && entry.seq > best.seq) best = entry;
	return best;
}
var WorkStatusStore = class {
	constructor() {
		this.sessions = new Map();
		this.snap = {
			state: null,
			task: null,
			ts: 0
		};
	}
	/** 该会话当前是否有活动条目（决定 todo/write 是否还值得更新它的文案） */
	has(sessionId) {
		return this.sessions.has(sessionId);
	}
	/** 该会话当前档位（无条目 / 已清 → undefined） */
	stateOf(sessionId) {
		return this.sessions.get(sessionId)?.state;
	}
	/** 该会话当前任务详情（无条目 → null） */
	taskOf(sessionId) {
		return this.sessions.get(sessionId)?.task ?? null;
	}
	/** 写会话状态（保留该会话已有的 task）；同状态且 seq 不更新 → 无变化返回 false（防刷屏） */
	setState(sessionId, state, seq = 0) {
		const prev = this.sessions.get(sessionId);
		if (prev?.state === state && prev.seq >= seq) return false;
		this.sessions.set(sessionId, {
			state,
			seq,
			task: prev?.task ?? null
		});
		this.refresh();
		return true;
	}
	/** 写该会话的任务详情（null = 清空）；会话无活动条目 → 不动（它不会被展示） */
	setTask(sessionId, task) {
		const prev = this.sessions.get(sessionId);
		if (!prev || prev.task === task) return false;
		this.sessions.set(sessionId, {
			...prev,
			task
		});
		this.refresh();
		return true;
	}
	/** 清掉某会话（回合结束 / 终态过期）：它的 task 一并消失，不会残留到后续活动里 */
	clear(sessionId) {
		if (!this.sessions.delete(sessionId)) return false;
		this.refresh();
		return true;
	}
	/** 展示快照（对象引用稳定，供 /work-status 直接序列化） */
	snapshot() {
		return this.snap;
	}
	/** 重算展示：state 与 task **任一**变化才更新 ts（轮询侧据此触发，两端都靠它刷新） */
	refresh() {
		const best = pickDisplayed(this.sessions.values());
		const nextState = best?.state ?? null;
		const nextTask = best?.task ?? null;
		if (nextState === this.snap.state && nextTask === this.snap.task) return;
		this.snap.state = nextState;
		this.snap.task = nextTask;
		this.snap.ts = Date.now();
	}
};

//#endregion
//#region src/host/notify-events.ts
function shouldNotifySession(session) {
	const header = session?.header;
	if (!header || typeof header !== "object") return true;
	if (header.origin === "subagent") return false;
	const depth = header.delegationDepth;
	if (typeof depth === "number" && Number.isFinite(depth) && depth > 0) return false;
	return true;
}
function sessionIdOf(session) {
	const s = session;
	return String(s?.header?.id ?? s?.id ?? "unknown");
}
function withSessionId(frame, sessionId) {
	return sessionId === "unknown" ? frame : {
		...frame,
		sessionId
	};
}
function isCompletionTurnEnd(event) {
	const e = event;
	return e?.type === "turn/end" && e.data?.reason?.kind === "completed";
}
function hasBlockingActivity(activity) {
	if (!Array.isArray(activity)) return false;
	for (const item of activity) {
		const kind = item?.kind;
		if (kind === "job" || kind === "subagent" || kind === "schedule") return true;
	}
	return false;
}
function turnEndNotifyKind(kind) {
	if (kind === "completed") return "completed";
	if (kind === "error" || kind === "max-tokens") return kind;
	return null;
}
/** ask_user_question 工具名（与 work-status.ts 同源；该工具触发时模型在等用户选择题答复） */
const USER_QUESTION_TOOL = "ask_user_question";
function parseToolQuestions(args) {
	if (typeof args !== "string") return null;
	try {
		const parsed = JSON.parse(args);
		const questions = parsed?.questions;
		if (!Array.isArray(questions)) return null;
		return questions;
	} catch {
		return null;
	}
}
function reduceNotifyFrame(event) {
	if (!event?.type) return null;
	switch (event.type) {
		case "turn/end": {
			const reason = event.data?.reason;
			const kind = turnEndNotifyKind(reason?.kind);
			if (!kind) return null;
			return {
				type: "session/event",
				event: {
					type: "turn/end",
					data: { reason }
				}
			};
		}
		case "approval/asked": {
			const data = event.data ?? {};
			return {
				type: "approval/requested",
				...typeof data.toolName === "string" && data.toolName ? { toolName: data.toolName } : {},
				...typeof data.reason === "string" && data.reason ? { reason: data.reason } : {}
			};
		}
		case "tool/call": {
			if (String(event.data?.name ?? "") !== USER_QUESTION_TOOL) return null;
			const questions = parseToolQuestions(event.data?.arguments);
			if (!questions || questions.length === 0) return null;
			return {
				type: "question/requested",
				questions
			};
		}
		default: return null;
	}
}
function agentErrorFrame(error) {
	const message = typeof error === "string" ? error : error instanceof Error ? error.message : String(error ?? "");
	return {
		type: "host/agent-error",
		message
	};
}

//#endregion
//#region src/host/storage-paths.ts
const DESKTOP_APP_NAME = "dsh-pet-electron-helper";
/** Electron 下载缓存的应用名（@electron/get 写死 env-paths('electron')，与插件名无关） */
const ELECTRON_PATHS_NAME = "electron";
/**
* 桌面端 userData 目录（Electron app.getPath('userData') 的等价推导）。
*
* 与 Electron 的口径逐平台对齐：
*   win32  = %APPDATA%\<name>（appData 在 Windows 就是 Roaming）
*   darwin = ~/Library/Application Support/<name>
*   linux  = $XDG_CONFIG_HOME/<name>，未设则 ~/.config/<name>
*/
function desktopUserDataDir(input) {
	const { home, env = process.env, platform = process.platform } = input;
	if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), DESKTOP_APP_NAME);
	if (platform === "darwin") return join(home, "Library", "Application Support", DESKTOP_APP_NAME);
	return join(env.XDG_CONFIG_HOME || join(home, ".config"), DESKTOP_APP_NAME);
}
/**
* Electron 安装包下载缓存目录（@electron/get 默认 cacheRoot = env-paths('electron').cache）。
*
* env-paths 的口径：win32 在 LOCALAPPDATA 下多一层 Cache，macOS 用 ~/Library/Caches，
* Linux 用 $XDG_CACHE_HOME（默认 ~/.cache）——都是「应用名单独一层」。
* 该目录与其它用 @electron/get 的工具共用，删掉只是下次重新下载。
*/
function electronCacheDir(input) {
	const { home, env = process.env, platform = process.platform } = input;
	if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), ELECTRON_PATHS_NAME, "Cache");
	if (platform === "darwin") return join(home, "Library", "Caches", ELECTRON_PATHS_NAME);
	return join(env.XDG_CACHE_HOME || join(home, ".cache"), ELECTRON_PATHS_NAME);
}
function storageEntries(input) {
	const items = [
		{
			key: "userData",
			path: input.userDataRoot
		},
		{
			key: "electron",
			path: input.electronDir
		},
		{
			key: "desktopCache",
			path: desktopUserDataDir(input)
		},
		{
			key: "electronCache",
			path: electronCacheDir(input)
		},
		{
			key: "package",
			path: input.packageRoot
		}
	];
	return items.map((it) => ({
		...it,
		exists: existsSync(it.path)
	}));
}
function profileNameFrom(packageRoot$1) {
	const m = /[\\/]profiles[\\/]([^\\/]+)[\\/]node_modules[\\/][^\\/]+[\\/]?$/.exec(packageRoot$1);
	return m?.[1];
}

//#endregion
//#region src/host/state.ts
const MAX_STATE_WAIT_MS = 10 * 1e3;
function parseStateWaitQuery(sinceRaw, timeoutRaw) {
	if (sinceRaw === null && timeoutRaw === null) return { kind: "none" };
	if (sinceRaw === null || timeoutRaw === null) return {
		kind: "error",
		error: "since and timeout must be used together"
	};
	if (!/^\d+$/.test(sinceRaw)) return {
		kind: "error",
		error: "invalid since (expect a non-negative integer)"
	};
	if (!/^\d+$/.test(timeoutRaw)) return {
		kind: "error",
		error: `invalid timeout (expect 0..${MAX_STATE_WAIT_MS})`
	};
	const since = Number(sinceRaw);
	const timeoutMs = Number(timeoutRaw);
	if (!Number.isFinite(since)) return {
		kind: "error",
		error: "invalid since (expect a non-negative integer)"
	};
	if (!Number.isFinite(timeoutMs) || timeoutMs > MAX_STATE_WAIT_MS) return {
		kind: "error",
		error: `invalid timeout (expect 0..${MAX_STATE_WAIT_MS})`
	};
	return {
		kind: "ok",
		since,
		timeoutMs
	};
}
/** 空叶子：counter=0 表示"从未写过"——前端首拉把它当基线，之后 counter 变化才渲染 */
const emptyLeaf = () => ({
	counter: 0,
	data: null
});
var PollStateStore = class {
	constructor() {
		this.last = 0;
		this.sections = {
			balance: emptyLeaf(),
			workStatus: emptyLeaf(),
			notify: emptyLeaf(),
			config: emptyLeaf(),
			menu: emptyLeaf()
		};
		this.pets = new Map();
		this.waiters = new Set();
	}
	/** 下一个 counter：`Date.now()` 与「上一个 +1」取大——单调、不回退、同毫秒不重复 */
	next() {
		this.last = Math.max(Date.now(), this.last + 1);
		return this.last;
	}
	/**
	* 写一个全局叶子（余额 / 工作状态 / 通知 / 配置变更信号）。
	* 每次都整体替换叶子对象（不原地改字段），保证 `read()` 拿到的引用不会半新半旧。
	*/
	writeSection(name$1, data) {
		this.sections[name$1] = {
			counter: this.next(),
			data
		};
		this.wakeWaiters();
	}
	/** 写一只宠物的叶子（宠物条目不存在则自动建立，**所有槽位一起建好**，形状恒定） */
	writePet(petId, leaf, data) {
		let entry = this.pets.get(petId);
		if (!entry) {
			entry = {
				say: emptyLeaf(),
				anim: emptyLeaf(),
				position: emptyLeaf(),
				throw: emptyLeaf(),
				lock: emptyLeaf()
			};
			this.pets.set(petId, entry);
		}
		entry[leaf] = {
			counter: this.next(),
			data
		};
		this.wakeWaiters();
	}
	/**
	* 当前 S（GET /state 的响应体）。
	* 返回的 sections 是浅拷贝、pets 是新建对象——叶子对象本身共享，但写入永远整体替换，
	* 所以消费端不会读到写了一半的叶子。
	*/
	read() {
		return {
			counter: this.last,
			sections: { ...this.sections },
			pets: Object.fromEntries(this.pets)
		};
	}
	/**
	* 挂起一个等待者：直到 `last` 变得不等于 `since`、或超时、或调用方取消。
	*
	* 三种收尾对调用方是同一件事（去 `read()` 拿最新状态），所以回调不带参数——
	* 需要区分"等到了"还是"超时了"的场景并不存在。
	*
	* **唤醒发生在写入落定之后**（见两个 write 方法里 `wakeWaiters()` 的位置）：如果放在
	* `next()` 里，回调会先于 `this.sections[name] = …` 执行，调用方读到的就是**旧状态**。
	*
	* @returns 取消函数（清掉超时定时器并摘掉等待者）
	*/
	wait(args) {
		const waiter = {
			since: args.since,
			onWake: args.onWake,
			timer: void 0
		};
		this.waiters.add(waiter);
		waiter.timer = setTimeout(() => {
			this.dropWaiter(waiter);
			waiter.onWake();
		}, Math.max(0, args.timeoutMs));
		if (process.env.NODE_TEST_CONTEXT === void 0) waiter.timer.unref?.();
		return () => this.dropWaiter(waiter);
	}
	/**
	* 结束**所有**挂起的等待（插件卸载 / 宿主退出路径）。
	* 唤醒时不给区分标志：调用方据此立刻收尾，而不是留一个悬挂的响应。
	*/
	cancelAll() {
		for (const waiter of [...this.waiters]) {
			this.dropWaiter(waiter);
			waiter.onWake();
		}
	}
	/** 当前等待者数（测试 / 观测用：验证不泄漏） */
	waiterCount() {
		return this.waiters.size;
	}
	/**
	* 唤醒所有**已经过期**的等待者（唯一调用点是两个 write 方法，且必须在叶子写定之后）。
	* `since === this.last` 的跳过：那种等待者是"已经是最新"的，叫醒它等于空转。
	*/
	wakeWaiters() {
		if (this.waiters.size === 0) return;
		for (const waiter of [...this.waiters]) {
			if (waiter.since === this.last) continue;
			this.dropWaiter(waiter);
			waiter.onWake();
		}
	}
	/** 摘掉一个等待者（清定时器 + 从集合移除） */
	dropWaiter(waiter) {
		if (waiter.timer !== void 0) {
			clearTimeout(waiter.timer);
			waiter.timer = void 0;
		}
		this.waiters.delete(waiter);
	}
};

//#endregion
//#region src/host/time-context.ts
/**
* 时段划分表：[起始小时, 时段]，**按起始小时从晚到早**排列——匹配时取第一个不超过当前小时的档。
* 口径（含起始小时，0–23 全覆盖、不重叠）：
*   凌晨 0–4 / 清晨 5–6 / 早上 7–8 / 上午 9–10 / 中午 11–12 / 下午 13–16 / 傍晚 17–18 / 晚上 19–22 / 深夜 23
*/
const SLOTS = [
	[23, "深夜"],
	[19, "晚上"],
	[17, "傍晚"],
	[13, "下午"],
	[11, "中午"],
	[9, "上午"],
	[7, "早上"],
	[5, "清晨"],
	[0, "凌晨"]
];
/** 星期文案：索引 = Date.getDay()（0 = 周日） */
const WEEKDAYS = [
	"星期日",
	"星期一",
	"星期二",
	"星期三",
	"星期四",
	"星期五",
	"星期六"
];
/** 一天毫秒数（日期算术用 UTC 毫秒，避开本地时区） */
const DAY_MS = 864e5;
/** 缺省窗口：提前 3 天预热、本身 1 天、过后 3 天回味 */
const DEFAULT_AHEAD = 3;
const DEFAULT_SPAN = 1;
const DEFAULT_AFTER = 3;
/** 假期区间的窗口：提前 3 天预热、末尾 3 天说「快结束了」、结束后 3 天回味 */
const SEASON_AHEAD = 3;
const SEASON_ENDING_AHEAD = 3;
const SEASON_AFTER = 3;
/** 两位补零（只用于时分；月/日刻意不补零——中文日期写「2月17日」比「02月17日」自然） */
function pad2(n) {
	return String(n).padStart(2, "0");
}
function timeSlotOf(hour) {
	for (const [start, slot] of SLOTS) if (hour >= start) return slot;
	return "凌晨";
}
function dayKindOf(day) {
	return day === 0 || day === 6 ? "周末" : "工作日";
}
/**
* ★ 顺序 = 优先级（靠前的先说话）。编排口径：
*   ① 只有「当天」值得说、且会被邻座节日窗口挤掉的小节（情人节 / 跨年夜 / 愚人节 / 青年节）排在各自邻座之前，
*      并用 after: 0 掐掉回味，免得反过来压住邻座的当天；
*   ② 除夕、元宵必须排在春节之前：否则 2/16 会说「明天就是春节」、3/3 会说「春节假期最后一天」，
*      而不是「今天是除夕」「今天是元宵节」；
*   ③ 大节与家庭假期（春节 / 中秋 / 国庆 / 元旦 / 端午 / 清明 / 劳动节 / 寒暑假）在中段，
*      传统节日（七夕 / 中元 / 龙抬头 / 重阳 / 腊八 / 小年）紧随其后并**排在寒暑假之前**——
*      所以暑假里的七夕、寒假里的小年照常由节日说话；
*   ④ 纪念日类（妇女节 / 教师节 / 建党节 / 建军节 / 万圣夜 / 平安夜 / 圣诞节）排在最后，
*      因此暑假期间的建党节（7/1）、建军节（8/1）会让位给「正在放暑假」。
*   ⑤ 寒暑假区间放在中段之后、纪念日之前：7/1 既是建党节又是暑假首日，按本顺序由「暑假开始了」说话。
*/
const PRIORITY = [
	{
		kind: "solar",
		key: "2-14",
		name: "情人节",
		after: 0
	},
	{
		kind: "solar",
		key: "12-31",
		name: "跨年夜",
		after: 0
	},
	{
		kind: "solar",
		key: "4-1",
		name: "愚人节",
		after: 0
	},
	{
		kind: "solar",
		key: "5-4",
		name: "青年节",
		ahead: 0,
		after: 0
	},
	{
		kind: "lunarEve",
		name: "除夕",
		ahead: 1,
		after: 0
	},
	{
		kind: "lunar",
		key: "1-15",
		name: "元宵节"
	},
	{
		kind: "lunar",
		key: "1-1",
		name: "春节",
		spoken: "大年初一",
		span: 15
	},
	{
		kind: "lunar",
		key: "8-15",
		name: "中秋节",
		span: 3,
		after: 2
	},
	{
		kind: "solar",
		key: "10-1",
		name: "国庆节",
		span: 7
	},
	{
		kind: "solar",
		key: "1-1",
		name: "元旦",
		spoken: "新年第一天",
		span: 3
	},
	{
		kind: "lunar",
		key: "5-5",
		name: "端午节",
		span: 3
	},
	{
		kind: "solar",
		key: "4-4",
		name: "清明节",
		span: 3,
		ahead: 1
	},
	{
		kind: "solar",
		key: "5-1",
		name: "劳动节",
		span: 3
	},
	{
		kind: "solar",
		key: "6-1",
		name: "儿童节"
	},
	{
		kind: "lunar",
		key: "7-7",
		name: "七夕"
	},
	{
		kind: "lunar",
		key: "7-15",
		name: "中元节"
	},
	{
		kind: "lunar",
		key: "2-2",
		name: "龙抬头"
	},
	{
		kind: "lunar",
		key: "9-9",
		name: "重阳节"
	},
	{
		kind: "lunar",
		key: "12-8",
		name: "腊八节"
	},
	{
		kind: "lunar",
		key: "12-23",
		name: "小年"
	},
	{
		kind: "season",
		from: "1-20",
		to: "2-18",
		name: "寒假"
	},
	{
		kind: "season",
		from: "7-1",
		to: "8-29",
		name: "暑假"
	},
	{
		kind: "solar",
		key: "3-8",
		name: "妇女节"
	},
	{
		kind: "solar",
		key: "9-10",
		name: "教师节"
	},
	{
		kind: "solar",
		key: "7-1",
		name: "建党节"
	},
	{
		kind: "solar",
		key: "8-1",
		name: "建军节"
	},
	{
		kind: "solar",
		key: "10-31",
		name: "万圣夜"
	},
	{
		kind: "solar",
		key: "12-24",
		name: "平安夜",
		after: 0
	},
	{
		kind: "solar",
		key: "12-25",
		name: "圣诞节"
	}
];
/** 公历 / 农历 / 除夕 / 假期区间的索引（模块加载时按 PRIORITY 建一次） */
const SOLAR_INDEX = new Map();
const LUNAR_INDEX = new Map();
const SEASON_ENTRIES = [];
let LUNAR_EVE;
PRIORITY.forEach((entry, priority) => {
	if (entry.kind === "solar") SOLAR_INDEX.set(entry.key, {
		entry,
		priority
	});
	else if (entry.kind === "lunar") LUNAR_INDEX.set(entry.key, {
		entry,
		priority
	});
	else if (entry.kind === "lunarEve") LUNAR_EVE = {
		entry,
		priority
	};
	else SEASON_ENTRIES.push({
		entry,
		priority,
		from: entry.from,
		to: entry.to
	});
});
/** ICU 中国农历格式器；null = 已判定本环境不可用（不重试、不抛错） */
let lunarFormatter;
/**
* 取 ICU 农历格式器。
* Intl 在缺少该日历时**不会抛错**，而是静默退回公历——那会让每个月都被当成农历同月同日，
* 所以这里用 resolvedOptions().calendar 确认它真的解析成了 'chinese'，否则一律判不可用。
*/
function getLunarFormatter() {
	if (lunarFormatter === null) return void 0;
	if (!lunarFormatter) {
		const fmt = new Intl.DateTimeFormat("en-u-ca-chinese", {
			month: "numeric",
			day: "numeric",
			year: "numeric"
		});
		lunarFormatter = fmt.resolvedOptions().calendar === "chinese" ? fmt : null;
	}
	return lunarFormatter ?? void 0;
}
/** 年内日序号（0 起，按 UTC 计算，闰年自然正确）——假期区间比较用它 */
function dayOfYear(date) {
	return (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) - Date.UTC(date.getFullYear(), 0, 1)) / DAY_MS;
}
/** '月-日' → 该年内的日序号（0 起） */
function dayOfYearOf(year, monthDay) {
	const [month, day] = monthDay.split("-").map(Number);
	return (Date.UTC(year, (month ?? 1) - 1, day ?? 1) - Date.UTC(year, 0, 1)) / DAY_MS;
}
/**
* 公历日期 → 农历月日。
* @returns 农历月/日（闰月 month 为负）；环境不支持农历、取不到月日，或**农历年与公历年不吻合**
*   （自洽校验，合理范围：公历年或公历年 − 1，用于挡住 ICU 退化时把公历当农历返回）→ undefined。
*/
function lunarPartsOf(date) {
	const fmt = getLunarFormatter();
	if (!fmt) return void 0;
	const parts = fmt.formatToParts(date);
	const pick = (type) => parts.find((p) => p.type === type)?.value;
	const rawMonth = pick("month");
	const rawDay = pick("day");
	const rawYear = pick("relatedYear") ?? pick("year");
	if (!rawMonth || !rawDay || !rawYear) return void 0;
	const month = Number.parseInt(rawMonth, 10);
	const day = Number.parseInt(rawDay, 10);
	const year = Number.parseInt(rawYear, 10);
	if (!Number.isFinite(month) || !Number.isFinite(day) || !Number.isFinite(year)) return void 0;
	const gregorianYear = date.getFullYear();
	if (year !== gregorianYear && year !== gregorianYear - 1) return void 0;
	return {
		month: /bis/i.test(rawMonth) ? -month : month,
		day
	};
}
/** 当天是否是除夕（腊月最后一天：次日为正月初一即成立，廿九/三十都能认） */
function isLunarEve(date) {
	const today = lunarPartsOf(date);
	if (!today || today.month !== 12) return false;
	const next = lunarPartsOf(new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1));
	return Boolean(next && next.month === 1 && next.day === 1);
}
/** 某一天命中的全部条目（公历、农历、除夕三类；假期区间不按天查，另行处理） */
function entriesAt(date) {
	const out = [];
	const solar = SOLAR_INDEX.get(date.getMonth() + 1 + "-" + date.getDate());
	if (solar) out.push(solar);
	const lunar = lunarPartsOf(date);
	if (lunar && lunar.month > 0) {
		const hit = LUNAR_INDEX.get(lunar.month + "-" + lunar.day);
		if (hit) out.push(hit);
	}
	if (LUNAR_EVE && isLunarEve(date)) out.push(LUNAR_EVE);
	return out;
}
/**
* 相位 → 从句措辞。
* @param delta 相对**节日起始日**的天数：> 0 = 还有这么多天；0 = 起始当天；< 0 = 已在节期内或过后
*/
function phraseOf(entry, delta) {
	const span = entry.span ?? DEFAULT_SPAN;
	if (delta > 0) return delta === 1 ? "明天就是" + entry.name : "快要过" + entry.name + "了";
	if (delta === 0) return "今天是" + (entry.spoken ?? entry.name);
	const daysIn = -delta;
	if (daysIn < span) return span - daysIn === 1 ? entry.name + "假期最后一天了" : "还在" + entry.name + "假期里";
	const rest = daysIn - span;
	return rest <= 1 ? entry.name + "刚过完" : entry.name + "这么快就过完了";
}
/**
* 条目 → 候选从句（不在自身窗口内则返回 undefined）。
* @param delta 相对节日起始日的天数
*/
function candidateOf(ranked, delta) {
	const { entry, priority } = ranked;
	const ahead = entry.ahead ?? DEFAULT_AHEAD;
	const span = entry.span ?? DEFAULT_SPAN;
	const after = entry.after ?? DEFAULT_AFTER;
	const daysIn = -delta;
	if (delta > 0) {
		if (delta > ahead) return void 0;
	} else if (delta < 0) {
		if (daysIn >= span + after) return void 0;
	}
	return {
		clause: phraseOf(entry, delta),
		priority
	};
}
/** 假期区间 → 候选从句（不在窗口内返回 undefined） */
function seasonCandidateOf(date) {
	const year = date.getFullYear();
	const today = dayOfYear(date);
	for (const ranked of SEASON_ENTRIES) {
		const { entry, priority, from: fromMd, to: toMd } = ranked;
		const name$1 = entry.name;
		const from = dayOfYearOf(year, fromMd);
		const to = dayOfYearOf(year, toMd);
		if (today < from) {
			const ahead = from - today;
			if (ahead > SEASON_AHEAD) continue;
			return {
				clause: ahead === 1 ? "明天就放" + name$1 + "了" : "快要放" + name$1 + "了",
				priority
			};
		}
		if (today <= to) {
			if (today === from) return {
				clause: name$1 + "开始了",
				priority
			};
			if (to - today < SEASON_ENDING_AHEAD) return {
				clause: name$1 + "快结束了",
				priority
			};
			return {
				clause: "正在放" + name$1,
				priority
			};
		}
		const rest = today - to - 1;
		if (rest >= SEASON_AFTER) continue;
		return {
			clause: rest <= 1 ? name$1 + "刚结束" : name$1 + "这么快就过完了",
			priority
		};
	}
	return void 0;
}
/** 条目里最长的预热天数与回看距离（长假 15 天 + 回味 3 天），据此决定扫描窗口 */
const HOLIDAY_ENTRIES = PRIORITY.filter((e) => e.kind !== "season");
const MAX_AHEAD = Math.max(...HOLIDAY_ENTRIES.map((e) => e.ahead ?? DEFAULT_AHEAD));
const MAX_LOOKBACK = Math.max(...HOLIDAY_ENTRIES.map((e) => (e.span ?? DEFAULT_SPAN) - 1 + (e.after ?? DEFAULT_AFTER)));
/**
* 节日从句：扫描窗口内枚举每一天命中的条目、算出各自相位与措辞，取**优先级最小**（数组里最靠前）的那个。
* @returns 如「今天是大年初一」「快要过国庆节了」「还在春节假期里」「正在放暑假」；无节日时 ''
*/
function holidayClauseOf(date) {
	let best;
	const keep = (candidate) => {
		if (candidate && (!best || candidate.priority < best.priority)) best = candidate;
	};
	for (let delta = -MAX_LOOKBACK; delta <= MAX_AHEAD; delta++) {
		const day = new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta);
		for (const ranked of entriesAt(day)) keep(candidateOf(ranked, delta));
	}
	keep(seasonCandidateOf(date));
	return best ? best.clause : "";
}
function timeContextOf(date) {
	if (Number.isNaN(date.getTime())) return "";
	const day = date.getDay();
	const hour = date.getHours();
	const holiday = holidayClauseOf(date);
	return "【当下】现在是" + date.getFullYear() + "年" + (date.getMonth() + 1) + "月" + date.getDate() + "日" + (WEEKDAYS[day] ?? "星期?") + " " + pad2(hour) + ":" + pad2(date.getMinutes()) + "，" + timeSlotOf(hour) + "，" + dayKindOf(day) + (holiday ? "，" + holiday : "") + "。这只是背景，不必刻意报时，也别句句都提节日——多数时候正常说话就好，真贴切时才顺口带一句。";
}

//#endregion
//#region src/host/persona.ts
function petPersona(conf, pet) {
	const own = pet.whisperPrompt;
	if (typeof own === "string" && own.trim() !== "") return own;
	const entry = conf.whisperPrompt;
	return typeof entry === "string" ? entry : "";
}
function composeSystemPrompt(parts) {
	const name$1 = String(parts.name || parts.id);
	const nameLine = name$1 ? "你的名字是“" + name$1 + "”。" : "";
	// 自生长性格段：由调用方从内存缓存传入；为空则 filter 去掉，输出与改动前逐字一致（零回归）
	const grown = typeof parts.grown === "string" ? parts.grown.trim() : "";
	const obs = typeof parts.observation === "string" ? parts.observation.trim() : "";
	// 第四层知识段：caller 传入；为空则 filter 去掉，输出与改动前逐字一致（零回归）
	const know = typeof parts.knowledge === "string" ? parts.knowledge.trim() : "";
	const lines = [parts.prompt, grown, obs, know, nameLine].filter((line) => line !== "");
	const time = timeContextOf(parts.now);
	if (time) lines.push(time);
	return lines.join("\n");
}

//#endregion
//#region src/host/helper-process.ts
const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "..");
const defaultHelperMain = resolve(packageRoot, "runtime", "electron-helper", "main.js");
const BRIDGE_PREFIX = "dsh-pet-bridge:";
function resolveElectronPath(candidates = []) {
	const seen = new Set();
	const list = [];
	const push = (value) => {
		if (!value || seen.has(value)) return;
		seen.add(value);
		list.push(value);
	};
	for (const value of candidates) push(value);
	if (process.env.DSH_PET_ELECTRON_PATH) push(process.env.DSH_PET_ELECTRON_PATH);
	try {
		const resolved = require("electron");
		if (typeof resolved === "string" && resolved) push(resolved);
	} catch {}
	push(defaultElectronExe());
	return list.find((value) => existsSync(value));
}
function hasGraphicalDisplay() {
	if (process.platform !== "linux") return true;
	if (process.env.DSH_PET_DESKTOP_FORCE === "1") return true;
	return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}
function dshHomeDir() {
	const userProfile = process.env.USERPROFILE || process.env.HOME || "";
	return process.env.DSH_HOME || join(userProfile, ".dsh");
}
/** 当前平台标识（win32 / darwin / linux） */
const PLAT = process.platform;
/** $DSH_HOME/electron 落地目录下，可执行文件的相对路径（按平台） */
const ELECTRON_REL = PLAT === "win32" ? "electron.exe" : PLAT === "darwin" ? join("Electron.app", "Contents", "MacOS", "Electron") : "electron";
function electronLandingDir() {
	return join(dshHomeDir(), "electron");
}
function defaultElectronExe() {
	return join(electronLandingDir(), ELECTRON_REL);
}
async function ensureElectronDownload(options = {}) {
	const version = options.version || process.env.DSH_PET_ELECTRON_VERSION || "43.3.0";
	const mirror = options.mirror || process.env.DSH_PET_ELECTRON_MIRROR || "https://npmmirror.com/mirrors/electron/";
	const timeoutMs = options.timeoutMs ?? 10 * 60 * 1e3;
	const targetDir = electronLandingDir();
	const exe = defaultElectronExe();
	if (existsSync(exe)) return exe;
	const log = (message) => console.log(`[dsh-pet] ${message}`);
	const warn = (message) => console.warn(`[dsh-pet] ${message}`);
	const startedAt = Date.now();
	log(`Electron not found, downloading v${version} (${PLAT}-${process.arch}) ...`);
	try {
		mkdirSync(targetDir, { recursive: true });
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error(`Electron download timed out after ${timeoutMs}ms`)), timeoutMs);
		timer.unref?.();
		let nextLogAt = Date.now() + 3e3;
		try {
			const zipPath = await downloadArtifact({
				version: `v${version}`,
				artifactName: "electron",
				mirrorOptions: { mirror: mirror.replace(/\/$/, "") + "/" },
				downloadOptions: {
					signal: controller.signal,
					quiet: true,
					getProgressCallback: async (progress) => {
						const now = Date.now();
						if (!progress.total || now < nextLogAt) return;
						nextLogAt = now + 3e3;
						log(`downloading ${(progress.transferred / 1024 / 1024).toFixed(1)}MB / ${(progress.total / 1024 / 1024).toFixed(1)}MB`);
					}
				}
			});
			const seconds = ((Date.now() - startedAt) / 1e3).toFixed(1);
			log(`download complete (${seconds}s), extracting to ${targetDir} ...`);
			const { default: extract } = await import("@electron-internal/extract-zip");
			await extract(zipPath, { dir: targetDir });
			if (!existsSync(exe)) throw new Error(`Electron zip extracted, but ${ELECTRON_REL} not found`);
			const readySeconds = ((Date.now() - startedAt) / 1e3).toFixed(1);
			log(`ready in ${readySeconds}s: ${exe}`);
			return exe;
		} finally {
			clearTimeout(timer);
		}
	} catch (error) {
		warn(`ensure failed: ${error instanceof Error ? error.message : String(error)}`);
		warn("desktop pet unavailable. Set DSH_PET_ELECTRON_PATH to an existing Electron, or retry later.");
		return void 0;
	}
}
function defaultLaunch(options = {}) {
	const electronPath = resolveElectronPath([options.electronPath]);
	if (!electronPath) throw new Error("dsh-pet: cannot resolve Electron executable. Set DSH_PET_ELECTRON_PATH or install electron.");
	const helperPath = options.helperPath || defaultHelperMain;
	return {
		command: electronPath,
		args: [helperPath]
	};
}
const HELPER_STOP_TIMEOUT_MS = 3e3;
const HELPER_STOP_GRACE_MS = 1e3;
function helperSpawnEnv(hostPid, extra) {
	const env = {
		...process.env,
		DSH_PET_HOST_PID: String(hostPid),
		...extra
	};
	delete env.ELECTRON_RUN_AS_NODE;
	return env;
}
var HelperProcess = class {
	constructor(options = {}, logger = console) {
		this.options = options;
		this.logger = logger;
		this.child = void 0;
		this.stopping = false;
		this.restartTimer = void 0;
		this.restartFailures = 0;
		this.lastStartAt = 0;
		this.stdoutBuffer = "";
	}
	start() {
		if (this.child || this.stopping) return this.child;
		this.lastStartAt = Date.now();
		const helperPath = this.options.helperPath || defaultHelperMain;
		const launch = this.options.command ? {
			command: this.options.command,
			args: this.options.args || [helperPath]
		} : defaultLaunch(this.options);
		const command = launch.command;
		const args = this.options.args || launch.args;
		const cwd = this.options.cwd || dshHomeDir();
		mkdirSync(cwd, { recursive: true });
		const child = spawn(command, args, {
			cwd,
			env: helperSpawnEnv(process.pid, this.options.env),
			stdio: [
				"pipe",
				"pipe",
				"pipe"
			],
			windowsHide: true
		});
		this.child = child;
		child.once("error", (error) => {
			this.logger.error?.(`dsh-pet desktop helper failed to start: ${error.message}`);
			if (child.pid === void 0 && this.child === child) {
				this.child = void 0;
				this.scheduleRestart();
			}
		});
		child.once("exit", (code, signal) => {
			if (this.child !== child) return;
			this.child = void 0;
			if (!this.stopping) {
				this.logger.warn?.(`dsh-pet desktop helper exited (code=${String(code)}, signal=${String(signal)}); restarting`);
				this.scheduleRestart();
			}
		});
		child.stdout.on("data", (chunk) => {
			this.onStdoutChunk(String(chunk));
		});
		child.stderr.on("data", (chunk) => {
			const line = String(chunk).trim();
			if (line) this.logger.warn?.(`[dsh-pet desktop helper] ${line}`);
		});
		child.stdin?.on("error", () => {});
		return child;
	}
	/** stdout 按行缓冲：`dsh-pet-bridge:` 前缀整行 = 协议请求，其余 = 日志行 */
	onStdoutChunk(chunk) {
		this.stdoutBuffer += chunk;
		let nl;
		while ((nl = this.stdoutBuffer.indexOf("\n")) >= 0) {
			const line = this.stdoutBuffer.slice(0, nl);
			this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
			const trimmed = line.trim();
			if (!trimmed) continue;
			if (trimmed.startsWith(BRIDGE_PREFIX)) {
				this.handleBridgeLine(trimmed);
				continue;
			}
			this.logger.debug?.(`[dsh-pet desktop helper] ${trimmed}`);
		}
	}
	/** 处理一条协议请求：交给宿主 bridgeHandler，结果按 id POST 回 main.js 的回调服务器
	*  （cb 由请求行携带；不走 stdin —— Electron 主进程收不到 piped stdin） */
	async handleBridgeLine(line) {
		const child = this.child;
		if (!child?.stdin || !this.options.bridgeHandler) return;
		let req;
		try {
			req = JSON.parse(line.slice(BRIDGE_PREFIX.length));
		} catch {
			this.logger.warn?.("[dsh-pet desktop helper] bridge 协议行非法，已忽略");
			return;
		}
		if (typeof req.id !== "number") return;
		try {
			const resp = await this.options.bridgeHandler(req);
			this.sendBridgeResponse(req, resp);
		} catch (e) {
			this.sendBridgeResponse(req, {
				id: req.id,
				status: 500,
				contentType: "application/json; charset=utf-8",
				body: JSON.stringify({ error: `bridge handler error: ${e instanceof Error ? e.message : String(e)}` })
			});
		}
	}
	/** 把应答发回 main.js：优先 POST 到请求行携带的 cb（本地回调服务器）；无 cb 时回写 stdin（低版本兼容） */
	sendBridgeResponse(req, resp) {
		const cb = typeof req.cb === "string" && /^https?:[/][/]/.test(req.cb) ? req.cb : "";
		if (cb) {
			fetch(cb, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(resp)
			}).catch(() => {});
			return;
		}
		const child = this.child;
		if (!child?.stdin || child.stdin.destroyed) return;
		try {
			child.stdin.write(BRIDGE_PREFIX + JSON.stringify(resp) + "\n");
		} catch {}
	}
	/** 停止 helper：发 SIGTERM 即返回，**不等它退出**。宿主退出/插件卸载路径用它——
	*  宿主马上就没了（Windows 有 job 对象、POSIX 有 helper 自己的 host-liveness 兜底，见 issue #56）。
	*  **停止后要立刻重启的场景必须用 stopAndWait()**，否则新旧进程会短暂重叠（issue #64）。 */
	stop(reason = "plugin-disposed") {
		this.stopping = true;
		if (this.restartTimer) clearTimeout(this.restartTimer);
		this.restartTimer = void 0;
		this.logger.debug?.(`dsh-pet desktop helper stopping (${reason})`);
		const child = this.child;
		if (!child) return;
		child.kill();
	}
	/**
	* 停止 helper 并**等它真正退出**（issue #64）：原实现只发一次 SIGTERM 就返回、紧接着 spawn 新进程，
	* 而 Electron 收到 SIGTERM 后关窗、销毁 GPU/动画合成器是异步的（几百 ms 起）——旧窗口（旧大小）
	* 还没消失、新窗口（新大小）已经画出来，桌面上就短暂出现"两只宠物"。
	*   ① 先置 `stopping`（由 stop() 完成）：守护逻辑不得把这次主动停止误判成崩溃去自动重启；
	*   ② 只等 `exit`，**不等 `close`**：stdio 管道关闭远早于进程真正退出（实测 SIGTERM 后 ~10ms 就触发）；
	*   ③ 超时（默认 3s）升级 SIGKILL；SIGKILL 后再给 1s 宽限，仍未退出就放弃等待——
	*      配置保存绝不能因为一个退不掉的子进程而被无限挂住。
	*/
	async stopAndWait(reason = "plugin-disposed", timeoutMs = HELPER_STOP_TIMEOUT_MS) {
		this.stop(reason);
		const child = this.child;
		if (!child) return;
		await waitForChildExit(child, timeoutMs, () => {
			this.logger.warn?.(`dsh-pet desktop helper 未在 ${timeoutMs}ms 内退出，升级 SIGKILL（${reason}）`);
			try {
				child.kill("SIGKILL");
			} catch {}
		});
	}
	scheduleRestart() {
		if (this.restartTimer || this.stopping) return;
		if (helperRunIsStable(Date.now() - this.lastStartAt)) this.restartFailures = 0;
		else this.restartFailures += 1;
		if (shouldCircuitBreak(this.restartFailures, this.resolveMaxFailures())) {
			this.logger.error?.(`dsh-pet desktop helper crashed ${this.restartFailures} consecutive times; circuit breaker tripped, no more restarts. Fix the environment (e.g. DISPLAY/headless) or set DSH_PET_RESTART_MAX_FAILURES to raise the limit.`);
			return;
		}
		const base = this.resolveRestartBaseMs();
		const delay = restartBackoffDelayMs(this.restartFailures - 1, base);
		this.logger.warn?.(`dsh-pet desktop helper exited; restarting in ${Math.round(delay)}ms (attempt ${this.restartFailures}, consecutive-crash limit ${this.resolveMaxFailures()})`);
		this.restartTimer = setTimeout(() => {
			this.restartTimer = void 0;
			this.start();
		}, delay);
		this.restartTimer.unref?.();
	}
	/** 退避基值：DSH_PET_RESTART_BASE_MS（ms，>0）可调，默认 750。 */
	resolveRestartBaseMs() {
		return envPositiveInt(process.env.DSH_PET_RESTART_BASE_MS, RESTART_BASE_MS_DEFAULT);
	}
	/** 熔断阈值：DSH_PET_RESTART_MAX_FAILURES（次，>0）可调，默认 12。 */
	resolveMaxFailures() {
		return envPositiveInt(process.env.DSH_PET_RESTART_MAX_FAILURES, RESTART_MAX_FAILURES_DEFAULT);
	}
};
/**
* 等子进程真正退出（issue #64 的"停止要等干净"那一步）：
*   - 已经退出（exitCode/signalCode 有值）→ 立即 resolve，不挂监听；
*   - 只等 `exit`：`close` 只代表 stdio 管道关闭，远早于进程真正退出；
*   - 到 timeoutMs 调 onTimeout()（调用方升级 SIGKILL），再给 HELPER_STOP_GRACE_MS 宽限；
*   - 宽限到点仍未退出就 resolve——调用方（配置保存触发的重启）绝不能被无限挂住。
*/
function waitForChildExit(child, timeoutMs, onTimeout) {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve$1) => {
		let giveUpTimer;
		const done = () => {
			clearTimeout(killTimer);
			if (giveUpTimer) clearTimeout(giveUpTimer);
			child.removeListener("exit", done);
			resolve$1();
		};
		const killTimer = setTimeout(() => {
			onTimeout();
			giveUpTimer = setTimeout(done, HELPER_STOP_GRACE_MS);
			giveUpTimer.unref?.();
		}, timeoutMs);
		killTimer.unref?.();
		child.once("exit", done);
	});
}
const HELPER_STABLE_MS = 3 * 60 * 1e3;
function restartBackoffDelayMs(consecutiveFailures, baseMs = 750) {
	const MAX = 3e4;
	const raw = baseMs * 2 ** Math.max(0, consecutiveFailures);
	return Math.min(raw, MAX);
}
function shouldCircuitBreak(consecutiveFailures, limit = 12) {
	return consecutiveFailures >= limit;
}
function helperRunIsStable(elapsedMs) {
	return elapsedMs >= HELPER_STABLE_MS;
}
/** 退避基值（ms）：默认 750 与旧版首延一致，DSH_PET_RESTART_BASE_MS 可调。 */
const RESTART_BASE_MS_DEFAULT = 750;
/** 熔断阈值（连续崩溃次数）：默认 12，DSH_PET_RESTART_MAX_FAILURES 可调。 */
const RESTART_MAX_FAILURES_DEFAULT = 12;
/** 非负整数 env 解析（非法/未设回落默认），供重启参数读取共用。 */
function envPositiveInt(value, fallback) {
	const parsed = Number.parseInt(String(value ?? ""), 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

//#endregion
//#region src/host/index.ts
const name = "pet";
const inject = [
	"webServer",
	"agentDefaultModel",
	"credentials",
	"llm",
	"commands",
	"connection"
];
/** 本包目录：宿主构建产物位于 lib/，其上一级即包根。 */
const PACKAGE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
/** 包内 assets 根 */
const PACKAGE_ROOT_ASSETS = join(PACKAGE_ROOT, "assets");
/** 包内表情包目录（表情包池的最后一环：assets/memes/<名称>.png） */
const PACKAGE_MEMES_DIR = join(PACKAGE_ROOT_ASSETS, "memes");
/** 路由前缀 */
const ROUTE_PREFIX = "/dsh-pet-7340";
/**
* 宿主是不是 **DSH 桌面应用**（Electron 宿主）。
*
* 判据只用 `process.versions.electron`：桌面应用以 `ELECTRON_RUN_AS_NODE=1` 跑宿主（见 dsh.cmd），
* 该字段照样在；而 `dsh web` / 独立模式都是纯 Node 进程，取不到它。据此把「打开网站」自动分派：
* 桌面宿主 → 唤起桌面应用窗口（helper 走 `dsh://open`），其余 → 浏览器打开站点。
*/
const isDesktopHost = () => Boolean(process.versions.electron);
/** 不同扩展名对应的 Content-Type 映射 */
const MIME = {
	".webm": "video/webm",
	".mov": "video/quicktime",
	".mp4": "video/mp4",
	".png": "image/png",
	".json": "application/json; charset=utf-8",
	".jsonc": "application/json; charset=utf-8",
	".ttf": "font/ttf",
	".woff": "font/woff",
	".woff2": "font/woff2"
};
/**
* 规范化并校验请求路径，确保它在 assets 根目录内（防路径穿越）。
* @returns 规范化后的绝对文件路径；非法（穿越）时返回 undefined
*/
function resolveAsset(root, rel) {
	if (rel.length === 0) return void 0;
	const candidate = normalize(join(root, rel));
	const rootWithSep = root.endsWith(sep) ? root : root + sep;
	if (candidate !== root && !candidate.startsWith(rootWithSep)) return void 0;
	return candidate;
}
/** 在 root 下解析并确认实体存在；非法（穿越）或不存在时返回 undefined */
function resolveExisting(root, rel) {
	const candidate = resolveAsset(root, rel);
	return candidate && existsSync(candidate) ? candidate : void 0;
}
/**
* 流式返回一个文件（带 Content-Type / 长度 / 缓存头）。
*
* Content-Length 必须取自**正在读的那个 fd**（open 事件里 fstat），不能先 stat 再另开流：用户往
* $DSH_HOME/dsh-pet/main-animation/webm/ 复制或同名覆盖素材时，stat 与真正开始读之间文件会被截断/
* 改写，一旦实际字节数少于声明的长度，这个响应就**永远不结束、也不报错**（浏览器表现为 stalled、
* 视频 loadeddata 永不触发且无 error）——正是 issue #62 现场"数据断供"的一种成因。同一个 fd 的
* fstat 拿到的大小与随后读出的字节天然一致。
*/
function sendFile(res, file, contentType) {
	const stream = createReadStream(file);
	stream.once("open", (fd) => {
		if (res.destroyed || res.writableEnded) {
			stream.destroy();
			return;
		}
		try {
			res.writeHead(200, {
				"content-type": contentType,
				"content-length": fstatSync(fd).size,
				"cache-control": "public, max-age=3600"
			});
		} catch {
			res.writeHead(200, {
				"content-type": contentType,
				"cache-control": "public, max-age=3600"
			});
		}
		stream.pipe(res);
	});
	stream.on("error", () => res.destroy());
	res.on("close", () => stream.destroy());
}
/** 该宠物是否参与桌面模式（Electron 透明窗） */
const isDesktopVisible = (display) => display === "desktop" || display === "both";
/** 发送 JSON 响应（headers 可选：如 no-cache 触发计数） */
function sendJson(res, status, obj$1, headers = {}) {
	const body = JSON.stringify(obj$1);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
		...headers
	});
	res.end(body);
}
/** 发送纯文本响应（素材 404/400 等显式错误文案） */
function sendText(res, status, body) {
	res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
	res.end(body);
}
/** 收集请求体（文本） */
function readBody(req) {
	return new Promise((resolve2, reject) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => resolve2(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}
function apply(ctx) {
	const dshHome = resolveDshHome();
	const userRoot = join(dshHome, "dsh-pet");
	const userConfigPath = join(userRoot, "main-config.jsonc");
	const legacyUserConfigPath = join(userRoot, "main-config.json");
	const petConfigDir = join(userRoot, "pet");
	const configPaths = {
		defaultFile: join(PACKAGE_ROOT, "assets", "config.jsonc"),
		userFile: userConfigPath,
		legacyUserFile: legacyUserConfigPath,
		petDir: petConfigDir
	};
	migrateUserConfig(configPaths, (msg) => console.log("[dsh-pet] " + msg));
	const thumbUserRoot = join(userRoot, "main-animation");
	const memesUserRoot = join(userRoot, "memes");
	/**
	* 表情包目录链 —— 与动画素材（/thumb）**同一套素材归属语义**：
	*   - `pet/<素材根>-memes/` 存在（种类自带表情包）：**只查它**，池与路由都不回落——
	*     查不到即 404 / 该条目剔除（与 `pet/<素材根>-animation/` 的独占规则逐字一致）；
	*   - 否则：用户目录 `$DSH_HOME/dsh-pet/memes/` 优先，其次包内 `assets/memes/`（逐文件合并，
	*     与「main-animation/<ext> → 包内 assets/<ext>」的主素材链同构）。
	* 池（readMemePool）与路由（/pic/memes）必须走**同一个函数**：池里能选的名字，
	* 路由必须取得到，否则气泡配图会图裂。
	* 素材根一律先过 resolveAsset：它来自 URL 段，Windows 上 %5C 解出的反斜杠不会被
	* rest.split('/') 切开，直接 join 会让 `..\..\x` 逃出用户根读盘（与 /thumb 同一道防线）。
	*/
	const memeDirsFor = (assetRoot) => {
		const own = resolveAsset(petConfigDir, assetRoot + "-memes");
		if (own !== void 0 && existsSync(own)) return [own];
		return [memesUserRoot, PACKAGE_MEMES_DIR];
	};
	const state = new PollStateStore();
	const menuRegistry = new MenuRegistry();
	ctx.provide("petApi7340", { balance: {
		register: registerBalanceProvider,
		list: listBalanceProviders
	} });
	const playback = new PlaybackStore();
	const workStatus = new WorkStatusStore();
	/** 外部写入槽：固定会话 id，最后写入者生效；不做多写者仲裁/租约/会话管理 */
	const EXTERNAL_WORK_SESSION = "api";
	let externalWorkSeq = 0;
	const WORK_STATE_GAP_MS = 5e3;
	/** 忙碌档：只有这两个档位之间的互切算"抖动"，其余档位变化一律立即写 */
	const isBusyTier = (s) => s === "working" || s === "result";
	let publishedWork = "\0";
	let publishedState = null;
	let publishedTask = null;
	let publishedWorkAt = 0;
	let workFlushTimer = null;
	const publishWorkStatus = () => {
		const snap = workStatus.snapshot();
		const key = String(snap.state) + "\0" + String(snap.task);
		if (key === publishedWork) return;
		const churn = snap.task === publishedTask && isBusyTier(publishedState) && isBusyTier(snap.state);
		const wait = WORK_STATE_GAP_MS - (Date.now() - publishedWorkAt);
		if (churn && wait > 0) {
			workFlushTimer ?? (workFlushTimer = setTimeout(() => {
				workFlushTimer = null;
				publishWorkStatus();
			}, wait));
			return;
		}
		if (workFlushTimer !== null) {
			clearTimeout(workFlushTimer);
			workFlushTimer = null;
		}
		publishedWork = key;
		publishedState = snap.state;
		publishedTask = snap.task;
		publishedWorkAt = Date.now();
		state.writeSection("workStatus", {
			state: snap.state,
			task: snap.task
		});
	};
	const lock = new LockStore({ onChange: (petId, data) => state.writePet(petId, "lock", data) });
	const pose = new PoseStore();
	/**
	* `?surface=` 的**参数级**校验（缺省 / 非法 → `bad-request`）。放在读盘之前：必然失败的请求
	* 不碰磁盘（与 pet 空串同一处境）。通过则给出收窄后的取值。
	*/
	const surfaceParam = (params) => {
		const want = normalizeSurface(params.get("surface"));
		if (want !== null) return {
			ok: true,
			want
		};
		return {
			ok: false,
			res: {
				kind: "json",
				status: 200,
				obj: {
					ok: false,
					reason: "bad-request",
					message: SURFACE_TEXT
				}
			}
		};
	};
	/**
	* `?surface=` 与该宠物 `display` 的对齐校验（issue #122 第 1 条）：不满足 → `pet-not-displayed`
	* + **实际 display 原样回给调用方**（调用方据此一眼知道该怎么办），放行回 null。
	*
	* 这是**前置校验**，不是按面分发——指令照旧写进同一个叶子、两端内容照旧完全一致
	* （要"网页播 A、桌面播 B"用两只宠物表达，见 ./surface 的第 1 条边界）。
	*/
	const surfaceMismatch = (pet, petId, want) => {
		const display = String(pet.display ?? "");
		if (displayCovers(want, display)) return null;
		return {
			kind: "json",
			status: 200,
			obj: {
				ok: false,
				reason: "pet-not-displayed",
				message: petId + " 的显示模式是 " + display + "，不满足 surface=" + want,
				display
			}
		};
	};
	/**
	* 决策函数**之后**的 surface 校验（`/anim`、`/broadcast`、`/bubble/clear`、`/position`、
	* `/throw` 共用）：这五条的 pet 解析住在各自的决策模块里，所以这里按 `petId` 再查一次实例取
	* `display`（配置已在手，成本可忽略）。放行回 null。
	*
	* 位置与 `lockBlocked` 一致——都在决策函数之后、任何副作用之前，所以校验顺序是
	* 「body → pet → surface → 锁」。
	*/
	const surfaceBlocked = (cfg, petId, params) => {
		const p = surfaceParam(params);
		if (!p.ok) return p.res;
		return surfaceMismatch(findPetInstance(cfg, petId)?.pet ?? {}, petId, p.want);
	};
	/**
	* 路由层的 pet 参数解析（`/lock`、`/lock/release`、`/whisper`、`/chat` 用——这四条没有独立决策层；
	* `/anim`、`/broadcast`、`/bubble/clear`、`/position`、`/throw` 的同一套校验住在各自的决策模块里，
	* 口径与这里逐字一致）：**必填**且必须真实存在。
	*
	* 两种失败分开报（issue #122 第 1 条「绝不默认退到列表第一只」）：
	* 没给 / 空串 → `pet-required`；给了但配置里没有 → `unknown-pet`。
	*
	* 收紧前这四条是 `get('pet') || resolveActivePetId() || 'main'`：缺省会落到"当前桌宠"
	* = **有效宠物列表第一只**（`/whisper`、`/chat` 更彻底——`?? ''` 直接空串：人设按 main 条目取、
	* 生成结果写进没人消费的 `pets[""].say`，还回 ok:true——钱花了、话丢了、调用方以为成功）。
	* 落点随用户 /pet 操作而变、失败也不报，第三方无从预期，故整条缺省链已删除：
	* pet 与 `/pet-display` 的 `id` 一样是必填项。
	*
	* `cfg` 传**惰性读取**：pet 空串时不必碰磁盘（与 /broadcast 的 text/duration 同一处境，
	* routes.test.ts 里"配置不可达"那一组断言正是靠这个顺序钉住的）。
	*
	* `opts.surface` = 是否同时校验 `?surface=`。**只对会产生渲染端可见效果的端点开**：
	* `/lock`、`/whisper`、`/chat` 的 POST。`/lock/release` 与 `/chat` 的 GET 不开——
	* 释放必须永远能成功（否则宠物中途被隐藏就撤不掉锁），读记忆与显示在哪一端无关。
	*/
	const requirePet = (params, cfg, opts) => {
		const fail = (reason, message) => ({
			ok: false,
			res: {
				kind: "json",
				status: 200,
				obj: {
					ok: false,
					reason,
					message
				}
			}
		});
		const petId = String(params.get("pet") ?? "").trim();
		if (!petId) return fail("pet-required", "pet 必填：要指定操作哪只桌宠");
		let want = null;
		if (opts?.surface === true) {
			const p = surfaceParam(params);
			if (!p.ok) return {
				ok: false,
				res: p.res
			};
			want = p.want;
		}
		const found = findPetInstance(cfg(), petId);
		if (!found) return fail("unknown-pet", "没有这只桌宠：" + petId);
		if (want !== null) {
			const mismatch = surfaceMismatch(found.pet, petId, want);
			if (mismatch) return {
				ok: false,
				res: mismatch
			};
		}
		return {
			ok: true,
			petId,
			entry: found.entry,
			conf: found.conf,
			pet: found.pet
		};
	};
	/**
	* 动作端点的占用门禁（`/anim`、`/broadcast`、`/position`、`/throw`、`/bubble/clear` 共用）：
	* 放行回 null，否则直接给出路由应答。抽成一个函数，是为了让"哪些接口受占用约束"只有一处可查。
	*
	* **无锁时按「有没有带 `lock`」分流**：没带 → 返回 null（既有调用方一个字都不用改）；
	* 带了但查不到锁 → `lock-lost`，旧租约不能继续执行迟到请求。
	* 没带这一支就是「不传 lock = 现状零变化」（issue #122 最重要的边界）的落点。
	*
	* 位置放在决策函数**之后**：`petId` 要先解析出来才知道问哪只宠物的锁，而这时还没有任何副作用
	* （没写叶子、没建播放记录、没调模型）。所以"先判锁再干活"这个意图是满足的，只是与
	* body 校验的先后为「body → pet → 锁」——两者都不合法时报的是 body 的错。
	*/
	const lockBlocked = (petId, params) => {
		const g = lock.gate(petId, String(params.get("lock") ?? ""));
		if (g.ok) return null;
		return {
			kind: "json",
			status: 200,
			obj: g.reason === "lock-lost" ? {
				ok: false,
				reason: g.reason,
				cause: g.cause,
				message: g.message
			} : {
				ok: false,
				reason: g.reason,
				message: g.message
			}
		};
	};
	const pushNotifyFrame = (frame) => {
		state.writeSection("notify", frame);
	};
	const turnFlags = new Map();
	/** 终态（success/error）展示窗口定时器：约 60s 后清掉该会话条目，陈旧完成态不再浮上来（Bug 2/3） */
	const terminalTimers = new Map();
	const TERMINAL_KEEP_MS = 60 * 1e3;
	/** 取消某会话待执行的终态清理：会话已回到非终态，那次清理到点后既不清理也不重排，留着只会误导 */
	const cancelTerminalCleanup = (sessionId) => {
		const t = terminalTimers.get(sessionId);
		if (t === void 0) return;
		clearTimeout(t);
		terminalTimers.delete(sessionId);
	};
	/** 排一个终态清理定时器（每会话一个，已排则跳过） */
	const scheduleTerminalCleanup = (sessionId) => {
		if (terminalTimers.has(sessionId)) return;
		const t = setTimeout(() => {
			terminalTimers.delete(sessionId);
			const sessionState = workStatus.stateOf(sessionId);
			if (sessionState === "success" || sessionState === "error") {
				workStatus.clear(sessionId);
				turnFlags.delete(sessionId);
				publishWorkStatus();
			}
		}, TERMINAL_KEEP_MS);
		terminalTimers.set(sessionId, t);
	};
	const NOTIFY_ACTIVITY_DELAY_MS = 1500;
	/** 每会话一个待查定时器（同会话连续收尾只保留最后一次：后到覆盖先到，与单槽帧同语义） */
	const notifyActivityTimers = new Map();
	/** 这条会话是否还有在跑的活；判据不可用一律 false＝放行 */
	const sessionHasRunningWork = async (sessionId) => {
		const waterfall = ctx.waterfall;
		if (typeof waterfall !== "function") return false;
		try {
			const activity = await waterfall.call(ctx, "workspace/session-activity", { sessionId }, () => Promise.resolve([]));
			return hasBlockingActivity(activity);
		} catch {
			return false;
		}
	};
	/** 排一个活动门定时器：到点确认空闲才推这一帧 */
	const scheduleCompletionNotify = (sessionId, event) => {
		const prev = notifyActivityTimers.get(sessionId);
		if (prev !== void 0) clearTimeout(prev);
		notifyActivityTimers.set(sessionId, setTimeout(() => {
			notifyActivityTimers.delete(sessionId);
			(async () => {
				if (await sessionHasRunningWork(sessionId)) return;
				const frame = reduceNotifyFrame(event);
				if (frame) pushNotifyFrame(withSessionId(frame, sessionId));
			})();
		}, NOTIFY_ACTIVITY_DELAY_MS));
	};
	let activePetId = "";
	const lastWhisperAt = new Map();
	// 三层记忆：性格 / 对话 / 信息 各一个文件（设计见 D:\DP\插件\文档\记忆分层改造-设计文档.md）
	// 本处只读写「对话」这一层（dialogue.json）；persona.json / info.json 不在此触碰。
	// 变量名保留 memoryPath（历史原因），新代码一律把它当对话层文件路径用。
	const memoryDir = join(dshHome, "dsh-chatting-pet", "voice", "memory");
	const memoryPath = join(memoryDir, "dialogue.json");
	/** 自生长性格层：persona.json（只读写 grown，preset 原值保留不动） */
	const personaPath = join(memoryDir, "persona.json");
	const infoPath = join(memoryDir, "info.json");     // ← 新增：桌面观察 + B站记录（L3）

	// ============ 第四层：knowledge.json（搜索 → 学习；独立文件，不走 withMemoryLock）============
	// 只读写 knowledge.json；与 dialogue/persona/info 三层解耦，故无死锁风险。
	const knowledgePath = join(memoryDir, "knowledge.json");
	let knowledgeCache = { version: 1, items: [] };
	let knowledgeDirty = false;

	/** 本地日期键 YYYY-MM-DD（按本机时区，用于每日重置；避免 toISOString 的 UTC 偏移） */
	const localDayKey = (d) => {
		const dt = d instanceof Date ? d : new Date();
		return dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0") + "-" + String(dt.getDate()).padStart(2, "0");
	};

	/** 读 knowledge.json（同步，失败→空） */
	const readKnowledgeSync = () => {
		try {
			const raw = readFileSync(knowledgePath, "utf8");
			const p = JSON.parse(raw);
			if (p && Array.isArray(p.items)) return { version: 1, items: p.items };
		} catch (_) {}
		return { version: 1, items: [] };
	};

	/** 写 knowledge.json（同步） */
	const writeKnowledgeSync = (data) => {
		try {
			mkdirSync(memoryDir, { recursive: true });
			writeFileSync(knowledgePath, JSON.stringify(data, null, 2), "utf8");
			knowledgeCache = data;
			knowledgeDirty = false;
			return true;
		} catch (e) {
			console.warn("[dsh-pet] knowledge.json 写入失败: " + (e && e.message ? e.message : String(e)));
			return false;
		}
	};

	/** 时效类型 */
	const KNOW_KIND = { INSTANT: "instant", SHORT: "short", LONG: "long" };
	/** 各类过期毫秒 */
	const KNOW_TTL = {
		instant: 60 * 60 * 1000,        // 1 小时
		short: 7 * 24 * 3600 * 1000,    // 7 天
		long: 0                          // 0 = 不过期（靠 supersededBy 替换）
	};

	/**
	 * 判定一次查询的时效类型。
	 * 含时效词 → instant；含近期词 → short；其余 → long。
	 */
	const kindOfQuery = (q) => {
		const s = String(q || "");
		// ⭐ 天然时效性话题：天气/行情/赛事/热搜，即使没说「今天」也会过期
		if (/(天气|气温|几度|下雨|下雪|台风|空气质量|雾霾|股价|股票|涨了跌|大盘|基金|汇率|油价|金价|比分|赛程|积分榜|热搜|票房)/.test(s)) return KNOW_KIND.INSTANT;
		if (/(今天|明天|后天|现在|此刻|最新|实时|今日|本周|这周)/.test(s)) return KNOW_KIND.INSTANT;
		if (/(最近|这几天|近期|上周|本月|进展|动态|新闻)/.test(s)) return KNOW_KIND.SHORT;
		return KNOW_KIND.LONG;
	};

	/** 条目是否仍然有效（未过期 + 未被替换） */
	const isFresh = (item, now) => {
		if (!item) return false;
		if (item.supersededBy) return false;                                                       // 已被更好版本替换
		if (item.expiresAt && Number(item.expiresAt) > 0 && Number(item.expiresAt) <= now) return false; // 过期
		return true;
	};

	/** 新条目工厂 */
	const makeKnowledgeItem = (topic, fact, kind, source, url, extra) => {
		const now = Date.now();
		const ttl = KNOW_TTL[kind] || 0;
		return {
			id: "k-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 7),
			topic: String(topic || "").slice(0, 60),
			fact: String(fact || "").slice(0, 600),
			kind,
			source: String(source || ""),
			url: String(url || "").slice(0, 300),
			fetchedAt: now,
			expiresAt: ttl > 0 ? now + ttl : 0,
			version: 1,
			supersededBy: null,
			supersededAt: 0,
			hits: 0,
			lastUsed: 0,
			...(extra && typeof extra === "object" ? extra : {})
		};
	};

	/** 归档同 topic 的旧版本（长期知识替换，不遗忘——保留 supersededBy 链） */
	const supersedeSameTopic = (items, topic, newId) => {
		const now = Date.now();
		for (const it of items) {
			if (it && it.topic === topic && it.id !== newId && !it.supersededBy) {
				it.supersededBy = newId;
				it.supersededAt = now;
			}
		}
	};

	const BAIDU_URL = "https://qianfan.baidubce.com/v2/ai_search/chat/completions";
	const TAVILY_URL = "https://api.tavily.com/search";

	/**
	 * ⭐ 2026-12-14：搜索 API Key 走 DSH 凭证体系（不再硬编码）。
	 * 从 ctx.credentials.resolve(credentialRef(name)) 读；读不到返回 ""。
	 */
	const resolveCredValue = async (name) => {
		try {
			const rc = await ctx.credentials.resolve(credentialRef(name));
			const v = rc && typeof rc.value === "string" ? rc.value.trim() : "";
			return v;
		} catch (_) {
			return "";
		}
	};

	/** 候选 ref 名（先查专用名，再回退常见名） */
	const BAIDU_KEY_REFS = ["BAIDU_SEARCH_API_KEY", "QIANFAN_API_KEY", "BAIDU_API_KEY"];
	const TAVILY_KEY_REFS = ["TAVILY_API_KEY"];

	/** 百度千帆搜索 → 归一化 [{title,url,snippet,date,score}] */
	const searchBaidu = async (query, maxResults) => {
		try {
			// ⭐ 2026-12-14：key 走凭证体系读（不再硬编码）
			let key = "";
			for (const r of BAIDU_KEY_REFS) {
				key = await resolveCredValue(r);
				if (key) break;
			}
			if (!key) return { ok: false, reason: "credential-missing", sources: [] };
			const resp = await fetch(BAIDU_URL, {
				method: "POST",
				headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
				body: JSON.stringify({ messages: [{ role: "user", content: String(query) }], search_source: "baidu_search_v2" }),
				signal: AbortSignal.timeout(20000)
			});
			if (!resp.ok) return { ok: false, reason: "http-" + resp.status, sources: [] };
			const j = await resp.json();
			const refs = Array.isArray(j && j.references) ? j.references : [];
			const sources = refs.slice(0, maxResults || 3).map((r) => ({
				title: String(r.title || "").slice(0, 120),
				url: String(r.url || "").slice(0, 300),
				snippet: String(r.content || r.snippet || "").slice(0, 800),
				date: String(r.date || ""),
				score: Number(r.rerank_score) || 0
			}));
			return { ok: true, sources };
		} catch (e) {
			return { ok: false, reason: "error:" + (e && e.message ? e.message : String(e)), sources: [] };
		}
	};

	/** Tavily 搜索 → 归一化 */
	const searchTavily = async (query, maxResults) => {
		try {
			let key = "";
			for (const r of TAVILY_KEY_REFS) {
				key = await resolveCredValue(r);
				if (key) break;
			}
			if (!key) return { ok: false, reason: "credential-missing", sources: [] };
			const resp = await fetch(TAVILY_URL, {
				method: "POST",
				headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
				body: JSON.stringify({ query: String(query), max_results: maxResults || 3, include_answer: true }),
				signal: AbortSignal.timeout(20000)
			});
			if (!resp.ok) return { ok: false, reason: "http-" + resp.status, sources: [] };
			const j = await resp.json();
			const arr = Array.isArray(j && j.results) ? j.results : [];
			const sources = arr.slice(0, maxResults || 3).map((r) => ({
				title: String(r.title || "").slice(0, 120),
				url: String(r.url || "").slice(0, 300),
				snippet: String(r.content || "").slice(0, 800),
				date: "",
				score: Number(r.score) || 0
			}));
			return { ok: true, sources, answer: typeof j.answer === "string" ? j.answer : "" };
		} catch (e) {
			return { ok: false, reason: "error:" + (e && e.message ? e.message : String(e)), sources: [] };
		}
	};

	/** 配额状态：百度 50 / Tavily 50，每日重置（防 bug 烧钱的硬顶） */
	let quotaState = { day: "", baidu: 0, tavily: 0 };

	/** 统一搜索：中文→百度，纯英文→Tavily，失败→降级；含配额检查 */
	const searchWeb = async (query, maxResults) => {
		const todayKey = localDayKey();
		if (!quotaState.day || quotaState.day !== todayKey) {
			quotaState = { day: todayKey, baidu: 0, tavily: 0 };
		}
		const hasCJK = /[\u4e00-\u9fa5]/.test(String(query));
		const preferBaidu = hasCJK;
		const tryBaidu = async () => {
			if (quotaState.baidu >= 50) return { ok: false, reason: "quota", sources: [] };
			quotaState.baidu += 1;
			return await searchBaidu(query, maxResults);
		};
		const tryTavily = async () => {
			if (quotaState.tavily >= 50) return { ok: false, reason: "quota", sources: [] };
			quotaState.tavily += 1;
			return await searchTavily(query, maxResults);
		};
		if (preferBaidu) {
			const r = await tryBaidu();
			if (r.ok && r.sources.length) return r;
			return await tryTavily();
		}
		const r2 = await tryTavily();
		if (r2.ok && r2.sources.length) return r2;
		return await tryBaidu();
	};

	/** 从 knowledge.json 检索与 query 相关的**有效**条目（bigram 重叠打分） */
	const findKnowledge = (query, limit) => {
		try {
			const now = Date.now();
			const qb = bigramsOfText(String(query || "")).filter((b) => b.trim().length > 0);
			if (!qb.length) return [];
			const k = readKnowledgeSync();
			const scored = [];
			for (const it of k.items) {
				if (!isFresh(it, now)) continue;
				const tb = bigramsOfText((it.topic || "") + " " + (it.fact || ""));
				if (!tb.length) continue;
				let ov = 0;
				for (const b of qb) if (tb.indexOf(b) >= 0) ov += 1;
				if (ov > 0) scored.push({ it, s: ov / Math.max(1, qb.length) + (Number(it.hits) || 0) * 0.01 });
			}
			scored.sort((a, b) => b.s - a.s);
			return scored.slice(0, limit || 3).map((x) => x.it);
		} catch (_) {
			return [];
		}
	};

	/** 把「实际被引用的」知识写入 knowledge.json（去重 + 长期替换 + 超限裁剪）
	 *  ⭐ 2026-12-14：新增第 6 参 opts.overwrite —— 同 topic 只保留最新 1 条。
	 *  只给「今日新闻」这类**瞬时覆盖**知识用；用户查询（对话学习）必须保持累积，不传此参。 */
	const learnKnowledge = (topic, fact, kind, source, url, opts) => {
		try {
			// ⭐ 最底层防线：模板主题不存
			const _t = String(topic || "").trim();
			if (!_t) return;
			if (_t.indexOf("【") === 0) return;
			if (/(【你脑子里的记忆】|【可聊的素材】|【执行结果】|【系统素材】|【桌面观察】|【当前桌面|【任务完成】|【今天你注意到的事】)/.test(_t)) return;
			if (!topic || !fact) return;
			const k = readKnowledgeSync();
			const now = Date.now();
			// ⭐ 2026-12-14：覆盖模式 —— 同 topic 的旧条目全部删除（用于「今日新闻」这类瞬时知识）
			if (opts && opts.overwrite === true) {
				const before = k.items.length;
				k.items = k.items.filter((x) => !x || x.topic !== topic);
				if (k.items.length < before) {
					console.log("[dsh-pet] knowledge 覆盖: 删除 " + (before - k.items.length) + " 条旧「" + topic + "」");
				}
			}
			// 同 topic 且 fact 完全相同 → 只 +hits，不新增
			const same = k.items.find((x) => x && x.topic === topic && x.fact === fact);
			if (same) {
				same.hits = (Number(same.hits) || 0) + 1;
				same.lastUsed = now;
				if (same.expiresAt && Number(same.expiresAt) <= now) same.expiresAt = now + (KNOW_TTL[same.kind] || 0);
				writeKnowledgeSync(k);
				return;
			}
			const item = makeKnowledgeItem(topic, fact, kind, source, url);
			// ⭐ 先做「被更好版本替换」（长期知识），再做超限裁剪 —— 替换优先于超限删除
			if (kind === KNOW_KIND.LONG) supersedeSameTopic(k.items, topic, item.id);
			k.items.push(item);
			// 上限保护 300：① 先丢已被替换的旧版本 ② 再丢最久未用的
			if (k.items.length > 300) {
				const over = k.items.length - 300;
				const drop = new Set();
				const superseded = k.items.filter((x) => x && x.supersededBy)
					.sort((a, b) => (Number(a.supersededAt) || 0) - (Number(b.supersededAt) || 0));
				for (const x of superseded) { if (drop.size >= over) break; drop.add(x.id); }
				if (drop.size < over) {
					const rest = k.items.filter((x) => !drop.has(x.id))
						.sort((a, b) => (Number(a.lastUsed) || Number(a.fetchedAt) || 0) - (Number(b.lastUsed) || Number(b.fetchedAt) || 0));
					for (const x of rest) { if (drop.size >= over) break; drop.add(x.id); }
				}
				k.items = k.items.filter((x) => !drop.has(x.id));
			}
			writeKnowledgeSync(k);
		} catch (e) {
			console.warn("[dsh-pet] learnKnowledge 失败: " + (e && e.message ? e.message : String(e)));
		}
	};

	/** 生成注入 system prompt 的知识块 */
	const knowledgeBlock = (query) => {
		try {
			const items = findKnowledge(query, 3);
			if (!items.length) return "";
			const lines = ["【你知道的】"];
			for (const it of items) lines.push("- " + String(it.topic) + "：" + String(it.fact).slice(0, 200));
			return lines.join("\n");
		} catch (_) {
			return "";
		}
	};

	// ---- 当前对话查询（chatWithPet 在调用 petSystemPrompt 前后同步设置/清空；碎碎念恒为空 → 零回归）----
	let currentChatQuery = "";

	// ---- 每日见闻 + 疑问搜索 调度状态 ----
	let newsPlan = null;            // { day, slots: [t1,t2,t3], done: [bool,bool,bool] }
	let lastKnownNews = "";         // 每日见闻内容，供碎碎念用
	let doubtSearchCount = 0;       // 今日疑问搜索次数
	let doubtDay = "";
	const lastDoubtAt = {};         // topic → 上次搜索时间

	/** 每日见闻时段窗口（本地小时，左闭右开） */
	const NEWS_WINDOWS = [[8, 11], [11, 14], [17, 20]];
	/** 每日见闻计划：3 个窗口内各随机一个时刻；新的一天创建时做「只补最近 1 次」补偿 */
	const ensureNewsPlan = () => {
		const todayKey = localDayKey();
		if (newsPlan && newsPlan.day === todayKey) return newsPlan;
		const now = Date.now();
		const slots = NEWS_WINDOWS.map(([h1, h2]) => {
			const d = new Date();
			d.setHours(h1, 0, 0, 0);
			const start = d.getTime();
			const span = (h2 - h1) * 3600 * 1000;
			return start + Math.floor(Math.random() * span);
		});
		const done = [false, false, false];
		// 错过补偿：若启动时已有多个窗口过期，只补「最近错过的 1 次」，其余标记跳过
		const overdue = [];
		for (let i = 0; i < slots.length; i++) if (now >= slots[i]) overdue.push(i);
		if (overdue.length > 1) {
			for (let k = 0; k < overdue.length - 1; k++) done[overdue[k]] = true;
		}
		newsPlan = { day: todayKey, slots, done };
		return newsPlan;
	};

	/**
	 * ⭐ 2026-12-14：把搜索结果正文总结成一段有意义的新闻摘要。
	 *
	 * 为什么要有：原来直接存「标题串」（"标题A；标题B；标题C"），
	 *   既不是知识，又因为 fact 每次顺序不同而不断新建重复条目（11 条垃圾）。
	 *
	 * 失败返回 ""（调用方按「不存」处理）—— ⭐ 宁可不存，也不存垃圾。
	 */
	const summarizeNews = async (material) => {
		try {
			const llm = ctx.llm;
			if (!llm || typeof llm.stream !== "function") return "";
			const cfg = readAllConfig(configPaths);
			const found = findPetInstance(cfg, "main");
			if (!found) return "";
			const candidates = modelCandidates(ctx, configuredModel(found.conf, "whisperModel"));
			if (candidates.length === 0) return "";
			const prompt = "下面是今天的几条新闻搜索结果（含正文片段）。\n\n"
				+ material + "\n\n"
				+ "【任务】用中文总结成一段话（80-150 字），说清今天发生了哪几件重要的事。\n"
				+ "要求：\n"
				+ "- 直接给摘要，不要「今天新闻如下」这类开场\n"
				+ "- 挑最重要的 2-3 件事，不要罗列所有标题\n"
				+ "- 不要编造搜索结果里没有的信息\n"
				+ "- 不要用 markdown、不要分点";
			for (const sel of candidates) {
				try {
					const deadline = AbortSignal.timeout(30000);
					const supportsOff = await supportsReasoningOff(ctx, sel.provider, sel.model);
					const options = {
						provider: sel.provider,
						model: sel.model,
						...petSessionField(sel.provider),
						messages: [createUserMessage({
							content: [{ type: "text", text: prompt }],
							source: { kind: "user" }
						})],
						system: "你是一个只做摘要的助手。",
						temperature: 0.7,
						...supportsOff ? { reasoningEffort: ReasoningEffortId("off") } : {},
						signal: deadline
					};
					const assembler = new BlockAssembler();
					for await (const chunk of llm.stream(options)) assembler.push(chunk);
					const out = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("").trim();
					if (out) return out;
				} catch (_) { continue; }
			}
			return "";
		} catch (e) {
			console.warn("[dsh-pet] summarizeNews 异常: " + (e && e.message ? e.message : String(e)));
			return "";
		}
	};

	/** 跑一次每日见闻搜索 */
	const runDailyNews = async () => {
		try {
			const r = await searchWeb("今天的国内外重要新闻", 3);
			console.log("[dsh-pet] 每日见闻搜索: ok=" + r.ok + " reason=" + (r.reason || "-") + " sources=" + (r.sources ? r.sources.length : 0));
			if (!r.ok || !r.sources.length) return;
			// ⭐ 2026-12-14：用正文总结，不再存标题串
			const material = r.sources
				.map((s, i) => (i + 1) + ". " + String(s.title || "") + "：" + String(s.snippet || "").slice(0, 400))
				.filter((x) => x.length > 10)
				.join("\n");
			if (!material) return;
			const summary = await summarizeNews(material);
			if (!summary) {
				console.warn("[dsh-pet] 每日见闻总结失败，本轮不写知识");
				return;   // ⭐ 宁可不存，不存垃圾
			}
			lastKnownNews = summary.slice(0, 200);
			// ⭐ 覆盖式写入（同 topic 只保留最新 1 条）
			learnKnowledge("今日新闻", summary.slice(0, 300), KNOW_KIND.INSTANT, "baidu-qianfan", r.sources[0].url || "", { overwrite: true });
			console.log("[dsh-pet] 每日见闻已更新: " + lastKnownNews.slice(0, 60));
		} catch (e) {
			console.warn("[dsh-pet] 每日见闻失败: " + (e && e.message ? e.message : String(e)));
		}
	};

	/** tick 调用：到点则搜（一次 tick 最多触发 1 次，用 fired 局部计数器） */
	const tickNews = () => {
		try {
			const plan = ensureNewsPlan();
			const now = Date.now();
			let fired = 0;
			for (let i = 0; i < plan.slots.length; i++) {
				if (plan.done[i]) continue;
				if (now >= plan.slots[i]) {
					plan.done[i] = true;
					fired += 1;
					console.log("[dsh-pet] 每日见闻触发 slot[" + i + "]");
					void runDailyNews().catch((e) => console.warn("[dsh-pet] runDailyNews 异常: " + (e && e.message ? e.message : String(e))));
					if (fired >= 1) break;
				}
			}
		} catch (e) {
			console.warn("[dsh-pet] tickNews 异常: " + (e && e.message ? e.message : String(e)));
		}
	};

	/**
	 * 判断「这次回复」是否暴露出「它其实不知道」。
	 * 不靠关键词匹配用户输入（词表必漏），而是看它自己说了什么。
	 * @param {string} reply 本轮 LLM 生成的回复
	 * @returns {{need:boolean|null, confidence:number, why:string}}
	 *   need=true  → 一定搜
	 *   need=false → 一定不搜
	 *   need=null  → 中间地带，调用方再问 LLM
	 */
	const judgeByReply = (reply) => {
		const s = String(reply || "").trim();
		if (!s) return { need: null, confidence: 0, why: "empty" };
		// ① 强信号：明确承认不知道 / 看不到 / 没能力（必须是完整短语，避免「就确定了」误匹配）
		if (/(我不知道|我不清楚|我不了解|我不确定|我没法确定|我不太确定|我确定不了|我查不到|我搜不到|查不到|搜不到|看不到|没有联网|没联网|我这儿没有|我这儿查不|答不上来|帮不了你|干不了这活|干不了|瞎编一个|瞎编|瞎蒙|凭空猜|没法查|不具备[这那个]个?能力)/.test(s)) {
			return { need: true, confidence: 0.95, why: "llm-confessed-unknown" };
		}
		// ② 强信号：它在反问你要信息（缺上下文）
		if (/(你告诉我|你说一下|给个提示|在哪个城市|你那边|你用的是)/.test(s) && s.length < 140) {
			return { need: true, confidence: 0.6, why: "llm-asks-user" };
		}
		// ③ 在讲解 / 明确下结论 → 自信，不搜
		const isExplaining = /(说白了|也就是说|就是说|其实是|简单说|可以想成|打个比方|就像|好比|举个例子|本质上是|就确定了|确定了|肯定是|一定是)/.test(s);
		if (isExplaining) return { need: false, confidence: 0.8, why: "confident-explaining" };
		// ④ 有具体数值/单位（哪怕很短，如「明天 8-14℃」）→ 它知道，不搜
		const hasConcrete = /[0-9０-９]|℃|度|元|块|公里|千米|米|小时|分钟/.test(s);
		if (hasConcrete) return { need: false, confidence: 0.8, why: "confident-concrete" };
		// ⑤ 够长且无上述特征 → 倾向于知道
		if (s.length > 100) return { need: false, confidence: 0.6, why: "confident-long" };
		// ⑥ 欲言又止 / 迟疑（真正的中间地带）→ 交给 LLM 再判
		if (/(……|这个嘛|那个嘛|呃|唔)/.test(s) && s.length < 40) {
			return { need: null, confidence: 0, why: "ambiguous-hesitate" };
		}
		// ⑦ 太短的闲聊/应声 → 直接判 false，不调 LLM（省钱）
		if (s.length < 15) return { need: false, confidence: 0.7, why: "too-short-chat" };
		// ⑧ 真正的中间地带
		return { need: null, confidence: 0, why: "ambiguous" };
	};

	/**
	 * 中间地带：直接问 LLM「这句话需要查实时信息吗」。
	 * 只在 judgeByReply 返回 need===null 时调用（约 10-20% 的对话），控成本。
	 * 失败 → 返回 false（保守不搜）。
	 * 调用范式逐字照抄 tagMessageByLLM（readAllConfig → findPetInstance → configuredModel → modelCandidates）。
	 */
	const askLLMNeedSearch = async (text) => {
		const src = String(text || "").trim();
		if (src.length < 2) return false;
		try {
			const llm = ctx.llm;
			if (!llm || typeof llm.stream !== "function") return false;
			const cfg = readAllConfig(configPaths);
			const found = findPetInstance(cfg, "main");
			if (!found) return false;
			const candidates = modelCandidates(ctx, configuredModel(found.conf, "whisperModel"));
			if (!candidates.length) return false;
			const prompt = "判断下面这句话，是否需要联网查实时/最新信息才能答好。\n"
				+ "只输出 JSON：{\"need\":true} 或 {\"need\":false}\n\n"
				+ "例子：\n" + "「明天穿什么」→ {\"need\":true}\n" + "「你好呀」→ {\"need\":false}\n"
				+ "「黑洞是什么」→ {\"need\":true}\n" + "「你说什么」→ {\"need\":false}\n\n"
				+ "这句话：" + src.slice(0, 200);
			for (const sel of candidates) {
				try {
					const deadline = AbortSignal.timeout(15000);
					const supportsOff = await supportsReasoningOff(ctx, sel.provider, sel.model);
					const options = {
						provider: sel.provider,
						model: sel.model,
						...petSessionField(sel.provider),
						messages: [createUserMessage({
							content: [{ type: "text", text: prompt }],
							source: { kind: "user" }
						})],
						system: "你是一个只输出 JSON 的判定器，不要解释。",
						temperature: 0.1,
						...supportsOff ? { reasoningEffort: ReasoningEffortId("off") } : {},
						signal: deadline
					};
					const assembler = new BlockAssembler();
					for await (const chunk of llm.stream(options)) assembler.push(chunk);
					const out = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("");
					const m = out.match(/\{[\s\S]*\}/);
					if (!m) continue;
					const j = JSON.parse(m[0]);
					return j && j.need === true;
				} catch (_) { continue; }
			}
			return false;
		} catch (_) {
			return false;
		}
	};

	/** 「我帮你去查一下～」说完后，结果至少停这么久再覆盖（毫秒）。
	 *  搜索引擎可能 1 秒就返回，若不刻意等待，前一句会被瞬间覆盖、用户看不到。
	 *  2.5 秒 ≈ 一句短语音的时长（语音关着时也够看清文字）。 */
	const MIN_SAY_GAP_MS = 2500;

	/** 查完再润色重说（3b：用 LLM 润色，不直接贴搜索片段） */
	const searchAndRetell = async (petId, query, found, history) => {
		try {
			const qStr = String(query || "").trim();
			// ⭐ 最后一道闸：模板/空查询绝不搜、绝不存
			if (!qStr || qStr.indexOf("【") === 0) return;
			if (/(【你脑子里的记忆】|【可聊的素材】|【执行结果】|【系统素材】|【桌面观察】|【当前桌面|【任务完成】|【今天你注意到的事】)/.test(qStr)) return;
			// ① 先说「我帮你去查一下」（固定文案，不耗 LLM）
			state.writePet(petId, "say", { text: "我帮你去查一下～" });
			const saidAt = Date.now();

			// ② 搜
			const r = await searchWeb(query, 3);
			if (!r.ok || !r.sources.length) {
				// 保证「我帮你去查一下～」至少显示 MIN_SAY_GAP_MS，避免被瞬间覆盖
				const gap0 = MIN_SAY_GAP_MS - (Date.now() - saidAt);
				if (gap0 > 0) await new Promise((res) => setTimeout(res, gap0));
				state.writePet(petId, "say", { text: "没查到，可能是网络或者我这儿搜不了，你自己瞄一眼？" });
				return;
			}

			// ③ 把搜索结果拼成一段材料
			const material = r.sources.map((s, i) => (i + 1) + ". " + (s.title || "") + "：" + (s.snippet || "").slice(0, 200)).join("\n");

			// ④ 再调一次 LLM 润色（3b）
			const llm = ctx.llm;
			let finalText = "";
			if (llm && typeof llm.stream === "function") {
				try {
					const candidates = modelCandidates(ctx, configuredModel(found.conf, "chatModel"));
					for (const sel of candidates) {
						try {
							const deadline = AbortSignal.timeout(30000);
							const supportsOff = await supportsReasoningOff(ctx, sel.provider, sel.model);
							const sys = petSystemPrompt(found) + "\n\n【你刚查到的资料】\n" + material
								+ "\n\n现在用你自己的口气、简短地把答案说给主人听（2-3 句，别念资料，别说「根据资料」）。";
							const hist = Array.isArray(history) ? history.slice(-6).map((m) => m.role === "user"
								? createUserMessage({ content: [{ type: "text", text: String(m.content || "") }], source: { kind: "user" } })
								: createAssistantMessage({ content: [{ type: "text", text: String(m.content || "") }], source: { provider: sel.provider, model: sel.model } })) : [];
							const options = {
								provider: sel.provider,
								model: sel.model,
								...petSessionField(sel.provider),
								messages: [...hist, createUserMessage({ content: [{ type: "text", text: String(query) }], source: { kind: "user" } })],
								system: sys,
								temperature: 1,
								...supportsOff ? { reasoningEffort: ReasoningEffortId("off") } : {},
								signal: deadline
							};
							const assembler = new BlockAssembler();
							for await (const chunk of llm.stream(options)) assembler.push(chunk);
							const out = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("");
							if (out && out.trim()) { finalText = out.trim(); break; }
						} catch (_) { continue; }
					}
				} catch (_) {}
			}
			// ⑤ 兜底：润色失败就直接用片段（不能空着）
			if (!finalText) finalText = "查到了：" + (r.sources[0].snippet || r.sources[0].title || "").slice(0, 100);

			// ⑥ 说出结果（保证「我帮你去查一下～」至少显示 MIN_SAY_GAP_MS，避免被瞬间覆盖）
			const gap = MIN_SAY_GAP_MS - (Date.now() - saidAt);
			if (gap > 0) await new Promise((res) => setTimeout(res, gap));
			state.writePet(petId, "say", { text: finalText });

			// ⑦ 写进 knowledge（下次不用再搜）
			learnKnowledge(query.slice(0, 40), (r.sources[0].snippet || r.sources[0].title || "").slice(0, 300), kindOfQuery(query), "baidu-qianfan", r.sources[0].url || "");
		} catch (e) {
			console.warn("[dsh-pet] searchAndRetell 失败: " + (e && e.message ? e.message : String(e)));
		}
	};
	/** 旧单文件对话记忆（迁移期兜底读取源） */
	const legacyDialoguePath = join(userRoot, "memory.json");
	// ---- 自生长性格：内存缓存（petSystemPrompt 是同步函数，必须读内存）----
	/** 已长成的性格特征（按 weight 降序，只含未归档的） */
	let grownTraits = [];
	/** 对主人的认识 */
	let grownPrefs = [];
	/** persona.json 内存副本（preset + grown 全量，写回时用） */
	let personaCache = null;
	/** 提取超时（ms）：与 whisper 同一量级，30s 足够一屏 JSON */
	const PERSONA_EXTRACT_TIMEOUT_MS = 3e4;
	/** 读 persona.json → 填充内存缓存。文件不存在/损坏 → 空缓存（不抛） */
	const loadPersona = async () => {
		try {
			const raw = await readFile(personaPath, "utf8");
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object") {
				personaCache = parsed;
				const g = parsed.grown && typeof parsed.grown === "object" ? parsed.grown : {};
				grownTraits = Array.isArray(g.traits) ? g.traits.filter((t) => t && !t.archived) : [];
				grownPrefs = Array.isArray(g.preferences) ? g.preferences.filter((t) => t && !t.archived) : [];
				grownTraits.sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0));
				grownPrefs.sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0));
				return;
			}
		} catch { /* 不存在/损坏 → 空 */ }
		personaCache = {
			version: 1,
			preset: { source: "", id: "", name: "", text: "" },
			grown: { traits: [], preferences: [], lastInstantExtract: 0, lastDailyExtract: 0 }
		};
		grownTraits = [];
		grownPrefs = [];
	};
	/** 写回 persona.json 并刷新内存缓存 */
	const savePersona = async (next) => {
		try {
			await mkdir(memoryDir, { recursive: true });
			await writeFile(personaPath, JSON.stringify(next, null, 2), "utf8");
		} catch (e) {
			console.warn("[dsh-pet] persona.json 写入失败: " + (e && e.message ? e.message : String(e)));
			return;
		}
		personaCache = next;
		const g = next.grown || {};
		grownTraits = (Array.isArray(g.traits) ? g.traits.filter((t) => t && !t.archived) : [])
			.sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0));
		grownPrefs = (Array.isArray(g.preferences) ? g.preferences.filter((t) => t && !t.archived) : [])
			.sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0));
	};
	/**
	 * ⭐ 2026-12-13 一次性清理：preferences 里含模板文本的垃圾条目。
	 * 判据：knowledge.text 含「【」→ 一定是系统模板，不是主人答案。
	 * 返回清理条数（0 表示无需清理）
	 */
	const purgeJunkPreferences = async () => {
		try {
			if (!personaCache) return 0;
			const grown = personaCache.grown || {};
			const prefs = Array.isArray(grown.preferences) ? grown.preferences : [];
			const kept = prefs.filter((p) => {
				// ⭐ 2026-12-14：行为习惯类 preference 正文在顶层 text（无 knowledge.text），
				//   清理判据必须两处都看，否则把新写入的 habit 条目误删。
				const t = String((p && (p.text || (p.knowledge && p.knowledge.text))) || "");
				return t && t.indexOf("【") < 0;
			});
			if (kept.length === prefs.length) return 0;
			const next = JSON.parse(JSON.stringify(personaCache));
			next.grown = next.grown || {};
			next.grown.preferences = kept;
			await savePersona(next);
			console.log("[dsh-pet] 清理垃圾 preference: " + (prefs.length - kept.length) + " 条，剩 " + kept.length + " 条");
			return prefs.length - kept.length;
		} catch (e) {
			console.warn("[dsh-pet] 清理 preference 失败: " + (e && e.message ? e.message : String(e)));
			return 0;
		}
	};
	let chatQueue = Promise.resolve();
	/** bigram 分词（2 字滑窗，零依赖）：与顶层 bigramsOfText 同一实现，此处独立一份避免跨作用域依赖 */
	const bigramsOf = (text) => {
		const s = String(text || "").replace(/\s+/g, "");
		const out = [];
		for (let i = 0; i + 1 < s.length; i++) out.push(s.slice(i, i + 2));
		return out;
	};
	/** 重建某宠物的倒排索引：bigram → 消息下标数组 */
	const rebuildIndex = (messages) => {
		const inv = {};
		messages.forEach((m, idx) => {
			const bgs = Array.isArray(m.bigrams) && m.bigrams.length ? m.bigrams : bigramsOf(m.content);
			for (const bg of bgs) {
				if (!inv[bg]) inv[bg] = [];
				if (!inv[bg].includes(idx)) inv[bg].push(idx);
			}
		});
		return inv;
	};
	/**
	 * 写对话记忆。入参兼容旧扁平结构 `{[entry]:{[petId]:{messages}}}`，
	 * 落盘成新格式 `{version:1, pets:{petId:{messages}}, index:{petId:{bigram:[idx]}}}`。
	 * 每条消息补 bigrams（若缺失），并重建倒排索引。
	 * 定义在 readMemory 之前（readMemory 的自愈迁移会调用它，避免 const 的 TDZ）。
	 */
	const writeMemory = async (mem) => {
		const pets = {};
		const index = {};
		const src = mem && typeof mem === "object" ? mem : {};
		for (const entry of Object.keys(src)) {
			// 跳过内部元字段（如 __index）——它们是 selectMemory 的运行时数据，不属于持久化结构
			if (entry.startsWith("__")) continue;
			const bucket = src[entry];
			if (!bucket || typeof bucket !== "object") continue;
			for (const petId of Object.keys(bucket)) {
				const conf = bucket[petId];
				if (!conf || !Array.isArray(conf.messages)) continue;
				const messages = conf.messages.map((m) => {
					const bgs = Array.isArray(m.bigrams) && m.bigrams.length ? m.bigrams : bigramsOf(m.content);
					const out = {
						role: typeof m.role === "string" ? m.role : "user",
						content: typeof m.content === "string" ? m.content : "",
						ts: Number(m.ts) || 0,
						bigrams: bgs,
						tags: Array.isArray(m.tags) ? m.tags : [],
						importance: Number.isFinite(m.importance) ? m.importance : 0.5,
						accessCount: Number.isFinite(m.accessCount) ? m.accessCount : 0,
						lastAccess: Number(m.lastAccess) || Number(m.ts) || 0
					};
					// 保留来源标记（碎碎念 kind:"whisper"）——不保留则写盘即丢，记忆里分不清对话/碎碎念
					if (typeof m.kind === "string" && m.kind) out.kind = m.kind;
					// 标签来源标记：'llm' = LLM 打标（新）；缺省/其他 = 旧规则产物或未打标（可被后台回补）
					if (typeof m.tagsBy === "string" && m.tagsBy) out.tagsBy = m.tagsBy;
					return out;
				});
				pets[petId] = { messages };
				index[petId] = rebuildIndex(messages);
			}
		}
		await mkdir(memoryDir, { recursive: true });
		await writeFile(memoryPath, JSON.stringify({ version: 1, pets, index }, null, 2), "utf8");
	};
	/**
	 * 读对话记忆。内部统一成旧调用方能用的扁平结构 `{ [entry]: { [petId]: { messages } } }`
	 * （dialogue.json 的 pets 是扁平的 `{petId:{messages}}`，这里包一层 entry='main'）。
	 * 文件不存在 → 空；损坏 → 备份 + 重建空（与原行为一致）。
	 * 自愈迁移：dialogue.json 不存在但旧 memory.json 有数据 → 读旧文件并立即写回新格式（只做一次）。
	 */
	const readMemory = async () => {
		let raw;
		try {
			raw = await readFile(memoryPath, "utf8");
		} catch {
			// dialogue.json 不存在 → 尝试从旧单文件迁移一次（自愈，只做一次）
			try {
				const legacyRaw = await readFile(legacyDialoguePath, "utf8");
				const legacy = JSON.parse(legacyRaw);
				if (legacy && typeof legacy === "object") {
					await writeMemory(legacy);
					return legacy;
				}
			} catch {}
			return {};
		}
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object") throw new Error("not an object");
			// 新格式：{version, pets, index}
			if (parsed.pets && typeof parsed.pets === "object") {
				// 同时带出倒排索引（检索用）：挂在 __index 上，与 pets 结构分开，避免污染 entry 遍历。
				// 索引里存的是**全量 messages 下标**；selectMemory 会过滤掉保底窗口内的部分。
				return {
					main: parsed.pets,
					__index: parsed.index && typeof parsed.index === "object" ? parsed.index : {}
				};
			}
			// 兼容旧格式（{entry:{petId:{messages}}}）——迁移期可能读到旧文件
			return parsed;
		} catch (e) {
			console.error(`dsh-pet: 记忆文件损坏已备份（对话将从头开始）：${memoryPath}（${e instanceof Error ? e.message : String(e)}）`);
			try {
				await mkdir(memoryDir, { recursive: true });
				await writeFile(`${memoryPath}.bak-${Date.now()}`, raw, "utf8");
			} catch {}
			return {};
		}
	};
	/** 把一次读写封进串行队列（同进程内防交错），返回 fn 的结果 */
	const withMemoryLock = (fn) => {
		const run = chatQueue.then(fn, fn);
		chatQueue = run.then(() => void 0, () => void 0);
		return run;
	};
	/** 某宠物的最终人设 system：**实例级** `pets[].whisperPrompt` 优先，没写回落到所属条目
	*  （写在该条目 `pets` 里的实例 → 那个条目；主配置的实例 → `main`）的 whisperPrompt（合并器已填默认）。
	*  拼装本身在 ./persona（纯函数、有单测）：人设正文 + 一句名字声明（name，缺失已按 id）+ 一行时间背景
	*  （日期/星期/时刻/时段/工作日或周末/节日）——碎碎念与对话共用同一份拼装。
	*  时间每次现算（这里传 new Date()），所以拿到的永远是**当前**时刻，不需要额外的刷新机制。
	*
	*  收 `findPetInstance` 的**命中结果**而不是 `(petId, cfg)`：两个调用方都已经解析过了，这里再查一次
	*  只会多出一处"查不到就兜底 main"的不可达分支。 */
	/** 把内存里的自生长性格拼成一段文字（最多 8 条 trait + 3 条 preference，按 weight 降序）。空 → "" */
	const grownBlock = () => {
		const lines = [];
		// ⭐ 2026-12-14：过滤空文本（防御历史脏数据 + 修「对主人的认识」渲染成空行）。
		//    ⚠️ 关键：preferences 里的 processMemory 条目**没有顶层 text**，正文在 x.knowledge.text
		//    （见 captureAskAnswer / 提问计数两处写入）。旧代码一律取 x.text，取到 undefined →
		//    渲染出一行只有项目符号的空行（现场表现「（对主人的认识）- 」）。
		//    所以这里取「顶层 text 优先，回退 knowledge.text」，两个来源都空才丢弃。
		//    只过滤空值，不改结构与顺序，现有 traits 一字不动。
		const textOf = (x) => {
			const direct = String((x && x.text) || "").trim();
			if (direct) return direct;
			const k = x && x.knowledge;
			return String((k && k.text) || "").trim();
		};
		const t = grownTraits.filter((x) => x && String(x.text || "").trim()).slice(0, 8);
		const p = grownPrefs.filter((x) => x && textOf(x)).slice(0, 3);
		if (t.length) {
			lines.push("【你从相处中养成的样子】");
			for (const x of t) lines.push("- " + String(x.text || ""));
		}
		if (p.length) {
			if (!t.length) lines.push("【你从相处中养成的样子】");
			lines.push("（对主人的认识）");
			// ⭐ 同上：preferences 正文在 knowledge.text，渲染也要走 textOf，否则又是空项目符号
			for (const x of p) lines.push("- " + textOf(x));
		}
		return lines.join("\n");
	};
	/**
	 * L4：把当前生效的人设（petPersona 的结果）同步进 persona.json 的 preset。
	 *
	 * 方案 C：persona.preset 是**权威副本**，但源头仍然是 whisperPrompt——
	 * 每次启动（或首次加载）都对比一次，有变化就写回 persona.json。
	 * 这样：① 性格层自包含（有完整人设）② 前端改人设下次启动自动同步 ③ 前端不改就完全不变。
	 *
	 * 任何异常只记日志，不抛（不能因为同步失败影响启动）。
	 * @param found findPetInstance 的结果（用于读 whisperPrompt / name）
	 */
	const syncPresetFromConfig = async (found) => {
		try {
			if (!found || !personaCache) return;
			const current = String(petPersona(found.conf, found.pet) || "").trim();
			const name = String(found.pet?.name ?? "");
			const prev = personaCache.preset && typeof personaCache.preset === "object" ? personaCache.preset : {};
			const prevText = String(prev.text || "");
			// 人设和名字都没变 → 不写盘（避免每次启动都重写文件）
			if (prevText === current && String(prev.name || "") === name) return;
			const next = {
				...personaCache,
				preset: {
					source: "whisperPrompt",
					id: String(found.pet?.id ?? "main"),
					name,
					text: current
				}
			};
			await savePersona(next);
			console.log("[dsh-pet] 人设已同步进 persona.json（" + current.length + " 字，name=" + name + "）");
		} catch (e) {
			console.warn("[dsh-pet] persona preset 同步失败: " + (e && e.message ? e.message : String(e)));
		}
	};
	/**
	 * 桌面观察段（⭐ 2026-12-13 按 actor 分段）。
	 *
	 * 之前一律写「【主人刚才在用什么】」，导致桌宠自己刷B站时以为主人在刷
	 * （实测它答「我哪有B站账号，是你在刷」）。
	 * 现在按 observations[].actor 分「主人的」和「你自己的」两段；
	 * 历史数据无 actor → 归入 master（零回归）。
	 */
	const observationBlock = () => {
		try {
			const raw = readFileSync(infoPath, "utf8");
			const parsed = JSON.parse(raw);
			const list = parsed && Array.isArray(parsed.observations) ? parsed.observations : [];
			const now = Date.now();
			const DAY = 24 * 3600 * 1000;
			const recent = list.filter((o) => o && Number(o.ts) >= now - DAY).slice(-6);
			if (!recent.length) return "";
			const fmt = (o) => {
				const t = new Date(Number(o.ts) || now);
				const hh = String(t.getHours()).padStart(2, "0");
				const mm = String(t.getMinutes()).padStart(2, "0");
				const title = String(o.title || "").slice(0, 40);
				const proc = String(o.process || "").slice(0, 24);
				if (!title && !proc) return "";
				return "- " + hh + ":" + mm + " " + (title || "（未命名窗口）") + (proc ? "（" + proc + "）" : "");
			};
			const master = recent.filter((o) => o && o.actor !== "self").map(fmt).filter(Boolean);
			const self = recent.filter((o) => o && o.actor === "self").map(fmt).filter(Boolean);
			const out = [];
			if (master.length) out.push("【主人刚才在用什么】\n" + master.map((s) => s).join("\n"));
			if (self.length) out.push("【你自己刚才在做什么】\n" + self.map((s) => s).join("\n"));
			return out.join("\n");
		} catch (_) {
			return "";
		}
	};
	/**
	 * B站记录段（⭐ 2026-12-13 重写）。
	 *
	 * 数据源优先级：
	 *   ① emotion/bilibili/state.json 的 history[]  —— ⭐ 真实且持久（含完整 transcript）
	 *   ② info.json 的 biliPicks                      —— 兼容（当前无写入方，恒空）
	 *
	 * 背景：之前只读 info.biliPicks（恒空），导致桌宠永远不知道自己刷过B站，
	 * 用户问「你刷过吗」它答「我哪有B站账号」。而 bili-picks.json 用完即还原，也不可靠。
	 * 实测 state.json 的 at 是 **秒**（10 位），需 *1000 转毫秒再取本地日期。
	 */
	const biliBlock = () => {
		try {
			const today = localDayKey();
			const lines = [];

			// ① 主数据源：bilibili/state.json 的 history[]
			try {
				const statePath = join(PACKAGE_ROOT, "emotion", "bilibili", "state.json");
				const raw = readFileSync(statePath, "utf8");
				const st = JSON.parse(raw);
				const hist = st && Array.isArray(st.history) ? st.history : [];
				const todayHist = hist.filter((h) => {
					if (!h || !h.at) return false;
					const d = new Date(Number(h.at) * 1000);
					return localDayKey(d) === today;
				});
				for (const h of todayHist.slice(-5)) {
					const title = String(h.title || "").slice(0, 50);
					if (!title) continue;
					const tx = String(h.transcript || "").replace(/\s+/g, " ").slice(0, 180);
					lines.push("- 《" + title + "》" + (tx ? "（转录：" + tx + "）" : ""));
				}
			} catch (_) { /* 读不到就退下一个源 */ }

			// ② 兼容源：info.json 的 biliPicks / picks
			if (!lines.length) {
				try {
					const raw = readFileSync(infoPath, "utf8");
					const parsed = JSON.parse(raw);
					let picks = [];
					if (parsed && Array.isArray(parsed.biliPicks)) picks = parsed.biliPicks;
					else if (parsed && parsed.date === today && Array.isArray(parsed.picks)) picks = parsed.picks;
					for (const p of picks.slice(0, 3)) {
						if (!p || typeof p !== "object") continue;
						const title = String(p.title || "").slice(0, 50);
						if (!title) continue;
						const desc = String(p.desc || p.summary || "").slice(0, 200).replace(/\s+/g, " ");
						lines.push("- 《" + title + "》" + (desc ? "（" + desc + "）" : ""));
					}
				} catch (_) { /* ignore */ }
			}

			if (!lines.length) return "";
			return "【你今天在B站看到的东西】\n" + lines.join("\n");
		} catch (_) {
			return "";
		}
	};
	/**
	 * ⭐ 2026-12-14 第二批：刚播完的歌（供碎碎念说「反应」）。
	 *
	 * 机制**逐字照抄刷B站那一套**（用户原话：「反应是播放完后…和刷B站一样」）：
	 *   调度器 write music-now.json → POST/publishWhisper → 本块读到内容 → 调度器还原。
	 * 所以这里只负责「读」，不负责写/清。
	 *
	 * ⚠️ 日期必须匹配今天：文件若残留了昨天的内容，绝不能让它把昨天的歌当刚听完的说。
	 */
	const musicNowBlock = () => {
		try {
			const p = join(dshHome, "dsh-chatting-pet", "voice", "music-now.json");
			const d = JSON.parse(readFileSync(p, "utf8"));
			if (!d || d.date !== localDayKey() || !d.song || !d.song.name) return "";
			const s = d.song;
			let out = "【你刚听完的歌】《" + String(s.name).slice(0, 60) + "》"
				+ (s.singers ? "（" + String(s.singers).slice(0, 40) + "）" : "");
			if (s.lyricBrief) out += "\n歌词片段：" + String(s.lyricBrief).slice(0, 150);
			return out;
		} catch (_) {
			return "";
		}
	};
	/**
	 * B站是不是正在跑（跑的时候不能放歌：会污染录音/被当成在听视频）。
	 *
	 * ⚠️ helper 里的 autobrowseRuns 在宿主**不存在**（不同进程）。宿主的判据：
	 *   emotion/bilibili/run.lock 里记着持锁 pid，pid 还活着 = 正在跑。
	 *   （锁语义见 autobrowse.py 的 FileLock：acquire 写 {pid, at}，release 删文件）
	 */
	const biliRunningHost = () => {
		try {
			const lockPath = join(PACKAGE_ROOT, "emotion", "bilibili", "run.lock");
			if (!existsSync(lockPath)) return false;
			const j = JSON.parse(readFileSync(lockPath, "utf8"));
			const pid = Number(j && j.pid);
			if (!Number.isInteger(pid) || pid <= 0) return false;
			// 0 号信号探活：pid 不存在会抛
			try {
				process.kill(pid, 0);
				return true;
			} catch (_) {
				return false;
			}
		} catch (_) {
			return false;
		}
	};
	/**
	 * 让 LLM 从最近对话里提炼「这只宠物表现出的、还没记录的性格特征」。
	 * llm.stream 的用法逐字照抄 src/host/whisper.ts 的 generateWith$1（provider/model 分开传、
	 * createUserMessage 构造消息、BlockAssembler 收集文本）。
	 * @param messages 全部对话（取最近 40 条）
	 * @param mode "instant" | "daily"
	 * @returns [{text, evidence}] 或 null（失败）
	 */
	const extractTraitsByLLM = async (messages, mode) => {
		const llm = ctx.llm;
		if (!llm || typeof llm.stream !== "function") return null;
		const cfg = readAllConfig(configPaths);
		const found = findPetInstance(cfg, "main");
		if (!found) return null;
		const preferred = configuredModel(found.conf, "whisperModel");
		const candidates = modelCandidates(ctx, preferred);
		if (candidates.length === 0) return null;

		const recent = messages.slice(-40).map((m) => (m.role === "user" ? "主人：" : "你：") + String(m.content || "").slice(0, 200)).join("\n");
		const existing = grownTraits.map((t) => "- " + t.text).join("\n") || "（暂无）";
		const prompt = [
			"你在帮一只桌宠回顾它自己最近的对话，提炼「它表现出的性格特征」。",
			"",
			"【已有特征】（不要重复这些）",
			existing,
			"",
			"【最近对话】",
			recent,
			"",
			"【任务】找出**新的**、还不在这份列表里的性格特征。只输出 JSON 数组，不要任何解释：",
			'[{"text":"一句话描述特征（不超过30字）","evidence":"从哪句话看出来的（原话片段）"}]',
			"",
			"要求：",
			"- 最多 3 条，宁缺毋滥；如果确实没有新特征，输出 []",
			"- 特征必须是**从对话里真实体现的**，不要编",
			"- 不要写「友好」「乐于助人」这类空话，要具体（例：「爱用反问句反问主人」「提到工作时会主动安慰」）"
		].join("\n");

		for (const sel of candidates) {
			try {
				const deadline = AbortSignal.timeout(PERSONA_EXTRACT_TIMEOUT_MS);
				const supportsOff = await supportsReasoningOff(ctx, sel.provider, sel.model);
				const options = {
					provider: sel.provider,
					model: sel.model,
					...petSessionField(sel.provider),
					messages: [createUserMessage({
						content: [{
							type: "text",
							text: prompt
						}],
						source: { kind: "user" }
					})],
					system: "你是一个只输出 JSON 的分析器。",
					temperature: 1,
					...supportsOff ? { reasoningEffort: ReasoningEffortId("off") } : {},
					signal: deadline
				};
				const assembler = new BlockAssembler();
				for await (const chunk of llm.stream(options)) assembler.push(chunk);
				const out = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("");
				const m = out.match(/\[[\s\S]*\]/);
				if (!m) continue;
				const arr = JSON.parse(m[0]);
				if (!Array.isArray(arr)) continue;
				return arr
					.filter((x) => x && typeof x.text === "string" && x.text.trim())
					.slice(0, 3)
					.map((x) => ({ text: String(x.text).trim().slice(0, 60), evidence: String(x.evidence || "").slice(0, 120) }));
			} catch (_) { continue; }
		}
		return null;
	};
	/**
	 * 用 LLM 给一段文本打 1~2 个**具体名词**标签（替代硬编码规则）。
	 * 要求：具体名词（抖音投放 / 视频生成 / 羽毛球），不要抽象大类（工作/生活/情绪）。
	 * 失败/超时 → 返回 []（不抛）。走后台，不阻塞任何调用方。
	 * 候选链取法**逐字照抄** extractTraitsByLLM（readAllConfig → findPetInstance → configuredModel → modelCandidates），
	 * llm.stream / createUserMessage / BlockAssembler 用法也照抄 generateWith$1。
	 * @param text 要打标的文本
	 * @returns {Promise<string[]>}
	 */
	const tagMessageByLLM = async (text) => {
		const src = String(text || "").trim();
		if (src.length < 2) return [];
		try {
			const llm = ctx.llm;
			if (!llm || typeof llm.stream !== "function") return [];
			const cfg = readAllConfig(configPaths);
			const found = findPetInstance(cfg, "main");
			if (!found) return [];
			const preferred = configuredModel(found.conf, "whisperModel");
			const candidates = modelCandidates(ctx, preferred);
			if (!candidates.length) return [];
			const prompt = "给下面这段话打 1~2 个标签，描述它在讲什么。\n"
				+ "要求：用**具体名词**（例如：抖音投放、视频生成、羽毛球、代码调试），"
				+ "**不要**用「工作」「生活」「情绪」「时间」这类抽象大类。\n"
				+ "只输出 JSON 数组，例如：[\"抖音投放\"]\n\n这段话：\n" + src.slice(0, 300);
			for (const sel of candidates) {
				try {
					const deadline = AbortSignal.timeout(20000);
					const supportsOff = await supportsReasoningOff(ctx, sel.provider, sel.model);
					const options = {
						provider: sel.provider,
						model: sel.model,
						...petSessionField(sel.provider),
						messages: [createUserMessage({
							content: [{
								type: "text",
								text: prompt
							}],
							source: { kind: "user" }
						})],
						system: "你是一个只输出 JSON 数组的标注器，不要解释。",
						temperature: 0.3,
						...supportsOff ? { reasoningEffort: ReasoningEffortId("off") } : {},
						signal: deadline
					};
					const assembler = new BlockAssembler();
					for await (const chunk of llm.stream(options)) assembler.push(chunk);
					const out = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("");
					const m = out.match(/\[[\s\S]*\]/);
					if (!m) continue;
					const arr = JSON.parse(m[0]);
					if (!Array.isArray(arr)) continue;
					return arr.filter((x) => typeof x === "string" && x.trim())
						.map((x) => String(x).trim().slice(0, 16))
						.slice(0, 2);
				} catch (_) { continue; }
			}
			return [];
		} catch (_) {
			return [];
		}
	};
	/**
	 * 后台给某条已落盘的消息打标并写回（不阻塞调用方）。
	 * 用 ts + content 定位消息（不用下标，避免并发下错位）。
	 * ⚠️ 只有一个 withMemoryLock，内部不再嵌套；调用方必须在**锁外**调用（否则死锁/丢更新）。
	 */
	const tagMessageLater = (petId, ts, content) => {
		void (async () => {
			try {
				const tags = await tagMessageByLLM(content);       // 锁外：LLM 耗时
				await withMemoryLock(async () => {                 // 锁内：读改写一次完成
					const mem = await readMemory();
					const bucket = mem.main ?? {};
					const entry = bucket[petId];
					if (!entry || !Array.isArray(entry.messages)) return;
					const target = entry.messages.find((m) => Number(m.ts) === Number(ts) && String(m.content) === String(content));
					if (!target) return;
					target.tags = tags;
					target.tagsBy = tags.length ? "llm" : "llm:fail";
					await writeMemory(mem);
				});
			} catch (_) { /* 静默 */ }
		})();
	};
	/** 回补节流：每 5 分钟才跑一次，避免每分钟都打 LLM */
	let lastBackfillAt = 0;
	/**
	 * 后台回补：每轮挑最多 2 条「没有 tagsBy='llm'」的消息，用 LLM 重新打标。
	 * 三步式（防丢更新）：① 锁内只读候选 → ② 锁外 LLM 打标 → ③ 锁内重读、按 ts+content 定位写回。
	 * 覆盖：旧规则产物（有 tags 但无 tagsBy）、空 tags、历史上所有未 LLM 打标的。
	 * 由调度 tick 每 60 秒调用；单轮上限 2 条 + 5 分钟节流，避免集中打爆 LLM。
	 */
	const backfillTagsTick = async () => {
		if (Date.now() - lastBackfillAt < 5 * 60 * 1000) return 0;
		lastBackfillAt = Date.now();
		try {
			// ① 锁内：只取候选（读出来就释放锁）
			const todo = await withMemoryLock(async () => {
				const mem = await readMemory();
				const entry = (mem.main ?? {})["main"];
				if (!entry || !Array.isArray(entry.messages)) return [];
				return entry.messages
					.filter((m) => m && typeof m.content === "string" && m.content.trim().length >= 2 && m.tagsBy !== "llm" && m.tagsBy !== "llm:fail")
					.slice(0, 2)
					.map((m) => ({ ts: Number(m.ts), content: String(m.content) }));
			});
			if (!todo.length) return 0;
			// ② 锁外：LLM 打标（耗时，绝不能持锁）
			const results = [];
			for (const t of todo) {
				const tags = await tagMessageByLLM(t.content);
				results.push({ ...t, tags });
			}
			// ③ 锁内：一次性写回（重新读一遍，按 ts+content 定位，避免覆盖并发改动）
			await withMemoryLock(async () => {
				const mem = await readMemory();
				const entry = (mem.main ?? {})["main"];
				if (!entry || !Array.isArray(entry.messages)) return;
				for (const r of results) {
					const target = entry.messages.find((m) => Number(m.ts) === r.ts && String(m.content) === r.content);
					if (!target) continue;
					target.tags = r.tags;
					target.tagsBy = r.tags.length ? "llm" : "llm:fail";
				}
				await writeMemory(mem);
			});
			return results.length;
		} catch (_) {
			return 0;
		}
	};
	/** 即时提取：每累积 40 条消息（20 轮）触发一次 */
	const maybeExtractInstant = async (messages) => {
		if (!personaCache) return;
		const g = personaCache.grown || {};
		const last = Number(g.lastInstantExtract) || 0;
		if (messages.length - last < 40) return;
		const traits = await extractTraitsByLLM(messages, "instant");
		if (traits === null) return;
		const nowTs = Date.now();
		const merged = Array.isArray(g.traits) ? g.traits.slice() : [];
		for (const t of traits) {
			const hit = merged.find((x) => String(x.text) === t.text);
			if (hit) {
				hit.hits = (Number(hit.hits) || 0) + 1;
				hit.lastSeen = nowTs;
				hit.weight = Math.min(1, (Number(hit.weight) || 0.5) + (1 - (Number(hit.weight) || 0.5)) * 0.1);
			} else merged.push({ text: t.text, evidence: t.evidence, weight: 0.5, hits: 1, firstSeen: nowTs, lastSeen: nowTs, source: "instant", archived: false });
		}
		await savePersona({ ...personaCache, grown: { ...g, traits: merged, lastInstantExtract: messages.length } });
		console.log("[dsh-pet] 即时性格提取: +" + traits.length + " 条，现有 " + merged.filter((x) => !x.archived).length + " 条");
	};
	/** 每日总结：每天首次活跃时巩固/淘汰 */
	const maybeExtractDaily = async (messages) => {
		if (!personaCache) return;
		const g = personaCache.grown || {};
		const today = new Date().toDateString();
		const lastDay = Number(g.lastDailyExtract) || 0;
		const lastDayStr = lastDay ? new Date(lastDay).toDateString() : "";
		if (lastDayStr === today) return;
		// 衰减：长期未证实的权重下降（30 天半衰期）
		const nowTs = Date.now();
		const traits = (Array.isArray(g.traits) ? g.traits.slice() : []).map((x) => {
			const idleDays = Math.max(0, (nowTs - (Number(x.lastSeen) || nowTs)) / 86400000);
			const w = Math.max(0, (Number(x.weight) || 0) * Math.exp(-idleDays / 30));
			return { ...x, weight: w, archived: w < 0.2 ? true : !!x.archived };
		});
		// 再提炼一轮（并入上面的合并逻辑）
		const fresh = await extractTraitsByLLM(messages, "daily");
		if (fresh && fresh.length) {
			for (const t of fresh) {
				const hit = traits.find((x) => String(x.text) === t.text);
				if (hit) {
					hit.hits = (Number(hit.hits) || 0) + 1;
					hit.lastSeen = nowTs;
					hit.weight = Math.min(1, (Number(hit.weight) || 0.5) + (1 - (Number(hit.weight) || 0.5)) * 0.1);
				} else traits.push({ text: t.text, evidence: t.evidence, weight: 0.5, hits: 1, firstSeen: nowTs, lastSeen: nowTs, source: "daily", archived: false });
			}
		}
		await savePersona({ ...personaCache, grown: { ...g, traits, lastDailyExtract: nowTs } });
		console.log("[dsh-pet] 每日性格总结: 现有 " + traits.filter((x) => !x.archived).length + " 条，归档 " + traits.filter((x) => x.archived).length + " 条");
	};
	// ============ 观察数据分层提炼（L1 短期记忆 + L2 长期记忆）============
	// ⭐ 2026-12-14：把 info.json 的原始观察（helper 写、宿主只读）分层提炼进记忆：
	//   L1（每 30 分钟）：新观察 → 重要性判定 → 聚合 → LLM 提炼 1-2 句 → dialogue.json（kind:"observation"）
	//   L2（每天一次）：当天 kind:"observation" 短期记忆 → LLM 提炼稳定习惯 → persona.grown.preferences（type:"habit"）
	// 进度记在 memoryDir/obs-digest.json；⚠️ 本模块绝不写 info.json。
	const obsDigestPath = join(memoryDir, "obs-digest.json");
	/** 读观察提炼进度（失败 → 初始值） */
	const readObsDigest = () => {
		try {
			const d = JSON.parse(readFileSync(obsDigestPath, "utf8"));
			if (d && typeof d === "object") return d;
		} catch (_) {}
		return { version: 1, lastTs: 0, lastDay: "", lastL1At: 0, lastL2At: 0 };
	};
	/** 写观察提炼进度（同步，失败静默） */
	const writeObsDigest = (d) => {
		try {
			mkdirSync(memoryDir, { recursive: true });
			writeFileSync(obsDigestPath, JSON.stringify(d, null, 2), "utf8");
		} catch (_) {}
	};
	/**
	 * 把一段观察记录聚合 + 判定重要性。
	 *
	 * 重要性判据（用户确认的 4 个参数）：
	 *   · 同一 process+title 在窗口内出现 ≥5 次 → +2（≥3 次 → +1）
	 *   · 连续同一 process ≥3 条（真正的连续 run，按 ts 升序）→ 该 process 的 group +1
	 *   · 从未见过的 process 且出现 ≥2 次 → +1
	 * score ≥ 2 才进榜。
	 * @param obs 观察数组
	 * @param knownProcesses 更早观察里出现过的 process 集合（Set）
	 * @returns [{process, title, count, firstTs, lastTs, actor, score}]
	 */
	const digestObservations = (obs, knownProcesses) => {
		const list = Array.isArray(obs)
			? obs.filter((o) => o && o.process).slice().sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
			: [];
		const groups = new Map();
		for (const o of list) {
			const key = String(o.process) + "\u0001" + String(o.title || "");
			let g = groups.get(key);
			if (!g) {
				g = {
					process: String(o.process),
					title: String(o.title || ""),
					count: 0,
					firstTs: 0,
					lastTs: 0,
					actor: o.actor || "master"
				};
				groups.set(key, g);
			}
			g.count++;
			const ts = Number(o.ts) || 0;
			if (ts && (!g.firstTs || ts < g.firstTs)) g.firstTs = ts;
			if (ts > g.lastTs) g.lastTs = ts;
		}
		// 连续判定：遍历已按 ts 升序的 obs，找「连续同一 process」的 run，长度 ≥3 → 该 run 涉及的 group 各 +1
		const continuous = new Set();
		let runProc = null;
		let runLen = 0;
		let runKeys = new Set();
		const flushRun = () => {
			if (runLen >= 3) for (const k of runKeys) continuous.add(k);
		};
		for (const o of list) {
			const proc = String(o.process);
			const key = proc + "\u0001" + String(o.title || "");
			if (proc === runProc) {
				runLen++;
				runKeys.add(key);
			} else {
				flushRun();
				runProc = proc;
				runLen = 1;
				runKeys = new Set([key]);
			}
		}
		flushRun();
		const out = [];
		for (const [key, g] of groups) {
			let score = 0;
			if (g.count >= 5) score += 2;
			else if (g.count >= 3) score += 1;
			if (continuous.has(key)) score += 1;
			if (knownProcesses && typeof knownProcesses.has === "function" && !knownProcesses.has(g.process) && g.count >= 2) score += 1;
			g.score = score;
			if (score >= 2) out.push(g);
		}
		out.sort((a, b) => (b.score - a.score) || (b.count - a.count) || (b.lastTs - a.lastTs));
		return out;
	};
	/**
	 * 通用 LLM 文本调用：候选链 / 超时 / 流收集，写法逐字照 extractTraitsByLLM。
	 * @returns {Promise<string|null>} 文本（非空），失败 → null
	 */
	const askLLMText = async (prompt, system, temperature) => {
		const llm = ctx.llm;
		if (!llm || typeof llm.stream !== "function") return null;
		const cfg = readAllConfig(configPaths);
		const found = findPetInstance(cfg, "main");
		if (!found) return null;
		const preferred = configuredModel(found.conf, "whisperModel");
		const candidates = modelCandidates(ctx, preferred);
		if (candidates.length === 0) return null;
		for (const sel of candidates) {
			try {
				const deadline = AbortSignal.timeout(PERSONA_EXTRACT_TIMEOUT_MS);
				const supportsOff = await supportsReasoningOff(ctx, sel.provider, sel.model);
				const options = {
					provider: sel.provider,
					model: sel.model,
					...petSessionField(sel.provider),
					messages: [createUserMessage({
						content: [{
							type: "text",
							text: prompt
						}],
						source: { kind: "user" }
					})],
					system,
					temperature,
					...supportsOff ? { reasoningEffort: ReasoningEffortId("off") } : {},
					signal: deadline
				};
				const assembler = new BlockAssembler();
				for await (const chunk of llm.stream(options)) assembler.push(chunk);
				const out = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("");
				if (String(out || "").trim()) return out;
			} catch (_) { continue; }
		}
		return null;
	};
	/**
	 * 把聚合后的观察组，提炼成 1-2 句自然语言（供写进 dialogue 记忆）。
	 * @returns {Promise<string[]|null>} 成功 → 数组（可能为空数组 []）；失败 → null（调用方不推进进度，下次重试）
	 */
	const extractObsByLLM = async (groups) => {
		if (!Array.isArray(groups) || !groups.length) return null;
		const fmtHM = (ts) => {
			const t = new Date(Number(ts) || 0);
			return String(t.getHours()).padStart(2, "0") + ":" + String(t.getMinutes()).padStart(2, "0");
		};
		const material = groups.map((g) => {
			const who = g.actor === "self" ? "桌宠自己" : "主人";
			const name = String(g.title || "").slice(0, 40);
			return "- " + who + "：" + (name || g.process) + "（" + g.process + "） "
				+ fmtHM(g.firstTs) + "-" + fmtHM(g.lastTs) + " 共出现 " + g.count + " 次";
		}).join("\n");
		const prompt = [
			"下面是桌宠观察到的主人用电脑的记录。请提炼成 1-2 句自然语言。",
			"",
			"【观察记录】",
			material,
			"",
			"要求：",
			"- 只描述事实（在用什么程序），不要编造原因；",
			"- 不要用「主人今天」这类开场；",
			"- 最多 2 句；如果确实没有值得记的，输出 []；",
			"- 只输出 JSON 数组，不要任何解释：[\"第一句\", \"第二句\"]"
		].join("\n");
		const out = await askLLMText(prompt, "你是一个只输出 JSON 数组的观察记录提炼器，不要解释。", 0.3);
		if (out === null) return null;
		const m = out.match(/\[[\s\S]*\]/);
		if (!m) return null;
		try {
			const arr = JSON.parse(m[0]);
			if (!Array.isArray(arr)) return null;
			return arr
				.filter((x) => typeof x === "string" && x.trim())
				.map((x) => String(x).trim().slice(0, 120))
				.slice(0, 2);
		} catch (_) {
			return null;
		}
	};
	const OBS_L1_INTERVAL_MS = 30 * 60 * 1000;
	let obsDigestLastRun = 0;
	let obsDigestRunning = false;
	/**
	 * 观察 L1 提炼（每 30 分钟跑一次；由 whisper poll 的 tick 每分钟调用，本函数自带节流 + 防重入）。
	 * 流程：读 info.json 新观察 → 重要性判定 → 聚合 → LLM 提炼 → 写 dialogue（kind:"observation"）→ 推进 lastTs。
	 */
	const tickObsDigest = async () => {
		if (obsDigestRunning) return;
		if (Date.now() - obsDigestLastRun < OBS_L1_INTERVAL_MS) return;
		obsDigestRunning = true;
		try {
			const digest = readObsDigest();
			const nowTs = Number(digest.lastTs) || 0;
			// ① 读 info.json（只读，绝不写）
			let list = [];
			try {
				const parsed = JSON.parse(readFileSync(infoPath, "utf8"));
				list = parsed && Array.isArray(parsed.observations) ? parsed.observations : [];
			} catch (_) { return; }
			// ② 只取上次提炼之后的新观察
			const fresh = list.filter((o) => o && Number(o.ts) > nowTs);
			if (fresh.length < 3) return;
			// ③ 聚合 + 重要性判定（已知 process 集合 = 更早 observations 里的 process）
			const known = new Set(list.filter((o) => o && Number(o.ts) <= nowTs && o.process).map((o) => String(o.process)));
			const groups = digestObservations(fresh, known);
			const maxFreshTs = fresh.reduce((mx, o) => Math.max(mx, Number(o.ts) || 0), nowTs);
			if (!groups.length) {
				// 没重要的 → 也要推进 lastTs（避免下次重复扫）
				digest.lastTs = maxFreshTs;
				writeObsDigest(digest);
				return;
			}
			// ④ LLM 提炼（锁外：耗时）
			const texts = await extractObsByLLM(groups);
			if (texts === null) {
				console.warn("[dsh-pet] 观察提炼 LLM 失败，本轮跳过");
				return;                                     // ⚠️ 失败不推进 lastTs，下次重试
			}
			const ts = Date.now();
			if (!texts.length) {
				// LLM 明确判定「没有值得记的」→ 推进进度，避免同一批无限重试
				digest.lastTs = maxFreshTs;
				digest.lastL1At = ts;
				writeObsDigest(digest);
				return;
			}
			// ⑤ 写入 dialogue.json（kind:"observation"），锁内读改写
			await withMemoryLock(async () => {
				const mem = await readMemory();
				const bucket = mem.main ?? (mem.main = {});
				const petId = "main";
				const entry = bucket[petId] ?? (bucket[petId] = { messages: [] });
				if (!Array.isArray(entry.messages)) entry.messages = [];
				for (const t of texts) {
					if (!t || !String(t).trim()) continue;
					const content = String(t).trim();
					entry.messages.push({
						role: "assistant",
						content,
						ts,
						bigrams: bigramsOf(content),
						tags: [],
						importance: 0.6,
						accessCount: 0,
						lastAccess: ts,
						kind: "observation"
					});
				}
				const OBS_MEMORY_KEEP_MESSAGES = 400;
				if (entry.messages.length > OBS_MEMORY_KEEP_MESSAGES) {
					entry.messages = entry.messages.slice(-OBS_MEMORY_KEEP_MESSAGES);
				}
				await writeMemory(mem);
			});
			// ⑥ 推进进度
			digest.lastTs = maxFreshTs;
			digest.lastL1At = ts;
			writeObsDigest(digest);
			console.log("[dsh-pet] 观察 L1 提炼: " + groups.length + " 组 → " + texts.length + " 条记忆");
		} catch (e) {
			console.warn("[dsh-pet] 观察 L1 提炼失败: " + (e && e.message ? e.message : String(e)));
		} finally {
			obsDigestRunning = false;
			obsDigestLastRun = Date.now();
		}
	};
	/**
	 * 把当天的「观察类短期记忆」提炼成稳定习惯。
	 * @returns {Promise<string[]|null>} 成功 → 字符串数组（可能 []）；失败 → null
	 */
	const extractHabitsByLLM = async (obsMessages) => {
		if (!Array.isArray(obsMessages) || !obsMessages.length) return null;
		const material = obsMessages
			.slice(-30)
			.map((m) => "- " + String(m && m.content || "").trim().slice(0, 150))
			.filter((x) => x.length > 2)
			.join("\n");
		if (!material) return null;
		const prompt = [
			"下面是桌宠观察到的主人今天用电脑的记录（短期记忆）。请提炼出「稳定习惯/偏好」。",
			"",
			"【今天的观察】",
			material,
			"",
			"要求：",
			"- 每条不超过 30 字，例：「主人常用剪映做视频剪辑」；",
			"- 只提炼有依据、可能长期成立的稳定习惯，宁缺毋滥；没有就输出 []；",
			"- 只输出 JSON 数组，不要任何解释：[\"习惯1\", \"习惯2\"]"
		].join("\n");
		const out = await askLLMText(prompt, "你是一个只输出 JSON 数组的习惯提炼器，不要解释。", 0.3);
		if (out === null) return null;
		const m = out.match(/\[[\s\S]*\]/);
		if (!m) return null;
		try {
			const arr = JSON.parse(m[0]);
			if (!Array.isArray(arr)) return null;
			return arr
				.filter((x) => typeof x === "string" && x.trim())
				.map((x) => String(x).trim().slice(0, 40))
				.slice(0, 3);
		} catch (_) {
			return null;
		}
	};
	const OBS_L2_CHECK_INTERVAL_MS = 10 * 60 * 1000;
	let obsDailyLastCheck = 0;
	let obsDailyRunning = false;
	let obsDailyDoneDay = "";
	/**
	 * 观察 L2 长期提炼（每天一次，用 digest.lastDay 判）。
	 * 把当天新增的 kind:"observation" 短期记忆 → LLM 提炼稳定习惯 → 合并进 persona.grown.preferences。
	 */
	const tickObsDaily = async () => {
		if (obsDailyRunning) return;
		if (Date.now() - obsDailyLastCheck < OBS_L2_CHECK_INTERVAL_MS) return;
		obsDailyRunning = true;
		try {
			const today = localDayKey();
			if (obsDailyDoneDay === today) return;
			const digest = readObsDigest();
			if (digest.lastDay === today) {
				obsDailyDoneDay = today;
				return;
			}
			// ① 读 dialogue，筛「今天新增的 kind:observation」
			const mem = await readMemory();
			const entry = ((mem.main ?? {})["main"]) ?? null;
			const dayStart = new Date();
			dayStart.setHours(0, 0, 0, 0);
			const todayObs = (entry && Array.isArray(entry.messages) ? entry.messages : [])
				.filter((m) => m && m.kind === "observation" && Number(m.ts) >= dayStart.getTime());
			if (!todayObs.length) return;
			// ② LLM 提炼稳定习惯（锁外：耗时）
			const habits = await extractHabitsByLLM(todayObs);
			if (habits === null) {
				console.warn("[dsh-pet] 观察 L2 提炼 LLM 失败，本轮跳过");
				return;                                     // 失败不推进 lastDay，下次重试
			}
			if (!personaCache) return;
			const nowTs = Date.now();
			// ③ 和现有 grown.preferences 合并（去重 + 权重）：已有类似 → 权重向 1 收敛、hits++；新的 → weight 0.5
			const next = JSON.parse(JSON.stringify(personaCache));
			next.grown = next.grown || {};
			const prefs = Array.isArray(next.grown.preferences) ? next.grown.preferences : [];
			const prefTextOf = (x) => {
				const direct = String((x && x.text) || "").trim();
				if (direct) return direct;
				const k = x && x.knowledge;
				return String((k && k.text) || "").trim();
			};
			const norm = (s) => String(s || "").replace(/\s+/g, "").toLowerCase();
			let added = 0;
			for (const h of habits) {
				const text = String(h || "").trim();
				const key = norm(text);
				if (!key) continue;
				const hit = prefs.find((p) => p && p.type === "habit" && norm(prefTextOf(p)) === key);
				if (hit) {
					hit.hits = (Number(hit.hits) || 0) + 1;
					hit.lastSeen = nowTs;
					const w = Number(hit.weight) || 0.5;
					hit.weight = Math.min(1, w + (1 - w) * 0.1);
				} else {
					prefs.push({
						text,
						type: "habit",
						weight: 0.5,
						hits: 1,
						firstSeen: nowTs,
						lastSeen: nowTs
					});
					added += 1;
				}
			}
			next.grown.preferences = prefs;
			// ④ savePersona
			await savePersona(next);
			// ⑤ 推进进度
			digest.lastDay = today;
			digest.lastL2At = nowTs;
			writeObsDigest(digest);
			obsDailyDoneDay = today;
			console.log("[dsh-pet] 观察 L2 提炼: 今日观察记忆 " + todayObs.length + " 条 → 习惯 " + habits.length + " 条（新增 " + added + "）");
		} catch (e) {
			console.warn("[dsh-pet] 观察 L2 提炼失败: " + (e && e.message ? e.message : String(e)));
		} finally {
			obsDailyRunning = false;
			obsDailyLastCheck = Date.now();
		}
	};
	const petSystemPrompt = (found) => {
		// L4：人设正文优先取 personaCache.preset.text（启动时已从 whisperPrompt 同步）。
		// 但情绪模块会**就地**改 found.pet.whisperPrompt（追加【当前情绪】⋯），
		// 这种情况必须优先用它，否则碎碎念的情绪注入会被吞掉。
		const own = String(found.pet?.whisperPrompt ?? "").trim();
		const hasEmotionInjected = own.includes("【当前情绪】");
		const cached = personaCache && personaCache.preset && typeof personaCache.preset.text === "string"
			? personaCache.preset.text.trim()
			: "";
		const prompt = hasEmotionInjected ? own : (cached || petPersona(found.conf, found.pet));
		return composeSystemPrompt({
			prompt,
			grown: grownBlock(),
			observation: observationBlock(),      // ← 新增
			// 第四层知识：仅当有当前对话查询时注入（碎碎念 currentChatQuery 为空 → "" → 零回归）
			knowledge: (typeof currentChatQuery === "string" && currentChatQuery ? knowledgeBlock(currentChatQuery) : ""),
			name: String(found.pet.name ?? ""),
			id: String(found.pet.id ?? ""),
			now: new Date()
		});
	};
	/**
	 * ⭐ 统一的上下文装配器（2026-12-13 新增）—— 三种说话方式的**唯一入口**。
	 *
	 * 背景：之前对话/碎碎念/闲聊各读各的：
	 *   · 对话走 petSystemPrompt + selectMemory(text)
	 *   · 碎碎念走 petSystemPrompt + selectMemory("")
	 *   · 闲聊自己拼 prompt、自己 obs.observe()、只有它读 B站记录
	 * 结果：桌宠在闲聊时不知道刷过B站，在碎碎念时不知道知识库，人格分裂。
	 *
	 * 用户要求：「记忆可以分层，但输入和输出记忆不应该分裂」
	 *
	 * opts:
	 *   query     String  检索查询（对话=用户话，碎碎念=情绪/提问目标，闲聊=桌面标题）
	 *   rounds    Number  记忆轮数
	 *   memory    Boolean 是否检索记忆（闲聊可传 false 只用少量最近）
	 *   include   Object  { preset, grown, observation, knowledge, bili }
	 *                     默认全 true；闲聊可关掉 knowledge（没有 query）
	 *   biliLimit Number  B站条数（默认 3）
	 *   mem       已读好的 memory 对象（锁内调用时传入，避免二次 readMemory；withMemoryLock 不可重入）
	 *   now       Date
	 *
	 * 返回 { system, history, entry }
	 */
	const buildPetContext = async (found, opts = {}) => {
		const o = opts && typeof opts === "object" ? opts : {};
		const inc = o.include && typeof o.include === "object" ? o.include : {};
		const want = (k) => inc[k] !== false;
		const query = typeof o.query === "string" ? o.query : "";
		const rounds = Number.isFinite(Number(o.rounds)) ? Number(o.rounds) : memoryRounds(found.conf);

		// ---- ① 人设（三段：正文 + 名字 + 时间，由 composeSystemPrompt 拼）
		let prompt = "";
		if (want("preset")) {
			const own = String(found.pet?.whisperPrompt ?? "").trim();
			const hasEmotionInjected = own.includes("【当前情绪】");
			const cached = personaCache && personaCache.preset && typeof personaCache.preset.text === "string"
				? personaCache.preset.text.trim() : "";
			prompt = hasEmotionInjected ? own : (cached || petPersona(found.conf, found.pet));
		}

		// ⭐ 2026-12-13「你是谁」段：明确主体性，防止把「自己做的事」说成「主人做的」
		//    ⚠️ 总是在此追加（不受 preset 开关/缓存影响），拼在整段人设正文之后，
		//       不新开 composeSystemPrompt 字段，保持拼装点唯一。
		const selfModel = "【你是谁】\n"
			+ "你是这只桌宠，有自己的行为和记忆：\n"
			+ "- 你会自己去B站刷视频，那些是你自己刷的，不是主人刷的（主人问起时要说「我刷了…」）\n"
			+ "- 你会主动说话（碎碎念、闲聊），那些话都是你说的\n"
			+ "- 屏幕上大部分窗口是主人在用（那是主人的事，不是你的事）\n"
			+ "- 分不清的时候，看上面【主人刚才在用什么】和【你自己刚才在做什么】两段的区分\n"
			// ⭐ 2026-12-13 新增两条：防「错误记忆自我强化」
			+ "- ⚠️ 如果你在下面的历史对话里看到自己说过「我没刷过B站/没看过视频」，**那是你当时不知道，现在知道了——那些回答是错的，不要重复**\n"
			+ "- ⚠️ 判断「我有没有做过某事」时，**优先看上面【你今天在B站看到的东西】这类事实段，不要看历史对话里你自己之前的说法**";
		const promptWithSelf = [prompt, selfModel].filter(Boolean).join("\n\n");

		// ---- ② 各段（统一在这里读，不再各处自读）
		const grown = want("grown") ? grownBlock() : "";
		const obs = want("observation") ? observationBlock() : "";
		const know = want("knowledge") && query ? knowledgeBlock(query) : "";
		const bili = want("bili") ? biliBlock() : "";
		// ⭐ 2026-12-14 第二批：刚播完的歌 → 让它能说一句具体反应（和 B站段并列）
		const musicNow = want("bili") ? musicNowBlock() : "";

		// ⭐ 拼装点唯一：仍走 composeSystemPrompt（不要另拼）
		//    B站段 / 音乐段暂时并入 observation（因为 composeSystemPrompt 只认 5 个字段，不改它）
		const obsWithBili = [obs, bili, musicNow].filter(Boolean).join("\n");
		const system = composeSystemPrompt({
			prompt: promptWithSelf,
			grown,
			observation: obsWithBili,
			knowledge: know,
			name: String(found.pet.name ?? ""),
			id: String(found.pet.id ?? ""),
			now: o.now instanceof Date ? o.now : new Date()
		});

		// ---- ③ 记忆检索（统一走 selectMemory，不再有空 query 的分支）
		//   ⚠️ withMemoryLock 不可重入：锁内调用方必须传 o.mem（已读好的 memory），否则二次 readMemory 会踩锁。
		let history = [];
		let entry = null;
		try {
			const mem = o.mem && typeof o.mem === "object" ? o.mem : await readMemory();
			const petId = found.pet?.id;
			const bucket = mem[found.entry] ?? (mem[found.entry] = {});
			entry = bucket[petId] ?? (bucket[petId] = { messages: [] });
			const petIndex = mem.__index && typeof mem.__index === "object" ? mem.__index[petId] : void 0;
			if (o.memory !== false) {
				// ⭐ query 为空时 selectMemory 内部自然退到「保底最近 rounds 轮」，不再另建分支
				history = selectMemory(entry.messages, rounds, query, petIndex);
			} else {
				history = entry.messages.slice(-Math.max(2, Math.round(rounds / 2)));
			}
		} catch (_) {
			history = [];
		}

		return { system, history, entry };
	};
	/** 对话记忆轮数（1 轮 = 1 问 1 答）：该宠物**所属条目**的 chatMemoryRounds（合并器已填默认非负数字）。
	*  同样收**已解析的条目配置**：两个调用方都已经拿到 `findPetInstance` 的结果。 */
	const memoryRounds = (conf) => {
		const v = Number(conf.chatMemoryRounds);
		return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 5;
	};
	/** 最近一次 publishWhisper 拿到的情绪（模块级缓存）：tick 是同步的，不能 await 情绪服务，只能读这个 */
	let lastKnownEmotion = "";
	/** 工作类进程（用来判断"主人在忙"） */
	const WORK_PROCESSES = ["Code.exe", "devenv.exe", "idea64.exe", "WindowsTerminal.exe",
		"powershell.exe", "cmd.exe", "winword.exe", "excel.exe", "notepad.exe", "pycharm64.exe"];
	// ---------------- 成长闭环：进程学习（艾宾浩斯遗忘 + 间隔重复）----------------
	/** 遗忘半衰期（天）：越久没再证实，忘得越多 */
	const PROC_FORGET_HALFLIFE_DAYS = 7;
	/** 问的基础系数（决定总体提问频率；未知程度高才问） */
	const PROC_ASK_BASE = 0.35;
	/** 同一进程最多 30 分钟问一次（冷却） */
	const PROC_ASK_COOLDOWN_MS = 30 * 60 * 1000;
	/** 回答捕获窗口（用户在这段时间内的回话算作对提问的回答） */
	const ASK_ANSWER_WINDOW_MS = 5 * 60 * 1000;
	/** 该进程被观察到多少次后才开始考虑问（见得太少就问显得突兀） */
	const PROC_MIN_SEEN_BEFORE_ASK = 3;

	/** 最近一次提问（模块级；publishWhisper 写、chatWithPet 读） */
	let lastAsk = null;   // { process, app, at, answered }

	/**
	 * 「不知道的程度」：0（很了解）~1（完全不知道）。
	 * 用艾宾浩斯遗忘曲线让 confidence 随时间衰减。
	 * @param pm preferences 里的 processMemory 条目（可能为 undefined）
	 */
	const unknownnessOf = (pm) => {
		if (!pm || !pm.knowledge || !pm.knowledge.learnedAt) return 1.0;   // 从没答过 → 完全不知道
		const days = Math.max(0, (Date.now() - Number(pm.knowledge.learnedAt)) / 86400000);
		const retention = Math.exp(-Math.LN2 * days / PROC_FORGET_HALFLIFE_DAYS);      // 记忆保持率：真·半衰期（7 天后剩一半），即 0.5^(days/halfLife)
		const conf = Number(pm.knowledge.confidence) || 0.6;
		// 基线「不知道」= 1 - 置信度；遗忘会让它回升
		return Math.max(0, Math.min(1, (1 - conf) + (1 - retention) * 0.5));
	};

	/** 读最近 N 分钟内的观察（同步，失败返回 []） */
	const recentObservations = (minutes) => {
		try {
			const raw = readFileSync(infoPath, "utf8");
			const parsed = JSON.parse(raw);
			const list = parsed && Array.isArray(parsed.observations) ? parsed.observations : [];
			const cutoff = Date.now() - (minutes || 30) * 60000;
			return list.filter((o) => o && Number(o.ts) >= cutoff);
		} catch (_) {
			return [];
		}
	};

	/** 取 preferences 里 type='processMemory' 的条目（含已 archived 的，按 process 索引） */
	const processMemoryMap = () => {
		const map = new Map();
		try {
			const all = personaCache && personaCache.grown && Array.isArray(personaCache.grown.preferences)
				? personaCache.grown.preferences : [];
			for (const p of all) {
				if (p && p.type === "processMemory" && p.process) map.set(String(p.process), p);
			}
		} catch (_) { /* ignore */ }
		return map;
	};

	/**
	 * 统计今天已经问过几次（按 persona.grown.preferences 里 lastAsked 落在今天的进程数）。
	 * 用户明确要求「不限制次数」，所以这里只是让提问频率自然递减，不是硬上限。
	 */
	const askedTodayCount = () => {
		try {
			const all = personaCache && personaCache.grown && Array.isArray(personaCache.grown.preferences)
				? personaCache.grown.preferences : [];
			const todayStart = new Date();
			todayStart.setHours(0, 0, 0, 0);
			const t0 = todayStart.getTime();
			let n = 0;
			for (const p of all) {
				if (p && p.type === "processMemory" && Number(p.lastAsked) >= t0) n += 1;
			}
			return n;
		} catch (_) {
			return 0;
		}
	};

	/**
	 * 从观察里挑出「值得问」的进程，并按概率决定这次问哪个。
	 * 返回 { process, app, p } 或 null。
	 */
	const pickAskTarget = () => {
		try {
			const obs = recentObservations(30);
			if (!obs.length) return null;
			const pmMap = processMemoryMap();
			// 统计最近观察到的进程（去重 + 计数 + 取 title 片段当 app 名）
			const stat = new Map();
			for (const o of obs) {
				const proc = String(o.process || "");
				if (!proc) continue;
				const cur = stat.get(proc) || { proc, app: "", count: 0 };
				cur.count += 1;
				if (!cur.app && o.title) cur.app = String(o.title).slice(0, 12);
				stat.set(proc, cur);
			}
			const now = Date.now();
			const askedToday = askedTodayCount();
			// 今天问得越多，越难再问（自然递减，不是硬上限）
			const todayFactor = askedToday >= 6 ? 0.15 : askedToday >= 4 ? 0.35 : askedToday >= 2 ? 0.6 : 1.0;
			const cands = [];
			for (const { proc, app, count } of stat.values()) {
				const pm = pmMap.get(proc);
				// 之前问过但没答 → 也算该进程的"不知道"，但用累积 seenCount 做门槛
				const seenCount = (pm && Number(pm.seenCount)) ? Number(pm.seenCount) : count;
				if (seenCount < PROC_MIN_SEEN_BEFORE_ASK) continue;               // 见得少不问
				if (pm && pm.lastAsked && now - Number(pm.lastAsked) < PROC_ASK_COOLDOWN_MS) continue;  // 冷却
				const u = unknownnessOf(pm);
				if (u < 0.25) continue;                                           // 已经很了解 → 不问
				const p = Math.min(1, u * PROC_ASK_BASE * todayFactor);
				cands.push({ process: proc, app: app || proc.replace(/\.exe$/i, ""), p, u, todayFactor });
			}
			if (!cands.length) return null;
			// 按 p 从大到小排，取第一个通过随机判定的（不是每次都问）
			cands.sort((a, b) => b.p - a.p);
			for (const c of cands) {
				if (Math.random() < c.p) return c;
			}
			return null;
		} catch (_) {
			return null;
		}
	};

	/**
	 * 生成「问」的文案（三种风格：猜 / 问到点子上 / 单纯好奇）。
	 * @returns {string} 交给 LLM 的指令
	 */
	const askPromptFor = (target, pmMap) => {
		const app = target.app || target.process;
		const pm = pmMap.get(target.process);
		const known = pm && pm.knowledge && pm.knowledge.keywords;
		let style;
		if (Array.isArray(known) && known.length) {
			// 之前学过一点（但忘了不少）→ 试着猜
			style = "guess";
		} else if (pm && pm.askedCount >= 1) {
			style = "pointed";
		} else {
			style = "curious";
		}
		const hint = Array.isArray(known) && known.length ? known.slice(0, 3).join("、") : "";
		const base = "你注意到主人在用「" + app + "」。";
		const prompts = {
			guess: base + "你隐约记得这跟「" + hint + "」有关，试着猜一句它在做什么，语气像随口一说、带点好奇，20 字以内。",
			pointed: base + "之前问过一次，好奇地问一句它是在做什么，20 字以内，别像审讯。",
			curious: base + "你没见过这个软件，好奇地问一句主人在用它做什么，20 字以内，语气轻松。"
		};
		return prompts[style] || prompts.curious;
	};
	/**
	 * 从近期消息的「时间差」学习对话节奏（不写死常数）。
	 * 返回「多久没聊算该主动开口」的分钟数，夹在 [2, 90]。
	 */
	const learnedIdleMinutes = (messages) => {
		try {
			const recent = Array.isArray(messages) ? messages.slice(-10) : [];
			if (recent.length < 3) return 30;                     // 样本太少 → 保守默认
			const gaps = [];
			for (let i = 1; i < recent.length; i++) {
				const d = Number(recent[i].ts) - Number(recent[i - 1].ts);
				if (Number.isFinite(d) && d > 0 && d < 24 * 3600 * 1000) gaps.push(d);
			}
			if (!gaps.length) return 30;
			gaps.sort((a, b) => a - b);
			const median = gaps[Math.floor(gaps.length / 2)];      // 对话节奏的中位数
			// 以「节奏的 1.5 倍」作为该说话的时机基准，再放 2~90 分钟
			const minutes = (median / 60000) * 1.5;
			return Math.max(2, Math.min(90, minutes));
		} catch (_) {
			return 30;
		}
	};
	/**
	 * 判断主人在做什么（四层，从确定到不确定）：
	 * ① 白名单命中工作进程 → 确定在忙
	 * ② 学到的 processMemory（已知用途且含工作类关键词）→ 判断在忙
	 * ③ 有观察数据但进程都不认识 → unknown（可问）
	 * ④ 完全没观察 → no-data
	 * @returns {{busy:boolean, why:string, unknown:boolean}}
	 */
	const userActivity = () => {
		const obs = recentObservations(30).slice(-8);
		if (!obs.length) return { busy: false, why: "no-data", unknown: true };
		// ① 白名单
		if (obs.some((o) => WORK_PROCESSES.includes(String(o.process || "")))) {
			return { busy: true, why: "known-work", unknown: false };
		}
		// ② 学到的
		const pmMap = processMemoryMap();
		for (const o of obs) {
			const pm = pmMap.get(String(o.process || ""));
			if (pm && pm.knowledge && Array.isArray(pm.knowledge.keywords)) {
				const kws = pm.knowledge.keywords;
				if (kws.some((k) => /工作|代码|项目|开发|写|改|调试|会议|文档/.test(String(k)))) {
					return { busy: true, why: "learned", unknown: false };
				}
			}
		}
		// ③ 有观察但不认识
		const hasUnknown = obs.some((o) => !pmMap.has(String(o.process || "")) && !WORK_PROCESSES.includes(String(o.process || "")));
		return { busy: false, why: hasUnknown ? "unknown-novel" : "known-idle", unknown: hasUnknown };
	};

	/** 向后兼容：原来只问「忙不忙」的地方继续可用 */
	const isUserBusy = () => userActivity().busy;
	/**
	 * 伪自主性：按概率+条件决定这次要不要说话。
	 * - 越久没说话 → 概率越高（指数趋近）
	 * - 情绪强烈 → 加成
	 * - 主人在忙 → 压制
	 * - 刚聊完（<3 分钟）→ 强压制
	 */
	const shouldSpeak = (petId, messages, emotion) => {
		try {
			const last = lastWhisperAt.get(petId) ?? 0;
			const idleMin = Math.max(0, (Date.now() - last) / 60000);
			const target = learnedIdleMinutes(messages);         // 从节奏学来的特征时间
			let p = 1 - Math.exp(-idleMin / Math.max(1, target));
			if (emotion === "开心" || emotion === "生气") p *= 1.5;
			else if (emotion === "难过" || emotion === "惊讶") p *= 1.2;
			if (isUserBusy()) p *= 0.3;
			const lastChat = messages.length ? Number(messages[messages.length - 1].ts) || 0 : 0;
			if (lastChat && Date.now() - lastChat < 3 * 60 * 1000) p *= 0.2;
			return Math.random() < Math.min(0.85, Math.max(0.02, p));
		} catch (_) {
			return false;
		}
	};
	/**
	 * 选模式（按情境，不是固定比例）：
	 * - 最近 10 分钟聊过 → followup
	 * - 否则若有可召回的老记忆 → recall
	 * - 都无 → musing
	 * - 防「自说自话」：最近 6 条里 ≥3 条是 whisper → 强制 recall/musing
	 */
	const pickWhisperMode = (messages) => {
		try {
			const now = Date.now();
			const lastChat = messages.length ? Number(messages[messages.length - 1].ts) || 0 : 0;
			const sinceChatMin = lastChat ? (now - lastChat) / 60000 : 999;
			const recentWhispers = messages.slice(-6).filter((m) => m && m.kind === "whisper").length;
			// 防「自说自话」：最近 6 条 ≥3 条是 whisper → 绝不 followup（按注释/验收，连"刚聊过"也不跟）
			if (recentWhispers >= 3) return "musing";
			if (sinceChatMin < 10) return "followup";
			// 有至少 6 条以上的历史（保底窗口之外有货）→ 有机会 recall
			if (messages.length >= 12) return Math.random() < 0.6 ? "recall" : "musing";
			return "musing";
		} catch (_) {
			return "musing";
		}
	};
	/**
	 * 一次性决定：模式 + （ask 时的）目标进程。
	 * ⚠️ ask 的判定只在这里做（pickWhisperMode 内不再加 ask，避免双入口）。
	 * @returns {{mode:string, askTarget:object|null}}
	 */
	const pickWhisperPlan = (messages) => {
		try {
			// ask 优先（好奇驱动）
			const target = pickAskTarget();
			if (target) return { mode: "ask", askTarget: target };
			return { mode: pickWhisperMode(messages), askTarget: null };
		} catch (_) {
			return { mode: "musing", askTarget: null };
		}
	};
	/** 同步读对话记忆（只给同步的 tick / shouldSpeak 用；tick 是同步函数，不能 await readMemory） */
	const readMemorySync = () => {
		try {
			const raw = readFileSync(memoryPath, "utf8");
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && parsed.pets && typeof parsed.pets === "object") {
				return { main: parsed.pets, __index: parsed.index && typeof parsed.index === "object" ? parsed.index : {} };
			}
			return parsed && typeof parsed === "object" ? parsed : {};
		} catch (_) {
			return {};
		}
	};
	/** 生成/返回某宠物的一句碎碎念（周期 GET 与菜单手动触发共用的同一逻辑）：
	*  每只宠物独立生成（人设 = 它自己的 whisperPrompt，没写回落到所属条目）。生成成功就写进 S 的 pets.<id>.say——
	*  碎碎念 / 命令气泡 / 对话回复在前端本来就是**同一条展示链路**（同一个 triggerWhisper、
	*  同一个气泡槽、同一批 events.whisper 动画），所以合并成同一个叶子；"周期内不重复"由
	*  调度侧的 lastWhisperAt 保证，不再需要一份 whisperCache（多端共享也由 S 天然保证）。
	*  配图（whisperImageEnabled 开启时）：从表情包池**随机抽 1 张**，把描述注入指令并随文本一起写。
	*
	*  失败**带回真实 reason**（含 `unknown-pet`：目标宠物在"校验那次读"与这里之间被删掉了）。
	*  成功**带回生成的文本**（与同时写进叶子的那份完全相同）——调用方拿到就不必再拉一拍 /state。 */
	const publishWhisper = async (petId) => {
		const cfg = readAllConfig(configPaths);
		const found = findPetInstance(cfg, petId);
		if (!found) return {
			ok: false,
			reason: "unknown-pet",
			message: "没有这只桌宠：" + petId
		};
		// ---- 情绪模块联动（只新增）：取当前情绪 → 拼进人设 + 收窄表情包池。失败返回 null，下面原逻辑一字不改 ----
		const emotionCue = await emotionBridgeApply(found, () => readMemePool(found.conf.memes, memeDirsFor(found.entry)));
		lastKnownEmotion = emotionCue && emotionCue.emotion ? emotionCue.emotion : "";
		const meme = found.conf.whisperImageEnabled === true ? pickMeme(readMemePool(found.conf.memes, memeDirsFor(found.entry))) : void 0;
		// ---- 段 1：加锁读记忆（取模式 + 取出已读的 mem），尽快释放锁（生成耗时长，不能持锁）----
		const { mem: _whisperMem, mode: whisperMode, askTarget: _whisperAskTarget } = await withMemoryLock(async () => {
			const mem = await readMemory();
			const bucket = mem.main ?? (mem.main = {});
			const entry = bucket[petId] ?? (bucket[petId] = { messages: [] });
			// 成长闭环：ask 优先（好奇驱动）；plan 里带出目标进程
			const plan = pickWhisperPlan(entry.messages);
			const mode = plan.mode;
			const askTarget = plan.askTarget || null;
			return { mem, entry, mode, askTarget };
		});
		const askTarget = _whisperAskTarget || null;
		// ⭐ 统一上下文（2026-12-13）：碎碎念与对话/闲聊共用 buildPetContext。
		//    query 用「情绪词 + 提问目标进程」，让 recall 模式能真正检索，而不是空 query；
		//    mem 传锁内已读好的（withMemoryLock 不可重入，避免二次 readMemory）。
		// ⭐ 2026-12-14：三种模式都给 query，避免 musing/followup 空 query 让 selectMemory
		//    退化成「只取最近 N 条」。⚠️ 不能用 whisperCtx.history（它在 buildPetContext 之后才有，
		//    会循环依赖），followup 改从锁内已读的 _whisperMem 取最近几条对话。
		let whisperQuery = "";
		if (whisperMode === "followup") {
			try {
				const bucket = (_whisperMem && _whisperMem.main) || {};
				const entry = bucket[petId] || {};
				const msgs = Array.isArray(entry.messages) ? entry.messages : [];
				whisperQuery = msgs.slice(-3).map((m) => String(m.content || "")).join(" ").slice(0, 200);
			} catch (_) { whisperQuery = ""; }
		} else {
			// recall（召回老记忆）/ musing（自己瞎想）→ 情绪 + 提问目标进程
			whisperQuery = String(lastKnownEmotion || "") + " " + String(askTarget && askTarget.process || "");
		}
		const whisperCtx = await buildPetContext(found, {
			query: whisperQuery,
			rounds: whisperMode === "followup" ? 4 : 2,
			mem: _whisperMem
		});
		// ⭐ 2026-12-14 第二批：改成 let —— 预告段要往 system 末尾追加一句「你想听《XXX》」
		let system = whisperCtx.system;
		const whisperHistory = whisperMode === "musing" ? whisperCtx.history.slice(-2) : whisperCtx.history;
		// ask 模式下，把「问哪句」的指令交给 whisperPromptFor 的第 3 个参数
		const askPrompt = askTarget ? askPromptFor(askTarget, processMemoryMap()) : "";
		// ⭐⭐⭐ 2026-12-14 第二批【预告插入点】：先选歌（不播）→ 把歌名告诉 LLM → 说完再播
		//   设计文档 1.9 / 10.2：顺序必须是「选歌 → 告知 → 预告 → 播放」，
		//   否则 LLM 先说要听歌、再随机选，话和歌会对不上。
		let pendingMusicSong = null;
		try {
			const mcfg = readMusicCfgHost();
			const trig = (mcfg && mcfg.musicTriggers) || {};
			// ⚠️ 顺序很重要：先掷骰子（20%）再 spawn python —— 否则每次碎碎念都要白花
			//   两次进程启动（status ~0.5s + pick ~0.5s），把碎碎念整体拖慢。
			if (mcfg && mcfg.musicEnabled === true && trig.byEmotion === true
				&& Math.random() < MUSIC_PREVIEW_CHANCE) {
				// 刷B站正在跑 → 不放（避免污染录音、避免叠音）；这条是纯本地文件判断，很便宜
				if (!biliRunningHost()) {
					const mst = await runMusicPyHost(["status", "--json"], MUSIC_TIMEOUT_QUERY_MS);
					if (mst && mst.ok && mst.playing !== true) {
						const emo = await currentEmotionHost();
						const picked = await runMusicPyHost(["pick", "--emotion", emo, "--json"], MUSIC_TIMEOUT_QUERY_MS);
						if (picked && picked.ok && picked.song && picked.song.name && picked.song.id) {
							pendingMusicSong = picked.song;
							system = system
								+ "\n【你突然想听歌】你想听《" + String(picked.song.name).slice(0, 60) + "》"
								+ (picked.song.singers ? "（" + String(picked.song.singers).slice(0, 40) + "）" : "")
								+ "。可以顺口说出来，但只说一句，别解释为什么要听。";
							console.log("[dsh-pet] 音乐预告已选歌: " + picked.song.name + " (" + picked.song.id + ")");
						}
					}
				}
			}
		} catch (e) {
			console.warn("[dsh-pet] music preview failed: " + (e && e.message ? e.message : String(e)));
			pendingMusicSong = null;
		}
		const result = await generateWhisper(ctx, system, meme, configuredModel(found.conf, "whisperModel"), whisperHistory, whisperPromptFor(whisperMode, meme, askPrompt));
		if (!result.ok) {
			console.warn("[dsh-pet] 碎碎念生成失败 pet=" + petId + " reason=" + result.reason + (result.message ? " " + result.message : ""));
			return result;
		}
		// 空文本兜底：LLM 偶发返回 ok:true 但 text 为空/纯空白（实测过一次）。
		// 重试一次；仍空就用降级文案，避免「气泡空着」。
		let finalText = result.text;
		let finalImage = result.image;
		if (typeof finalText !== "string" || !finalText.trim()) {
			console.warn("[dsh-pet] 碎碎念返回空文本 pet=" + petId + "，重试一次");
			let retry = null;
			try {
				retry = await generateWhisper(ctx, system, meme, configuredModel(found.conf, "whisperModel"), whisperHistory, whisperPromptFor(whisperMode, meme, askPrompt));
			} catch (e) {
				retry = null;
			}
			if (retry && retry.ok && typeof retry.text === "string" && retry.text.trim()) {
				finalText = retry.text;
				finalImage = retry.image || finalImage;
			} else {
				finalText = "……（发呆中）";
				console.warn("[dsh-pet] 碎碎念两次都空，已用降级文案 pet=" + petId);
			}
		}
		state.writePet(petId, "say", finalImage ? {
			text: finalText,
			image: finalImage
		} : { text: finalText });
		// 成长闭环：记下这次提问，供 chatWithPet 捕获回答（5 分钟窗口）
		if (whisperMode === "ask" && askTarget) {
			lastAsk = { process: askTarget.process, app: askTarget.app, at: Date.now(), answered: false };
		}
		// ⭐ 碎碎念也进记忆（人格统一：它得记得自己说过什么）
		// 段 2：加锁写（重新读一次，防覆盖）。生成耗时长，故不把锁跨到生成期间。
		// now2 提到锁外先算：锁内置 ts，锁外（函数末尾）要用同一个 ts 调 tagMessageLater 定位。
		const now2 = Date.now();
		try {
			await withMemoryLock(async () => {
				const mem2 = await readMemory();
				const b2 = mem2.main ?? (mem2.main = {});
				const e2 = b2[petId] ?? (b2[petId] = { messages: [] });
				e2.messages.push({
					role: "assistant",
					content: finalText,
					ts: now2,
					bigrams: bigramsOfText(finalText),
					tags: [],
					tagsBy: "",
					importance: scoreImportance(finalText, "assistant"),
					accessCount: 0,
					lastAccess: now2,
					kind: "whisper"                     // 标记来源：碎碎念（vs 对话回复）
				});
				const MEMORY_KEEP_MESSAGES = 400;
				if (e2.messages.length > MEMORY_KEEP_MESSAGES) {
					e2.messages = e2.messages.slice(-MEMORY_KEEP_MESSAGES);
				}
				await writeMemory(mem2);
				// 成长闭环：ask 写回记忆时，顺便累加该进程的 askedCount / lastAsked（seenCount 用观察窗口临时算，不写盘）
				if (whisperMode === "ask" && askTarget) {
					try {
						const next = personaCache ? JSON.parse(JSON.stringify(personaCache)) : { version: 1, preset: {}, grown: { traits: [], preferences: [] } };
						next.grown = next.grown || {};
						const prefs = Array.isArray(next.grown.preferences) ? next.grown.preferences : [];
						let pm = prefs.find((p) => p && p.type === "processMemory" && p.process === askTarget.process);
						const nowTs = Date.now();
						if (!pm) {
							pm = {
								type: "processMemory", process: askTarget.process, app: askTarget.app,
								seenCount: 1, firstSeen: nowTs, lastSeen: nowTs,
								askedCount: 0, lastAsked: 0, knowledge: null
							};
							prefs.push(pm);
						}
						pm.askedCount = (Number(pm.askedCount) || 0) + 1;
						pm.lastAsked = nowTs;
						pm.lastSeen = nowTs;
						next.grown.preferences = prefs;
						await savePersona(next);
					} catch (e) {
						console.warn("[dsh-pet] 记录提问失败: " + (e && e.message ? e.message : String(e)));
					}
				}
			});
		} catch (e) {
			console.warn("[dsh-pet] 碎碎念写记忆失败: " + (e && e.message ? e.message : String(e)));
		}
		// ⭐ 锁外异步打标（fire-and-forget）：绝不在上面 withMemoryLock 回调内调用（会死锁）
		tagMessageLater(petId, now2, finalText);
		// ---- 情绪模块联动（只新增）：按情绪池挑的动画，不改上面写 say 的任何一行 ----
		if (emotionCue) {
			emotionBridgePlayAnim({
				playback,
				state,
				petId,
				conf: found.conf,
				animName: emotionCue.animName
			});
		}
		// ⭐ 2026-12-14 第二批【预告的收尾】：碎碎念已经说出来了，现在才真正开始播。
		//   ⚠️ 必须放在写 say / 写记忆之后：先播歌会盖掉气泡，也说不出「我想听…」。
		//   ⚠️ 还必须给 TTS 留出朗读时间：musicStopOnSpeak=true 时 TTS 一开口就会 stop 音乐
		//      （见 musicSpeakDelayMs 的注释），立刻起播会被它自己的预告语杀掉。
		//   ⚠️ 失败只记日志、不影响返回（碎碎念已经成功了，不能因为播歌失败就报错）。
		if (pendingMusicSong) {
			const songToPlay = pendingMusicSong;
			const delayMs = musicSpeakDelayMs(finalText);
			const startPlay = async () => {
				try {
					const pr = await runMusicPyHost(["play-song", "--id", songToPlay.id], MUSIC_TIMEOUT_PLAY_MS);
					if (pr && pr.ok) console.log("[dsh-pet] 预告后开始播放: " + songToPlay.name + " pid=" + pr.pid);
					else console.warn("[dsh-pet] 预告后播放失败: " + (pr && pr.reason || "unknown"));
				} catch (e) {
					console.warn("[dsh-pet] 预告后播放异常: " + (e && e.message ? e.message : String(e)));
				}
			};
			console.log("[dsh-pet] 预告已出，等 " + Math.round(delayMs / 1000) + "s 再播: " + songToPlay.name);
			// 不阻塞 publishWhisper 的返回（碎碎念本身已经成功，没必要让调用方等这么久）
			const t = setTimeout(() => void startPlay(), delayMs);
			t.unref?.();
		}
		return {
			ok: true,
			text: finalText,
			...finalImage ? { image: finalImage } : {}
		};
	};
	/**
	 * ⭐ 2026-12-14 第二批【反应调度器】：整首播完后，让碎碎念说一句具体反应。
	 *
	 * 流程**照抄刷B站那套**（用户原话：「和刷B站一样」）：
	 *   ① music.py status → 拿 lastEndReason / lastSongId（自然播完才算）
	 *   ② music.py reaction → 歌名 + 歌手 + 歌词片段（A+C）
	 *   ③ 临时接管 voice/music-now.json（备份 → 写入）
	 *   ④ publishWhisper → 碎碎念读到 musicNowBlock() 的内容
	 *   ⑤ finally 还原 music-now.json（**必定还原**，否则下一次碎碎念还在说这首）
	 *
	 * 去重**两层**：
	 *   · 宿主侧 lastReactionSongId（内存）
	 *   · Python 侧 library.json 的 lastReactionSongId（reaction --mark 落盘，进程重启也不丢）
	 *   ⇒ 同一首歌只反应一次，60s 轮询不会无限复读。
	 */
	let lastReactionSongId = null;
	/** 好听判定单次 LLM 超时（ms）：只输出一个词，20s 足够 */
	const MUSIC_JUDGE_TIMEOUT_MS = 2e4;
	/**
	 * ⭐ 2026-12-14：轻量 LLM 单轮调用（纯判断用，不带人设/记忆/表情包）。
	 *
	 * 写法**逐字照抄** extractTraitsByLLM / generateWith$1：
	 *   readAllConfig → findPetInstance → configuredModel("whisperModel") → modelCandidates
	 *   → supportsReasoningOff → llm.stream({provider,model,sessionId,messages,system,temperature,signal})
	 *   → assembler.blocks() 里过滤 type==="text" 拼接（**本文件统一取文本法**）
	 * 失败返回 null（调用方按「判断不出来」处理，绝不编造结论）。
	 */
	const callLLMLight = async (prompt, timeoutMs) => {
		try {
			const llm = ctx.llm;
			if (!llm || typeof llm.stream !== "function") return null;
			const cfg = readAllConfig(configPaths);
			const found = findPetInstance(cfg, "main");
			const preferred = found ? configuredModel(found.conf, "whisperModel") : void 0;
			const candidates = modelCandidates(ctx, preferred);
			if (candidates.length === 0) return null;
			let lastErr = null;
			for (const sel of candidates) {
				try {
					const deadline = AbortSignal.timeout(timeoutMs || MUSIC_JUDGE_TIMEOUT_MS);
					const supportsOff = await supportsReasoningOff(ctx, sel.provider, sel.model);
					const options = {
						provider: sel.provider,
						model: sel.model,
						...petSessionField(sel.provider),
						messages: [createUserMessage({
							content: [{
								type: "text",
								text: String(prompt)
							}],
							source: { kind: "user" }
						})],
						system: "你是一个只输出一个判定词的分析器，不解释、不寒暄。",
						temperature: 1,
						...supportsOff ? { reasoningEffort: ReasoningEffortId("off") } : {},
						signal: deadline
					};
					const assembler = new BlockAssembler();
					for await (const chunk of llm.stream(options)) assembler.push(chunk);
					const out = assembler.blocks().filter((b) => b.type === "text").map((b) => "text" in b ? b.text : "").join("").trim();
					if (out) return out;
				} catch (e) {
					lastErr = e;
				}
			}
			if (lastErr) console.warn("[dsh-pet] callLLMLight 失败: " + (lastErr && lastErr.message ? lastErr.message : String(lastErr)));
			return null;
		} catch (e) {
			console.warn("[dsh-pet] callLLMLight 异常: " + (e && e.message ? e.message : String(e)));
			return null;
		}
	};
	/**
	 * ⭐ 2026-12-14：判断「桌宠觉得这首歌好不好听」。
	 *
	 * 为什么要有：用户要求「反应因该是，插件觉得好听才反应，不好就不反应」，
	 *   而不是「播完必说一句」（那样很机械，也浪费 token）。
	 *
	 * 判断依据（A+C）：
	 *   ① 歌名 + 歌手 + 歌词片段（数据已有，零成本）
	 *   ② 主人的音乐偏好（library.json 的 preferences.singers / keywords）
	 *      —— 缺偏好时 LLM 只能按大众平均判断，这正是「判断态度必须喂偏好」原则。
	 *      preferences 为空时退化为「从已收藏(disliked!=true)歌曲的歌手推断」，并如实标注是推断值。
	 *
	 * @returns {{level:'好听'|'一般'|'不好听', raw:string}|null}  失败返回 null
	 */
	const judgeMusicLike = async (song) => {
		try {
			if (!song || !song.name) return null;
			// 读主人偏好
			let prefs = [];
			let weakHint = "";
			try {
				const libPath = join(musicDirHost(), "library.json");
				const lib = JSON.parse(readFileSync(libPath, "utf8"));
				const p = lib.preferences || {};
				if (Array.isArray(p.singers) && p.singers.length) prefs.push("歌手：" + p.singers.slice(0, 6).join("、"));
				if (Array.isArray(p.keywords) && p.keywords.length) prefs.push("风格：" + p.keywords.slice(0, 6).join("、"));
				// ⭐ preferences 为空时（现状即如此）从收藏里推断，避免「无偏好」导致判断退化成大众平均。
				// ⚠️ 这是**弱信号**：收藏里的歌本来就多半是喜欢的，拿它当强偏好会造成
				//    「喜欢 → 偏好 → 判好听 → 打喜欢」的自我循环，判定就失去意义。
				//    所以单独成句、明确标注「仅作提示、不代表一定喜欢」，让模型别拿它当结论依据。
				if (prefs.length === 0) {
					const liked = (Array.isArray(lib.songs) ? lib.songs : []).filter((s) => s && s.liked === true && s.disliked !== true);
					const names = [];
					for (const s of liked) {
						const sg = String(s.singers || "").trim();
						if (sg && !names.includes(sg)) names.push(sg);
					}
					if (names.length) weakHint = "（主人收藏里出现过这些歌手：" + names.slice(0, 6).join("、") + "。仅作提示，不代表一定喜欢，也可能是随手收的。）";
				}
			} catch (_) {}
			const prefLine = prefs.length ? prefs.join("；") : "（暂无明确偏好）";

			const prompt = "你刚听完一首歌。请判断你（作为这只桌宠）觉得它好不好听。\n\n"
				+ "【歌】《" + String(song.name).slice(0, 50) + "》"
				+ (song.singers ? " —— " + String(song.singers).slice(0, 40) : "") + "\n"
				+ (song.lyricBrief ? "【歌词片段】" + String(song.lyricBrief).slice(0, 150) + "\n" : "")
				+ "【你主人的音乐偏好】" + prefLine + (weakHint ? "\n" + weakHint : "") + "\n\n"
				+ "判断标准（请按这个来，不要一律说好听）：\n"
				+ "- 旋律/编曲/演唱本身有特点、能打动人，或契合主人口味 → 好听\n"
				+ "- 普通口水歌、听过就忘、无功无过 → 一般\n"
				+ "- 明显口水、噪音、刺耳、俗套到让人不适 → 不好听\n"
				+ "不确定就判「一般」或「不好听」，不要为了礼貌说好听。\n\n"
				+ "只回答三档之一：好听 / 一般 / 不好听。不要解释、不要标点符号以外的内容。";

			const text = await callLLMLight(prompt, MUSIC_JUDGE_TIMEOUT_MS);
			if (!text) return null;
			const t = String(text).trim();
			let level = null;
			// ⚠️ 顺序与否定词**不能按直觉写**：裸 /好听/ 会命中「不太好听」「不怎么好听」，
			//    而 /不好听/ 又匹配不到它们（中间夹了字）⇒ 必须先排除一切否定说法，再认「好听」。
			//    宁可判成「不好听」（不反应），也不能把否定听成肯定（乱反应）。
			if (/不好听|不太{0,1}好听|不怎么好听|不够好听|难听/.test(t)) level = "不好听";
			else if (/好听/.test(t)) level = "好听";
			else if (/一般/.test(t)) level = "一般";
			if (!level) {
				console.log("[dsh-pet] judgeMusicLike 无法解析: " + t.slice(0, 60));
				return null;
			}
			return {
				level,
				raw: t.slice(0, 80)
			};
		} catch (e) {
			console.warn("[dsh-pet] judgeMusicLike 异常: " + (e && e.message ? e.message : String(e)));
			return null;
		}
	};
	const tickMusicReaction = async () => {
		const nowPath = join(dshHome, "dsh-chatting-pet", "voice", "music-now.json");
		try {
			const mcfg = readMusicCfgHost();
			if (!mcfg || mcfg.musicEnabled !== true) return;
			const trig = mcfg.musicTriggers || {};
			if (trig.byEmotion !== true) return;
			// 有别的碎碎念正在生成/在放歌 → 这一拍先跳过
			const st = await runMusicPyHost(["status", "--json"], MUSIC_TIMEOUT_QUERY_MS);
			if (!st || !st.ok) return;
			if (st.playing === true) return;
			const sid = st.lastSongId;
			if (!sid) return;
			// ⭐ 只对「整首自然播完」说反应；手动停掉的不算听完
			if ((st.lastEndReason || null) !== "natural") return;
			// ⭐ 两层去重：内存 + Python 落盘
			if (sid === lastReactionSongId) return;
			if ((st.lastReactionSongId || null) === sid) {
				lastReactionSongId = sid;
				return;
			}
			// 刷B站时的素材优先，别抢它的碎碎念
			if (biliRunningHost()) return;
			// 碎碎念忙（上一轮还没说完）→ 下一拍再来
			const petId0 = resolveActivePetId() || "main";
			if (lock.locked(String(petId0))) return;
			// ② 拿歌 + 歌词（--mark = 取用即记账，保证只反应一次）
			const rc = await runMusicPyHost(["reaction", "--mark", "--json"], MUSIC_TIMEOUT_QUERY_MS);
			if (!rc || !rc.ok || !rc.song) {
				if (rc && rc.reason) console.log("[dsh-pet] 反应跳过: " + rc.reason);
				return;
			}
			// ⚠️ lastReactionSongId 放**判定之前**：判过就不再判（哪怕结论是不反应），
			//    避免 60s 轮询对同一首歌反复调 LLM 烧 token。
			//    这里 rc 已用 --mark，Python 侧 lastReactionSongId 已落盘，不会重复反应。
			lastReactionSongId = sid;
			// ⭐ 2026-12-14：先判断好不好听，好听才反应（用户原话：「插件觉得好听才反应，不好就不反应」）
			const verdict = await judgeMusicLike(rc.song);
			if (!verdict) {
				console.log("[dsh-pet] 好听判断失败，本轮不反应: " + rc.song.name);
				return;
			}
			if (verdict.level !== "好听") {
				console.log("[dsh-pet] 觉得「" + verdict.level + "」，不反应: " + rc.song.name);
				return;
			}
			console.log("[dsh-pet] 觉得好听，开始反应: " + rc.song.name);
			// ⭐ 好听 → 自动打 liked（失败不影响反应本身）
			try {
				const lk = await runMusicPyHost(["like", "--name", String(rc.song.name)], MUSIC_TIMEOUT_QUERY_MS);
				if (lk && lk.ok) console.log("[dsh-pet] 已标记喜欢: " + rc.song.name);
				else console.warn("[dsh-pet] 标记喜欢失败: " + rc.song.name + " → " + (lk && lk.reason || "-"));
			} catch (e) {
				console.warn("[dsh-pet] 标记喜欢异常: " + (e && e.message ? e.message : String(e)));
			}
			// ③ 临时接管 music-now.json（备份原文，读完必定还原）
			const backup = existsSync(nowPath) ? readFileSync(nowPath, "utf8") : null;
			try {
				mkdirSync(join(dshHome, "dsh-chatting-pet", "voice"), { recursive: true });
				writeFileSync(nowPath, JSON.stringify({
					date: localDayKey(),
					at: Date.now(),
					song: {
						id: rc.song.id,
						name: rc.song.name,
						singers: rc.song.singers || "",
						lyricBrief: rc.song.lyricBrief || "",
						durationSec: rc.song.durationSec || 0
					}
				}, null, 2), "utf8");
				// ④ 触发碎碎念
				const wr = await publishWhisper(petId0);
				console.log("[dsh-pet] 音乐反应已触发: " + rc.song.name
					+ " → " + (wr && wr.ok ? "ok" : "fail:" + (wr && wr.reason || "-")));
			} finally {
				// ⑤ 还原（**必定执行**）
				try {
					if (backup !== null) writeFileSync(nowPath, backup, "utf8");
					else if (existsSync(nowPath)) unlinkSync(nowPath);
				} catch (e) {
					console.warn("[dsh-pet] music-now.json 还原失败: " + (e && e.message ? e.message : String(e)));
				}
			}
		} catch (e) {
			console.warn("[dsh-pet] 音乐反应失败: " + (e && e.message ? e.message : String(e)));
			// 异常路径也要保证不留脏文件
			try {
				if (existsSync(nowPath)) unlinkSync(nowPath);
			} catch (_) {}
		}
	};
	/**
	 * 成长闭环：捕获对上次提问的回答（放在 withMemoryLock 之外调用，避免持锁变长）。
	 * lastAsk 存在、未答、且在 ASK_ANSWER_WINDOW_MS 窗口内 → 这句用户输入当作回答，写入 knowledge。
	 */
	const captureAskAnswer = async (text) => {
		if (!lastAsk || lastAsk.answered || (Date.now() - lastAsk.at) >= ASK_ANSWER_WINDOW_MS) return;
		try {
			const answer = String(text || "").trim();
			if (answer.length < 2) return;
			// ⭐ 2026-12-13：过滤模板文本（系统注入的素材/记忆块，不是主人的真话）。
			//    实测有 3/4 条 preference 存的是「【你脑子里的记忆】\n【今天你注意到的事】…」这类垃圾，
			//    导致「对主人的认识」段显示为空行。
			const TPL_RE = /(【你脑子里的记忆】|【可聊的素材】|【执行结果】|【系统素材】|【桌面观察】|【当前桌面|【任务完成】|【今天你注意到的事】|【你是谁】|【主人刚才在用什么】|【你自己刚才在做什么】|【你今天在B站)/;
			if (TPL_RE.test(answer)) {
				console.log("[dsh-pet] 跳过模板文本（不当主人回答）: " + lastAsk.process);
				return;
			}
			// ⭐ 再挡一层：含大量换行或含「【】」的，几乎一定是模板
			if (answer.indexOf("【") >= 0 || answer.split("\n").length > 3) {
				console.log("[dsh-pet] 跳过疑似模板（含【】或多行）: " + lastAsk.process);
				return;
			}
			const kws = tagsOfText(answer);
			const next = personaCache ? JSON.parse(JSON.stringify(personaCache)) : { version: 1, preset: {}, grown: { traits: [], preferences: [] } };
			next.grown = next.grown || {};
			const prefs = Array.isArray(next.grown.preferences) ? next.grown.preferences : [];
			let pm = prefs.find((p) => p && p.type === "processMemory" && p.process === lastAsk.process);
			const nowTs = Date.now();
			if (!pm) {
				pm = {
					type: "processMemory", process: lastAsk.process, app: lastAsk.app,
					seenCount: 1, firstSeen: nowTs, lastSeen: nowTs,
					askedCount: 1, lastAsked: lastAsk.at, knowledge: null
				};
				prefs.push(pm);
			}
			pm.knowledge = {
				text: answer.slice(0, 40),
				keywords: kws.length ? kws : bigramsOfText(answer).slice(0, 6),
				learnedAt: nowTs,
				confidence: 0.6
			};
			// ⭐ 2026-12-14：text 为空（或纯空白）→ 不写。上面 answer.length < 2 已挡了大部分，
			//    这里再挡一层「全是空白/标点」的，避免留下 text:"" 的空 preference。
			if (!String(pm.knowledge.text || "").trim()) {
				console.log("[dsh-pet] 跳过空回答（不写 knowledge）: " + lastAsk.process);
				return;
			}
			pm.lastSeen = nowTs;
			next.grown.preferences = prefs;
			await savePersona(next);
			lastAsk.answered = true;
			console.log("[dsh-pet] 学到进程用途: " + lastAsk.process + " → " + answer.slice(0, 30));
		} catch (e) {
			console.warn("[dsh-pet] 学习进程用途失败: " + (e && e.message ? e.message : String(e)));
		}
	};
	/** 与某只宠物对话：截取最近记忆 → 生成回复 → 写入记忆 → 把回复写进 S 的 pets.<id>.say。
	*  供 POST /chat（动作端点）与 /chat 命令共用同一条路径（锁内读写，防两端交错写盘）。
	*  配图（chatImageEnabled 开启时）：把表情包清单交给模型按语境选一张，命中池内才随回复写回。
	*  成功**带回回复文本**（与同时写进叶子的那份完全相同）——调用方拿到就不必再拉一拍 /state。 */
	const chatWithPet = async (petId, text, opts) => {
		// 成长闭环：捕获对上次提问的回答（放在锁外，避免持锁变长）
		await captureAskAnswer(text);
		// 第四层知识：记录当前对话查询，供 petSystemPrompt 注入 knowledge（finally 清空，防碎碎念误带）
		currentChatQuery = typeof text === "string" ? text : "";
		try {
		// ⭐ 先 await 拿结果，锁外再打标：tagMessageLater 里自己加锁，绝不能放进下面的 withMemoryLock 回调（会死锁）
		const r = await withMemoryLock(async () => {
			var _found$entry;
		const o = opts && typeof opts === "object" ? opts : {};
		// 双保险：即使调用方忘了传 nostore，模板特征文本也不入记忆（防自我污染套娃）
		const tplText = typeof text === "string" ? text : "";
		const TEMPLATE_HEAD = [
			"【你脑子里的记忆】",
			"【可聊的素材】",
			"【执行结果】",
			"【系统素材】",
			"【桌面观察】",
			"【当前桌面",
			"【任务完成】"
		];
		const looksLikeTemplate = TEMPLATE_HEAD.some((h) => tplText.indexOf(h) === 0) || TEMPLATE_HEAD.some((h) => tplText.indexOf(h) >= 0 && tplText.indexOf(h) < 20);
		const skipStore = o.nostore === true || looksLikeTemplate;
		const cfg = readAllConfig(configPaths);
		const found = findPetInstance(cfg, petId);
		if (!found) return {
			ok: false,
			reason: "unknown-pet",
			message: "没有这只桌宠：" + petId
		};
		const rounds = memoryRounds(found.conf);
		const pool = found.conf.chatImageEnabled === true ? limitPool(readMemePool(found.conf.memes, memeDirsFor(found.entry)), Number(found.conf.chatImageLimit)) : [];
		const mem = await readMemory();
		const bucket = mem[_found$entry = found.entry] ?? (mem[_found$entry] = {});
		const entry = bucket[petId] ?? (bucket[petId] = { messages: [] });
		// L2 自愈：老消息可能缺 bigrams/importance（迁移前写的），就地补一次。
		// 只在字段缺失时写，已有值不覆盖（避免每轮重算）。
		// 注意：tags 不再用规则回填——改由 LLM 后台回补（backfillTagsTick / tagMessageLater）。
		{
			let healed = false;
			for (const m of entry.messages) {
				if (!m || typeof m !== "object") continue;
				if (!Array.isArray(m.bigrams) || !m.bigrams.length) {
					m.bigrams = bigramsOfText(m.content);
					healed = true;
				}
				if (!Number.isFinite(m.importance) || m.importance === 0.5) {
					// 0.5 是旧默认值 → 重算一次；若重算仍是 0.5 则不标记 healed（避免无谓写盘）
					const v = scoreImportance(m.content, m.role);
					if (v !== m.importance) {
						m.importance = v;
						healed = true;
					}
				}
			}
			// 回填结果交给后面（!skipStore 时的）writeMemory 统一落盘；nostore 不落盘，下次再说。
			if (healed) void 0;
		}
		// ⭐ 统一上下文（2026-12-13）：对话与碎碎念/闲聊共用 buildPetContext。
		//    mem 已在锁内读好并传入，避免二次 readMemory（withMemoryLock 不可重入）。
		const petCtx = await buildPetContext(found, { query: text, rounds, mem });
		const system = petCtx.system;
		const list = petCtx.history;
		// 自生长性格：每 40 条触发即时提取，每天首次触发每日总结（不 await，静默后台跑）
		void maybeExtractInstant(entry.messages).catch(() => {});
		void maybeExtractDaily(entry.messages).catch(() => {});
		const generated = await generateChat(ctx, system, list, text, pool, configuredModel(found.conf, "chatModel"));
		if (!generated.ok) return generated;
		const now = Date.now();
		if (!skipStore) {
			// L2：只有「不在保底窗口」的（即按查询真的被召回的老消息）才计一次"被用到"。
			// 保底窗口的消息每轮都顺带带上，若也递增会滚雪球，加剧「只记得最近」。
			// 注：这里用 push 之前的 entry.messages 计算 keepStart，list 里的元素是 entry.messages 的引用。
			{
				const keepStart = entry.messages.length - Math.floor(rounds) * 2;
				const posOf = new Map();
				entry.messages.forEach((mm, ii) => posOf.set(mm, ii));
				const touched = Date.now();
				for (const m of list) {
					if (!m || typeof m !== "object") continue;
					const idx = posOf.get(m);
					if (idx !== undefined && idx < keepStart) {
						m.accessCount = (Number(m.accessCount) || 0) + 1;
						m.lastAccess = touched;
					}
				}
			}
			entry.messages.push({
				role: "user",
				content: text,
				ts: now,
				bigrams: bigramsOfText(text),
				tags: [],
				tagsBy: "",
				importance: scoreImportance(text, "user"),
				accessCount: 0,
				lastAccess: now
			});
			entry.messages.push({
				role: "assistant",
				content: generated.text,
				ts: now,
				bigrams: bigramsOfText(generated.text),
				tags: [],
				tagsBy: "",
				importance: scoreImportance(generated.text, "assistant"),
				accessCount: 0,
				lastAccess: now
			});
			// 物理上限：窗口保底只读最近 rounds 轮（selectMemory 的保底段），留 400 条（200 轮）足够；
			// 不裁剪的话一天半能涨到 1.76 MB，且每次写入都要全量重写整份文件。
			const MEMORY_KEEP_MESSAGES = 400;
			if (entry.messages.length > MEMORY_KEEP_MESSAGES) {
				entry.messages = entry.messages.slice(-MEMORY_KEEP_MESSAGES);
				console.warn("[dsh-pet] 记忆已裁剪到最近 " + MEMORY_KEEP_MESSAGES + " 条（防无限膨胀）");
			}
		}
		await writeMemory(mem);
		state.writePet(petId, "say", generated.image ? {
			text: generated.text,
			image: generated.image
		} : { text: generated.text });
		return {
			ok: true,
			text: generated.text,
			...generated.image ? { image: generated.image } : {},
			_tagTs: now,
			_tagUserText: text,
			_foundConf: found.conf,          // 锁内带出：锁外润色时要用 chatModel 配置
			_list: list                       // 锁内带出：锁外润色时当对话历史
		};
		});
		// ⭐ 锁外异步打标（fire-and-forget）：用锁内算的 now + 原文定位写回，绝不阻塞对话
		if (r && r.ok) {
			tagMessageLater(petId, r._tagTs, r._tagUserText);
			tagMessageLater(petId, r._tagTs, r.text);
		}
		// ⭐ LLM 驱动的搜索判定（不靠词表）：看它这次是不是"其实不知道"。
		// 与 tagMessageLater 同位置——锁外、fire-and-forget，绝不阻塞本次回复。
		// ⚠️ searchAndRetell 内部会再调 LLM/搜索，绝不能在 withMemoryLock 内执行（锁不可重入）。
		if (r && r.ok) {
			const _q = String(text || "");
			const _reply = String(r.text || "");
			const _found = { conf: r._foundConf };
			const _list = r._list;
			void (async () => {
				try {
					// ⭐ 模板文本不当作查询（防止 idleTick 注入的【你脑子里的记忆】被拿去搜）
					const TEMPLATE_HEAD_G = [
						"【你脑子里的记忆】", "【可聊的素材】", "【执行结果】", "【系统素材】",
						"【桌面观察】", "【当前桌面", "【任务完成】", "【今天你注意到的事】"
					];
					const _qStr = String(_q || "");
					if (!_qStr.trim()) return;
					if (_qStr.indexOf("【") === 0) return;
					if (TEMPLATE_HEAD_G.some((h) => _qStr.indexOf(h) >= 0)) return;
					const verdict = judgeByReply(_reply);
					let need = verdict.need;
					if (need === null) need = await askLLMNeedSearch(_q);
					if (!need) return;
					// 配额检查（沿用 doubtDay / doubtSearchCount / lastDoubtAt：9 次/天 + 同题 30 分钟冷却）
					const todayKey = localDayKey();
					if (doubtDay !== todayKey) { doubtDay = todayKey; doubtSearchCount = 0; }
					if (doubtSearchCount >= 9) return;
					if (lastDoubtAt[_q] && Date.now() - lastDoubtAt[_q] < 30 * 60 * 1000) return;
					doubtSearchCount += 1;
					lastDoubtAt[_q] = Date.now();
					await searchAndRetell(petId, _q, _found, _list);
				} catch (e) {
					console.warn("[dsh-pet] 搜索判定失败: " + (e && e.message ? e.message : String(e)));
				}
			})();
		}
		if (!r) return r;
		// 去掉仅供打标/搜索定位的内部字段，其余字段（ok/text/image/reason/message）原样带回，零回归
		const { _tagTs, _tagUserText, _foundConf, _list, ...rest } = r;
		return rest;
		} finally {
			// 无论成功/失败都清空，防止碎碎念（publishWhisper）带上上一次对话的查询
			currentChatQuery = "";
		}
	};
	/**
	* 当前生效宠物列表 = readAllConfig 成品拍平（main + 文件宠物全部条目；合并器已保证 id 唯一、
	* 字段填满），命令与桌面模式都从这里取。
	*/
	const effectivePetList = () => flattenPetList(readAllConfig(configPaths));
	/** 余额刷新周期（秒）：成品 main 条目的 eventsRefreshSec.balance（合并器已填默认；非法兜底 1800） */
	const balancePeriodSec = (cfg) => {
		const ers = cfg.main?.eventsRefreshSec;
		const n = Number(ers?.balance);
		return Number.isFinite(n) && n > 0 ? n : 1800;
	};
	/** 碎碎念周期（秒）：该宠物**所属条目**的 eventsRefreshSec.whisper（合并器已填默认；非法兜底 300）。
	*  收**已解析的条目配置**：唯一调用方是周期调度，而它的 `petId` 就是从**同一份 cfg** 拍平出来的，
	*  所以这里再查一次只会多出一处"查不到就兜底 main"的不可达分支。 */
	const whisperPeriodSec = (conf) => {
		const ers = conf.eventsRefreshSec;
		const n = Number(ers?.whisper);
		return Number.isFinite(n) && n > 0 ? n : 300;
	};
	/**
	* 刷新余额并写入 S —— host 侧**唯一**的余额查询点。
	*
	* 改造前是每个客户端各自按自己的定时器去查（浏览器一个 + 桌面每窗口一个）：同一份外部 API
	* 被重复请求、两端还可能看到新旧不一致的数据。现在只有这里查，两端都从 /state 读同一份结果。
	*
	* 失败也写进 S（reason 区分 unsupported / credential-missing / fetch-error）——余额不可用要弹
	* 文字说明气泡，不能静默；意外异常同样落成 fetch-error，不吞。
	*
	* @param manual 这次刷新是不是"用户要的"（/balance 命令、桌面「查看余额」菜单）。
	*   标记随数据一起写进叶子：只有 host 知道是谁要的，前端据此决定余额不可用时要不要**必弹**
	*   文字说明（decideBalanceNotice 的 explicit；周期刷新则只在原因变化时弹一次，免得反复刷屏）。
	*/
	/**
	* 账号服务要求的调用方身份（`AccountClientMetadata`）：Platform 用它派生五个客户端头，
	* 只影响**请求来源标识**与**服务端本地化文案**，不参与余额数值与币种。
	*
	* - version：本插件版本（读自身 package.json；读不到回落 '0.0.0'——该字段只是标识）
	* - locale：本插件是中文产品，固定 `zh-CN`（Platform 侧归一到 zh_CN）
	* - timezoneOffsetSeconds：本机 UTC 偏移（东八区为 +28800）
	*/
	const accountClientMetadata = () => {
		let version = "0.0.0";
		try {
			const raw = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
			if (typeof raw.version === "string" && raw.version.length > 0) version = raw.version;
		} catch {}
		return {
			version,
			locale: "zh-CN",
			timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60
		};
	};
	const refreshBalance = async (manual = false) => {
		const mark = (v) => manual ? {
			...v,
			manual: true
		} : v;
		try {
			const sel = ctx.agentDefaultModel.currentSelection();
			const result = await queryBalance(
				sel.provider,
				async (ref) => {
					const rc = await ctx.credentials.resolve(credentialRef(ref));
					return rc?.value;
				},
				// `deepseek-account`（免费额度 / 平台登录）没有 API Key：它的凭证是 DSH 账号服务
				// 持有的授权记录，只能经 getBalance 查询。账号服务是**可选**服务（软取，不放进
				// inject）——没装账号插件时它不在场，此时该路由报 credential-missing 而不是崩。
				async () => {
					const account = ctx.get("deepseekAccount", false);
					if (!account) return void 0;
					return account.getBalance(accountClientMetadata());
				}
);
			state.writeSection("balance", mark(result));
		} catch (e) {
			state.writeSection("balance", mark({
				ok: false,
				provider: "unknown",
				reason: "fetch-error",
				message: e instanceof Error ? e.message : String(e)
			}));
		}
	};
	/** 当前交互桌宠 id：/pet 已选且仍存在 → 该宠物；未选/已失效 → 有效宠物列表第一只（进程内，重启回默认） */
	const resolveActivePetId = () => {
		try {
			const eff = effectivePetList();
			if (eff.length === 0) return "";
			if (activePetId && eff.some((p) => String(p.id) === activePetId)) return activePetId;
			return String(eff[0].id);
		} catch {
			return activePetId;
		}
	};
	/** 宠物的显示名（name，缺失回落 id）——命令文案用 */
	const petDisplayName = (pet) => {
		const n = String(pet.name ?? "").trim();
		return n || String(pet.id ?? "");
	};
	let hasDesktopPet = false;
	/**
	* 桌面模式是否**曾经**成功启动过（粘性，仅本插件生命周期内有效）。
	* 把「没有桌面宠物就不启动」放宽成「从来没有过桌面宠物才不启动」：桌面宠物被全部改成
	* web/none 之后，Helper 仍会带着空宠物列表重启并常驻——因为托盘（桌面端显示开关）是此时
	* 唯一还能把宠物切回桌面的入口，Helper 一退它就没了。
	* 纯浏览器用户（从未有过桌面宠物）不受影响：照旧不探测、不下载、不拉起 Electron。
	*/
	let desktopModeEverActive = false;
	const refreshDesktop = () => {
		hasDesktopPet = false;
		try {
			hasDesktopPet = effectivePetList().some((p) => isDesktopVisible(p.display));
		} catch (e) {
			ctx.logger?.warn?.(`[dsh-pet] 宠物配置非法，桌面模式已跳过：${e instanceof Error ? e.message : String(e)}`);
		}
	};
	refreshDesktop();
	/** 桌面可见宠物列表（[{id,size}]）：透传 Helper 决定创建几个局部窗口（每宠物一个）。 */
	const desktopPetList = () => {
		try {
			const list = effectivePetList();
			const visible = list.filter((p) => isDesktopVisible(p.display)).map((p) => ({
				id: String(p.id),
				size: Number(p.size)
			}));
			// 兜底：display 全是 web/none 时也至少给 Helper 一只宠物。
			// 语音播放必须拿到 pet 窗口（voice-module 的 targetWindow 返回 null 就整条音频链路失败），
			// 所以空列表会让「网页模式 + 语音」彻底没声音。这里补一只，界面图标另由托盘控制。
			if (visible.length) return visible;
			const first = list[0];
			if (first) return [{
				id: String(first.id),
				size: Number(first.size),
				// web-only 模式：窗口只用来承载语音（voice-module 的 targetWindow 需要窗口），
				// 但桌面上不该出现宠物——helper 会据此隐藏窗口、跳过精灵。
				hidden: true
			}];
			return [];
		} catch {
			return [];
		}
	};
	let helper;
	let startRetryTimer;
	let electronEnsure;
	let disposed = false;
	/** 「无图形环境」提示只在进程生命周期内打一次，避免守护循环刷屏 */
	let displayWarned = false;
	/**
	* 解析浏览器打开站点用的入口 URL（带认证令牌，供 helper 的 DSH_PET_SITE_URL 使用）。
	* 0.2.x：connection.authenticatedUrl(origin)；0.3.x 起该方法已移除，改由
	* host-authentication-token 监听 "webserver/entry-url" 事件追加带 launch token 的入口。
	* 都拿不到时退回裸 origin。调用方在 apply() 同步链上，所以任何异常都不许外抛。
	*/
	const resolveSiteUrl = (origin) => {
		try {
			if (typeof ctx.connection?.authenticatedUrl === "function") return ctx.connection.authenticatedUrl(origin);
			if (typeof ctx.emit !== "function" || !ctx.webServer) return origin;
			const entries = [];
			try {
				// 与 dsh-web-app 的触发方式一致：baseUrl 带尾斜杠，监听器同步追加 entries
				ctx.emit(ctx.webServer, "webserver/entry-url", `${origin}/`, entries);
			} catch {
				/* 监听器抛错：仍尝试读取已收集到的条目 */
			}
			const selfOrigin = new URL(origin).origin;
			for (const entry of entries) {
				if (typeof entry?.url !== "string") continue;
				try {
					if (new URL(entry.url).origin === selfOrigin) return entry.url;
				} catch {
					/* 形状不对：跳过 */
				}
			}
			return origin;
		} catch {
			return origin;
		}
	};
	/** 用已确认存在的 Electron 路径拉起桌面 Helper（每只桌面宠物一个局部小窗口）。 */
	const launchHelper = (electronPath) => {
		if (helper || disposed) return;
		const port = typeof ctx.webServer?.port === "number" ? ctx.webServer.port : 0;
		if (!port || port <= 0) {
			if (!startRetryTimer) {
				startRetryTimer = setTimeout(() => {
					startRetryTimer = void 0;
					launchHelper(electronPath);
				}, 500);
				startRetryTimer.unref?.();
			}
			return;
		}
		const origin = `http://127.0.0.1:${port}`;
		const siteUrl = resolveSiteUrl(origin);
		const configUrl = `${origin}${ROUTE_PREFIX}/config`;
		helper = new HelperProcess({
			electronPath,
			env: {
				DSH_PET_CONFIG_URL: configUrl,
				DSH_PET_SITE_URL: siteUrl,
				DSH_PET_OPEN_TARGET: isDesktopHost() ? "desktop" : "site",
				DSH_PET_SCALE: "1",
				DSH_PET_BRIDGE: "1",
				DSH_PET_PETS: JSON.stringify(desktopPetList())
			},
			bridgeHandler: async (req) => {
				const result = await handlePetRoute(req.url ?? "/", req.method ?? "GET", req.body);
				if (result.kind === "file") return {
					id: req.id,
					status: 200,
					contentType: result.contentType,
					file: result.file
				};
				if (result.kind === "text") return {
					id: req.id,
					status: result.status,
					contentType: "text/plain; charset=utf-8",
					body: result.body
				};
				if (result.kind === "none") return {
					id: req.id,
					status: 204,
					contentType: "text/plain; charset=utf-8",
					body: ""
				};
				return {
					id: req.id,
					status: result.status,
					contentType: "application/json; charset=utf-8",
					body: JSON.stringify(result.obj)
				};
			}
		}, ctx.logger ?? console);
		try {
			helper.start();
			desktopModeEverActive = true;
			ctx.logger?.info?.(`dsh-pet desktop helper started (config: ${configUrl})`);
		} catch (e) {
			ctx.logger?.warn?.(`dsh-pet desktop helper start failed: ${e instanceof Error ? e.message : String(e)}`);
			helper = void 0;
		}
	};
	/** 拉起桌面 Helper：先探测本机 Electron；缺失时进程内异步下载
	*  （不 spawn 子进程，CLI node 与 DSH Desktop 均适用），下载完成后自动拉起。 */
	const startHelper = () => {
		if (helper || electronEnsure || disposed) return;
		if (!hasGraphicalDisplay()) {
			if (!displayWarned) {
				displayWarned = true;
				ctx.logger?.warn?.("[dsh-pet] 未检测到图形显示环境（DISPLAY/WAYLAND_DISPLAY 均为空），已跳过桌面宠物。浏览器内宠物不受影响；如需在服务器上启用桌面模式，请配置 Xvfb 后设置 DSH_PET_DESKTOP_FORCE=1。");
			}
			return;
		}
		const found = resolveElectronPath();
		if (found) {
			launchHelper(found);
			return;
		}
		console.warn(`[dsh-pet] Electron not found, downloading to ${defaultElectronExe()} ...`);
		electronEnsure = ensureElectronDownload().then((path) => {
			if (path) launchHelper(path);
			else console.warn("[dsh-pet] Electron download failed; desktop pet unavailable. Set DSH_PET_ELECTRON_PATH and restart, or retry later.");
		}).finally(() => {
			electronEnsure = void 0;
		});
	};
	/** 停止桌面 Helper（保留配置，可再次拉起）。宿主退出/插件卸载路径：不等它退干净（见 stopAndWait）。 */
	const stopHelper = (reason = "settings-change") => {
		if (startRetryTimer) {
			clearTimeout(startRetryTimer);
			startRetryTimer = void 0;
		}
		helper?.stop(reason);
		helper = void 0;
	};
	/** 停止并**等旧 helper 真正退出**：配置变更触发的"停旧起新"专用（issue #64）。 */
	const stopHelperAndWait = async (reason) => {
		if (startRetryTimer) {
			clearTimeout(startRetryTimer);
			startRetryTimer = void 0;
		}
		const old = helper;
		helper = void 0;
		await old?.stopAndWait(reason);
	};
	/**
	* 宠物配置（display / size 等）变更后：重解析桌面宠物，**等旧 helper 退出**再拉起新的。
	*
	* 为什么要等（issue #64）：Electron 收到 SIGTERM 后关窗是异步的（几百 ms 起），"发完 kill 就 spawn
	* 新进程"会让旧窗口（旧大小）与新窗口（新大小）短暂共存——用户看到的就是"改完大小冒出来第二只宠物"。
	* 为什么要串行：连续保存会触发多次重启，两次重启交错同样会同时拉起两个 helper，所以用队列串起来。
	* 队列自身绝不留下 rejected 状态，否则后续保存再也不会重启 helper。
	*/
	let desktopSyncQueue = Promise.resolve();
	const syncDesktop = () => {
		desktopSyncQueue = desktopSyncQueue.then(async () => {
			refreshDesktop();
			await stopHelperAndWait("desktop-config-change");
			startHelper();
		}).catch((e) => {
			ctx.logger?.warn?.(`[dsh-pet] 重启桌面 Helper 失败：${e instanceof Error ? e.message : String(e)}`);
		});
		return desktopSyncQueue;
	};
	/** 扩展名 → 素材子目录名（webm → webm/，mov → mov/；其余落在动画目录平级放行） */
	const animSubdirFor = (ext) => ext === ".mov" ? "mov" : "webm";
	/** 包内动画素材根：按扩展名取子目录（webm/ 随包发布；mov/ 不存在时为 404 兜底，仅 macOS 自维护）。 */
	const assetRootFor = (ext) => join(PACKAGE_ROOT, "assets", animSubdirFor(ext));
	/** 用户动画根：按扩展名取子目录（main-animation/webm 或 main-animation/mov）。 */
	const userRootFor = (ext) => join(thumbUserRoot, animSubdirFor(ext));
	/** 单次业务路由(WebServer 注册 → HTTP 落盘 / 桌面 Helper 管道 → scheme 应答,共用同一份实现):
	*  输入只需 rawUrl(/dsh-pet-7340/... + 查询) + method + body 文本;返回 RouteResult(JSON/文本/文件),
	*  消费方各自落盘——业务逻辑只有一份,两端天然一致(硬契约:浏览器/桌面行为严格对齐)。
	*  signal（可选）：调用方断开时**中止挂起等待**（只有 /playback 的 wait 分支会用到）。
	*  管道侧不传——桌面渲染端不查 /playback；HTTP 侧由注册处按 res 的 close 触发。 */
	const handlePetRoute = async (rawUrl, method, body, signal) => {
		const url = new URL(rawUrl, "http://localhost");
		const rest = decodeURIComponent(url.pathname.slice(ROUTE_PREFIX.length + 1));
		if (rest === "config") {
			if (method === "GET") try {
				return {
					kind: "json",
					status: 200,
					obj: readAllConfig(configPaths),
					headers: { "cache-control": "no-cache, no-store" }
				};
			} catch (e) {
				return {
					kind: "json",
					status: 500,
					obj: { error: e instanceof Error ? e.message : String(e) }
				};
			}
			if (method === "PUT") try {
				const parsed = JSON.parse(body ?? "");
				const existing = readUserConfig(configPaths);
				const clean = saveUserConfig(parsed, existing);
				if (!clean) return {
					kind: "json",
					status: 400,
					obj: { error: "invalid pet config: expected { pets:[{name?,id,size,balanceEnabled,display,position:{corner,marginX,marginY}}] }（display 为 web/desktop/both/none 之一；可选顶层 notificationsEnabled / whisperImageEnabled / chatImageEnabled 布尔；可选宠物布尔 whisperEnabled / workStatusEnabled / fixedEnabled）" }
				};
				if (url.searchParams.get("force") !== "1" && userConfigUnparsable(configPaths)) return {
					kind: "json",
					status: 409,
					obj: {
						error: "user config is unparsable",
						needConfirm: true,
						userFile: userConfigPath
					}
				};
				await mkdir(userRoot, { recursive: true });
				await writeFile(userConfigPath, JSON.stringify(clean, null, 2), "utf8");
				syncDesktop();
				return {
					kind: "json",
					status: 200,
					obj: readAllConfig(configPaths)
				};
			} catch {
				return {
					kind: "json",
					status: 400,
					obj: { error: "invalid JSON body" }
				};
			}
			if (method === "POST") {
				try {
					syncUserConfigFromDefault(configPaths);
				} catch (e) {
					return {
						kind: "json",
						status: 500,
						obj: { error: e instanceof Error ? e.message : String(e) }
					};
				}
				syncDesktop();
				return {
					kind: "json",
					status: 200,
					obj: readAllConfig(configPaths)
				};
			}
			return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
		}
		// ---- 性格与知识（前端「性格与知识」卡片用；可见可删）----
		if (rest === "persona") {
			if (method !== "GET") return { kind: "json", status: 405, obj: { error: "method not allowed" } };
			try {
				const raw = await readFile(personaPath, "utf8");
				const p = JSON.parse(raw);
				const g = p && p.grown && typeof p.grown === "object" ? p.grown : {};
				return {
					kind: "json", status: 200, headers: { "cache-control": "no-store" },
					obj: {
						ok: true,
						preset: p && p.preset ? { name: String(p.preset.name || ""), text: String(p.preset.text || "") } : null,
						traits: Array.isArray(g.traits) ? g.traits.filter((t) => t && !t.archived) : [],
						preferences: Array.isArray(g.preferences) ? g.preferences.filter((t) => t && !t.archived) : []
					}
				};
			} catch (_) {
				return { kind: "json", status: 200, obj: { ok: true, preset: null, traits: [], preferences: [] } };
			}
		}
		if (rest === "persona/item") {
			if (method !== "DELETE") return { kind: "json", status: 405, obj: { error: "method not allowed" } };
			const kind = String(url.searchParams.get("kind") || "trait");
			const idOrText = String(url.searchParams.get("id") || "");
			if (!idOrText) return { kind: "json", status: 400, obj: { ok: false, error: "缺少 id" } };
			try {
				const raw = await readFile(personaPath, "utf8");
				const p = JSON.parse(raw);
				p.grown = p.grown && typeof p.grown === "object" ? p.grown : {};
				const arr = kind === "pref" ? (Array.isArray(p.grown.preferences) ? p.grown.preferences : [])
				                            : (Array.isArray(p.grown.traits) ? p.grown.traits : []);
				// 用 text 或 id 匹配（traits 没有 id 字段，用 text 作为标识）
				const idx = arr.findIndex((t) => t && (String(t.id || "") === idOrText || String(t.text || "") === idOrText));
				if (idx < 0) return { kind: "json", status: 404, obj: { ok: false, error: "没找到这条" } };
				arr.splice(idx, 1);
				if (kind === "pref") p.grown.preferences = arr; else p.grown.traits = arr;
				await savePersona(p);
				return { kind: "json", status: 200, obj: { ok: true, removed: 1 } };
			} catch (e) {
				return { kind: "json", status: 500, obj: { ok: false, error: e instanceof Error ? e.message : String(e) } };
			}
		}
		if (rest === "knowledge") {
			if (method !== "GET") return { kind: "json", status: 405, obj: { error: "method not allowed" } };
			try {
				const k = readKnowledgeSync();
				const now = Date.now();
				// 管理卡片：文件里所有条目都返回（可见可删），并标注 fresh，
				// 过期条目也应能被看到/删除（宠物聊天侧另有 isFresh 过滤，不受影响）
				const items = (Array.isArray(k.items) ? k.items : []).map((it) => ({ ...it, fresh: isFresh(it, now) }));
				return { kind: "json", status: 200, headers: { "cache-control": "no-store" }, obj: { ok: true, items } };
			} catch (_) {
				return { kind: "json", status: 200, obj: { ok: true, items: [] } };
			}
		}
		if (rest === "knowledge/item") {
			if (method !== "DELETE") return { kind: "json", status: 405, obj: { error: "method not allowed" } };
			const id = String(url.searchParams.get("id") || "");
			if (!id) return { kind: "json", status: 400, obj: { ok: false, error: "缺少 id" } };
			try {
				const k = readKnowledgeSync();
				const before = Array.isArray(k.items) ? k.items.length : 0;
				k.items = (Array.isArray(k.items) ? k.items : []).filter((it) => String(it && it.id || "") !== id);
				if (k.items.length === before) return { kind: "json", status: 404, obj: { ok: false, error: "没找到这条" } };
				writeKnowledgeSync({ version: 1, items: k.items });
				return { kind: "json", status: 200, obj: { ok: true, removed: before - k.items.length } };
			} catch (e) {
				return { kind: "json", status: 500, obj: { ok: false, error: e instanceof Error ? e.message : String(e) } };
			}
		}
		if (rest === "pet-display") {
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			const fail = (reason, message) => ({
				kind: "json",
				status: 200,
				obj: {
					ok: false,
					reason,
					message
				}
			});
			let payload;
			try {
				payload = JSON.parse(body ?? "");
			} catch {
				return {
					kind: "json",
					status: 400,
					obj: { error: "invalid JSON body" }
				};
			}
			const petId$1 = typeof payload.id === "string" ? payload.id.trim() : "";
			const nextDisplay = String(payload.display ?? "");
			if (!petId$1) return fail("pet-required", "pet 必填：要指定操作哪只桌宠");
			if (!PET_DISPLAY_SET.has(nextDisplay)) return fail("bad-request", `display 必须是 web / desktop / both / none：${nextDisplay}`);
			let merged;
			try {
				merged = readAllConfig(configPaths);
			} catch (e) {
				return fail("generate-error", e instanceof Error ? e.message : String(e));
			}
			const hit = findPetInstance(merged, petId$1);
			if (!hit) return fail("unknown-pet", `没有这只桌宠：${petId$1}`);
			let layerPath;
			let layerDir;
			let existing;
			if (hit.entry === "main") {
				layerPath = userConfigPath;
				layerDir = userRoot;
				existing = readUserConfig(configPaths);
			} else {
				const file$1 = readPetConfigEntry(configPaths, hit.entry);
				if (!file$1) return fail("generate-error", `宠物条目配置文件找不到：${hit.entry}`);
				layerPath = file$1.path;
				layerDir = petConfigDir;
				existing = file$1.raw;
			}
			const layerPets = Array.isArray(hit.conf.pets) ? hit.conf.pets : [];
			const pets = layerPets.map((p) => String(p.id) === petId$1 ? {
				...p,
				display: nextDisplay
			} : p);
			const clean = saveUserConfig({ pets }, existing);
			if (!clean) return fail("bad-request", "宠物配置非法");
			try {
				await mkdir(layerDir, { recursive: true });
				await writeFile(layerPath, JSON.stringify(clean, null, 2), "utf8");
			} catch (e) {
				return fail("generate-error", e instanceof Error ? e.message : String(e));
			}
			state.writeSection("config", {});
			if (nextDisplay === "none") lock.release({
				petId: petId$1,
				force: true
			});
			syncDesktop();
			return {
				kind: "json",
				status: 200,
				obj: readAllConfig(configPaths)
			};
		}
		if (rest === "reload") {
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			syncDesktop();
			return {
				kind: "json",
				status: 200,
				obj: { reloading: true }
			};
		}
		if (rest === "config/meta") return {
			kind: "json",
			status: 200,
			obj: {
				user: userConfigPath,
				default: join(PACKAGE_ROOT, "assets", "config.jsonc"),
				animations: thumbUserRoot,
				memes: memesUserRoot,
				storage: storageEntries({
					userDataRoot: userRoot,
					electronDir: electronLandingDir(),
					home: homedir(),
					packageRoot: PACKAGE_ROOT
				}),
				profile: profileNameFrom(PACKAGE_ROOT) ?? ""
			}
		};
		if (rest === "menu/item") {
			if (method === "DELETE") {
				const result$1 = menuRegistry.clear(url.searchParams.get("owner") ?? "");
				if (!result$1.ok) return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: result$1.reason,
						message: result$1.message
					}
				};
				state.writeSection("menu", { items: menuRegistry.snapshot() });
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: true,
						removed: result$1.removed
					}
				};
			}
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			let parsed;
			try {
				parsed = JSON.parse(body ?? "");
			} catch {
				return {
					kind: "json",
					status: 400,
					obj: { error: "invalid JSON body" }
				};
			}
			const result = menuRegistry.register(parsed);
			if (!result.ok) return {
				kind: "json",
				status: 200,
				obj: {
					ok: false,
					reason: result.reason,
					message: result.message
				}
			};
			state.writeSection("menu", { items: menuRegistry.snapshot() });
			return {
				kind: "json",
				status: 200,
				obj: { ok: true }
			};
		}
		if (rest === "menu/events") {
			if (method !== "GET") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			const owner = url.searchParams.get("owner") ?? "";
			const rawWait = Number(url.searchParams.get("wait") ?? "0");
			const waitMs = Number.isFinite(rawWait) && rawWait > 0 ? Math.min(rawWait, MENU_WAIT_MAX_MS) : 0;
			const events = await menuRegistry.poll(owner, waitMs);
			if (events === null) return {
				kind: "json",
				status: 200,
				obj: {
					ok: false,
					reason: "unknown-owner",
					message: "这个 owner 没有注册，重新注册即可"
				}
			};
			return {
				kind: "json",
				status: 200,
				obj: {
					ok: true,
					events
				}
			};
		}
		if (rest === "menu/click") {
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			let parsed;
			try {
				parsed = JSON.parse(body ?? "");
			} catch {
				return {
					kind: "json",
					status: 400,
					obj: { error: "invalid JSON body" }
				};
			}
			return {
				kind: "json",
				status: 200,
				obj: menuRegistry.click(parsed)
			};
		}
		if (rest === "models") {
			if (method !== "GET") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			try {
				const llm = ctx.llm;
				const named = (id, name$1) => {
					const pid = String(id ?? "");
					return {
						id: pid,
						name: String(name$1 ?? "") || pid
					};
				};
				let providers = (typeof llm?.listProviders === "function" ? llm.listProviders() : []).map((p) => named(p?.id, p?.name));
				if (providers.length === 0 && typeof llm?.listConfigurableProviders === "function") providers = llm.listConfigurableProviders().map((p) => named(p?.provider, p?.displayName));
				providers = providers.filter((p) => p.id);
				const catalog = await Promise.all(providers.map(async (p) => {
					let models = [];
					try {
						const list = await llm?.listModels?.(p.id);
						models = (Array.isArray(list) ? list : []).map((m) => named(m?.id, m?.name)).filter((m) => m.id);
					} catch {}
					return {
						...p,
						models
					};
				}));
				return {
					kind: "json",
					status: 200,
					obj: { providers: catalog }
				};
			} catch (e) {
				return {
					kind: "json",
					status: 500,
					obj: { error: e instanceof Error ? e.message : String(e) }
				};
			}
		}
		if (rest === "state") {
			if (method !== "GET") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			const headers = { "cache-control": "no-cache, no-store" };
			const parsed = parseStateWaitQuery(url.searchParams.get("since"), url.searchParams.get("timeout"));
			if (parsed.kind === "error") return {
				kind: "json",
				status: 400,
				obj: { error: parsed.error }
			};
			const current = state.read();
			if (parsed.kind === "none" || current.counter !== parsed.since) return {
				kind: "json",
				status: 200,
				obj: current,
				headers
			};
			const since = parsed.since;
			return await new Promise((resolveWait) => {
				let settled = false;
				/** 收尾：只认第一次（唤醒 / 超时 / 取消 / 调用方断开 都可能先后到达） */
				const settle = (result) => {
					if (settled) return;
					settled = true;
					resolveWait(result);
				};
				const cancel = state.wait({
					since,
					timeoutMs: parsed.timeoutMs,
					onWake: () => settle({
						kind: "json",
						status: 200,
						obj: state.read(),
						headers
					})
				});
				const onAbort = () => {
					cancel();
					settle({ kind: "none" });
				};
				if (signal?.aborted) {
					onAbort();
					return;
				}
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
		if (rest === "work-status") {
			if (method === "DELETE") {
				if (workStatus.clear(EXTERNAL_WORK_SESSION)) publishWorkStatus();
				return {
					kind: "text",
					status: 204,
					body: ""
				};
			}
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			if (Buffer.byteLength(body ?? "", "utf8") > 8 * 1024) return {
				kind: "json",
				status: 413,
				obj: { error: "body too large" }
			};
			let parsed;
			try {
				parsed = JSON.parse(body ?? "");
			} catch {
				return {
					kind: "json",
					status: 400,
					obj: { error: "invalid JSON body" }
				};
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {
				kind: "json",
				status: 400,
				obj: { error: "invalid JSON body" }
			};
			const payload = parsed;
			const state$1 = payload.state;
			if (typeof state$1 !== "string" || !HOST_WORK_STATUS_STATES.includes(state$1)) return {
				kind: "json",
				status: 400,
				obj: { error: "invalid state" }
			};
			let task;
			if (Object.prototype.hasOwnProperty.call(payload, "task")) if (payload.task === null) task = null;
			else if (typeof payload.task === "string") {
				const trimmed = payload.task.trim();
				if (trimmed === "") task = null;
				else if (Array.from(trimmed).length > TASK_TEXT_MAX) return {
					kind: "json",
					status: 400,
					obj: { error: `task too long (max ${TASK_TEXT_MAX} code points)` }
				};
				else task = trimmed;
			} else return {
				kind: "json",
				status: 400,
				obj: { error: "invalid task" }
			};
			externalWorkSeq += 1;
			workStatus.setState(EXTERNAL_WORK_SESSION, state$1, externalWorkSeq);
			if (task !== void 0) workStatus.setTask(EXTERNAL_WORK_SESSION, task);
			publishWorkStatus();
			return {
				kind: "json",
				status: 200,
				obj: {
					state: workStatus.stateOf(EXTERNAL_WORK_SESSION) ?? state$1,
					task: workStatus.taskOf(EXTERNAL_WORK_SESSION)
				}
			};
		}
		if (rest === "balance") {
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			await refreshBalance(true);
			return {
				kind: "json",
				status: 200,
				obj: { ok: true }
			};
		}
		if (rest === "lock" || rest === "lock/release") {
			const isRelease = rest === "lock/release";
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			let parsed;
			try {
				parsed = JSON.parse(body ?? "null");
			} catch {
				return {
					kind: "json",
					status: 400,
					obj: { error: "invalid JSON body" }
				};
			}
			const o = parsed && typeof parsed === "object" ? parsed : {};
			try {
				const who = requirePet(url.searchParams, () => readAllConfig(configPaths), { surface: !isRelease });
				if (!who.ok) return who.res;
				const petId$1 = who.petId;
				if (isRelease) {
					const d$1 = lock.release({
						petId: petId$1,
						lockId: o.lockId,
						force: o.force
					});
					if (!d$1.ok) {
						const obj$1 = {
							ok: false,
							reason: d$1.reason,
							message: d$1.message
						};
						if (d$1.reason === "lock-lost") obj$1.cause = d$1.cause;
						return {
							kind: "json",
							status: 200,
							obj: obj$1
						};
					}
					return {
						kind: "json",
						status: 200,
						obj: { ok: true }
					};
				}
				const d = lock.acquire({
					petId: petId$1,
					lockId: o.lockId,
					ttl: o.ttl
				});
				if (!d.ok) {
					const obj$1 = {
						ok: false,
						reason: d.reason,
						message: d.message
					};
					if (d.reason === "locked") obj$1.expiresAt = d.expiresAt;
					if (d.reason === "lock-lost") obj$1.cause = d.cause;
					return {
						kind: "json",
						status: 200,
						obj: obj$1
					};
				}
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: true,
						lockId: d.lockId,
						petId: d.petId,
						expiresAt: d.expiresAt
					}
				};
			} catch (e) {
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: "generate-error",
						message: e instanceof Error ? e.message : String(e)
					}
				};
			}
		}
		if (rest === "whisper") {
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			try {
				const who = requirePet(url.searchParams, () => readAllConfig(configPaths), { surface: true });
				if (!who.ok) return who.res;
				const r = await publishWhisper(who.petId);
				if (r.ok) return {
					kind: "json",
					status: 200,
					obj: {
						ok: true,
						text: r.text,
						...r.image ? { image: r.image } : {}
					}
				};
				const obj$1 = {
					ok: false,
					reason: r.reason
				};
				if (r.message) obj$1.message = r.message;
				return {
					kind: "json",
					status: 200,
					obj: obj$1
				};
			} catch (e) {
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: "generate-error",
						message: e instanceof Error ? e.message : String(e)
					}
				};
			}
		}
		if (rest === "context") {
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			try {
				const parsed = JSON.parse(body ?? "null") ?? {};
				// 只读端点（等价 /chat GET）：不做 surface 校验（渲染端可见效果才需要，见 requirePet 注释）
				const who = requirePet(url.searchParams, () => readAllConfig(configPaths));
				if (!who.ok) return who.res;
				const cfg2 = readAllConfig(configPaths);
				const found2 = findPetInstance(cfg2, who.petId);
				if (!found2) return {
					kind: "json",
					status: 200,
					obj: { ok: false, reason: "unknown-pet" }
				};
				// ⭐ 统一上下文（getText 从 body 拿，等价于画面的标题/正文）
				const petCtx = await buildPetContext(found2, {
					query: String(parsed.query || ""),
					rounds: Number(parsed.rounds) || 2,
					include: { knowledge: !!parsed.query }
				});
				return {
					kind: "json", status: 200,
					obj: { ok: true, system: petCtx.system, history: petCtx.history }
				};
			} catch (e) {
				return {
					kind: "json", status: 200,
					obj: { ok: false, reason: "context-error", message: e instanceof Error ? e.message : String(e) }
				};
			}
		}
		if (rest === "broadcast") {
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			let parsed;
			try {
				parsed = JSON.parse(body ?? "null");
			} catch {
				return {
					kind: "json",
					status: 400,
					obj: { error: "invalid JSON body" }
				};
			}
			const o = parsed && typeof parsed === "object" ? parsed : {};
			if (!normalizeBroadcastText(o.text)) return {
				kind: "json",
				status: 200,
				obj: {
					ok: false,
					reason: "bad-request",
					message: "text 为空"
				}
			};
			const duration = normalizeBroadcastDuration(o.duration);
			if (duration === null) return {
				kind: "json",
				status: 200,
				obj: {
					ok: false,
					reason: "bad-request",
					message: "duration 必须是 ≥0 的有限数字（毫秒）"
				}
			};
			const anim = normalizeBroadcastAnim(o.anim);
			try {
				const cfg = readAllConfig(configPaths);
				const d = decideBroadcast({
					cfg,
					requested: String(url.searchParams.get("pet") ?? ""),
					text: o.text,
					image: o.image,
					url: o.url,
					duration,
					anim,
					memeDirs: memeDirsFor
				});
				if (!d.ok) return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: d.reason,
						message: d.message
					}
				};
				const noSurface = surfaceBlocked(cfg, d.petId, url.searchParams);
				if (noSurface) return noSurface;
				const blocked = lockBlocked(d.petId, url.searchParams);
				if (blocked) return blocked;
				const pic = d.url !== void 0 ? { url: d.url } : d.image !== void 0 ? { image: d.image } : {};
				state.writePet(d.petId, "say", {
					text: d.text,
					...pic,
					duration: d.duration,
					anim: d.anim
				});
				return {
					kind: "json",
					status: 200,
					obj: { ok: true }
				};
			} catch (e) {
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: "generate-error",
						message: e instanceof Error ? e.message : String(e)
					}
				};
			}
		}
		if (rest === "bubble/clear") {
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			try {
				const cfg = readAllConfig(configPaths);
				const d = decideBubbleClear({
					cfg,
					requested: String(url.searchParams.get("pet") ?? "")
				});
				if (!d.ok) return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: d.reason,
						message: d.message
					}
				};
				const noSurface = surfaceBlocked(cfg, d.petId, url.searchParams);
				if (noSurface) return noSurface;
				const blocked = lockBlocked(d.petId, url.searchParams);
				if (blocked) return blocked;
				state.writePet(d.petId, "say", { clear: true });
				return {
					kind: "json",
					status: 200,
					obj: { ok: true }
				};
			} catch (e) {
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: "generate-error",
						message: e instanceof Error ? e.message : String(e)
					}
				};
			}
		}
		if (rest === "anim") {
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			let parsed;
			try {
				parsed = JSON.parse(body ?? "null");
			} catch {
				return {
					kind: "json",
					status: 400,
					obj: { error: "invalid JSON body" }
				};
			}
			const o = parsed && typeof parsed === "object" ? parsed : {};
			try {
				const cfg = readAllConfig(configPaths);
				const d = decideAnim({
					cfg,
					requested: String(url.searchParams.get("pet") ?? ""),
					name: o.name,
					url: o.url,
					facing: o.facing
				});
				if (!d.ok) return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: d.reason,
						message: d.message
					}
				};
				const noSurface = surfaceBlocked(cfg, d.petId, url.searchParams);
				if (noSurface) return noSurface;
				const blocked = lockBlocked(d.petId, url.searchParams);
				if (blocked) return blocked;
				const record = playback.create(d.petId, d.url ?? d.name ?? "");
				state.writePet(d.petId, "anim", {
					...d.url !== void 0 ? { url: d.url } : { name: d.name },
					playbackId: record.playbackId,
					...d.facing === void 0 ? {} : { facing: d.facing }
				});
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: true,
						playbackId: record.playbackId
					}
				};
			} catch (e) {
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: "generate-error",
						message: e instanceof Error ? e.message : String(e)
					}
				};
			}
		}
		if (rest === "position" || rest === "throw") {
			const isPosition = rest === "position";
			if (method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			let parsed;
			try {
				parsed = JSON.parse(body ?? "null");
			} catch {
				return {
					kind: "json",
					status: 400,
					obj: { error: "invalid JSON body" }
				};
			}
			const o = parsed && typeof parsed === "object" ? parsed : {};
			try {
				const cfg = readAllConfig(configPaths);
				const requested = String(url.searchParams.get("pet") ?? "");
				if (isPosition) {
					const d$1 = decidePosition({
						cfg,
						requested,
						x: o.x,
						y: o.y,
						mode: o.mode,
						duration: o.duration
					});
					if (!d$1.ok) return {
						kind: "json",
						status: 200,
						obj: {
							ok: false,
							reason: d$1.reason,
							message: d$1.message
						}
					};
					const noSurface$1 = surfaceBlocked(cfg, d$1.petId, url.searchParams);
					if (noSurface$1) return noSurface$1;
					const blocked$1 = lockBlocked(d$1.petId, url.searchParams);
					if (blocked$1) return blocked$1;
					state.writePet(d$1.petId, "position", positionLeafData(d$1));
					return {
						kind: "json",
						status: 200,
						obj: {
							ok: true,
							x: d$1.x,
							y: d$1.y
						}
					};
				}
				const d = decideThrow({
					cfg,
					requested,
					angle: o.angle,
					power: o.power
				});
				if (!d.ok) return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: d.reason,
						message: d.message
					}
				};
				const noSurface = surfaceBlocked(cfg, d.petId, url.searchParams);
				if (noSurface) return noSurface;
				const blocked = lockBlocked(d.petId, url.searchParams);
				if (blocked) return blocked;
				state.writePet(d.petId, "throw", {
					angle: d.angle,
					power: d.power
				});
				return {
					kind: "json",
					status: 200,
					obj: { ok: true }
				};
			} catch (e) {
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: "generate-error",
						message: e instanceof Error ? e.message : String(e)
					}
				};
			}
		}
		if (rest === "pose" || rest === "pose/report") {
			const isReport = rest === "pose/report";
			if (isReport && method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			if (!isReport && method !== "GET") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			let parsedPose;
			if (isReport) try {
				parsedPose = JSON.parse(body ?? "null");
			} catch {
				return {
					kind: "json",
					status: 400,
					obj: { error: "invalid JSON body" }
				};
			}
			try {
				const who = requirePet(url.searchParams, () => readAllConfig(configPaths));
				if (!who.ok) return who.res;
				if (isReport) {
					const p = normalizePoseInput(parsedPose);
					if (!p.ok) return {
						kind: "json",
						status: 200,
						obj: {
							ok: false,
							reason: p.reason,
							message: p.message
						}
					};
					pose.set(who.petId, p.pose);
					return {
						kind: "json",
						status: 200,
						obj: { ok: true }
					};
				}
				const display = String(who.pet.display ?? "");
				if (!displayCovers("desktop", display)) return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: "pet-not-displayed",
						message: who.petId + " 的显示模式是 " + display + "；桌面端实况只对 display 含 desktop 的宠物有",
						display
					}
				};
				const snap = pose.get(who.petId);
				if (snap === void 0) return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: "pose-unavailable",
						message: "还没收到过这只宠物的桌面端实况（桌面端没起来，或刚重启还没来得及上报）"
					}
				};
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: true,
						petId: who.petId,
						...snap
					}
				};
			} catch (e) {
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: "generate-error",
						message: e instanceof Error ? e.message : String(e)
					}
				};
			}
		}
		const playbackPath = rest === "playback" || rest.startsWith("playback/") ? parsePlaybackPath(rest) : void 0;
		if (playbackPath) {
			const playbackId = playbackPath.playbackId;
			if (playbackPath.isReport) {
				if (method !== "POST") return {
					kind: "json",
					status: 405,
					obj: { error: "method not allowed" }
				};
				let reported;
				try {
					reported = JSON.parse(body ?? "null");
				} catch {
					return {
						kind: "json",
						status: 400,
						obj: { error: "invalid JSON body" }
					};
				}
				const o = reported && typeof reported === "object" ? reported : {};
				const outcome = playback.report(playbackId, o.status, o.reason);
				if (outcome === "unknown") return {
					kind: "json",
					status: 404,
					obj: { error: "unknown playback" }
				};
				if (outcome === "invalid") return {
					kind: "json",
					status: 400,
					obj: { error: "invalid status" }
				};
				return {
					kind: "json",
					status: 200,
					obj: { ok: true }
				};
			}
			if (method !== "GET") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			const record = playback.get(playbackId);
			if (!record) return {
				kind: "json",
				status: 404,
				obj: { error: "unknown playback" }
			};
			const parsed = parseWaitQuery(url.searchParams.get("wait"), url.searchParams.get("timeout"));
			if (parsed.kind === "error") return {
				kind: "json",
				status: 400,
				obj: { error: parsed.error }
			};
			if (parsed.kind === "none") return {
				kind: "json",
				status: 200,
				obj: {
					...record,
					matched: false
				}
			};
			const { wait: waitList, timeoutMs } = parsed;
			if (waitList.includes(record.status)) return {
				kind: "json",
				status: 200,
				obj: {
					...record,
					matched: true
				}
			};
			return await new Promise((resolveWait) => {
				let settled = false;
				/** 收尾：只认第一次（唤醒 / 超时 / 取消 / 调用方断开 都可能先后到达） */
				const settle = (result) => {
					if (settled) return;
					settled = true;
					resolveWait(result);
				};
				const cancel = playback.wait({
					playbackId,
					wait: waitList,
					timeoutMs,
					onWake: (r, matched) => settle({
						kind: "json",
						status: 200,
						obj: {
							...r,
							matched
						}
					})
				});
				if (cancel === void 0) {
					settle({
						kind: "json",
						status: 404,
						obj: { error: "unknown playback" }
					});
					return;
				}
				const onAbort = () => {
					cancel();
					settle({ kind: "none" });
				};
				if (signal?.aborted) {
					onAbort();
					return;
				}
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
		if (rest === "chat") {
			if (method !== "GET" && method !== "POST") return {
				kind: "json",
				status: 405,
				obj: { error: "method not allowed" }
			};
			try {
				const roundsRaw = method === "GET" ? url.searchParams.get("rounds") : null;
				let roundsOverride = null;
				if (roundsRaw !== null && roundsRaw.trim() !== "") {
					const n = Number(roundsRaw);
					if (!Number.isInteger(n) || n < 0 || n > 200) return {
						kind: "json",
						status: 200,
						obj: {
							ok: false,
							reason: "bad-request",
							message: "rounds 必须是 0–200 的整数（不传则用配置）"
						}
					};
					roundsOverride = n;
				}
				let cfgCache;
				const cfg = () => cfgCache ?? (cfgCache = readAllConfig(configPaths));
				const who = requirePet(url.searchParams, cfg, { surface: method === "POST" });
				if (!who.ok) return who.res;
				const petId$1 = who.petId;
				if (method === "GET") {
					const mem = await readMemory();
					const bucket = mem[who.entry] ?? {};
					const list = (bucket[petId$1]?.messages ?? []).slice();
					const rounds = roundsOverride ?? memoryRounds(who.conf);
					const messages = selectMemory(list, rounds, "");
					return {
						kind: "json",
						status: 200,
						obj: {
							ok: true,
							messages,
							rounds
						}
					};
				}
				if (method === "POST") {
					const parsed = JSON.parse(body ?? "null") ?? {};
					const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
					// 系统内部调用（任务汇报 / 闲聊模板 / 自玩汇报）用 nostore 标记：只生成回复，不写记忆。
					const nostore = parsed.nostore === true || String(url.searchParams.get("nostore") || "") === "1";
					if (!text) return {
						kind: "json",
						status: 200,
						obj: {
							ok: false,
							reason: "bad-request",
							message: "消息为空"
						}
					};
					if (text.length > 2e3) return {
						kind: "json",
						status: 200,
						obj: {
							ok: false,
							reason: "bad-request",
							message: "消息过长（限 2000 字）"
						}
					};
					// ⭐ 纯净判断模式（plain=1）：不注入人设/记忆/图片池，只当纯 LLM 用。
					//    用于刷B站的粗筛、judge_auto、judge_deep 等「要求结构化输出」的场景——
					//    否则桌宠人格会让它拒答/跑题/闲聊，导致解析失败。
					//    ⚠️ 模型仍用插件当前的 chatModel（configuredModel(found.conf,"chatModel")）。
					const plain = parsed.plain === true || String(url.searchParams.get("plain") || "") === "1";
					// ⭐ 2026-12-14：音乐口语指令优先（对话和闲聊时用户说的话都走 /chat，接在这一处即可）。
					//    用户澄清：「对话和闲聊，指"都要能响应放歌指令"，而不是"都要主动放"」
					//    ⇒ 只做被动响应；主动放歌属碎碎念，第二批做。
					//    ⚠️ plain=1 是内部判断通道（planner/judge），绝不能被音乐拦截（否则规划 prompt 被当指令执行）。
					if (!plain) {
						try {
							const musicCmd = await handleMusicCommandHost(text);
							if (musicCmd && musicCmd.handled) {
								// nostore 只是「不写记忆」，音乐指令照样要回应（跟记忆无关）
								return {
									kind: "json",
									status: 200,
									obj: {
										ok: true,
										text: musicCmd.reply,
										image: "",
										music: true
									}
								};
							}
						} catch (e) {
							console.warn("[dsh-pet] music command failed: " + (e && e.message ? e.message : String(e)));
						}
					}
					const ctrl = await maybeRunControlCommand(text);
					if (ctrl) return {
						kind: "json",
						status: 200,
						obj: ctrl
					};
					if (plain) {
						const cfg2 = readAllConfig(configPaths);
						const found2 = findPetInstance(cfg2, petId$1);
						if (!found2) {
							return {
								kind: "json",
								status: 200,
								obj: { ok: false, reason: "unknown-pet", message: "没有这只桌宠：" + petId$1 }
							};
						}
						const plainRes = await generateChat(
							ctx, "", [], text, [], configuredModel(found2.conf, "chatModel")
						);
						return { kind: "json", status: 200, obj: plainRes };
					}
					const result = await chatWithPet(petId$1, text, { nostore });
					return {
						kind: "json",
						status: 200,
						obj: result
					};
				}
			} catch (e) {
				return {
					kind: "json",
					status: 200,
					obj: {
						ok: false,
						reason: "generate-error",
						message: e instanceof Error ? e.message : String(e)
					}
				};
			}
		}
		const [scope, ...restParts] = rest.split("/");
		if (scope === "font") {
			const fontRoot = join(PACKAGE_ROOT, "assets", "fonts");
			const fontFile = resolveExisting(fontRoot, restParts.join("/"));
			if (fontFile === void 0) return {
				kind: "text",
				status: 404,
				body: "dsh-pet: font not found"
			};
			const ext$1 = fontFile.slice(fontFile.lastIndexOf(".")).toLowerCase();
			return {
				kind: "file",
				file: fontFile,
				contentType: MIME[ext$1] ?? "application/octet-stream"
			};
		}
		if (scope === "pic") {
			if (restParts[0] === "memes") {
				const segs = restParts.slice(1);
				const scoped = segs.length >= 2;
				const assetRoot = scoped ? segs[0] : "main";
				if (scoped && (assetRoot.length > 64 || ID_FORBIDDEN.test(assetRoot))) return {
					kind: "text",
					status: 400,
					body: "dsh-pet: invalid asset root"
				};
				const rel = (scoped ? segs.slice(1) : segs).join("/");
				let picFile$1;
				for (const dir of memeDirsFor(assetRoot)) {
					picFile$1 = resolveExisting(dir, rel);
					if (picFile$1 !== void 0) break;
				}
				if (picFile$1 === void 0) return {
					kind: "text",
					status: 404,
					body: "dsh-pet: pic not found"
				};
				const ext$2 = picFile$1.slice(picFile$1.lastIndexOf(".")).toLowerCase();
				return {
					kind: "file",
					file: picFile$1,
					contentType: MIME[ext$2] ?? "application/octet-stream"
				};
			}
			const picRoot = join(PACKAGE_ROOT, "assets", "pic");
			const picFile = resolveExisting(picRoot, restParts.join("/"));
			if (picFile === void 0) return {
				kind: "text",
				status: 404,
				body: "dsh-pet: pic not found"
			};
			const ext$1 = picFile.slice(picFile.lastIndexOf(".")).toLowerCase();
			return {
				kind: "file",
				file: picFile,
				contentType: MIME[ext$1] ?? "application/octet-stream"
			};
		}
		if (scope !== "thumb") return {
			kind: "text",
			status: 400,
			body: "dsh-pet: expected /dsh-pet-7340/thumb/<petId>/<file>"
		};
		const [petId, ...nameParts] = restParts;
		if (!petId || nameParts.length === 0) return {
			kind: "text",
			status: 400,
			body: "dsh-pet: expected /dsh-pet-7340/thumb/<petId>/<file>"
		};
		if (ID_FORBIDDEN.test(petId)) return {
			kind: "text",
			status: 400,
			body: "dsh-pet: invalid pet id"
		};
		const fileName = nameParts.join("/");
		const ext = fileName.slice(fileName.lastIndexOf(".")).toLowerCase();
		if (ext !== ".webm" && ext !== ".mov") return {
			kind: "text",
			status: 400,
			body: "dsh-pet: unsupported animation format (expected .webm or .mov)"
		};
		const extraAnimDir = resolveAsset(petConfigDir, petId + "-animation");
		/** 按扩展名查同名素材（专属目录优先；否则用户根 → 包内根） */
		const findAnim = (e) => {
			const name$1 = fileName.replace(/\.(webm|mov)$/i, "") + e;
			return extraAnimDir !== void 0 && existsSync(extraAnimDir) ? resolveExisting(extraAnimDir, name$1) : resolveExisting(userRootFor(e), name$1) ?? resolveExisting(assetRootFor(e), name$1);
		};
		let file = findAnim(ext);
		let servedExt = ext;
		if (file === void 0 && ext === ".mov") {
			const fb = findAnim(".webm");
			if (fb !== void 0) {
				file = fb;
				servedExt = ".webm";
			}
		}
		if (file === void 0) return {
			kind: "text",
			status: 404,
			body: "dsh-pet: asset not found"
		};
		return {
			kind: "file",
			file,
			contentType: MIME[servedExt] ?? "application/octet-stream"
		};
	};
	ctx.effect(() => ctx.webServer.register({
		kind: "prefix",
		path: ROUTE_PREFIX,
		// 0.3.x 起命名路由默认 auth: "required"；此路由沿用 0.2.x 的匿名可达语义（仍受 connection 的 Host/Origin 信任栅栏约束）
		auth: "anonymous",
		handler: async (req, res) => {
			const abort = new AbortController();
			const onClose = () => abort.abort();
			res.on("close", onClose);
			try {
				const body = req.method === "PUT" || req.method === "POST" ? await readBody(req) : void 0;
				const result = await handlePetRoute(req.url ?? "/", req.method ?? "GET", body, abort.signal);
				res.off("close", onClose);
				if (result.kind === "json") sendJson(res, result.status, result.obj, result.headers);
				else if (result.kind === "text") sendText(res, result.status, result.body);
				else if (result.kind === "none") {} else sendFile(res, result.file, result.contentType);
			} catch (e) {
				res.off("close", onClose);
				if (!res.destroyed && !res.writableEnded) sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
			}
		}
	}), "dsh-pet: /dsh-pet-7340 asset route");
	ctx.effect(() => {
		const dispose = ctx.on("session/event", (session, event) => {
			const type = event?.type;
			if (!type) return;
			const sessionId = String(session?.header?.id ?? session?.id ?? "unknown");
			if (type === "todo/write") {
				if (workStatus.has(sessionId)) {
					workStatus.setTask(sessionId, currentTaskFromTodo(event));
					publishWorkStatus();
				}
				return;
			}
			if (type === "user/message") {
				const source = event?.data?.source;
				if (source?.kind === "goal") {
					const flags = turnFlags.get(sessionId) ?? {
						goalRound: false,
						closing: null
					};
					flags.goalRound = true;
					turnFlags.set(sessionId, flags);
				}
				return;
			}
			if (type === "turn/start") {
				turnFlags.set(sessionId, {
					goalRound: false,
					closing: null
				});
				workStatus.setTask(sessionId, null);
				publishWorkStatus();
			}
			if (type === "tool/call" && String(event?.data?.name ?? "") === GOAL_UPDATE_TOOL) {
				const action = goalUpdateAction(String(event?.data?.arguments ?? ""));
				if (action) {
					const flags = turnFlags.get(sessionId) ?? {
						goalRound: false,
						closing: null
					};
					flags.closing = action;
					turnFlags.set(sessionId, flags);
				}
			}
			const next = reduceWorkStatus(event, turnFlags.get(sessionId));
			if (!next) {
				if (type === "turn/end") {
					turnFlags.delete(sessionId);
					cancelTerminalCleanup(sessionId);
					workStatus.clear(sessionId);
					publishWorkStatus();
				}
				return;
			}
			const seq = Number(event.seq ?? 0);
			if (!workStatus.setState(sessionId, next, seq)) return;
			publishWorkStatus();
			if (next === "success" || next === "error") scheduleTerminalCleanup(sessionId);
			else cancelTerminalCleanup(sessionId);
		});
		return () => {
			dispose();
			for (const t of terminalTimers.values()) clearTimeout(t);
			terminalTimers.clear();
		};
	}, "dsh-pet: work-status session events");
	ctx.effect(() => {
		const sessionDispose = ctx.on(
			"session/event",
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(session, event) => {
				if (!shouldNotifySession(session)) return;
				if (isCompletionTurnEnd(event)) {
					scheduleCompletionNotify(sessionIdOf(session), event);
					return;
				}
				const frame = reduceNotifyFrame(event);
				if (frame) pushNotifyFrame(withSessionId(frame, sessionIdOf(session)));
			}
);
		const errorDispose = ctx.on(
			"agent/error",
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(payload) => {
				pushNotifyFrame(agentErrorFrame(payload?.error));
			}
);
		return () => {
			for (const t of notifyActivityTimers.values()) clearTimeout(t);
			notifyActivityTimers.clear();
			sessionDispose();
			errorDispose();
		};
	}, "dsh-pet: notify frames");
	ctx.effect(() => ctx.commands.register({
		name: "balance",
		description: "手动触发桌宠余额显示（立即弹出余额气泡）",
		handler: () => {
			refreshBalance(true);
			return {
				kind: "success",
				text: "已触发桌宠余额显示"
			};
		}
	}), "dsh-pet: /balance command");
	ctx.effect(() => {
		let disposed$1 = false;
		let timer = null;
		function arm(sec) {
			if (disposed$1) return;
			timer = setTimeout(() => void tick(), Math.max(1e3, sec * 1e3));
		}
		async function tick() {
			let sec;
			try {
				const cfg = readAllConfig(configPaths);
				sec = balancePeriodSec(cfg);
				if (flattenPetList(cfg).some((p) => p.balanceEnabled === true)) await refreshBalance();
			} catch {
				return;
			}
			arm(sec);
		}
		tick();
		return () => {
			disposed$1 = true;
			if (timer !== null) clearTimeout(timer);
		};
	}, "dsh-pet: balance poll");
	ctx.effect(() => {
		let disposed$1 = false;
		let timer = null;
		function arm(sec) {
			if (disposed$1) return;
			timer = setTimeout(() => void tick(), Math.max(1e3, sec * 1e3));
		}
		function tick() {
			let next = 300;
			// 后台回补历史标签：tick 是同步函数，fire-and-forget；backfillTagsTick 自带 5 分钟节流
			void backfillTagsTick().catch(() => {});
			// 观察数据分层提炼：L1（30 分钟节流）/ L2（每天一次）——自带节流/防重入，每次 tick 调是安全的
			void tickObsDigest().catch(() => {});
			void tickObsDaily().catch(() => {});
			// 每日见闻 + 疑问搜索：**独立于下面的 for 循环**，放 try 外确保循环内任何异常都不会跳过它
			// （曾因放在 try 内、循环抛错被跳过，导致 knowledge.json 一直不产生）
			void tickNews();
			try {
				const cfg = readAllConfig(configPaths);
				const now = Date.now();
				let min = Infinity;
				for (const pet of flattenPetList(cfg)) {
					const petId = String(pet.id ?? "");
					if (!petId) continue;
					const found = findPetInstance(cfg, petId);
					if (!found) continue;
					const schedule = automaticWhisperSchedule(ctx.standaloneAi, pet.whisperEnabled === true, whisperPeriodSec(found.conf));
					if (!schedule.enabled) continue;
					min = Math.min(min, 60);                                  // 每 60 秒评估一次（去掉固定周期，改纯概率）
					if (lock.locked(petId)) continue;
					// 伪自主性：读记忆 + 情绪，按概率决定要不要说（tick 是同步函数，用 readMemorySync / lastKnownEmotion）
					let messages = [];
					try {
						const mem0 = readMemorySync();
						const b0 = mem0.main ?? {};
						messages = (b0[petId] && Array.isArray(b0[petId].messages)) ? b0[petId].messages : [];
					} catch (_) {}
					if (!shouldSpeak(petId, messages, lastKnownEmotion)) continue;
					lastWhisperAt.set(petId, Date.now());
					publishWhisper(petId).catch(() => {});
				}
				if (Number.isFinite(min)) next = min;
			} catch (e) {
				console.warn("[dsh-pet] tick 循环异常: " + (e && e.message ? e.message : String(e)));
			}
			arm(next);
		}
		tick();
		return () => {
			disposed$1 = true;
			if (timer !== null) clearTimeout(timer);
		};
	}, "dsh-pet: whisper poll");
	/**
	 * ⭐ 2026-12-14 第二批：音乐反应调度器（独立 effect）。
	 *
	 * 为什么单独一个 effect 而不是塞进 whisper poll：那个 tick 是同步快函数，
	 *   反应链路要 spawn python + 生成碎碎念（几十秒），塞进去会把碎碎念节奏拖乱。
	 * 用 ctx.effect 而不是裸 setInterval：插件重载时能被清掉，不会叠加多条。
	 */
	ctx.effect(() => {
		let disposed = false;
		let timer = null;
		const arm = () => {
			if (disposed) return;
			timer = setTimeout(() => void tick(), MUSIC_REACTION_TICK_MS);
		};
		async function tick() {
			if (disposed) return;
			try {
				await tickMusicReaction();
			} catch (e) {
				console.warn("[dsh-pet] tickMusicReaction 异常: " + (e && e.message ? e.message : String(e)));
			}
			arm();
		}
		arm();
		return () => {
			disposed = true;
			if (timer !== null) clearTimeout(timer);
		};
	}, "dsh-pet: music reaction poll");
	ctx.effect(() => ctx.commands.register({
		name: "pet",
		description: "选择桌宠（/chat 对话的目标；支持选择框或手输 id/名字）",
		input: { hint: "[宠物 id 或名字]（留空查看当前）" },
		handler: ({ rawInput }) => {
			const arg = rawInput.trim();
			let eff;
			try {
				eff = effectivePetList();
			} catch {
				eff = [];
			}
			if (!arg) {
				const cur = resolveActivePetId();
				const found = eff.find((p) => String(p.id) === cur);
				return {
					kind: "success",
					text: "当前桌宠：" + (found ? petDisplayName(found) : cur || "（无可交互桌宠）")
				};
			}
			const byId = eff.find((p) => String(p.id) === arg);
			if (byId) {
				activePetId = String(byId.id);
				return {
					kind: "success",
					text: "已选择桌宠：" + petDisplayName(byId)
				};
			}
			const byName = eff.filter((p) => petDisplayName(p) === arg);
			if (byName.length === 1) {
				activePetId = String(byName[0].id);
				return {
					kind: "success",
					text: "已选择桌宠：" + petDisplayName(byName[0])
				};
			}
			if (byName.length > 1) return {
				kind: "error",
				text: "「" + arg + "」有 " + byName.length + " 只桌宠（id：" + byName.map((p) => String(p.id)).join("、") + "），请用 id 指定"
			};
			return {
				kind: "error",
				text: "找不到桌宠「" + arg + "」（id 或名字都行；/pet 回车可打开选择框）"
			};
		}
	}), "dsh-pet: /pet command");
	ctx.effect(() => ctx.commands.register({
		name: "chat",
		description: "与桌宠对话：留空 = 碎碎念一句；输入消息 = 正常对话",
		input: { hint: "[消息]（留空 = 碎碎念）" },
		handler: ({ rawInput }) => {
			const petId = resolveActivePetId();
			if (!petId) return {
				kind: "error",
				text: "没有可交互的桌宠"
			};
			const text = rawInput.trim();
			if (!text) {
				publishWhisper(petId).catch((e) => console.warn("[dsh-pet] 碎碎念异常：" + (e instanceof Error ? e.message : String(e))));
				return {
					kind: "success",
					text: "已让桌宠碎碎念一句"
				};
			}
			if (text.length > 2e3) return {
				kind: "error",
				text: "消息过长（限 2000 字）"
			};
			chatWithPet(petId, text).then((r) => {
				if (!r.ok) console.warn("[dsh-pet] 对话失败 reason=" + r.reason + (r.message ? " " + r.message : ""));
			});
			return {
				kind: "success",
				text: "已发送，桌宠马上回应"
			};
		}
	}), "dsh-pet: /chat command");
	// -------------------- 情绪模块：跟随插件启停（只增不改） --------------------
	// 用户要求「跟随插件的开启开启，跟随插件的关闭关闭」。
	// 行为：插件启动 -> 拉起 emotion/emotion-service.js；插件卸载/宿主关闭 -> 杀掉自己拉起的那一个。
	// 边界：目录不存在静默跳过；已有实例在跑不启第二个也不接管；崩溃或手动停都不复活；所有异常一律不外抛。
	let emotionChild = null;
	let emotionPid = null;
	let emotionStarting = false;
	let emotionStopping = false;
	/** 情绪服务端口：读 emotion/config.json，缺失或损坏回落 7788（与 emotion 目录默认值一致） */
	const emotionServicePort = () => {
		try {
			const cfg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "emotion", "config.json"), "utf8"));
			const port = Number(cfg?.port);
			if (Number.isInteger(port) && port > 0 && port < 65536) return port;
		} catch {}
		return 7788;
	};
	/** 探测 /health：HTTP 200 即认为已有实例在跑；探测本身失败一律视为"没在跑" */
	const probeEmotionService = async (port) => {
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), 800);
		try {
			const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
			return res.ok === true;
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
		}
	};
	const spawnEmotionService = (emotionDir, port) => {
		const child = spawn(process.execPath, ["emotion-service.js"], {
			cwd: emotionDir,
			detached: false,
			windowsHide: true,
			stdio: ["ignore", "ignore", "pipe"]
		});
		emotionChild = child;
		emotionPid = child.pid ?? null;
		let stderrTail = "";
		child.stderr?.on("data", (chunk) => {
			stderrTail = (stderrTail + String(chunk)).slice(-400);
		});
		child.once("error", (e) => {
			if (emotionChild === child) {
				emotionChild = null;
				emotionPid = null;
			}
			ctx.logger?.warn?.(`[dsh-pet] 情绪模块启动失败: ${e instanceof Error ? e.message : String(e)}`);
		});
		child.once("exit", (code, signal) => {
			if (emotionChild === child) {
				emotionChild = null;
				emotionPid = null;
			}
			if (emotionStopping) return;
			if (code === 2) {
				ctx.logger?.warn?.(`[dsh-pet] 情绪模块端口 ${port} 被占用，本次未启动`);
				return;
			}
			const why = stderrTail.trim() || `code=${String(code)} signal=${String(signal)}`;
			ctx.logger?.warn?.(`[dsh-pet] 情绪模块已退出（${why}），不会自动重启`);
		});
		if (emotionPid !== null) ctx.logger?.info?.(`[dsh-pet] 情绪模块已启动 (pid=${emotionPid})`);
	};
	/** 幂等启动：已启动/启动中直接返回；目录缺失静默跳过；任何异常只记日志 */
	const startEmotionService = () => {
		emotionStopping = false;
		try {
			if (emotionChild || emotionStarting) return;
			const emotionDir = join(PACKAGE_ROOT, "emotion");
			if (!existsSync(join(emotionDir, "emotion-service.js"))) {
				ctx.logger?.info?.("[dsh-pet] 情绪模块未安装，跳过");
				return;
			}
			const port = emotionServicePort();
			emotionStarting = true;
			void probeEmotionService(port).then((alive) => {
				emotionStarting = false;
				if (emotionStopping || emotionChild) return;
				if (alive) {
					ctx.logger?.info?.("[dsh-pet] 情绪模块已在运行，跳过启动");
					return;
				}
				try {
					spawnEmotionService(emotionDir, port);
				} catch (e) {
					ctx.logger?.warn?.(`[dsh-pet] 情绪模块启动失败: ${e instanceof Error ? e.message : String(e)}`);
				}
			});
		} catch (e) {
			emotionStarting = false;
			ctx.logger?.warn?.(`[dsh-pet] 情绪模块启动失败: ${e instanceof Error ? e.message : String(e)}`);
		}
	};
	/** 只停自己拉起的那一个：外部已在跑的实例不接管、不杀 */
	const stopEmotionService = (reason = "plugin-disposed") => {
		emotionStopping = true;
		emotionStarting = false;
		const child = emotionChild;
		const pid = emotionPid ?? child?.pid ?? null;
		emotionChild = null;
		emotionPid = null;
		if (!child || pid === null) return;
		try {
			if (process.platform === "win32") {
				// Windows：taskkill /T /F 才能连子进程一起收；失败再退回 child.kill()
				const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
				killer.once("error", () => {
					try {
						child.kill();
					} catch {}
				});
			} else {
				child.kill("SIGTERM");
			}
			ctx.logger?.info?.(`[dsh-pet] 情绪模块已停止 (pid=${pid}, reason=${reason})`);
		} catch (e) {
			try {
				child.kill();
			} catch {}
			ctx.logger?.warn?.(`[dsh-pet] 情绪模块停止失败: ${e instanceof Error ? e.message : String(e)}`);
		}
	};
	// ------------------ 情绪模块：跟随插件启停（结束） ------------------
	ctx.effect(() => () => {
		disposed = true;
		if (workFlushTimer !== null) {
			clearTimeout(workFlushTimer);
			workFlushTimer = null;
		}
		lock.releaseAll();
		playback.cancelAll();
		state.cancelAll();
		stopHelper("dsh-host-stop");
	});
	startHelper();
	// 自生长性格：启动时把 persona.json 读进内存（petSystemPrompt 同步读缓存）
	ctx.effect(() => {
		void (async () => {
			await loadPersona();
			// L4：加载完性格层后，把当前 config 里生效的人设同步进 persona.preset（方案 C）
			try {
				const cfg0 = readAllConfig(configPaths);
				const pets0 = flattenPetList(cfg0);
				let target = (pets0.find((p) => String(p.id) === "main")) ? findPetInstance(cfg0, "main") : void 0;
				// 拿不到 "main" → 回退取第一只宠物
				if (!target && pets0.length) target = findPetInstance(cfg0, String(pets0[0].id));
				if (target) await syncPresetFromConfig(target);
			} catch (_) { /* 同步失败不影响启动 */ }
			// ⭐ 2026-12-13：一次性清理 preferences 里的模板垃圾（含「【」的条目）
			try { await purgeJunkPreferences(); } catch (_) { /* 清理失败不影响启动 */ }
		})();
		return () => { /* 无需清理 */ };
	});
	// 情绪模块：跟随插件启停（与上面 helper 的清理块相互独立，互不影响）
	ctx.effect(() => {
		startEmotionService();
		return () => stopEmotionService("plugin-disposed");
	});
}

//#endregion
export { apply, inject, name };