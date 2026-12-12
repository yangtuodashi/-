/**
 * D&D 5e 骰子判定 —— SillyTavern 浏览器扩展
 *
 * 机制（方案 A：预掷骰池，一次生成完成）
 *   1. 生成前：扩展掷好一串真随机 d20 对，作为「骰池」写进上下文
 *   2. 生成中：AI 一次写完，在需要判定的地方按顺序取号，写 [check:隐匿|15|normal|#1]
 *   3. 生成后：扩展核对编号、按属性表算加值、把标记替换成真实结果并挂折叠明细
 *
 * 已核对的目标 API（SillyTavern public/script.js，release 分支）：
 *   setExtensionPrompt(key, value, position, depth, scan, role, filter)
 *   extension_prompt_types.IN_CHAT = 1 / extension_prompt_roles.SYSTEM = 0
 *   event_types.GENERATION_AFTER_COMMANDS === 'GENERATION_AFTER_COMMANDS'
 *   event_types.MESSAGE_RECEIVED / CHARACTER_MESSAGE_RENDERED / GENERATION_ENDED
 *   SillyTavern.getContext() 暴露 eventSource / eventTypes / extensionSettings /
 *   setExtensionPrompt / saveSettingsDebounced / saveChat / chat
 * 其他版本若行为不同，属于待现场验收项。
 */

const MODULE_NAME = 'dnd5e-dice';
const PROMPT_POOL = 'dnd5e_pool';
const PROMPT_RULES = 'dnd5e_rules';

const POS_IN_CHAT = 1;
const ROLE_SYSTEM = 0;

const C = () => SillyTavern.getContext();
const log = (...a) => { try { if (settings().debug) console.log('[dnd5e]', ...a); } catch { /* noop */ } };

/* ------------------------------------------------------------------ *
 * 规则数据
 * ------------------------------------------------------------------ */

const ABILITIES = [
    { id: 'str', name: '力量', en: 'strength' },
    { id: 'dex', name: '敏捷', en: 'dexterity' },
    { id: 'con', name: '体质', en: 'constitution' },
    { id: 'int', name: '智力', en: 'intelligence' },
    { id: 'wis', name: '感知', en: 'wisdom' },
    { id: 'cha', name: '魅力', en: 'charisma' },
];

const SKILLS = [
    { id: 'athletics', name: '运动', ab: 'str' },
    { id: 'acrobatics', name: '杂技', ab: 'dex' },
    { id: 'sleight', name: '巧手', ab: 'dex' },
    { id: 'stealth', name: '隐匿', ab: 'dex' },
    { id: 'arcana', name: '奥秘', ab: 'int' },
    { id: 'history', name: '历史', ab: 'int' },
    { id: 'investigation', name: '调查', ab: 'int' },
    { id: 'nature', name: '自然', ab: 'int' },
    { id: 'religion', name: '宗教', ab: 'int' },
    { id: 'animal', name: '驯兽', ab: 'wis' },
    { id: 'insight', name: '洞悉', ab: 'wis' },
    { id: 'medicine', name: '医药', ab: 'wis' },
    { id: 'perception', name: '察觉', ab: 'wis' },
    { id: 'survival', name: '生存', ab: 'wis' },
    { id: 'deception', name: '欺瞒', ab: 'cha' },
    { id: 'intimidation', name: '威吓', ab: 'cha' },
    { id: 'performance', name: '表演', ab: 'cha' },
    { id: 'persuasion', name: '游说', ab: 'cha' },
];

const EXTRA_ALIASES = {
    潜行: 'stealth', 潜入: 'stealth', 躲藏: 'stealth',
    开锁: 'sleight', 偷窃: 'sleight', 扒窃: 'sleight', 巧手: 'sleight',
    平衡: 'acrobatics', 翻滚: 'acrobatics',
    观察: 'perception', 察觉: 'perception', 聆听: 'perception', 搜查: 'investigation',
    说服: 'persuasion', 谈判: 'persuasion', 交际: 'persuasion',
    唬骗: 'deception', 撒谎: 'deception', 伪装: 'deception',
    吓唬: 'intimidation', 威胁: 'intimidation',
    医疗: 'medicine', 急救: 'medicine',
    追踪: 'survival', 野外: 'survival',
    博学: 'history', 学识: 'history',
    辨识: 'arcana', 鉴定: 'arcana',
    直觉: 'insight', 察言观色: 'insight',
    表演: 'performance', 演奏: 'performance',
    驯服: 'animal',
    力量: 'str', 敏捷: 'dex', 体质: 'con', 智力: 'int', 感知: 'wis', 魅力: 'cha',
    strength: 'str', dexterity: 'dex', constitution: 'con',
    intelligence: 'int', wisdom: 'wis', charisma: 'cha',
};

const AB_BY_ID = Object.fromEntries(ABILITIES.map(a => [a.id, a]));

/* ------------------------------------------------------------------ *
 * 设置
 * ------------------------------------------------------------------ */

/* 5e 点买成本表（PHB，种族加值前，仅 8–15 可买） */
const POINT_BUY_COST = { 8: 0, 9: 1, 10: 2, 11: 3, 12: 4, 13: 5, 14: 7, 15: 9 };

/** 点买预算固定三档 */
const BUDGET_TIERS = {
    easy: { label: '简单', points: 32 },
    normal: { label: '普通', points: 27 },
    hard: { label: '困难', points: 22 },
};
const DEFAULT_TIER = 'normal';

/** DC 标准档位（PHB 难度尺） */
const DC_TIERS = [5, 10, 15, 20, 25, 30];
const DC_LABELS = { 5: '极易', 10: '简单', 15: '中等', 20: '困难', 25: '极难', 30: '近乎不可能' };

/** 把任意 DC 吸附到最近的标准档位 */
function snapDc(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 15;
    if (n <= DC_TIERS[0]) return DC_TIERS[0];
    if (n >= DC_TIERS[DC_TIERS.length - 1]) return DC_TIERS[DC_TIERS.length - 1];
    return DC_TIERS.reduce((best, t) => (Math.abs(t - n) < Math.abs(best - n) ? t : best), DC_TIERS[0]);
}
const POINT_BUY_MIN = 8;
const POINT_BUY_MAX = 15;
const STANDARD_ARRAY = [15, 14, 13, 12, 10, 8];

