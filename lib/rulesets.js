/*
 *  MajiangOnline.Rulesets —— 规则注册表
 *
 *  联机层唯一的「规则耦合点」。新增一个规则 = 加一条 require + 一个 display 配置，
 *  房间、座位、超时、重连、裁剪全部零改动。
 *
 *  注册表条目的契约（两个引擎都已满足）：
 *    name    显示名
 *    engine  引擎包
 *    rule    (opt) => 规则参数对象
 *    policy  () => 缺省 AI 策略（用于超时兜底）
 *    state_of(game) => 纯数据视图
 *    view    (state, seat) => 裁剪后的视图
 *    display 呈现差异开关（赖子 / 白板 / 花牌）
 */
"use strict";

const path = require('path');

/** 依次尝试包名与工作区同级目录，避免依赖 pnpm 软链是否建好 */
function load_engine(name) {
    try {
        return require(name);
    } catch (e) {
        /* 只有「找不到这个包本身」才回退到目录；包内部依赖缺失应当直接报出来 */
        const missing_self = e.code === 'MODULE_NOT_FOUND'
            && e.message.includes(`'${name}'`);
        if (!missing_self) throw e;
        return require(path.join(__dirname, '..', '..', name));
    }
}

/*
 *  裁剪：自己全给，别人只给「公开信息」。
 *
 *  这里用白名单而不是删字段——将来 state_of 加了新字段，
 *  只要没进白名单就不会误泄露。
 */
const PUBLIC_HAND_FIELDS = ['fulou', 'shoupaishu'];

function sanitize(state, seat) {
    const out = Object.assign({}, state);
    out.hands = (state.hands || []).map((h, i) => {
        if (i === seat) {
            const mine = Object.assign({}, h);
            for (const k of ['pai', 'flowers', 'baiban']) {
                if (Array.isArray(mine[k])) mine[k] = mine[k].slice();
            }
            return mine;
        }
        const pub = { count: (h.pai || []).length };
        for (const k of PUBLIC_HAND_FIELDS) {
            if (h[k] !== undefined) pub[k] = h[k];
        }
        return pub;
    });
    return out;
}

/** 牌谱能力：台州未把 VERSION/summary_of 从 index 导出，回退到子模块 */
function record_api(pkg, engine) {
    const rec = (engine.record && engine.record.VERSION)
        ? engine.record
        : load_engine(pkg + '/lib/record.js');

    if (!rec || !rec.VERSION) throw new Error(`${pkg} 缺少牌谱模块`);
    return {
        version:    rec.VERSION,
        summary_of: rec.summary_of,
        replay:     (r) => rec.replay_game(r),
    };
}

const registry = {

    taizhou: {
        id:      'taizhou',
        name:    '路桥麻将',
        engine:  load_engine('majiang-taizhou'),
        rule:    (opt) => load_engine('majiang-taizhou').rule(opt),
        policy:  () => load_engine('majiang-taizhou').create_policy(),
        state_of: (game) => load_engine('majiang-taizhou').state_of(game),
        view:    (state, seat) => sanitize(state, seat),
        display: { joker: true, baiban: true, flowers: false },
    },

    wenling: {
        id:      'wenling',
        name:    '温岭麻将',
        engine:  load_engine('majiang-wenling'),
        rule:    (opt) => load_engine('majiang-wenling').rule(opt),
        policy:  () => load_engine('majiang-wenling').ai.create_policy(),
        state_of: (game) => load_engine('majiang-wenling').record.state_of(game),
        view:    (state, seat) => sanitize(state, seat),
        display: { joker: true, baiban: true, flowers: true },
    },
};

for (const id of Object.keys(registry)) {
    const pkg = id === 'wenling' ? 'majiang-wenling' : `majiang-${id}`;
    registry[id].record = record_api(pkg, registry[id].engine);
}

function get(id) {
    const r = registry[id];
    if (!r) throw new Error(`未知规则: ${id}`);
    return r;
}

function list() {
    return Object.keys(registry).map(id => ({
        id, name: registry[id].name, display: registry[id].display,
    }));
}

module.exports = { get, list, registry, sanitize, load_engine, PUBLIC_HAND_FIELDS };
