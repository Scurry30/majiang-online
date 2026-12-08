/*
 *  MajiangOnline.Server —— HTTP 静态托管 + Socket.IO 房间服务
 *
 *  这一层只做三件事：
 *    1. 把 Majiang/dist 静态托管出去（页面本身）
 *    2. 把 socket 事件翻译成 Room 方法调用
 *    3. 维护 uid → socket 映射、多标签互踢、心跳与回收
 *
 *  规则、座位、超时、托管全部在 Room / GameHost 里，这里不碰。
 *
 *  用法：node server.js [--port 3000]
 */
"use strict";

const http = require('http');
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { Server } = require('socket.io');
const { Store, Room } = require('./lib');

const arg_port = process.argv.includes('--port')
    ? process.argv[process.argv.indexOf('--port') + 1] : null;
const arg_dist = process.argv.includes('--dist')
    ? process.argv[process.argv.indexOf('--dist') + 1] : null;
const PORT = Number(arg_port || process.env.PORT || 3000);
/* 单独 clone 时静态页面不一定在旁边，可用 --dist 指向主工程的 dist */
const DIST = path.resolve(arg_dist || process.env.DIST || path.join(__dirname, '..', 'Majiang', 'dist'));
const DATA = path.resolve(__dirname, 'data');

fs.mkdirSync(DATA, { recursive: true });
const store = new Store(path.join(DATA, 'majiang.db'));

/* ---------- 静态资源 ---------- */

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js':   'application/javascript; charset=utf-8',
    '.css':  'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png':  'image/png',
    '.jpg':  'image/jpeg',
    '.svg':  'image/svg+xml',
    '.ico':  'image/x-icon',
    '.woff': 'font/woff',
    '.woff2':'font/woff2',
    '.mp3':  'audio/mpeg',
};

function serve_static(req, res) {
    let p = decodeURIComponent(req.url.split('?')[0]);
    /* 根路径给联机入口，不是原版单机页 */
    if (p === '/') p = '/online.html';
    if (p === '/health') { res.writeHead(200); return res.end('ok'); }

    const file = path.join(DIST, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));

    /* 目录穿越防护：解析后必须仍在 dist 内 */
    if (!file.startsWith(DIST)) { res.writeHead(403); return res.end('forbidden'); }

    fs.readFile(file, (err, buf) => {
        if (err) {
            /* 单页应用：未知路径回落到联机入口 */
            if (!path.extname(p)) {
                return fs.readFile(path.join(DIST, 'online.html'), (e2, b2) => {
                    if (e2) { res.writeHead(404); return res.end('not found'); }
                    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
                    res.end(b2);
                });
            }
            res.writeHead(404); return res.end('not found');
        }
        const ext = path.extname(file).toLowerCase();
        const cache = ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable';
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': cache });
        res.end(buf);
    });
}

const http_server = http.createServer(serve_static);
const io = new Server(http_server, { cors: { origin: '*' } });

/* ---------- 房间表 ---------- */

const rooms = new Map();            // code -> Room
const claim_fails = new Map();      // ip -> { n, until }，恢复码试错计数
const user_sockets = new Map();     // uid -> socket.id

function lan_ips() {
    const out = [];
    for (const list of Object.values(os.networkInterfaces())) {
        for (const ni of list || []) {
            if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
        }
    }
    return out;
}

function new_code() {
    for (let i = 0; i < 200; i++) {
        const c = String(Math.floor(1000 + Math.random() * 9000));
        if (!rooms.has(c)) return c;
    }
    return String(Date.now()).slice(-4);
}

/** 每个房间一份 transport：把「给座位」翻成「给 uid 的 socket」 */
function make_transport(ref) {
    return {
        send(uid, ev, data) {
            const sid = user_sockets.get(uid);
            if (sid) io.to(sid).emit(ev, data);
        },
        broadcast(ev, data) {
            const r = ref.current;
            if (!r) return;
            const uids = r.seats.filter(Boolean).map(s => s.uid)
                .concat(r.spectators.map(s => s.uid));

            for (const uid of uids) {
                if (ev === 'room') this.send(uid, 'room', r.view_for(uid));
                else this.send(uid, ev, data);
            }
        },
    };
}

