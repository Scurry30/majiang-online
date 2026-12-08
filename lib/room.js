/*
 *  MajiangOnline.Room —— 一桌的生命周期（座位 / 准备 / 开局 / 多局循环）
 *
 *  设计要点：
 *    1. 不认识任何规则细节，只通过 Rulesets 注册表拿引擎
 *    2. 不认识 socket.io，只通过 transport 发消息（便于内存模拟测试）
 *    3. 庄家与本场数不自己算，每局结束直接读引擎算好的 zhuang/changbang
 *    4. 托管 = is_ai(seat) 返回 true，GameHost 会同步用 AI 答题，不走超时
 */
"use strict";

const Rulesets = require('./rulesets');
const { GameHost, DEFAULT_TIMEOUTS } = require('./game-host');

const ROUNDS_ALLOWED = [4, 8, 16];

/* 四档时限：紧凑 / 标准 / 宽松 / 不限时。鸣牌类不能为 0，GameHost 会强制回落 */
const TIMEOUT_PRESETS = {
    compact: {
        dapai: 10000, hu_zimo: 10000, self_gang: 6000,
        hu_rong: 4000, pon: 4000, gang: 4000, chi: 4000,
    },
    standard: Object.assign({}, DEFAULT_TIMEOUTS),
    relaxed: {
        dapai: 25000, hu_zimo: 25000, self_gang: 12000,
        hu_rong: 8000, pon: 8000, gang: 8000, chi: 8000,
    },
    unlimited: {
        dapai: 0, hu_zimo: 0, self_gang: 0,     // 0 = 不限时
        hu_rong: 5000, pon: 5000, gang: 5000, chi: 5000,
    },
};

const HOST_GRACE_MS = 15000;

/* 回放最多给多少帧：一局通常一百多帧，封顶是为了防止极端长局把包撑爆 */
const FRAME_LIMIT = 300;

class Room {

    /**
     * @param {object} o
     *   code       房间号
     *   rule_id    规则 id
     *   rounds     4 / 8 / 16
     *   timeout    档位名或自定义对象
     *   store      Store 实例（可为 null，测试时不需要持久化）
     *   transport  { send(uid, ev, data), broadcast(ev, data) }
     */
    constructor(o = {}) {
        this.code      = String(o.code || '0000');
        this.rule_id   = o.rule_id || 'taizhou';
        this.rounds    = ROUNDS_ALLOWED.includes(o.rounds) ? o.rounds : 4;
        this.timeout   = o.timeout || 'standard';
        this.ai_delay  = o.ai_delay == null ? 800 : o.ai_delay;
        this.store     = o.store || null;
        this.transport = o.transport || { send() {}, broadcast() {} };

        this.ruleset = Rulesets.get(this.rule_id);

        this.seats      = [null, null, null, null];   // {uid, nick, ready, online, auto, total}
        this.spectators = [];                          // {uid, nick}
        this.host_uid   = null;

        this.status    = 'waiting';                    // waiting / playing / result
        this.round_no  = 0;                            // 已完成的局数
        this.dealer    = 0;
        this.changbang = 0;
        this.host      = null;

        this.created_at = Date.now();
        this.idle_since = this.created_at;
        this._record_ids = [];
        this._destroyed = false;
    }

    /* ---------- 成员 ---------- */

    seat_of(uid) {
        return this.seats.findIndex(s => s && s.uid === uid);
    }

    is_spectator(uid) {
        return this.spectators.some(s => s.uid === uid);
    }

    nick_taken() {
        return this.seats.filter(Boolean).map(s => s.nick)
            .concat(this.spectators.map(s => s.nick));
    }

