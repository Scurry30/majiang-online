/*
 *  Socket 层集成校验（真连接，不是内存模拟）
 *
 *  1. 建房 → 3 人加入 → 第 5 人观战
 *  2. 准备 → 开局 → 自动应答打完一局 → 收结算
 *  3. 每个连接只收到自己的手牌；观战者一份都没有
 *  4. 同一 uid 开第二个窗口 → 旧窗口被踢
 *
 *  用法：node --disable-warning=ExperimentalWarning dev/server-check.js
 */
"use strict";

process.env.PORT = '3999';

const io_client = require('socket.io-client');
const { io, rooms, store } = require('../server');

const URL = 'http://127.0.0.1:3999';
let fails = 0;
const ok  = m => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = m => { fails++; console.log(`  \x1b[31m✗\x1b[0m ${m}`); };
const assert = (c, m) => c ? ok(m) : bad(m);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function connect() {
    const sock = io_client(URL, { transports: ['websocket'], forceNew: true });
    sock.inbox = { view: [], ask: [], settle: [], room: [], bye: [], error: [] };
    for (const ev of Object.keys(sock.inbox)) {
        sock.on(ev, d => sock.inbox[ev].push(d));
    }
    return new Promise((res, rej) => {
        sock.on('connect', () => res(sock));
        sock.on('connect_error', rej);
    });
}

const call = (sock, ev, payload) => new Promise(res => sock.emit(ev, payload, res));

function answer_all(sock, room_uid) {
    while (sock.inbox.ask.length) {
        const q = sock.inbox.ask.shift();
        let v = false;
        if (q.kind === 'dapai') v = (q.tiles || [])[0];
        else if (q.kind === 'chi' || q.kind === 'self_gang') v = null;
        sock.emit('answer', { askId: q.askId, value: v }, () => {});
    }
}

(async () => {
    await sleep(400);

    const c0 = await connect();
    const c1 = await connect();
    const c2 = await connect();
    const c3 = await connect();
    const c4 = await connect();

    /* ---------- 建房与加入 ---------- */
    console.log('\n\x1b[1mA. 建房与加入\x1b[0m');

    const created = await call(c0, 'create', { nick: '房主', rule_id: 'taizhou', rounds: 4, timeout: 'compact' });
    assert(created.ok, '建房成功');
    assert(/^\d{4}$/.test(created.code), `房号是 4 位数字（${created.code}）`);
    assert(created.recovery_code && created.recovery_code.length === 6, '返回 6 位恢复码');
    assert(Array.isArray(created.links) && created.links.length > 0, '返回局域网分享链接');

    const code = created.code;
    const joins = [];
    for (const c of [c1, c2, c3]) {
        joins.push(await call(c, 'join', { room: code, nick: '选手' }));
    }
    assert(joins.every(j => j.ok && j.seat !== null), '另外三人正常入座');
    assert(new Set([created.seat, ...joins.map(j => j.seat)]).size === 4, '四个座位互不重复');

    const sp = await call(c4, 'join', { room: code, nick: '晚到的' });
    assert(sp.ok && sp.spectator === true, '第 5 人只能观战');

    const miss = await call(c4, 'join', { room: '0000', nick: 'x' });
    assert(!miss.ok && miss.code === 'NO_ROOM', '房号不存在时有明确错误');

    /* ---------- 准备与开局 ---------- */
    console.log('\n\x1b[1mB. 准备与开局\x1b[0m');

    for (const c of [c1, c2, c3]) await call(c, 'ready', { on: true });

    const started = await call(c0, 'start', {});
    assert(started.ok, '房主开局成功');

    const room = rooms.get(code);
    assert(room && room.status === 'playing', '服务端房间进入 playing');

    /* ---------- 打完一局 ---------- */
    console.log('\n\x1b[1mC. 打完一局\x1b[0m');

    const all = [c0, c1, c2, c3];
    const t0 = Date.now();
    let settled = null;
    while (Date.now() - t0 < 20000) {
        for (const c of all) answer_all(c);
        if (c0.inbox.settle.length) { settled = c0.inbox.settle[0]; break; }
        await sleep(5);
    }
    assert(!!settled, `收到结算（${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);
    assert(settled && settled.totals.reduce((a, b) => a + b, 0) === 0, '总分守恒');
    assert(room.round_no === 1, '服务端局数为 1');

    /* ---------- 视图隔离 ---------- */
    console.log('\n\x1b[1mD. 视图隔离\x1b[0m');

    const my_seat = new Map([[c0, created.seat], [c1, joins[0].seat], [c2, joins[1].seat], [c3, joins[2].seat]]);
    let leak_self = 0, leak_other = 0, checked = 0;

    for (const [sock, seat] of my_seat) {
        for (const v of sock.inbox.view) {
            (v.hands || []).forEach((h, i) => {
                checked++;
                if (i === seat) { if (!h || !Array.isArray(h.pai)) leak_self++; }
                else { if (h && h.pai) leak_other++; }
            });
        }
    }
    assert(checked > 0, `检查了 ${checked} 个座位快照`);
    assert(leak_other === 0, '没有任何人收到他人的手牌');
    assert(leak_self === 0, '每个人都能拿到自己的手牌');

    /* 观战者一份手牌都没有 */
    let sp_leak = 0;
    for (const v of c4.inbox.view) {
        for (const h of (v.hands || [])) if (h && h.pai) sp_leak++;
    }
    assert(sp_leak === 0 && c4.inbox.view.length > 0, `观战者收到 ${c4.inbox.view.length} 份视图，零手牌`);

    /* ---------- 多标签互踢 ---------- */
    console.log('\n\x1b[1mE. 多标签互踢\x1b[0m');

    const c0b = await connect();
    const rejoin = await call(c0b, 'join', { room: code, uid: created.uid, nick: '房主' });
    assert(rejoin.ok && rejoin.seat === created.seat, '同 uid 重连回到原座位');

    await sleep(200);
    assert(c0.inbox.bye.length > 0, '旧窗口收到 bye');
    assert(c0.disconnected === true, '旧窗口已被断开');
    assert(c0b.connected === true, '新窗口仍在线');

    /* ---------- 落库 ---------- */
    console.log('\n\x1b[1mF. 落库\x1b[0m');

    const list = store.list_records(code, created.uid);
    assert(list.length === 1, '服务端落库 1 份牌谱');
    assert(store.get_record(list[0].id).record.states === undefined, '库中不含手牌快照');

    for (const c of [c1, c2, c3, c4, c0b]) c.disconnect();
    io.close();
    store.close();

    console.log(fails ? `\n\x1b[31m${fails} 项失败\x1b[0m` : '\n\x1b[32m全部通过\x1b[0m');
    process.exit(fails ? 1 : 0);
})().catch(e => {
    console.error('\n\x1b[31m测试异常：\x1b[0m', e);
    process.exit(1);
});