function create_room({ rule_id, rounds, timeout, name }) {
    const code = new_code();
    const ref = { current: null };
    const room = new Room({
        code, rule_id, rounds, timeout,
        store,
        transport: make_transport(ref),
        ai_delay: 800,
    });
    ref.current = room;
    rooms.set(code, room);
    return room;
}

function room_of(socket) {
    return socket.data.room_code ? rooms.get(socket.data.room_code) : null;
}

/* ---------- 连接 ---------- */

io.on('connection', (socket) => {

    socket.on('create', (p, ack) => {
        try {
            const player = store.ensure_player(p && p.uid, (p && p.nick) || undefined);
            const room = create_room({
                rule_id: (p && p.rule_id) || 'taizhou',
                rounds:  (p && p.rounds) || 4,
                timeout: (p && p.timeout) || 'standard',
            });

            const r = room.join({ uid: player.uid, nick: player.nick, mode: 'play' });
            bind(socket, player.uid, room);

            ack && ack({
                ok: true, uid: player.uid, code: room.code, seat: r.seat,
                recovery_code: player.code, room: room.view_for(player.uid),
                links: lan_ips().map(ip => `http://${ip}:${PORT}/#/r/${room.code}`),
            });
        } catch (e) {
            ack && ack({ ok: false, code: 'CREATE_FAIL', message: e.message });
        }
    });

    socket.on('join', (p, ack) => {
        try {
            const code = String((p && p.room) || socket.data.room_code || '');
            const room = rooms.get(code);
            if (!room) return ack && ack({ ok: false, code: 'NO_ROOM', message: '这个房号没有房间' });

            const player = store.ensure_player(p && p.uid, (p && p.nick) || undefined);
            const r = room.join({ uid: player.uid, nick: player.nick, mode: (p && p.mode) || 'play' });
            bind(socket, player.uid, room);

            ack && ack({
                ok: true, uid: player.uid, code: room.code, seat: r.seat,
                spectator: r.spectator, recovery_code: player.code,
                room: room.view_for(player.uid),
                links: lan_ips().map(ip => `http://${ip}:${PORT}/#/r/${room.code}`),
            });
        } catch (e) {
            ack && ack({ ok: false, code: 'JOIN_FAIL', message: e.message });
        }
    });

    /* 恢复码认领。两个防护：
       - 同一 IP 连错 5 次锁 10 分钟（6 位码可以逐个试，不限流等于没锁）；
       - 已在房间内拒绝，否则换掉 uid 会留下一个无人认领的座位。 */
    socket.on('claim', (p, ack) => {
        const ip  = socket.handshake.address || 'unknown';
        const now = Date.now();
        const st  = claim_fails.get(ip) || { n: 0, until: 0 };

        if (st.until > now) {
            const min = Math.ceil((st.until - now) / 60000);
            return ack && ack({ ok: false, code: 'TOO_MANY', message: `试错次数太多，请 ${min} 分钟后再试` });
        }
        if (socket.data.room_code) {
            return ack && ack({ ok: false, code: 'IN_ROOM', message: '请先退出房间，再切换到原身份' });
        }

        const hit = store.claim(p && p.code);
        if (!hit) {
            st.n += 1;
            if (st.n >= 5) { st.n = 0; st.until = now + 10 * 60 * 1000; }
            claim_fails.set(ip, st);
            if (claim_fails.size > 500) claim_fails.clear();
            return ack && ack({ ok: false, code: 'BAD_CODE', message: '恢复码不对' });
        }

        claim_fails.delete(ip);
        const player = store.get_player(hit.uid);
        ack && ack({ ok: true, uid: player.uid, nick: player.nick });
    });

    /* 房间内操作统一走这里，避免每个事件写一遍 uid 校验 */
    const act = (fn) => (p, ack) => {
        const room = room_of(socket);
        const uid = socket.data.uid;
        if (!room || !uid) return ack && ack({ ok: false, code: 'NOT_IN_ROOM', message: '还没进房间' });
        try {
            const r = fn(room, uid, p || {});
            ack && ack(Object.assign({ ok: true }, r));
        } catch (e) {
            ack && ack({ ok: false, code: 'OP_FAIL', message: e.message });
        }
    };

    socket.on('ready',      act((room, uid, p) => room.ready(uid, p.on)));
    socket.on('start',      act((room, uid) => room.start(uid)));
    socket.on('next',       act((room, uid) => room.next(uid)));
    socket.on('reset',      act((room, uid) => room.reset(uid)));
    socket.on('sit',        act((room, uid) => room.sit(uid)));
    socket.on('auto',       act((room, uid, p) => room.set_auto(uid, p.on)));
    socket.on('set_config', act((room, uid, p) => room.set_config(uid, p)));

    socket.on('answer', act((room, uid, p) => room.answer(uid, p.askId, p.value)));

    /* 战绩与回放：回放要跑引擎，是异步的，不能走 act() */
    socket.on('history', act((room, uid) => room.history(uid)));

    socket.on('record', async (p, ack) => {
        const room = room_of(socket);
        const uid  = socket.data.uid;
        if (!room || !uid) return ack && ack({ ok: false, code: 'NOT_IN_ROOM', message: '还没进房间' });
        try {
            const r = await room.record_view(uid, p && p.id);
            ack && ack(r);
        } catch (e) {
            ack && ack({ ok: false, code: 'REPLAY_FAIL', message: '这局牌谱无法回放：' + e.message });
        }
    });

    socket.on('leave', (p, ack) => {
        const room = room_of(socket);
        if (room && socket.data.uid) {
            room.leave(socket.data.uid);
            user_sockets.delete(socket.data.uid);
        }
        socket.data.room_code = null;
        socket.data.uid = null;
        ack && ack({ ok: true });
    });

    socket.on('disconnect', () => {
        const uid = socket.data.uid;
        const room = room_of(socket);
        if (!uid) return;
        /* 只清自己那条映射，避免误删新标签页的绑定 */
        if (user_sockets.get(uid) === socket.id) user_sockets.delete(uid);
        if (room) room.set_online(uid, false);
    });
});

