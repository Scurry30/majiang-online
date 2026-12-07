/*
 *  MajiangOnline 模拟验证（P0 验收）
 *
 *  用四个「只拿到视图」的内存客户端跑完整对局，检验三件事：
 *    1. 视图裁剪真的生效——任一座位都收不到别人的手牌 pai
 *    2. 全链路能打完，结算 delta 恒为 0
 *    3. 超时兜底能触发，不至于卡死整桌
 *
 *  这四个客户端不碰引擎内部状态，只用 view + ask 里给的信息决策，
 *  所以能真实反映「客户端信息是否够用、是否泄露」。
 *
 *  用法：node dev/simulate.js [局数]
 */
"use strict";

const Rulesets = require('../lib/rulesets');
const { GameHost } = require('../lib/game-host');

let failures = 0;

function ok(msg)   { console.log(`  \x1b[32m✓\x1b[0m ${msg}`); }
function bad(msg)  { failures++; console.log(`  \x1b[31m✗\x1b[0m ${msg}`); }
function head(msg) { console.log(`\n\x1b[1m${msg}\x1b[0m`); }

/* ---------- 模拟玩家：只用视图与 ask 里的信息 ---------- */

const rand = n => Math.floor(Math.random() * n);
const pick = arr => arr[rand(arr.length)];

/*
 *  出牌启发式：打孤张字牌 > 孤张幺九 > 任意孤张 > 第一张。
 *  只用 req.tiles（自己的手牌）就能算，不碰引擎内部状态——
 *  这正是「客户端拿到的信息够不够用」的检验。
 */
function choose_dapai(tiles) {
    const cnt = new Map();
    for (const t of tiles) cnt.set(t, (cnt.get(t) || 0) + 1);
    const singles = tiles.filter(t => cnt.get(t) === 1);

    const honor = singles.find(t => t[0] === 'z');
    if (honor) return honor;
    const term = singles.find(t => t[1] === '1' || t[1] === '9');
    if (term) return term;
    return singles.length ? singles[0] : tiles[0];
}

function decide(req) {
    switch (req.kind) {
        case 'dapai':
            return req.tiles.includes(choose_dapai(req.tiles))
                ? choose_dapai(req.tiles) : pick(req.tiles);
        case 'hu_zimo':
        case 'hu_rong':
            return true;                       // 能胡就和，才能覆盖包牌与辣子封顶
        case 'pon':
        case 'gang':
            return Math.random() < 0.4;
        case 'chi':
            return (req.options && req.options.length && Math.random() < 0.4)
                ? pick(req.options) : null;
        case 'self_gang':
            return null;
        default:
            return null;
    }
}

/** 审计一份视图是否泄露他人手牌 */
function audit(view, seat, violations, tag) {
    if (!view || !Array.isArray(view.hands)) return;

    if (view.hands.length !== 4) {
        violations.push(`${tag} 座位${seat} 收到 ${view.hands.length} 手牌，应为 4`);
        return;
    }

    view.hands.forEach((h, i) => {
        if (i === seat) {
            if (!Array.isArray(h.pai)) {
                violations.push(`${tag} 座位${seat} 看不到自己的手牌`);
            }
            return;
        }
        if (h.pai !== undefined) {
            violations.push(`${tag} 座位${seat} 收到了座位${i} 的手牌 pai`);
        }
        if (h.flowers !== undefined || h.baiban !== undefined) {
            violations.push(`${tag} 座位${seat} 收到了座位${i} 的花牌/白板补牌`);
        }
        if (typeof h.count !== 'number') {
            violations.push(`${tag} 座位${seat} 收到的座位${i} 缺 count`);
        }
        if (h.count >= 0 && h.count <= 14 && view.he) {
            /* count 只做合理性检查，不校验精确值 */
        }
    });
}

/* ---------- 单局 ---------- */

async function run_one(ruleset, seed, opts = {}) {
    const violations = [];
    let host = null;

    const link = {
        push(seat, view) { audit(view, seat, violations, `seed ${seed}`); },
        ask(seat, req) {
            setImmediate(() => {
                try { host.answer(seat, req.askId, decide(req)); } catch (e) { /* 已超时 */ }
            });
        },
    };

    host = new GameHost(ruleset, Object.assign({
        link, seed, dealer: 0,
        timeouts: { dapai: 300, hu_zimo: 300, hu_rong: 300, pon: 300,
                    gang: 300, chi: 300, self_gang: 300 },
    }, opts));

    const result = await host.start();
    return { result, host, violations };
}

/* ---------- 主流程 ---------- */