    /**
     * 加入。满员或对局中一律观战——对局中不换人，避免接烂牌导致分数不公平。
     * @returns {{seat:number|null, spectator:boolean, code:string|null}}
     */
    join({ uid, nick, mode } = {}) {
        const Identity = require('./identity');
        const name = Identity.unique_nick(Identity.normalize_nick(nick), this.nick_taken());
        const code = this.store ? this.store.get_code(uid) : null;

        /* 重连：已经在座位上，恢复在线即可 */
        const at = this.seat_of(uid);
        if (at >= 0) {
            this.seats[at].online = true;
            this._broadcast_room();
            return { seat: at, spectator: false, code };
        }
        if (this.is_spectator(uid)) {
            return { seat: null, spectator: true, code };
        }

        const free = this.status === 'waiting' ? this.seats.findIndex(s => !s) : -1;
        if (mode !== 'spectate' && free >= 0) {
            this.seats[free] = { uid, nick: name, ready: false, online: true, auto: false, total: 0 };
            if (!this.host_uid) this.host_uid = uid;
            this.idle_since = Date.now();
            this._broadcast_room();
            return { seat: free, spectator: false, code };
        }

        this.spectators.push({ uid, nick: name });
        this._broadcast_room();
        return { seat: null, spectator: true, code };
    }

    /**
     * 离开。等待态立刻释放座位；对局中转 AI 托管，本局结束后释放。
     */
    leave(uid) {
        const at = this.seat_of(uid);
        if (at >= 0) {
            if (this.status === 'playing') {
                this.seats[at].online = false;
                this.seats[at].auto = true;
            } else {
                this.seats[at] = null;
            }
        }
        this.spectators = this.spectators.filter(s => s.uid !== uid);

        if (this.host_uid === uid && !this.seats.some(s => s && s.uid === this.host_uid)) {
            this.host_uid = null;
        }
        this._rehost();
        this._broadcast_room();
    }

    /** 标记掉线（不断连则保留座位，60 秒由 server 计时决定是否转托管） */
    set_online(uid, online) {
        const at = this.seat_of(uid);
        if (at < 0) return;
        this.seats[at].online = online;
        if (!online) this.seats[at].offline_since = Date.now();
        else { this.seats[at].offline_since = null; this.seats[at].auto = false; }
        this._broadcast_room();
    }

    /** 观战者入座（仅等待态有空位时） */
    sit(uid) {
        if (this.status !== 'waiting') return { ok: false, code: 'NOT_WAITING' };
        const free = this.seats.findIndex(s => !s);
        if (free < 0) return { ok: false, code: 'ROOM_FULL' };
        const sp = this.spectators.find(s => s.uid === uid);
        if (!sp) return { ok: false, code: 'NOT_SPECTATOR' };

        this.spectators = this.spectators.filter(s => s.uid !== uid);
        this.seats[free] = { uid, nick: sp.nick, ready: false, online: true, auto: false, total: 0 };
        this._broadcast_room();
        return { ok: true, seat: free };
    }

    ready(uid, on) {
        const at = this.seat_of(uid);
        if (at < 0) return { ok: false, code: 'NOT_SEATED' };
        this.seats[at].ready = !!on;
        this._broadcast_room();
        return { ok: true };
    }

    /** 主动托管 / 取消 */
    set_auto(uid, on) {
        const at = this.seat_of(uid);
        if (at < 0) return { ok: false, code: 'NOT_SEATED' };
        this.seats[at].auto = !!on;
        this._broadcast_room();
        return { ok: true };
    }

    /* ---------- 配置 ---------- */

    set_config(uid, patch = {}) {
        if (uid !== this.host_uid) return { ok: false, code: 'NOT_HOST' };
        if (this.status === 'playing') return { ok: false, code: 'LOCKED' };

        if (patch.rule_id && Rulesets.get(patch.rule_id)) {
            this.rule_id = patch.rule_id;
            this.ruleset = Rulesets.get(patch.rule_id);
        }
        if (ROUNDS_ALLOWED.includes(patch.rounds)) this.rounds = patch.rounds;
        if (patch.timeout && (TIMEOUT_PRESETS[patch.timeout] || typeof patch.timeout === 'object')) {
            this.timeout = patch.timeout;
        }
        this._broadcast_room();
        return { ok: true };
    }

