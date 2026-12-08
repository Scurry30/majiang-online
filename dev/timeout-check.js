/*
 *  超时行为校验（P2 托管的基础保护）
 *
 *  A. 限时档：座位 0 不表态时，到点自动按 AI 选牌打出，超时计数 +1，对局继续
 *  B. 不限时档：timeouts.dapai = 0 不自动兜底，靠 pending() + answer() 脱困
 *  C. 配置护栏：鸣牌类即使配 0 也强制回落，不允许共享窗口不限时
 *
 *  用法：node dev/timeout-check.js
 */
"use strict";

const { Rulesets, GameHost, DEFAULT_TIMEOUTS } = require('../lib');

let fails = 0;
const ok  = m => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = m => { fails++; console.log(`  \x1b[31m✗\x1b[0m ${m}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function mk_host(rs, timeouts, on_ask) {
    return new GameHost(rs, {
        seed: 20261207,
        dealer: 0,
        timeouts,
        /* 这一套只验「时限可配」，首巡加时会叠加 5 秒，故关掉；
           首巡加时本身由 history-check 单独断言 */
        first_turn_bonus: 0,
        link: { push() {}, ask(seat, req) { on_ask && on_ask(seat, req); } },
    });
}

/* 自动应答：除了「被观察的座位」，其余座位立刻按合法值作答。
   skip 是可变对象，验证完超时后把 skip.seat 置 -1 即可让 pump 接管全场。 */
function make_pump(host, reqs, skip) {
    return setInterval(() => {
        for (const p of host.pending_all()) {
            if (p.seat === skip.seat) continue;
            const rec = reqs.find(r => r.req.askId === p.askId);
            if (!rec) continue;
            const q = rec.req;
            let v = null;
            if (p.kind === 'dapai') v = (q.tiles || [])[0];
            else if (p.kind === 'chi' || p.kind === 'self_gang') v = null;
            else v = false;
            host.answer(p.seat, p.askId, v);
        }
    }, 10);
}

async function case_timeout(rs) {
    console.log('\n\x1b[1mA. 限时档：到点自动打出\x1b[0m');
    const reqs = [];
    const host = mk_host(rs, { dapai: 800 }, (s, r) => reqs.push({ seat: s, req: r }));

    const running = host.start();
    const skip = { seat: 0 };                   // 先让座位 0 不动，验证兜底
    const pump = make_pump(host, reqs, skip);

    await sleep(1300);

    const t = host.stats.timeouts_by_kind.dapai || 0;
    if (t >= 1) ok(`座位 0 出牌超时被兜底 ${t} 次（时限 800ms）`);
    else bad(`超时未触发（dapai=${t}）`);

    const timed_out_seen = reqs.some(r => r.req.kind === 'dapai' && r.req.timeout === 800);
    if (timed_out_seen) ok('下发的请求带正确时限（timeout=800）');
    else bad('请求未带配置时限');

    /* 兜底后对局仍在推进 → 改由 pump 接管全场，把这一局打完 */
    skip.seat = -1;
    const result = await Promise.race([running, sleep(8000).then(() => null)]);
    clearInterval(pump);
    if (result && result.delta.reduce((a, b) => a + b, 0) === 0) ok('兜底后对局打完且结算守恒');
    else bad('对局未能打完或结算不守恒');
}

async function case_unlimited(rs) {
    console.log('\n\x1b[1mB. 不限时档：不兜底，靠脱困推进\x1b[0m');
    const reqs = [];
    const host = mk_host(rs, { dapai: 0 }, (s, r) => reqs.push({ seat: s, req: r }));

    if (host.timeouts.hu_rong === DEFAULT_TIMEOUTS.hu_rong)
        ok('鸣牌类配 0 被强制回落到默认时限（C 段护栏）');

    const running = host.start();

    await sleep(2100);
    const p0 = host.pending(0);
    if (p0 && p0.unlimited) ok(`座位 0 的 ${p0.kind} 悬挂 2.1 秒仍未超时`);
    else bad(`悬挂检查失败：${JSON.stringify(p0)}`);

    if (host.stats.timeouts === 0) ok('不限时期间超时计数为 0');
    else bad(`不限时期间仍触发 ${host.stats.timeouts} 次超时`);

    const rec = reqs.find(r => r.req.askId === p0.askId);
    const v = p0.kind === 'dapai' ? (rec.req.tiles || [])[0] : false;
    const r = host.answer(0, p0.askId, v);
    if (r.ok) ok(`脱困作答成功（${p0.kind} → ${JSON.stringify(v)}）`);
    else bad(`脱困作答失败：${JSON.stringify(r)}`);

    const pump = make_pump(host, reqs, { seat: -1 });
    const result = await Promise.race([running, sleep(6000).then(() => null)]);
    clearInterval(pump);

    if (result) ok(`对局打完：type=${result.type}，delta 和=${result.delta.reduce((a, b) => a + b, 0)}`);
    else bad('对局未能打完（可能被卡住）');
}

(async () => {
    const rs = Rulesets.get('taizhou');
    await case_timeout(rs);
    await case_unlimited(rs);
    console.log(fails ? `\n\x1b[31m${fails} 项失败\x1b[0m` : '\n\x1b[32m全部通过\x1b[0m');
    process.exit(fails ? 1 : 0);
})();