const DEFAULTS = {
    enabled: true,
    poolSize: 6,
    level: 1,
    autoProf: true,
    profBonus: 2,
    attrMode: 'pointbuy',        // pointbuy | free
    budgetTier: DEFAULT_TIER,
    pointBuyBudget: BUDGET_TIERS[DEFAULT_TIER].points,
    attrFloor: 8,                // free 模式下限
    attrCeil: 20,                // free 模式上限
    attributes: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
    skillProfs: [],
    savingProfs: [],
    maxSkillProfs: 4,
    gate: 'wide',
    maxChecks: 3,
    dcLock: true,
    nat20Auto: true,
    nat1Fail: true,
    showDetails: true,
    detailsOpen: false,
    debug: false,
};

const clone = (o) => JSON.parse(JSON.stringify(o));

function settings() {
    const ext = C().extensionSettings;
    if (!ext) return clone(DEFAULTS);
    if (!ext[MODULE_NAME]) ext[MODULE_NAME] = clone(DEFAULTS);
    const s = ext[MODULE_NAME];
    for (const k of Object.keys(DEFAULTS)) {
        if (s[k] === undefined) s[k] = clone(DEFAULTS[k]);
    }
    s.attributes = Object.assign(clone(DEFAULTS.attributes), s.attributes || {});
    if (!Array.isArray(s.skillProfs)) s.skillProfs = [];
    if (!Array.isArray(s.savingProfs)) s.savingProfs = [];
    if (!BUDGET_TIERS[s.budgetTier]) s.budgetTier = DEFAULT_TIER;
    s.pointBuyBudget = BUDGET_TIERS[s.budgetTier].points;
    return s;
}

const persist = () => C().saveSettingsDebounced();

/* ------------------------------------------------------------------ *
 * 掷骰
 * ------------------------------------------------------------------ */

const d20 = () => 1 + Math.floor(Math.random() * 20);
const abilityMod = (score) => Math.floor((Number(score) - 10) / 2);

/* --- 加点约束 ------------------------------------------------------ */

const attrCost = (v) => (Number.isFinite(POINT_BUY_COST[v]) ? POINT_BUY_COST[v] : 99);

function pointBuySpent(attrs) {
    return ABILITIES.reduce((sum, ab) => sum + attrCost(attrs[ab.id]), 0);
}

function pointBuyLeft(s) {
    return Number(s.pointBuyBudget || 0) - pointBuySpent(s.attributes);
}

/** 等级 → 熟练加值（1–4 +2，5–8 +3，9–12 +4，13–16 +5，17–20 +6） */
function proficiencyByLevel(level) {
    const lv = Math.max(1, Math.min(20, Number(level) || 1));
    return 2 + Math.floor((lv - 1) / 4);
}

function effectiveProf(s) {
    return s.autoProf ? proficiencyByLevel(s.level) : Number(s.profBonus || 0);
}

/** 点买模式下把越界属性夹回 8–15；返回是否有改动 */
function normalizeAttrs(s) {
    if (s.attrMode !== 'pointbuy') return false;
    let changed = false;
    for (const ab of ABILITIES) {
        const raw = Number(s.attributes[ab.id]);
        const v = Number.isFinite(raw) ? raw : 10;
        const c = Math.max(POINT_BUY_MIN, Math.min(POINT_BUY_MAX, v));
        if (c !== v) { s.attributes[ab.id] = c; changed = true; }
    }
    return changed;
}

/** 某个属性在指定模式下能达到的上下界 */
function boundOf(s, _abId) {
    return s.attrMode === 'pointbuy'
        ? { min: POINT_BUY_MIN, max: POINT_BUY_MAX }
        : { min: Math.max(1, Number(s.attrFloor) || 1), max: Math.min(30, Number(s.attrCeil) || 20) };
}

let pool = null;   // [{ a, b }]

/** 运行状态，供面板自检 */
const stats = {
    lastType: null,
    lastPoolAt: 0,
    lastPoolCount: 0,
    lastInjectText: '',
    lastMarkers: 0,
    lastMsgAt: 0,
};

const WARLOG_DEFAULT = { total: 0, crit: 0, ok: 0, fail: 0, fumble: 0, draw: 0, faceSum: 0 };

function warLog() {
    try {
        const md = C().chatMetadata;
        if (!md) return { ...WARLOG_DEFAULT };
        if (!md[MODULE_NAME]) md[MODULE_NAME] = { ...WARLOG_DEFAULT };
        const w = md[MODULE_NAME];
        for (const k of Object.keys(WARLOG_DEFAULT)) if (typeof w[k] !== 'number') w[k] = 0;
        return w;
    } catch {
        return { ...WARLOG_DEFAULT };
    }
}

function recordWarLog(results) {
    const w = warLog();
    for (const r of results) {
        w.total += 1;
        w.faceSum += Number(r.face) || 0;
        if (r.outcome === '大成功') w.crit += 1;
        else if (r.outcome === '成功') w.ok += 1;
        else if (r.outcome === '大失败') w.fumble += 1;
        else if (r.outcome === '平局') w.draw += 1;
        else w.fail += 1;
    }
    try { C().saveMetadataDebounced?.(); } catch { /* noop */ }
    refreshWarLogUI();
}

function refreshWarLogUI() {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('dnd5e-warlog');
    if (!el) return;
    const w = warLog();
    if (!w.total) {
        el.textContent = '本聊天还没有判定记录。';
        return;
    }
    const avg = (w.faceSum / w.total).toFixed(1);
    const rate = Math.round(((w.ok + w.crit) / w.total) * 100);
    el.innerHTML = [
        `共 <b>${w.total}</b> 次判定 · 成功率 <b>${rate}%</b> · 均骰 <b>${avg}</b>`,
        `成功 ${w.ok} · 大成功 ${w.crit} · 失败 ${w.fail} · 大失败 ${w.fumble}` +
        (w.draw ? ` · 平局 ${w.draw}` : ''),
    ].join('<br>');
}

function refreshStatsUI() {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('dnd5e-stats');
    if (!el) return;
    const when = (t) => (t ? new Date(t).toLocaleTimeString() : '—');
    const injected = stats.lastInjectText ? '已注入' : '未注入';
    el.innerHTML = [
        `扩展：已加载`,
        `上次生成类型：${stats.lastType || '—'}`,
        `骰池：${stats.lastPoolCount || 0} 个（${when(stats.lastPoolAt)}）· ${injected}`,
        `上次标记：${stats.lastMarkers} 个（${when(stats.lastMsgAt)}）`,
    ].join('<br>');
}
let poolRound = 0;

function rollPool(n) {
    const size = Math.max(1, Math.min(20, Number(n) || 6));
    return Array.from({ length: size }, () => ({ a: d20(), b: d20() }));
}

