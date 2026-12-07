/*
 *  房间层端到端校验（P1 核心）
 *
 *  四个内存座位 + 一个观战者，跑通：
 *    建房 → 入座 → 准备 → 开局 → 打完一局 → 结算 → 下一局 → 局数打完
 *
 *  同时检验：
 *    · 第 5 人只能观战，且观战视图不含任何手牌 pai
 *    · 禁用原因说得出话（还差几人 / 谁没准备）
 *    · 对局中离开不释放座位，转 AI 托管
 *    · 牌谱落库且可回放
 *
 *  用法：node --disable-warning=ExperimentalWarning dev/room-check.js
 */
"use strict";

const { Store } = require('../lib/store');
const { Room } = require('../lib/room');

let fails = 0;
const ok  = m => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = m => { fails++; console.log(`  \x1b[31m✗\x1b[0m ${m}`); };
const assert = (c, m) => c ? ok(m) : bad(m);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 测试脚手架 ---------- */

function make_bus() {
    const box = {};          // uid -> [{ev, data}]
    let room = null;
    const joined = [];

    const transport = {
        send(uid, ev, data) {
            (box[uid] = box[uid] || []).push({ ev, data });
        },
        broadcast(ev, data) {
            if (ev === 'room') {
                for (const uid of joined) transport.send(uid, 'room', room.view_for(uid));
            } else {
                for (const uid of joined) transport.send(uid, ev, data);
            }
        },
    };

    return {
        box, joined, transport,
        attach(r) { room = r; },
        take(uid, ev) {
            const b = box[uid] || [];
            const i = b.findIndex(m => m.ev === ev);
            if (i < 0) return null;
            return b.splice(i, 1)[0].data;
        },
        all(uid, ev) { return (box[uid] || []).filter(m => m.ev === ev).map(m => m.data); },
    };
}

/* 自动作答：轮到谁就用最朴素的合法值，模拟「四个人都在线且手快」 */
function drain(bus, room, uid) {
    for (;;) {
        const req = bus.take(uid, 'ask');
        if (!req) return;
        let v = false;
        if (req.kind === 'dapai') v = (req.tiles || [])[0];
        else if (req.kind === 'chi' || req.kind === 'self_gang') v = null;
        room.answer(uid, req.askId, v);
    }
}

async function play_until(bus, room, uids, pred, ms = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        for (const uid of uids) drain(bus, room, uid);
        if (pred()) return true;
        await sleep(4);
    }
    return false;
}