    timeouts() {
        const t = this.timeout;
        return typeof t === 'object' ? Object.assign({}, t) : Object.assign({}, TIMEOUT_PRESETS[t] || TIMEOUT_PRESETS.standard);
    }

    /* ---------- 开局 ---------- */

    /** 能否开局；不能时给出可显示的原因（交互规范：禁用必须解释） */
    can_start(uid) {
        if (uid !== this.host_uid) return { ok: false, why: '只有房主能开始' };
        if (this.status === 'playing') return { ok: false, why: '正在进行中' };
        if (this.round_no >= this.rounds) return { ok: false, why: '局数已打完' };

        const taken = this.seats.filter(Boolean).length;
        if (taken < 4) return { ok: false, why: `还差 ${4 - taken} 人` };

        const not_ready = this.seats.findIndex((s, i) => s && s.uid !== this.host_uid && !s.ready);
        if (not_ready >= 0) return { ok: false, why: `${this.seats[not_ready].nick}未准备` };

        return { ok: true, why: '' };
    }

    start(uid) {
        const c = this.can_start(uid);
        if (!c.ok) return { ok: false, code: 'CANNOT_START', why: c.why };

        this._start_round();
        return { ok: true };
    }

    _start_round() {
        const seats_uid = this.seats.map(s => (s ? s.uid : null));

        this.host = new GameHost(this.ruleset, {
            seed: (Math.random() * 0xFFFFFFFF) >>> 0,
            dealer: this.dealer,
            jushu: Math.floor(this.round_no / 4),
            changbang: this.changbang,
            timeouts: this.timeouts(),
            ai_delay: this.ai_delay,
            /* 首巡加时：开局要理牌，第一张牌多给 5 秒 */
            first_turn_bonus: 5000,
            is_ai: (seat) => {
                /* 只认「托管」，不认「离线」：断线 60 秒内仍保留一次超时兜底，
                   否则拔个网线座位立刻被 AI 顶掉，回来会莫名其妙 */
                const s = this.seats[seat];
                return !s || !!s.auto;
            },
            link: {
                push: (seat, view) => {
                    const s = this.seats[seat];
                    if (s) this.transport.send(s.uid, 'view', view);
                },
                ask: (seat, req) => {
                    const s = this.seats[seat];
                    if (s) this.transport.send(s.uid, 'ask', req);
                },
                /* 「谁在想、还剩多久」——广播给全桌，其他人画进度环 */
                progress: (p) => this.transport.broadcast('progress', p),
            },
            on_update: (base) => this._push_spectators(base),
            on_end: (result) => this._on_end(result),
        });

        this.status = 'playing';
        this.seats.forEach(s => { if (s) s.ready = false; });
        this._broadcast_room();

        this.host.start().catch(e => {
            this._error('GAME_CRASH', e.message);
        });

        /* 记录本局参与者，供落库 */
        this._round_seats = seats_uid;
        this._round_started = Date.now();
    }

    /* ---------- 对局中 ---------- */

    answer(uid, askId, value) {
        const at = this.seat_of(uid);
        if (at < 0) return { ok: false, code: 'NOT_SEATED' };
        if (this.status !== 'playing' || !this.host) return { ok: false, code: 'NOT_PLAYING' };

        /* 真人一动手就取消托管（交互规范：任意操作即取消） */
        if (this.seats[at].auto) this.seats[at].auto = false;

        return this.host.answer(at, askId, value);
    }