/* ------------------------------------------------------------------ *
 * 提示注入
 * ------------------------------------------------------------------ */

function poolToText(p) {
    const items = p.map((x, i) => `#${i + 1}=${x.a}/${x.b}`).join('  ');
    return [
        '【本轮骰池·扩展预掷·真随机】',
        items,
        '（每项=主骰/备用骰；normal 取主骰，adv 取两者较大，dis 取较小）',
    ].join('\n');
}

function rulesToText(s) {
    const gateLine = s.gate === 'wide'
        ? `判定门槛：宽松。凡是有实质后果、结果不确定的宣称动作都要判定；纯对话、纯感知描写不判。一次回复最多 ${s.maxChecks} 次。`
        : `判定门槛：标准。只在结果不确定且失败有代价时判定。一次回复最多 ${s.maxChecks} 次。`;

    const critParts = [];
    if (s.nat20Auto) critParts.push('自然 20 = 大成功');
    if (s.nat1Fail) critParts.push('自然 1 = 大失败');

    const tiers = [];
    tiers.push('大成功：达成目标，并额外获利——多拿到情报、省下时间、反制对手、或赢得额外好感。不要只写「成功」。');
    tiers.push('成功：干净达成，不附加额外收益。');
    tiers.push('失败：未达成，情节朝你不希望的方向推进，但仍保留后续行动空间。');
    tiers.push('大失败：未达成，且招致额外代价——暴露行踪、受伤、装备损毁、引来援兵、局势恶化。不要只写「没做到」。');

    return [
        '【强制判定协议｜必须遵守】',
        '你的回复中，凡是结果不确定、且失败会有后果的行动，必须在行动描写之后立刻写出判定标记。',
        '不写标记等于跳过判定，视为犯规。只有纯对话、纯心理描写、纯观察语气可以不写。',
        '',
        '【写法示例】照着这个格式写：',
        '你推了推门，门闩纹丝不动。',
        '[check:运动|15|normal|#1]',
        '你后撤半步，肩膀狠狠撞上去，门轴发出一声刺耳的呻吟，锁舌弹开了。',
        '',
        '1. 标记格式：[check:技能名|DC|模式|#编号|修正]',
        '   例：[check:隐匿|15|normal|#1]　[check:游说|13|adv|#2]　[check:攀爬|14|normal|#3|-2]',
        `2. 技能名可用：${SKILLS.map(x => x.name).join('/')}；也可直接写属性名。`,
        '   另有豁免检定，用来扛住外部效果（毒气、恐惧、陷阱、法术、被推倒），写法不同：',
        '   [save:敏捷|15|#1]　[save:体质|15|normal|#2]',
        '   豁免吃「豁免熟练」，技能吃「技能熟练」，是两套独立的加值，不要混用。',
        '3. 模式：normal（普通）/ adv（优势）/ dis（劣势），由你依据正文情形判断：',
        '   给优势的情况——',
        '     · 你占据有利地形（高处、掩体后、黑暗中）',
        '     · 有人协助（同伴制造声响、帮你压住东西）',
        '     · 目标处于劣势状态（被绑、睡着、眩晕、重伤）',
        '   给劣势的情况——',
        '     · 视线受阻（浓雾、烟、被蒙眼）',
        '     · 双手被占或被绑',
        '     · 你自己状态差（受伤、中毒、醉酒、极度疲惫）',
        '     · 环境恶劣（湿滑、摇晃、强风）',
        '     · 匆忙行事（没有时间准备）',
        '     · 目标高度戒备（明知有人潜入、全员警戒）',
        '   优势与劣势同时成立时写 normal，不要叠加。',
        '4. 编号必须从上面的骰池里按顺序取未使用的；禁止自造点数，禁止反复用同一个号。',
        '5. 有具体对手面对面较劲时（潜行躲巡查、说谎骗审问、推搡角力），改用对抗检定，不写 DC：',
        '   [check:隐匿|vs察觉+3|#1|#2]　← 你取 #1，对手取 #2，对手察觉加值写 +3',
        '   对手加值按这人此刻的状态给，可以是负数：',
        '     喝醉 / 瞌睡 / 重伤 / 被绑住 → -2 到 -4（醉鬼察觉写 vs察觉-3）',
        '     普通人、没练过 → +0',
        '     受过训练的守卫、佣兵 → +3',
        '     精锐头目、专业刺客、怪物 → +5',
        '   同一个人状态变了加值也要跟着变，别所有 NPC 都写同一个数。',
        '   双方合计比大小，高者胜；平局算僵持，维持现状。',
        '   玩家一侧照常吃属性调整值、熟练、情境修正，对手一侧只吃你写的那个加值。',
        '6. DC 只能取标准档位，不要写 13、17 这类中间值：',
        '   5 极易（谁都做得到）｜10 简单（训练过就稳）｜15 中等（有压力但可行，默认档）',
        '   20 困难（要专精或运气）｜25 极难（顶尖才够）｜30 近乎不可能',
        '   常规压力用 15，需要专精用 20，只有真正的传奇挑战才用 25 以上。',
        '7. 合计 = d20 + 属性调整值 + 熟练加值 + 情境修正，与 DC 比较。',
        '8. 情境修正由你依据正文自行判断：环境、工具、协助、疲劳、伤病、准备程度等临时因素，',
        '   写在标记末尾的第五段，范围 -5 ~ +5，例如高处湿滑给 -2、有人接应给 +2。',
        '   属性调整值和熟练加值已经算好，不要重复计入。没有特殊情境就省略这一段。',
        `9. 结果分档：${critParts.length ? critParts.join('，') + '；' : ''}其余按合计 ≥DC 为成功，<DC 为失败。`,
        '10. 四档后果的写法必须有区别，不能都写成「成功 / 没成功」：',
        ...tiers.map(t => `   · ${t}`),
        '11. 判定标记后面直接接着写后果，不要解释规则、不要复述点数。',
        gateLine,
        '',
        '【再次强调】本轮只要出现需要冒险、对抗、隐蔽、说服、搜查的行动，就必须带 [check:...] 标记。',
    ].join('\n');
}

function injectPrompts(s) {
    if (!pool) return;
    stats.lastInjectText = poolToText(pool);
    C().setExtensionPrompt(PROMPT_POOL, poolToText(pool), POS_IN_CHAT, 0, false, ROLE_SYSTEM);
    C().setExtensionPrompt(PROMPT_RULES, rulesToText(s), POS_IN_CHAT, 0, false, ROLE_SYSTEM);
}