(async () => {
    const store = new Store(':memory:');
    const uids = [];
    for (let i = 0; i < 5; i++) uids.push(store.create_player({ nick: `玩家${i}` }).uid);

    const bus = make_bus();
    const room = new Room({
        code: '4821', rule_id: 'taizhou', rounds: 4,
        timeout: 'standard', store, transport: bus.transport, ai_delay: 0,
    });
    bus.attach(room);

    /* ---------- 入座 ---------- */
    console.log('\n\x1b[1mA. 入座与观战\x1b[0m');

    for (let i = 0; i < 4; i++) {
        bus.joined.push(uids[i]);
        const r = room.join({ uid: uids[i], nick: `玩家${i}` });
        assert(r.seat === i, `第 ${i + 1} 人坐到座位 ${r.seat}`);
    }

    bus.joined.push(uids[4]);
    const sp = room.join({ uid: uids[4], nick: '晚到的' });
    assert(sp.spectator === true && sp.seat === null, '第 5 人自动进入观战');

    const v0 = room.view_for(uids[0]);
    assert(v0.my.code && v0.my.code.length === 6, '房间视图带自己的恢复码');
    assert(v0.seats.filter(s => s.uid).length === 4, '四个座位都有人');

    /* ---------- 开局条件 ---------- */
    console.log('\n\x1b[1mB. 开局条件与禁用原因\x1b[0m');

    const c1 = room.can_start(uids[0]);
    assert(!c1.ok && /未准备/.test(c1.why), `未准备时给出原因：「${c1.why}」`);

    const c0 = room.can_start(uids[1]);
    assert(!c0.ok && /房主/.test(c0.why), '非房主点开始被拒且说明原因');

    for (let i = 1; i < 4; i++) room.ready(uids[i], true);
    const c2 = room.can_start(uids[0]);
    assert(c2.ok, '四人齐且三家已准备，房主可开始');

    /* ---------- 第一局 ---------- */
    console.log('\n\x1b[1mC. 第一局\x1b[0m');

    const st = room.start(uids[0]);
    assert(st.ok, '开局成功');
    assert(room.status === 'playing', '状态切到 playing');

    const done1 = await play_until(bus, room, uids.slice(0, 4), () => room.status === 'result');
    if (!done1) { bad('第一局未能打完（20 秒超时）'); }

    const settle1 = bus.take(uids[0], 'settle');
    assert(!!settle1, '收到结算广播');
    assert(room.round_no === 1, '局数记为 1');

    const sum1 = room.seats.reduce((a, s) => a + (s ? s.total : 0), 0);
    assert(sum1 === 0, `四人总分和为 0（实得 ${sum1}）`);
    assert(settle1 && settle1.totals.reduce((a, b) => a + b, 0) === 0, '下发的总分同样守恒');

    /* ---------- 观战不泄露 ---------- */
    console.log('\n\x1b[1mD. 观战视角\x1b[0m');

    const views = bus.all(uids[4], 'view');
    let leaked = 0, checked = 0;
    for (const v of views) {
        for (const h of (v.hands || [])) {
            checked++;
            if (h && h.pai) leaked++;
        }
    }
    assert(views.length > 0, `观战者收到 ${views.length} 份视图`);
    assert(leaked === 0, `观战视图无任何手牌（检查 ${checked} 个座位快照）`);

    /* ---------- 落库与回放 ---------- */
    console.log('\n\x1b[1mE. 牌谱落库\x1b[0m');

    const list = store.list_records('4821', uids[0]);
    assert(list.length === 1, '本房间有 1 份牌谱');
    const rec = store.get_record(list[0].id);
    assert(rec.record.states === undefined, '落库不含 states');

    let replay_ok = false, err = '';
    try {
        const rp = await room.ruleset.record.replay(rec.record);
        replay_ok = JSON.stringify(rp.result.delta) === JSON.stringify(rec.result.delta);
    } catch (e) { err = e.message; }
    assert(replay_ok, `牌谱可回放且结算一致${err ? ' — ' + err : ''}`);

    /* ---------- 下一局与庄家轮转 ---------- */
    console.log('\n\x1b[1mF. 下一局与庄家\x1b[0m');

    const dealer_before = room.dealer;
    const n1 = room.next(uids[1]);
    assert(!n1.ok, '非房主不能发起下一局');

    const n2 = room.next(uids[0]);
    assert(n2.ok, '房主发起下一局成功');
    assert(room.status === 'playing', '回到 playing');
    assert(room.round_no === 1, '局数在打完前不变');

    const g = room.host.game;
    assert(g.zhuang === room.dealer && g.changbang === room.changbang,
        `庄家与本场取自引擎（庄 ${room.dealer}，本场 ${room.changbang}，上局庄 ${dealer_before}）`);

    await play_until(bus, room, uids.slice(0, 4), () => room.status === 'result');
    assert(room.round_no === 2, '第二局打完');

    /* ---------- 打满局数 ---------- */
    console.log('\n\x1b[1mG. 打满与拒绝\x1b[0m');

    for (let i = 0; i < 2; i++) {
        room.next(uids[0]);
        await play_until(bus, room, uids.slice(0, 4), () => room.status === 'result');
    }
    assert(room.round_no === 4, `打满 4 局（实得 ${room.round_no}）`);

    const n3 = room.next(uids[0]);
    assert(!n3.ok && n3.code === 'ROUNDS_DONE', '局数打完后拒绝再开，code=ROUNDS_DONE');

    const sum_all = room.seats.reduce((a, s) => a + (s ? s.total : 0), 0);
    assert(sum_all === 0, `四局累计总分和为 0（实得 ${sum_all}）`);

    /* ---------- 对局中离开 ---------- */
    console.log('\n\x1b[1mH. 对局中离开\x1b[0m');

    room.reset(uids[0]);
    assert(room.status === 'waiting' && room.round_no === 0, '「新的一桌」回到等待态并清零');

    for (let i = 1; i < 4; i++) room.ready(uids[i], true);
    room.start(uids[0]);
    room.leave(uids[3]);

    assert(room.seats[3] && !room.seats[3].online && room.seats[3].auto,
        '对局中离开：座位保留、标记离线并转托管');

    const finished = await play_until(bus, room, uids.slice(0, 3), () => room.status === 'result', 15000);
    assert(finished, '少一人在线也能打完本局（托管接管）');

    room.destroy('测试结束');
    store.close();

    console.log(fails ? `\n\x1b[31m${fails} 项失败\x1b[0m` : '\n\x1b[32m全部通过\x1b[0m');
    process.exit(fails ? 1 : 0);
})();
