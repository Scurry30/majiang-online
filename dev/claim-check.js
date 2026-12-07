/*
 *  临时校验：恢复码认领的两个防护
 *    1. 已在房间内不允许认领（否则会留下无人认领的座位）
 *    2. 同一 IP 连错 5 次锁 10 分钟
 */
"use strict";

process.env.PORT = '3997';
const io_client = require('socket.io-client');
const { io, store } = require('../server');

const URL = 'http://127.0.0.1:3997';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const emit = (s, ev, data) => new Promise(r => s.emit(ev, data, r));
const open = async () => {
    const s = io_client(URL, { transports: ['websocket'] });
    await new Promise(r => s.on('connect', r));
    return s;
};

let pass = 0, fail = 0;
const ok  = m => { pass++; console.log('  ✓ ' + m); };
const bad = m => { fail++; console.log('  ✗ ' + m); };

(async () => {
    await sleep(300);

    /* 1. 房间内认领被拒 */
    const carol = store.ensure_player(null, '小张');
    const s1 = await open();
    const made = await emit(s1, 'create', { nick: '小张', rule_id: 'taizhou', rounds: 4 });
    if (!made.ok) bad('建房失败：' + JSON.stringify(made));
    else {
        const r = await emit(s1, 'claim', { code: carol.code });
        if (r.code === 'IN_ROOM') ok('房间内认领被拒：' + r.message);
        else bad('房间内认领未被拦（' + JSON.stringify(r) + '）');
    }

    /* 2. 连错 5 次锁 10 分钟 */
    const bob = store.ensure_player(null, '小王');
    const s2 = await open();
    for (let i = 0; i < 5; i++) {
        const r = await emit(s2, 'claim', { code: 'AAAAAA' });
        if (r.ok) bad(`第 ${i + 1} 次错误码却通过了`);
    }
    ok('连续 5 次错误码均被拒');

    const locked = await emit(s2, 'claim', { code: bob.code });
    if (locked.code === 'TOO_MANY') ok('第 6 次正确码也被锁：' + locked.message);
    else bad('未触发限流（返回 ' + locked.code + '）');

    /* 3. 重连不能绕过（计数按 IP，不按连接） */
    const s3 = await open();
    const again = await emit(s3, 'claim', { code: bob.code });
    if (again.code === 'TOO_MANY') ok('锁定按 IP 生效，重连不能绕过');
    else bad('重连后限流失效（' + JSON.stringify(again) + '）');

    s1.close(); s2.close(); s3.close();
    console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
    process.exit(fail ? 1 : 0);
})();