async function main() {

    const ruleset = Rulesets.get('taizhou');
    const N = Number(process.argv[2]) || 20;

    head(`P0-1 视图裁剪与全链路（${ruleset.name}，${N} 局）`);

    let hule = 0, pingju = 0, all_violations = [], score_bad = 0;
    let zimo = 0, rong = 0, bao = 0, capped = 0;

    for (let i = 0; i < N; i++) {
        const { result, host, violations } = await run_one(ruleset, 1000 + i * 7919);

        all_violations = all_violations.concat(violations);

        if (result.type === 'hule') {
            hule++;
            if (result.zimo) zimo++; else rong++;
            if (result.bao && result.bao.bao) bao++;
        } else pingju++;

        if (result.players && result.players.some(p => p.capped)) capped++;

        const sum = result.delta.reduce((a, b) => a + b, 0);
        if (sum !== 0) { score_bad++; console.log(`  seed ${1000 + i * 7919} delta 和 = ${sum}`); }

        /* 累计分也必须守恒 */
        const ascore = host.game.score.reduce((a, b) => a + b, 0);
        if (ascore !== 0) score_bad++;
    }

    if (all_violations.length === 0) {
        ok(`${N * 4} 份视图全部无他人手牌泄露`);
    } else {
        bad(`发现 ${all_violations.length} 处泄露，前 5 条：`);
        all_violations.slice(0, 5).forEach(v => console.log(`      ${v}`));
    }

    if (score_bad === 0) ok('每局 delta 与累计分之和均为 0');
    else bad(`${score_bad} 局分数不守恒`);

    ok(`打完 ${N} 局：和牌 ${hule} 局 / 流局 ${pingju} 局`);
    ok(`其中 自摸 ${zimo} · 荣和 ${rong} · 触发包牌 ${bao} · 触发辣子封顶 ${capped}`);

    /* ---- 超时兜底 ---- */

    head('P0-2 超时兜底');

    let timeout_host = null;
    const link2 = {
        push() {},
        ask(seat, req) {
            if (seat === 0) return;                       // 座位 0 装死
            setImmediate(() => {
                try { timeout_host.answer(seat, req.askId, decide(req)); } catch (e) {}
            });
        },
    };
    timeout_host = new GameHost(ruleset, {
        link: link2, seed: 424242, dealer: 0,
        timeouts: { dapai: 20, hu_zimo: 20, hu_rong: 20, pon: 20,
                    gang: 20, chi: 20, self_gang: 20 },
    });

    const t0 = Date.now();
    const r2 = await timeout_host.start();
    const dt = Date.now() - t0;

    if (timeout_host.stats.timeouts > 0) {
        ok(`座位 0 全程不响应，超时兜底触发 ${timeout_host.stats.timeouts} 次（${dt}ms 跑完一局）`);
    } else {
        bad('超时兜底没有触发——装死的座位不该能顺利出牌');
    }

    const by_kind = timeout_host.stats.timeouts_by_kind;
    if ((by_kind.dapai || 0) > 0) ok(`出牌超时按 AI 选牌自动打出（${by_kind.dapai} 次）`);
    else bad('出牌超时兜底未生效');

    if (r2 && r2.delta && r2.delta.reduce((a, b) => a + b, 0) === 0) {
        ok('超时局结算仍然守恒');
    } else {
        bad('超时局结算不守恒');
    }

    /* ---- 非法回答 ---- */

    head('P0-3 非法回答不会搞崩对局');

    let host3 = null;
    let sent_bad = false;
    const link3 = {
        push() {},
        ask(seat, req) {
            setImmediate(() => {
                if (!sent_bad && req.kind === 'dapai') {
                    sent_bad = true;
                    const r = host3.answer(seat, req.askId, 'z9');   // 手里根本没有的牌
                    if (!r.ok && r.code === 'INVALID_ANSWER') ok('非法出牌被判为 INVALID_ANSWER');
                    else bad(`非法出牌未被拦截：${JSON.stringify(r)}`);
                    host3.answer(seat, req.askId, decide(req));      // 随后给合法答案
                } else {
                    try { host3.answer(seat, req.askId, decide(req)); } catch (e) {}
                }
            });
        },
    };
    host3 = new GameHost(ruleset, { link: link3, seed: 777, dealer: 0 });

    const r3 = await host3.start();
    if (r3 && r3.delta && r3.delta.reduce((a, b) => a + b, 0) === 0) ok('回合照常打完，分数守恒');
    else bad('非法回答之后对局未能正常结束');

    /* ---- 规则无关：温岭跑一遍 ---- */

    head('P0-4 规则无关（温岭同一条链路）');

    try {
        const wl = Rulesets.get('wenling');
        const { result, violations } = await run_one(wl, 20261206);
        if (violations.length === 0) ok('温岭视图同样无泄露，服务端零改动');
        else bad(`温岭泄露 ${violations.length} 处`);
        if (result.delta.reduce((a, b) => a + b, 0) === 0) ok('温岭结算守恒');
        else bad('温岭结算不守恒');
    } catch (e) {
        bad(`温岭接入失败：${e.message}`);
    }

    head(failures === 0 ? '\x1b[32m全部通过\x1b[0m' : `\x1b[31m${failures} 项失败\x1b[0m`);
    process.exit(failures === 0 ? 0 : 1);
}

main().catch(e => {
    console.error('\n\x1b[31m运行异常\x1b[0m', e);
    process.exit(1);
});