    _on_end(result) {
        this.round_no++;

        /* 庄家与本场由引擎在结算时算好：胡牌连庄递增本场，闲家胡/流局下庄 */
        const g = this.host && this.host.game;
        if (g) {
            this.dealer    = g.zhuang;
            this.changbang = g.changbang;
        }

        result.delta.forEach((d, i) => {
            if (this.seats[i]) this.seats[i].total += d;
        });

        /* 落库：不含 states，历史牌谱只给自己视角由服务端查询时裁剪 */
        if (this.store && this.host) {
            try {
                const rid = this.store.save_record({
                    room_code: this.code,
                    rule_id: this.rule_id,
                    record: this.host.export_record(),
                    result,
                    seats: this._round_seats || [],
                    started_at: this._round_started,
                });
                this._record_ids.push(rid);
            } catch (e) {
                this._error('RECORD_FAIL', e.message);
            }
        }

        this.status = 'result';
        this._broadcast_room();
        this.transport.broadcast('settle', {
            round_no: this.round_no,
            rounds: this.rounds,
            result,
            totals: this.seats.map(s => (s ? s.total : 0)),
            done: this.round_no >= this.rounds,
        });
        this.idle_since = Date.now();
    }

    /** 结算后房主发起下一局；其他人被动跟随 */
    next(uid) {
        if (uid !== this.host_uid) return { ok: false, code: 'NOT_HOST' };
        if (this.status !== 'result') return { ok: false, code: 'NOT_RESULT' };
        if (this.round_no >= this.rounds) return { ok: false, code: 'ROUNDS_DONE' };

        /* 对局中离开的座位在局间释放 */
        this.seats = this.seats.map(s => (s && s.online ? s : (s && s.auto && s.uid ? null : s)));

        this._start_round();
        return { ok: true };
    }

    /** 新的一桌：清零分数，回到等待态（座位保留） */
    reset(uid) {
        if (uid !== this.host_uid) return { ok: false, code: 'NOT_HOST' };
        if (this.status === 'playing') return { ok: false, code: 'LOCKED' };

        this.status    = 'waiting';
        this.round_no  = 0;
        this.dealer    = 0;
        this.changbang = 0;
        this.host      = null;
        this.seats.forEach(s => { if (s) { s.total = 0; s.ready = false; } });
        this._broadcast_room();
        return { ok: true };
    }

    /* ---------- 广播与视图 ---------- */

    _push_spectators(base) {
        if (!this.spectators.length) return;
        /* 观战视角 seat=-1：sanitize 天然不会命中任何座位，四家手牌全部退化为张数 */
        const view = this.ruleset.view(base, -1);
        for (const sp of this.spectators) {
            this.transport.send(sp.uid, 'view', view);
        }
    }

    _broadcast_room() {
        this.transport.broadcast('room', {});
        /* transport 只知道广播，每个连接自己调 view_for 拿个性化内容 */
    }

    /** 给某个 uid 的房间视图（含恢复码与禁用原因，只发本人） */
    view_for(uid) {
        const at = this.seat_of(uid);
        const c  = this.can_start(uid);

        return {
            code: this.code,
            rule_id: this.rule_id,
            rule_name: this.ruleset.name,
            rounds: this.rounds,
            timeout: this.timeout,
            status: this.status,
            round_no: this.round_no,
            host: this.host_uid,
            seats: this.seats.map((s, i) => (s ? {
                seat: i, uid: s.uid, nick: s.nick, ready: !!s.ready,
                online: s.online !== false, auto: !!s.auto, total: s.total,
            } : { seat: i, empty: true })),
            spectators: this.spectators.map(s => ({ uid: s.uid, nick: s.nick })),
            my: {
                seat: at,
                uid,
                nick: at >= 0 ? this.seats[at].nick : (this.spectators.find(s => s.uid === uid) || {}).nick,
                is_host: uid === this.host_uid,
                is_spectator: at < 0,
                code: this.store ? this.store.get_code(uid) : null,
            },
            can: {
                start: c.ok,
                ready: at >= 0 && uid !== this.host_uid,
                sit: this.status === 'waiting' && at < 0 && this.seats.some(s => !s),
                next: uid === this.host_uid && this.status === 'result' && this.round_no < this.rounds,
                reset: uid === this.host_uid && this.status !== 'playing',
            },
            why: { start: c.why },
        };
    }