/** 绑定 uid 与房间，并在同一 uid 已有连接时踢掉旧的那个 */
function bind(socket, uid, room) {
    const old = user_sockets.get(uid);
    if (old && old !== socket.id) {
        const os_ = io.sockets.sockets.get(old);
        if (os_) {
            os_.data.uid = null;                 // 先解绑，避免 disconnect 把新连接标记成离线
            os_.emit('bye', { reason: '你已在另一个窗口入座，这个窗口已断开' });
            os_.disconnect(true);
        }
    }
    user_sockets.set(uid, socket.id);
    socket.data.uid = uid;
    socket.data.room_code = room.code;
    socket.join(`room:${room.code}`);
}

/* ---------- 定时维护 ---------- */

setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
        room.tick(now);
        /* 空房 30 分钟回收；对局中的不回收 */
        if (room.status !== 'playing' && room.is_empty() && room.idle_ms(now) > 30 * 60 * 1000) {
            room.destroy('房间长时间无人，已回收');
            rooms.delete(code);
        }
    }
}, 5000).unref();

/* ---------- 启动 ---------- */

http_server.listen(PORT, () => {
    console.log(`\n  麻将联机服务已启动  http://localhost:${PORT}`);
    for (const ip of lan_ips()) {
        console.log(`  局域网访问          http://${ip}:${PORT}`);
    }
    console.log(`  静态目录            ${DIST}`);
    console.log(`  数据文件            ${path.join(DATA, 'majiang.db')}\n`);
});

function shutdown() {
    console.log('\n  正在关闭…');
    for (const room of rooms.values()) room.destroy('服务已关闭');
    try { store.close(); } catch (e) { /* ignore */ }
    io.close(() => http_server.close(() => process.exit(0)));
    setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = { io, rooms, store };
