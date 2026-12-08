/*
 *  战绩与牌谱回放校验（C 段）
 *
 *  跑完一局真对局后检查：
 *    · 战绩聚合与列表只含自己的 delta
 *    · 牌谱能重放成逐帧视图，且每帧都按座位裁剪（别人手牌只有张数）
 *    · 非参与者取不到牌谱（越权闸）
 *    · 首巡加时只作用于第一张牌，之后回档位值
 *    · 进度广播有起有落（进度环靠它画）
 *
 *  用法：node --disable-warning=ExperimentalWarning dev/history-check.js
 */
"use strict";

const { Store } = require('../lib/store');
const { Room } = require('../lib/room');

let fails = 0;
const ok  = m => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = m => { fails++; console.log(`  \x1b[31m✗\x1b[0m ${m}`); };
const assert = (c, m) => c ? ok(m) : bad(m);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function make_bus() {
    const box = {};
    const ask_log = [];          // ask 会被 drain 取走，另留一份全量日志供断言
    let room = null;
    const joined = [];
    const transport = {
        send(uid, ev, data) {
            if (ev === 'ask') ask_log.push(Object.assign({ uid }, data));
            (box[uid] = box[uid] || []).push({ ev, data });
        },
        broadcast(ev, data) {
            if (ev === 'room') { for (const uid of joined) transport.send(uid, 'room', room.view_for(uid)); }
            else { for (const uid of joined) transport.send(uid, ev, data); }
        },
    };
    return {
        box, joined, transport, asks: ask_log,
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
    const players = uids.slice(0, 4);
    const outsider = uids[4];

    const bus = make_bus();
    const room = new Room({
        code: '7001', rule_id: 'taizhou', rounds: 4,
        timeout: 'standard', store, transport: bus.transport, ai_delay: 0,
    });
    bus.attach(room);

    for (const uid of players) { bus.joined.push(uid); room.join({ uid, nick: store.get_player(uid).nick }); }
    bus.joined.push(outsider);
    room.join({ uid: outsider, nick: store.get_player(outsider).nick, mode: 'spectate' });

    for (const uid of players.slice(1)) room.ready(uid, true);

    console.log('\nA. 首巡加时与进度广播');
    assert(room.start(players[0]).ok, '开局成功');

    const started = await play_until(bus, room, players, () => room.status === 'result');
    assert(started, '第一局打完');

    const asks = bus.asks;
    /* 首张出牌：标准档 15 秒 + 首巡 5 秒 = 20 秒 */
    const first_dapai = asks.find(a => a.kind === 'dapai');
    assert(first_dapai && first_dapai.timeout === 20000,
        `首张出牌时限 ${first_dapai && first_dapai.timeout} ms（15 秒 + 首巡 5 秒）`);
    assert(first_dapai && first_dapai.first_turn === true, '请求里标了 first_turn');

    const later = asks.filter(a => a.kind === 'dapai' && !a.first_turn);
    assert(later.length > 0 && later.every(a => a.timeout === 15000),
        `后续出牌回到 ${later[0] && later[0].timeout} ms`);

    const prog = bus.all(players[2], 'progress');
    assert(prog.some(p => p.kind === 'dapai' && p.timeout > 0), '进度广播带 seat/timeout');
    assert(prog.some(p => p.kind === null), '答完之后有收尾广播（kind=null）');

    console.log('\nB. 战绩');
    const hist = room.history(players[0]);
    assert(hist.stats.length === 4, `战绩含 4 人（实际 ${hist.stats.length}）`);
    assert(hist.stats.every(s => s.games === 1), '每人已打 1 局');
    assert(hist.records.length === 1, '我的牌谱列表有 1 条');
    assert(hist.stats.reduce((a, s) => a + s.total, 0) === 0, '总分和为 0');

    console.log('\nC. 牌谱回放');
    const rid = hist.records[0].id;
    const rp = await room.record_view(players[0], rid);
    assert(rp.ok, '取到牌谱');
    assert(rp.frames.length > 20, `逐帧视图 ${rp.frames.length} 帧`);
    assert(rp.seat === 0, '座位号正确');

    let leak = 0, mine = 0;
    for (const f of rp.frames) {
        for (let s = 0; s < 4; s++) {
            const h = f.hands[s] || {};
            if (s === rp.seat) { if (Array.isArray(h.pai)) mine++; }
            else if (Array.isArray(h.pai)) leak++;
        }
    }
    assert(leak === 0, '每帧都裁剪过：他人手牌 0 次泄露');
    assert(mine > 0, `自己手牌可见（${mine} 帧）`);

    assert(rp.summary && rp.summary.delta.reduce((a, b) => a + b, 0) === 0, '重放结算守恒');

    const rp2 = await room.record_view(players[1], rid);
    assert(rp2.ok && rp2.seat === 1, '另一个参与者也能看，但座位号是自己的');
    const other_leak = rp2.frames.some(f => Array.isArray((f.hands[0] || {}).pai));
    assert(!other_leak, '换个人看，同样看不到别人手牌');

    const denied = await room.record_view(outsider, rid);
    assert(!denied.ok && denied.code === 'FORBIDDEN', '非参与者被拒：' + denied.message);

    console.log('\nD. 隔离');
    const hist2 = room.history(outsider);
    assert(hist2.records.length === 0, '观战者没有牌谱列表');
    assert(hist2.stats.length === 4, '但能看房间战绩');

    console.log(`\n${fails ? `\x1b[31m${fails} 项失败\x1b[0m` : '\x1b[32m全部通过\x1b[0m'}\n`);
    process.exit(fails ? 1 : 0);
})();