function clearPrompts() {
    C().setExtensionPrompt(PROMPT_POOL, '', POS_IN_CHAT, 0, false, ROLE_SYSTEM);
    C().setExtensionPrompt(PROMPT_RULES, '', POS_IN_CHAT, 0, false, ROLE_SYSTEM);
}

/* ------------------------------------------------------------------ *
 * 标记解析
 * ------------------------------------------------------------------ */

const CHECK_RE = /\[\s*(check|save)\s*:\s*([^\]\n]+)\]/gi;

function parseArgs(raw) {
    let parts = raw.split('|').map(x => x.trim()).filter(Boolean);
    if (parts.length === 1) {
        parts = raw.trim().split(/\s+/).filter(Boolean);
    }
    const out = { skillRaw: '', dc: null, mode: 'normal', poolIds: [], extra: 0, opponent: null };

    for (const p of parts) {
        let m = p.match(/^#\s*(\d+)$/);
        if (m) { out.poolIds.push(Number(m[1])); continue; }

        // 对抗：vs察觉+3 / 对抗 察觉+3 / vs:察觉
        m = p.match(/^(?:vs|对抗)[:：]?\s*(.+?)\s*([+-]\d+)$/i);
        if (m) { out.opponent = { raw: m[1].trim(), bonus: Number(m[2]) }; continue; }
        m = p.match(/^(?:vs|对抗)[:：]?\s*(.+)$/i);
        if (m) { out.opponent = { raw: m[1].trim(), bonus: 0 }; continue; }

        m = p.match(/^dc\s*[:：]?\s*(\d+)$/i);
        if (m) { out.dc = Number(m[1]); continue; }

        if (/^(adv|advantage|优势|有利)/i.test(p)) { out.mode = 'adv'; continue; }
        if (/^(dis|disadvantage|劣势|不利)/i.test(p)) { out.mode = 'dis'; continue; }
        if (/^(normal|普通|正常)/i.test(p)) { out.mode = 'normal'; continue; }

        m = p.match(/^([+-]\d+)$/);
        if (m) { out.extra = Number(m[1]); continue; }

        m = p.match(/^(\d+)$/);
        if (m) {
            if (out.dc === null && !out.opponent) out.dc = Number(m[1]);
            else out.poolIds.push(Number(m[1]));
            continue;
        }

        if (!out.skillRaw) out.skillRaw = p;
    }
    return out;
}

function resolveSkill(raw) {
    const rawText = String(raw).trim();
    const key = rawText.toLowerCase().replace(/[\s_]/g, '');

    const exact = (token) => {
        const mapped = EXTRA_ALIASES[token] || token;
        const sk = SKILLS.find(x => x.id === mapped || x.name === mapped);
        if (sk) return { kind: 'skill', id: sk.id, name: sk.name, ab: sk.ab };
        const ab = ABILITIES.find(x => x.id === mapped || x.name === mapped || x.en === mapped);
        if (ab) return { kind: 'ability', id: ab.id, name: ab.name, ab: ab.id };
        return null;
    };

    // 1. 精确匹配
    const hit = exact(key);
    if (hit) return { ...hit, fuzzy: false };

    // 2. 子串匹配（"开锁大师" → 巧手，"察觉一下" → 察觉）
    //    按别名长度从长到短，避免短词抢先命中
    const pool = [];
    for (const [alias, target] of Object.entries(EXTRA_ALIASES)) pool.push([alias, target]);
    for (const sk of SKILLS) pool.push([sk.name, sk.id], [sk.id, sk.id]);
    for (const ab of ABILITIES) pool.push([ab.name, ab.id], [ab.en, ab.id]);
    pool.sort((a, b) => b[0].length - a[0].length);

    for (const [token, target] of pool) {
        if (token.length >= 2 && key.includes(String(token).toLowerCase())) {
            const fuzzyHit = exact(target);
            if (fuzzyHit) return { ...fuzzyHit, fuzzy: true, matchedFrom: rawText };
        }
    }

    return null;
}

function bonusOf(s, target, kind = 'check') {
    const mod = abilityMod(s.attributes[target.ab] ?? 10);
    const proficient = kind === 'save'
        ? (s.savingProfs || []).includes(target.ab)
        : (target.kind === 'skill' && (s.skillProfs || []).includes(target.id));
    const prof = proficient ? effectiveProf(s) : 0;
    return { mod, prof, proficient };
}

/**
 * 解析一条消息，返回替换后的文本与判定记录
 */
function applyChecks(text, currentPool, s) {
    const used = new Set();
    const results = [];
    const issues = [];
    const unknowns = [];
    let nextFree = 0;

    const note = (msg) => { if (!issues.includes(msg)) issues.push(msg); };

    const pickEntry = (wanted) => {
        // 编号有效且未被占用：直接用
        if (wanted != null && wanted >= 1 && wanted <= currentPool.length && !used.has(wanted)) {
            used.add(wanted);
            return { id: wanted, entry: currentPool[wanted - 1], replaced: false };
        }

        // 其余情况一律换下一个可用编号
        let reason = null;
        if (wanted == null) reason = null;
        else if (wanted < 1 || wanted > currentPool.length) reason = `编号 #${wanted} 超出骰池`;
        else reason = `编号 #${wanted} 已被占用`;

        while (nextFree < currentPool.length && used.has(nextFree + 1)) nextFree++;
        let id = nextFree + 1;
        let exhausted = false;
        if (id > currentPool.length) {
            id = currentPool.length;
            exhausted = true;
        }
        used.add(id);

        if (reason) note(`${reason}，已改用 #${id}${exhausted ? '（骰池已用尽，复用末位）' : ''}`);
        else note(`未写编号，已自动分配 #${id}`);

        return { id, entry: currentPool[id - 1], replaced: Boolean(reason) };
    };

    const out = text.replace(CHECK_RE, (match, kindRaw, raw) => {
        const kind = String(kindRaw).toLowerCase() === 'save' ? 'save' : 'check';
        const args = parseArgs(raw);
        const target = resolveSkill(args.skillRaw);

        if (!target) {
            log('unknown skill', args.skillRaw);
            const label = kind === 'save' ? '未知属性' : '未知技能';
            if (!unknowns.includes(args.skillRaw)) unknowns.push(args.skillRaw);
            return `【${label}：${args.skillRaw}】`;
        }

        const { mod, prof, proficient } = bonusOf(s, target, kind);
        const label = kind === 'save'
            ? `${AB_BY_ID[target.ab]?.name || target.ab}豁免`
            : target.name;

        // 骰点分配：对抗先用玩家号、再用对手号
        const wanted = args.poolIds;
        const mine = pickEntry(wanted[0] ?? null);
        let opp = null;
        if (args.opponent) opp = pickEntry(wanted[1] ?? null);

        const pickFace = (entry) => args.mode === 'adv' ? Math.max(entry.a, entry.b)
            : args.mode === 'dis' ? Math.min(entry.a, entry.b)
                : entry.a;

        const face = pickFace(mine.entry);

        const rawExtra = Number(args.extra) || 0;
        const extra = Math.max(-5, Math.min(5, rawExtra));
        const extraClamped = extra !== rawExtra;

        const total = face + mod + prof + extra;
        const modeLabel = args.mode === 'adv' ? '优势' : args.mode === 'dis' ? '劣势' : '普通';

        let rawDc = Number.isFinite(args.dc) ? args.dc : 15;
        let dc = s.dcLock ? snapDc(rawDc) : rawDc;
        let dcAdjusted = dc !== rawDc;

        const base = {
            kind,
            label,
            skill: label,
            ability: AB_BY_ID[target.ab]?.name || target.ab,
            fuzzy: Boolean(target.fuzzy),
            matchedFrom: target.matchedFrom || '',
            proficient, mod, prof,
            mode: modeLabel,
            poolId: mine.id,
            face,
            raw: `${mine.entry.a}/${mine.entry.b}`,
            extra,
            extraClamped,
            total,
            source: wanted[0] ? 'explicit' : 'auto',
        };

        // ---- 对抗检定 ----
        if (args.opponent) {
            const oppTarget = resolveSkill(args.opponent.raw);
            const oppFace = pickFace(opp.entry);
            const oppBonus = Number(args.opponent.bonus) || 0;
            const oppTotal = oppFace + oppBonus;

            let outcome;
            if (face === 20 && s.nat20Auto) outcome = '大成功';
            else if (face === 1 && s.nat1Fail) outcome = '大失败';
            else if (total > oppTotal) outcome = '成功';
            else if (total < oppTotal) outcome = '失败';
            else outcome = '平局';

            results.push({
                ...base,
                contested: true,
                opponent: {
                    skill: oppTarget ? oppTarget.name : args.opponent.raw,
                    poolId: opp.id,
                    face: oppFace,
                    raw: `${opp.entry.a}/${opp.entry.b}`,
                    bonus: oppBonus,
                    total: oppTotal,
                },
                dc: null,
                rawDc: null,
                dcAdjusted: false,
                outcome,
            });

            const oppLabel = oppTarget ? oppTarget.name : args.opponent.raw;
            return `【${label} ${total} vs ${oppLabel} ${oppTotal} · ${outcome}】`;
        }

        // ---- 普通检定 ----
        let outcome;
        if (face === 20 && s.nat20Auto) outcome = '大成功';
        else if (face === 1 && s.nat1Fail) outcome = '大失败';
        else outcome = total >= dc ? '成功' : '失败';

        results.push({
            ...base,
            contested: false,
            dc,
            rawDc,
            dcAdjusted,
            outcome,
        });

        return `【${label} ${total} vs DC ${dc} · ${outcome}】`;
    });

    return { text: out, results, issues, unknowns };
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
}

function buildDetails(record) {
    const s = settings();
    const el = document.createElement('details');
    el.className = 'dnd5e-details';
    if (s.detailsOpen) el.open = true;

    const mark = (o) => (o === '大成功' ? '★' : o === '成功' ? '✓' : o === '平局' ? '≈' : '✗');
    const summary = document.createElement('summary');
    summary.textContent = `🎲 判定明细 · ${record.results.map(r => `${r.skill}${mark(r.outcome)}`).join(' ')}`;
    el.appendChild(summary);

    for (const r of record.results) {
        const row = document.createElement('div');
        row.className = `dnd5e-row dnd5e-${r.outcome.includes('失败') ? 'fail' : 'ok'}`;
        const sign = (n) => (n >= 0 ? `+${n}` : `${n}`);
        const parts = [];
        if (r.fuzzy) parts.push(`原写「${r.matchedFrom}」→ 近似匹配为${r.skill}`);
        parts.push(
            `d20 = ${r.face}` + (r.mode !== '普通' ? `（${r.mode}）` : ''),
            `池 #${r.poolId} 骰面 ${r.raw}`,
            `${r.ability} ${sign(r.mod)}` + (r.proficient ? `，熟练 ${sign(r.prof)}` : ''),
        );
        if (r.extra) parts.push(`情境 ${sign(r.extra)}` + (r.extraClamped ? '（已夹到 ±5）' : ''));

        if (r.contested && r.opponent) {
            parts.push(`合计 ${r.total}`);
            parts.push(r.outcome);
            row.textContent = parts.join(' · ');
            el.appendChild(row);

            const oppRow = document.createElement('div');
            oppRow.className = 'dnd5e-row dnd5e-opponent';
            oppRow.textContent = [
                `对手「${r.opponent.skill}」`,
                `d20 = ${r.opponent.face}`,
                `池 #${r.opponent.poolId} 骰面 ${r.opponent.raw}`,
                `加值 ${sign(r.opponent.bonus)}`,
                `合计 ${r.opponent.total}`,
            ].join(' · ');
            el.appendChild(oppRow);
        } else {
            parts.push(`合计 ${r.total} vs DC ${r.dc}` + (r.dcAdjusted ? `（原写 ${r.rawDc}，已吸附到档位）` : ''));
            parts.push(r.outcome);
            row.textContent = parts.join(' · ');
            el.appendChild(row);
        }
    }

    const warnings = [];
    if (record.issues?.length) warnings.push(...record.issues);
    if (record.unknowns?.length) warnings.push(`认不出的技能：${record.unknowns.join('、')}`);

    for (const w of warnings) {
        const warn = document.createElement('div');
        warn.className = 'dnd5e-warn';
        warn.textContent = `⚠ ${w}`;
        el.appendChild(warn);
    }

    return el;
}

function attachDetails(messageId) {
    const c = C();
    const msg = c.chat?.[messageId];
    const record = msg?.extra?.dnd5e;
    if (!record || !record.results?.length) return;

    const root = document.querySelector(`#chat .mes[mesid="${messageId}"] .mes_text`);
    if (!root || root.querySelector('.dnd5e-details')) return;

    root.appendChild(buildDetails(record));
}

/* ------------------------------------------------------------------ *
 * 事件
 * ------------------------------------------------------------------ */

function onGenerationAfterCommands(type, _options, dryRun) {
    const s = settings();
    if (!s.enabled || dryRun) return;
    if (type === 'quiet') return;

    pool = rollPool(s.poolSize);
    poolRound += 1;
    injectPrompts(s);

    stats.lastType = String(type);
    stats.lastPoolAt = Date.now();
    stats.lastPoolCount = pool.length;
    refreshStatsUI();
    log('pool rolled', poolRound, pool.map(p => `${p.a}/${p.b}`).join(' '));
}

function onGenerationEnded() {
    clearPrompts();
    pool = null;
}

function onMessageReceived(messageId) {
    const s = settings();
    if (!s.enabled || !pool) return;

    const c = C();
    const msg = c.chat?.[messageId];
    if (!msg || msg.is_user || msg.is_system) return;
    if (typeof msg.mes !== 'string' || !/\[\s*(check|save)\s*:/i.test(msg.mes)) return;

    const { text, results, issues, unknowns } = applyChecks(msg.mes, pool, s);

    stats.lastMsgAt = Date.now();
    stats.lastMarkers = results.length;
    refreshStatsUI();

    if (!results.length && !unknowns.length) return;

    msg.mes = text;
    msg.extra = msg.extra || {};
    msg.extra.dnd5e = { results, issues, unknowns, round: poolRound, at: Date.now() };
    recordWarLog(results);

    try { c.saveChat?.(); } catch (e) { log('saveChat failed', e); }

    // 消息可能已经渲染完成，直接补 DOM
    setTimeout(() => attachDetails(messageId), 0);
}

function onCharacterMessageRendered(messageId) {
    if (!settings().enabled) return;
    attachDetails(messageId);
}

function bindEvents() {
    const { eventSource, eventTypes } = C();
    eventSource.on(eventTypes.GENERATION_AFTER_COMMANDS, onGenerationAfterCommands);
    eventSource.on(eventTypes.GENERATION_ENDED, onGenerationEnded);
    eventSource.on(eventTypes.MESSAGE_RECEIVED, onMessageReceived);
    // 重新滑动生成的新内容同样要结算
    eventSource.on(eventTypes.MESSAGE_SWIPED, (messageId) => {
        try { onMessageReceived(messageId); } catch (e) { log('swipe failed', e); }
    });
    eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        pool = null;
        refreshWarLogUI();
    });
}