    /* ---------- 战绩与回放 ---------- */

    /** 房间内战绩 + 我的最近牌谱（列表里只有自己的 delta） */
    history(uid) {
        if (!this.store) return { stats: [], records: [], me: uid };
        return {
            stats:   this.store.room_stats(this.code),
            records: this.store.list_records(this.code, uid, 20),
            me:      uid,
        };
    }

    /**
     * 取一局牌谱，用引擎重放成逐帧视图。
     *
     * 两道闸：
     *   1. 只有当局参与者能看（否则「能看牌谱」等于「能看别人手牌」）；
     *   2. 每帧都按该座位裁剪，别人的手牌仍然只有张数。
     * 引擎的 replay_game 自带一致性校验：重放结果与牌谱不符会直接抛错。
     */
    async record_view(uid, id) {
        if (!this.store) return { ok: false, code: 'NO_STORE', message: '服务端没有开启记录' };

        const seat = this.store.record_seat(id, uid);
        if (seat < 0) return { ok: false, code: 'FORBIDDEN', message: '只能看自己参与的牌谱' };

        const rec = this.store.get_record(id);
        if (!rec) return { ok: false, code: 'NO_RECORD', message: '找不到这局牌谱' };
        if (!rec.completed) return { ok: false, code: 'NOT_COMPLETED', message: '这局没打完，没有牌谱' };

        const rs  = Rulesets.get(rec.rule_id);
        const out = await rs.record.replay(rec.record);

        return {
            ok: true,
            id:        rec.id,
            seat,
            rule_id:   rec.rule_id,
            rule_name: rs.name,
            ended_at:  rec.ended_at,
            summary:   out.result,
            frames:    out.states.slice(0, FRAME_LIMIT).map(s => rs.view(s, seat)),
            truncated: out.states.length > FRAME_LIMIT,
        };
    }

    /* ---------- 维护 ---------- */

    /** 由 server 定时调用：房主掉线转移、离线超时转托管 */
    tick(now = Date.now()) {
        if (this._destroyed) return;

        /* 房主掉线超时 → 转给最早加入的在线座位 */
        if (this.host_uid) {
            const hs = this.seats.find(s => s && s.uid === this.host_uid);
            if (hs && hs.online === false && hs.offline_since && now - hs.offline_since > HOST_GRACE_MS) {
                this._rehost(now);
            }
        }

        /* 离线超过 60 秒 → 托管（对局中） */
        if (this.status === 'playing') {
            for (const s of this.seats) {
                if (s && s.online === false && !s.auto && s.offline_since && now - s.offline_since > 60000) {
                    s.auto = true;
                }
            }
        }
    }

    _rehost(now = Date.now()) {
        const online = this.seats.filter(s => s && s.online !== false);
        if (!online.length) { this.host_uid = null; return; }
        if (this.host_uid && this.seats.some(s => s && s.uid === this.host_uid && s.online !== false)) return;

        /* 最早加入的在线成员：按座位顺序近似 */
        const next = online[0];
        if (this.host_uid !== next.uid) {
            this.host_uid = next.uid;
            this.transport.broadcast('host', { host: next.uid, nick: next.nick });
        }
    }

    is_empty() {
        return !this.seats.some(Boolean) && !this.spectators.length;
    }

    idle_ms(now = Date.now()) {
        return now - this.idle_since;
    }

    _error(code, message) {
        this.transport.broadcast('error', { code, message });
    }

    destroy(reason = '房间已解散') {
        this._destroyed = true;
        if (this.host) this.host.stop();
        this.transport.broadcast('bye', { reason });
    }
}

module.exports = { Room, TIMEOUT_PRESETS, ROUNDS_ALLOWED };