/* ------------------------------------------------------------------ *
 * 设置面板
 * ------------------------------------------------------------------ */

function buildSettingsUI() {
    const host = document.getElementById('extensions_settings2');
    if (!host) return;

    const s = settings();
    const box = document.createElement('div');
    box.className = 'dnd5e-settings';
    box.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>D&amp;D 5e 骰子判定</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label">
                    <input type="checkbox" id="dnd5e-enabled">
                    <span>启用判定</span>
                </label>

                <div class="dnd5e-section">运行状态</div>
                <div id="dnd5e-stats" class="dnd5e-stats">等待第一次生成…</div>
                <button id="dnd5e-check" class="menu_button">显示上次注入给 AI 的内容</button>

                <div class="dnd5e-section">本聊天战报</div>
                <div id="dnd5e-warlog" class="dnd5e-stats">本聊天还没有判定记录。</div>
                <button id="dnd5e-warlog-reset" class="menu_button">清空战报</button>

                <div class="dnd5e-section">骰池与门槛</div>
                <div class="dnd5e-grid">
                    <label>骰池大小<input type="number" id="dnd5e-pool" min="1" max="20" step="1"></label>
                    <label>单条上限<input type="number" id="dnd5e-max" min="1" max="8" step="1"></label>
                </div>
                <select id="dnd5e-gate" class="text_pole">
                    <option value="wide">宽松：有后果的不确定动作都判</option>
                    <option value="normal">标准：失败有代价才判</option>
                </select>

                <div class="dnd5e-section">等级与熟练</div>
                <div class="dnd5e-grid">
                    <label>角色等级<input type="number" id="dnd5e-level" min="1" max="20" step="1"></label>
                    <label>熟练加值<input type="number" id="dnd5e-prof" min="0" max="10" step="1"></label>
                </div>
                <label class="checkbox_label">
                    <input type="checkbox" id="dnd5e-autoprof">
                    <span>熟练加值按等级自动计算</span>
                </label>

                <div class="dnd5e-section">属性加点</div>
                <select id="dnd5e-attrmode" class="text_pole">
                    <option value="pointbuy">点买（27 点，单项 8–15）</option>
                    <option value="free">自由填写（受上下限约束）</option>
                </select>
                <div id="dnd5e-budgetbar" class="dnd5e-budgetbar"></div>
                <div id="dnd5e-attrs" class="dnd5e-attrs"></div>
                <select id="dnd5e-tier" class="text_pole">
                    <option value="easy">简单 · 32 点</option>
                    <option value="normal">普通 · 27 点</option>
                    <option value="hard">困难 · 22 点</option>
                </select>
                <div class="dnd5e-grid" id="dnd5e-limits">
                    <label>下限<input type="number" id="dnd5e-floor" min="1" max="20" step="1"></label>
                    <label>上限<input type="number" id="dnd5e-ceil" min="3" max="30" step="1"></label>
                </div>
                <button id="dnd5e-stdarray" class="menu_button">填入标准数组 15/14/13/12/10/8</button>

                <div class="dnd5e-section">技能熟练 <span id="dnd5e-skillcount" class="dnd5e-count"></span></div>
                <div class="dnd5e-skills" id="dnd5e-skills"></div>

                <div class="dnd5e-section">豁免熟练 <span id="dnd5e-savecount" class="dnd5e-count"></span></div>
                <div class="dnd5e-skill-row" id="dnd5e-saves"></div>
                <div class="dnd5e-grid">
                    <label>熟练技能上限<input type="number" id="dnd5e-maxskill" min="0" max="18" step="1"></label>
                </div>

                <div class="dnd5e-section">其他</div>
                <label class="checkbox_label"><input type="checkbox" id="dnd5e-dclock"><span>DC 吸附到标准档位（5/10/15/20/25/30）</span></label>
                <label class="checkbox_label"><input type="checkbox" id="dnd5e-nat20"><span>自然 20 自动成功</span></label>
                <label class="checkbox_label"><input type="checkbox" id="dnd5e-nat1"><span>自然 1 自动失败</span></label>
                <label class="checkbox_label"><input type="checkbox" id="dnd5e-details"><span>显示折叠明细</span></label>
                <label class="checkbox_label"><input type="checkbox" id="dnd5e-open"><span>明细默认展开</span></label>
                <label class="checkbox_label"><input type="checkbox" id="dnd5e-debug"><span>控制台调试日志</span></label>
            </div>
        </div>`;

    host.appendChild(box);

    const $ = (q) => box.querySelector(q);
    const sign = (n) => (n >= 0 ? `+${n}` : `${n}`);

    const num = (q, key, after) => {
        const el = $(q);
        el.value = s[key];
        el.addEventListener('input', () => {
            const v = Number(el.value);
            if (!Number.isFinite(v)) return;
            s[key] = v;
            persist();
            after?.();
        });
    };
    const flag = (q, key, after) => {
        const el = $(q);
        el.checked = !!s[key];
        el.addEventListener('change', () => {
            s[key] = el.checked;
            persist();
            after?.();
        });
    };

    /* ---- 属性区渲染 ---------------------------------------------- */

    let renderAttrs = () => { };

    const refreshBudget = () => {
        const bar = $('#dnd5e-budgetbar');
        const limits = $('#dnd5e-limits');
        if (s.attrMode === 'pointbuy') {
            const spent = pointBuySpent(s.attributes);
            const left = Number(s.pointBuyBudget || 0) - spent;
            limits.classList.remove('dnd5e-hidden');
            $('#dnd5e-floor').disabled = true;
            $('#dnd5e-ceil').disabled = true;
            bar.classList.toggle('dnd5e-over', left < 0);
            bar.textContent = left < 0
                ? `${BUDGET_TIERS[s.budgetTier].label}档 · 已用 ${spent} / ${s.pointBuyBudget} 点 · 超出 ${-left} 点，请调低属性`
                : `${BUDGET_TIERS[s.budgetTier].label}档 · 已用 ${spent} / ${s.pointBuyBudget} 点 · 剩余 ${left} 点`;
        } else {
            const total = ABILITIES.reduce((a, ab) => a + Number(s.attributes[ab.id] || 0), 0);
            limits.classList.remove('dnd5e-hidden');
            $('#dnd5e-floor').disabled = false;
            $('#dnd5e-ceil').disabled = false;
            bar.classList.remove('dnd5e-over');
            bar.textContent = `自由模式 · 六项合计 ${total} · 每项限 ${s.attrFloor}–${s.attrCeil}`;
        }
    };

    renderAttrs = () => {
        const hostEl = $('#dnd5e-attrs');
        hostEl.innerHTML = '';
        const pb = s.attrMode === 'pointbuy';
        const left = pointBuyLeft(s);

        for (const ab of ABILITIES) {
            const val = Number(s.attributes[ab.id]);
            const bound = boundOf(s, ab.id);
            const mod = abilityMod(val);

            const row = document.createElement('div');
            row.className = 'dnd5e-attr-row';

            const name = document.createElement('span');
            name.className = 'dnd5e-attr-name';
            name.textContent = ab.name;

            let mid;
            if (pb) {
                mid = document.createElement('div');
                mid.className = 'dnd5e-stepper';

                const minus = document.createElement('button');
                minus.className = 'dnd5e-step';
                minus.dataset.ab = ab.id;
                minus.dataset.d = '-1';
                minus.textContent = '−';
                minus.disabled = val <= bound.min;

                const shown = document.createElement('span');
                shown.className = 'dnd5e-attr-val';
                shown.textContent = val;

                const plus = document.createElement('button');
                plus.className = 'dnd5e-step';
                plus.dataset.ab = ab.id;
                plus.dataset.d = '1';
                plus.textContent = '+';
                plus.disabled = val >= bound.max || left - (attrCost(val + 1) - attrCost(val)) < 0;

                mid.append(minus, shown, plus);
            } else {
                const input = document.createElement('input');
                input.type = 'number';
                input.className = 'dnd5e-attr-input';
                input.dataset.ab = ab.id;
                input.min = String(bound.min);
                input.max = String(bound.max);
                input.value = val;
                mid = input;
            }

            const tail = document.createElement('span');
            tail.className = 'dnd5e-attr-tail';
            tail.textContent = pb ? `${attrCost(val)} pt · ${sign(mod)}` : `${sign(mod)}`;

            row.append(name, mid, tail);
            hostEl.appendChild(row);
        }
    };

    /* ---- 事件 ---------------------------------------------------- */

    box.addEventListener('click', (ev) => {
        const btn = ev.target.closest('.dnd5e-step');
        if (!btn) return;
        const ab = btn.dataset.ab;
        const d = Number(btn.dataset.d);
        const cur = Number(s.attributes[ab]);
        const bound = boundOf(s, ab);
        const next = cur + d;
        if (next < bound.min || next > bound.max) return;
        if (s.attrMode === 'pointbuy' && d > 0) {
            const delta = attrCost(next) - attrCost(cur);
            if (pointBuyLeft(s) - delta < 0) return;
        }
        s.attributes[ab] = next;
        persist();
        refreshBudget();
        renderAttrs();
    });

    box.addEventListener('input', (ev) => {
        const input = ev.target.closest('.dnd5e-attr-input');
        if (!input) return;
        const ab = input.dataset.ab;
        const bound = boundOf(s, ab);
        const v = Number(input.value);
        if (!Number.isFinite(v)) return;
        s.attributes[ab] = Math.max(bound.min, Math.min(bound.max, Math.round(v)));
        if (String(s.attributes[ab]) !== input.value) input.value = s.attributes[ab];
        persist();
        refreshBudget();
    });

    $('#dnd5e-stdarray').addEventListener('click', () => {
        const used = new Set();
        for (const ab of ABILITIES) {
            const v = STANDARD_ARRAY.find(x => !used.has(x) && x >= boundOf(s, ab.id).min && x <= boundOf(s, ab.id).max);
            if (v !== undefined) { used.add(v); s.attributes[ab.id] = v; }
        }
        persist();
        refreshBudget();
        renderAttrs();
    });

    const mode = $('#dnd5e-attrmode');
    mode.value = s.attrMode;
    mode.addEventListener('change', () => {
        s.attrMode = mode.value;
        const bound = boundOf(s, ABILITIES[0].id);
        for (const ab of ABILITIES) {
            s.attributes[ab.id] = Math.max(bound.min, Math.min(bound.max, Number(s.attributes[ab.id])));
        }
        persist();
        refreshBudget();
        renderAttrs();
    });

    /* ---- 技能熟练 ------------------------------------------------ */

    let renderSkills = () => { };

    renderSkills = () => {
        const skillHost = $('#dnd5e-skills');
        skillHost.innerHTML = '';
        const cap = Math.max(0, Number(s.maxSkillProfs) || 0);
        const full = s.skillProfs.length >= cap && cap > 0;

        $('#dnd5e-skillcount').textContent = cap > 0
            ? `${s.skillProfs.length} / ${cap}`
            : `${s.skillProfs.length} / 不限`;
        $('#dnd5e-skillcount').classList.toggle('dnd5e-over', cap > 0 && s.skillProfs.length > cap);

        for (const ab of ABILITIES) {
            const group = SKILLS.filter(x => x.ab === ab.id);
            if (!group.length) continue;
            const title = document.createElement('div');
            title.className = 'dnd5e-skill-group';
            title.textContent = ab.name;
            skillHost.appendChild(title);

            const row = document.createElement('div');
            row.className = 'dnd5e-skill-row';
            for (const sk of group) {
                const checked = s.skillProfs.includes(sk.id);
                const label = document.createElement('label');
                label.className = 'checkbox_label';

                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = checked;
                cb.dataset.skill = sk.id;
                cb.disabled = !checked && full;

                const span = document.createElement('span');
                span.textContent = sk.name;
                label.append(cb, span);
                row.appendChild(label);
            }
            skillHost.appendChild(row);
        }
    };

    let renderSaves = () => { };

    renderSaves = () => {
        const host = $('#dnd5e-saves');
        host.innerHTML = '';
        const list = s.savingProfs || [];
        $('#dnd5e-savecount').textContent = `${list.length} / 6`;

        for (const ab of ABILITIES) {
            const label = document.createElement('label');
            label.className = 'checkbox_label';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = list.includes(ab.id);
            cb.dataset.save = ab.id;
            const span = document.createElement('span');
            span.textContent = ab.name;
            label.append(cb, span);
            host.appendChild(label);
        }
    };

    $('#dnd5e-saves').addEventListener('change', (ev) => {
        const cb = ev.target.closest('input[data-save]');
        if (!cb) return;
        const set = new Set(s.savingProfs || []);
        cb.checked ? set.add(cb.dataset.save) : set.delete(cb.dataset.save);
        s.savingProfs = [...set];
        persist();
        renderSaves();
    });

    $('#dnd5e-skills').addEventListener('change', (ev) => {
        const cb = ev.target.closest('input[data-skill]');
        if (!cb) return;
        const cap = Math.max(0, Number(s.maxSkillProfs) || 0);
        const set = new Set(s.skillProfs);
        if (cb.checked) {
            if (cap > 0 && set.size >= cap) { cb.checked = false; return; }
            set.add(cb.dataset.skill);
        } else {
            set.delete(cb.dataset.skill);
        }
        s.skillProfs = [...set];
        persist();
        renderSkills();
    });

    /* ---- 绑定 ---------------------------------------------------- */

    $('#dnd5e-check').addEventListener('click', () => {
        const box = $('#dnd5e-inject-preview');
        if (box) { box.remove(); return; }
        const pre = document.createElement('pre');
        pre.id = 'dnd5e-inject-preview';
        pre.className = 'dnd5e-preview-block';
        pre.textContent = stats.lastInjectText || '（还没有注入过，先发一条消息试试）';
        $('#dnd5e-stats').after(pre);
    });

    $('#dnd5e-warlog-reset').addEventListener('click', () => {
        try {
            const md = C().chatMetadata;
            if (md) { md[MODULE_NAME] = { ...WARLOG_DEFAULT }; C().saveMetadataDebounced?.(); }
        } catch { /* noop */ }
        refreshWarLogUI();
    });

    flag('#dnd5e-enabled', 'enabled');
    num('#dnd5e-pool', 'poolSize');
    num('#dnd5e-max', 'maxChecks');
    num('#dnd5e-level', 'level', () => { $('#dnd5e-prof').value = s.autoProf ? proficiencyByLevel(s.level) : s.profBonus; });
    num('#dnd5e-prof', 'profBonus');
    const tier = $('#dnd5e-tier');
    tier.value = s.budgetTier;
    tier.addEventListener('change', () => {
        s.budgetTier = tier.value;
        settings();
        persist();
        refreshBudget();
        renderAttrs();
    });
    num('#dnd5e-floor', 'attrFloor', () => { refreshBudget(); renderAttrs(); });
    num('#dnd5e-ceil', 'attrCeil', () => { refreshBudget(); renderAttrs(); });
    num('#dnd5e-maxskill', 'maxSkillProfs', () => renderSkills());

    flag('#dnd5e-autoprof', 'autoProf', () => {
        const profEl = $('#dnd5e-prof');
        profEl.disabled = s.autoProf;
        if (s.autoProf) { s.profBonus = proficiencyByLevel(s.level); profEl.value = s.profBonus; persist(); }
    });
    flag('#dnd5e-dclock', 'dcLock');
    flag('#dnd5e-nat20', 'nat20Auto');
    flag('#dnd5e-nat1', 'nat1Fail');
    flag('#dnd5e-details', 'showDetails');
    flag('#dnd5e-open', 'detailsOpen');
    flag('#dnd5e-debug', 'debug');

    const gate = $('#dnd5e-gate');
    gate.value = s.gate;
    gate.addEventListener('change', () => { s.gate = gate.value; persist(); });

    $('#dnd5e-prof').disabled = s.autoProf;
    if (s.autoProf) $('#dnd5e-prof').value = proficiencyByLevel(s.level);

    refreshBudget();
    renderAttrs();
    renderSkills();
    renderSaves();
    refreshStatsUI();
    refreshWarLogUI();
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

export function init() {
    const s0 = settings();
    if (normalizeAttrs(s0)) persist();
    bindEvents();
    buildSettingsUI();
    console.log('[dnd5e-dice] loaded');
}

/* 离线测试用（宿主不消费这些导出，不影响运行） */
export const __test = {
    applyChecks, parseArgs, resolveSkill, rollPool, abilityMod, poolToText, rulesToText,
    pointBuySpent, pointBuyLeft, attrCost, proficiencyByLevel, effectiveProf, boundOf, normalizeAttrs, settings, DEFAULTS, BUDGET_TIERS, snapDc, DC_TIERS, DC_LABELS,
    warLog, recordWarLog, WARLOG_DEFAULT,
};
