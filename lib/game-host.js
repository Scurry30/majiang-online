/*
 *  MajiangOnline.GameHost —— 一局的生命周期
 *
 *  职责：跑引擎、按座位裁剪广播、把决策请求变成带超时的问答、
 *        超时兜底、结束时收干净所有悬挂的定时器。
 *
 *  不管：谁在坐、坐哪、房间什么时候解散（那是 Room 的事）。
 */
"use strict";

const { make_policy } = require('./net-policy');

const INVALID = Symbol('invalid');

const DEFAULT_TIMEOUTS = {
    dapai:     15000,
    hu_zimo:   15000,
    hu_rong:    5000,
    pon:        5000,
    gang:       5000,
    chi:        5000,
    self_gang:  8000,
};

class GameHost {

    /**
     * @param {object} ruleset 注册表条目
     * @param {object} opts
     *   link    { push(seat, view), ask(seat, req) } —— 传输层抽象
     *   seed    牌山种子
     *   dealer  起手庄家座位
     *   seats   座位数（当前恒为 4）
     *   rule_opt 规则参数覆盖
     *   timeouts 覆盖缺省时限
     *   is_ai    (seat) => bool：该座位是否由 AI 接管（托管/离线），为真时不等超时
     *   ai_delay 托管时每次决策的停顿毫秒（默认 0；联机界面给 800）
     *   on_update / on_end 回调
     */
    constructor(ruleset, opts = {}) {
        this.ruleset = ruleset;
        this.link    = opts.link;
        this.opts    = opts;
        this.seed    = opts.seed >>> 0;
        this.dealer  = opts.dealer || 0;
        this.seats   = opts.seats || 4;

        this.rule = ruleset.rule(opts.rule_opt);
        this.timeouts = Object.assign({}, DEFAULT_TIMEOUTS, opts.timeouts || {});

        /* 鸣牌窗口是共享的：三家同时在等一个人表态，配置里给 0 也必须回落到默认，
           否则「不限时」档会被误配成一个人卡住全桌。 */
        for (const k of ['hu_rong', 'pon', 'gang', 'chi']) {
            if (!(this.timeouts[k] > 0)) this.timeouts[k] = DEFAULT_TIMEOUTS[k];
        }

        this._ais = [];
        for (let i = 0; i < this.seats; i++) this._ais.push(ruleset.policy());

        this._asks  = new Map();
        this._ai_timers = new Set();
        this._seq   = 0;
        this._done  = false;
        this._turn_seat = null;

        /* 首巡加时：开局要理牌，第一张牌给额外时间；之后回档位值 */
        this.first_turn_bonus = opts.first_turn_bonus == null ? 5000 : opts.first_turn_bonus;
        this._discarded = new Set();

        /* 超时自动打出的标记：{seat, index}，index 是该座位牌河里的下标 */
        this.autos = [];
        this._auto_pending = null;

        /* 决策序列：与引擎 record_policy 同构，用于事后导出可回放的牌谱 */
        this.decisions = [];
        this._methods  = null;

        this.game   = null;
        this.result = null;
        this.views  = new Array(this.seats);

        this.on_update = opts.on_update;
        this.on_end    = opts.on_end;

        /* 观测数据，供模拟与验收断言 */
        this.stats = { asks: 0, timeouts: 0, timeouts_by_kind: {}, invalid_answers: 0 };
    }

    ai(seat) { return this._ais[seat]; }

    /**
     * 包装决策方法，把每一步的答案记下来，供 export_record 出可回放的牌谱。
     * 关键：必须保持同步返回语义——`self_gang` 无选项时返回 null 而非 Promise，
     * 多绕一层会让「没有杠」也白等一次超时。
     */
    _wrap_decisions(base) {
        this._methods = Object.keys(base);
        const wrapped = {};

        for (const name of this._methods) {
            wrapped[name] = (...args) => {
                const r = base[name](...args);
                if (r && typeof r.then === 'function') {
                    return r.then(ans => {
                        this.decisions.push({ name, answer: ans });
                        return ans;
                    });
                }
                this.decisions.push({ name, answer: r });
                return r;
            };
        }
        return wrapped;
    }

    /**
     * 导出牌谱（不含 states）。历史牌谱的裁剪由服务层负责，这里只如实产出。
     * 结构对齐引擎 record_game，replay 可直接吃。
     */
    export_record() {
        if (!this.result) throw new Error('对局尚未结束，无法导出牌谱');
        const R = this.ruleset.record;

        return {
            version:   R.version,
            seed:      this.seed,
            dealer:    this.dealer,
            rule:      this.rule,
            state: {
                jushu:     this.opts.jushu || 0,
                changbang: this.opts.changbang || 0,
            },
            methods:   (this._methods || []).slice(),
            decisions: this.decisions.slice(),
            summary:   R.summary_of(this.result),
        };
    }

    /* ---------- 生命周期 ---------- */

    async start() {
        const base = make_policy(this);
        const policy = this._wrap_decisions(base);

        this.game = new this.ruleset.engine.Game(this.rule, policy, {
            seed:      this.seed,
            dealer:    this.dealer,
            jushu:     this.opts.jushu || 0,
            changbang: this.opts.changbang || 0,
        });

        this.game._on_update = g => this.broadcast(g);

        this.game.kaiju();
        const result = await this.game.run();

        this._done  = true;
        this.result = result;
        this._turn_seat = null;
        this._cancel_all();
        this.broadcast(this.game);
        if (this.on_end) this.on_end(result, this.game);
        return result;
    }

    /** 房间解散 / 中途关桌时收干净，避免定时器在进程里游荡 */
    stop() {
        this._done = true;
        this._cancel_all();
    }

    /* ---------- 视图广播 ---------- */

    /** 给每个座位各裁一份，内容互不相同 */
    broadcast(g) {
        const base = this._decorate(this.ruleset.state_of(g || this.game), g);
        for (let s = 0; s < this.seats; s++) {
            const v = this.ruleset.view(base, s);
            this.views[s] = v;
            this.link.push(s, v);
        }
        if (this.on_update) this.on_update(base);
    }

    _push(seat) {
        if (!this.game || this._done) return;
        const base = this._decorate(this.ruleset.state_of(this.game), this.game);
        const v = this.ruleset.view(base, seat);
        this.views[seat] = v;
        this.link.push(seat, v);
    }

    /**
     * 补上「引擎不知道、但界面要知道」的三个字段：
     *   last  最后一条日志
     *   turn  轮到谁（前端高亮）
     *   autos 哪些弃牌是超时自动打出的（前端加角标）
     */
    _decorate(base, g) {
        const game = g || this.game;
        base.last = game ? (game.log[game.log.length - 1] || null) : null;
        base.turn = this._turn_seat == null ? null : this._turn_seat;
        this._resolve_auto(base);
        base.autos = this.autos.slice();
        return base;
    }

    /** 超时打出的牌要在牌河里定位到下标；牌被碰走后下标失效，顺手清掉 */
    _resolve_auto(base) {
        if (this._auto_pending) {
            const { seat, pai } = this._auto_pending;
            const he = (base.he && base.he[seat]) || [];
            if (he.length && he[he.length - 1] === pai) {
                this.autos.push({ seat, index: he.length - 1 });
                this._auto_pending = null;
            }
        }
        this.autos = this.autos.filter(a => {
            const he = (base.he && base.he[a.seat]) || [];
            return a.index < he.length;
        });
    }

    /* ---------- 决策问答 ---------- */

    ask(seat, kind, data, fallback) {
        if (this._done) return Promise.resolve(fallback());

        /* 托管/离线：不必等超时，直接让 AI 接。停顿是为了让人回来时看得懂刚才发生了什么 */
        if (this.opts.is_ai && this.opts.is_ai(seat)) {
            const delay = this.opts.ai_delay == null ? 0 : this.opts.ai_delay;
            if (delay <= 0) return Promise.resolve(fallback());
            return new Promise(resolve => {
                const t = setTimeout(() => {
                    this._ai_timers.delete(t);
                    resolve(fallback());
                }, delay);
                this._ai_timers.add(t);
            });
        }

        const raw = this.timeouts[kind] !== undefined
            ? this.timeouts[kind] : this.timeouts.dapai;

        /* 0 / null / Infinity 均视为「不限时」：不起定时器，永不自动兜底。
           注意鸣牌类（hu_rong/pon/gang/chi）不接受不限时，由 Room 层守住，
           因为共享窗口不限时等于一个人卡住三家。 */
        const unlimited = !(raw > 0);
        let limit = unlimited ? 0 : raw;

        /* 首巡加时只加在「出牌」上：鸣牌窗口是共享的，给一个人加时等于全桌多等 */
        const first_turn = !unlimited && kind === 'dapai'
            && !this._discarded.has(seat) && this.first_turn_bonus > 0;
        if (first_turn) limit += this.first_turn_bonus;

        return new Promise(resolve => {
            const askId = ++this._seq;
            const req = Object.assign({ askId, kind, timeout: limit }, data,
                unlimited ? { deadline: null } : { deadline: Date.now() + limit },
                first_turn ? { first_turn: true, bonus: this.first_turn_bonus } : {});

            /* 轮到谁出牌 = 当前 dapai 询问的座位，前端靠这个高亮 */
            if (kind === 'dapai') this._turn_seat = seat;

            const timer = unlimited ? null : setTimeout(() => {
                const a = this._asks.get(askId);
                if (!a) return;
                this._asks.delete(askId);
                this.stats.timeouts++;
                this.stats.timeouts_by_kind[kind] = (this.stats.timeouts_by_kind[kind] || 0) + 1;
                this._progress(seat, askId, kind, null);
                this.link.push(seat, Object.assign({}, this.views[seat] || {}, {
                    timed_out: { askId, kind, seat },
                }));

                const v = fallback();
                if (kind === 'dapai') {
                    this._discarded.add(seat);
                    /* 记下「这张是自动打出的」，等牌河更新后按实际下标落到 autos */
                    this._auto_pending = { seat, pai: v };
                }
                resolve(v);
            }, limit);

            this._asks.set(askId, { askId, seat, kind, timer, resolve, req, unlimited });
            this.stats.asks++;

            this.link.ask(seat, req);
            this._progress(seat, askId, kind, limit);
            this._push(seat);
        });
    }

    /** 把「谁正在想、还剩多久」广播出去，供其他座位画进度环 */
    _progress(seat, askId, kind, timeout) {
        if (!this.link.progress) return;
        this.link.progress(timeout == null
            ? { askId, seat, kind: null }
            : { askId, seat, kind, timeout, at: Date.now() });
    }

    /**
     * 该座位当前悬挂的提问（供「不限时」档的脱困用）。
     * Room 层拿到 askId 后征得其余真人同意，再调 answer() 替该座位作答，
     * 这样引擎侧仍然只走一条统一路径，不需要额外的「强制推进」分支。
     */
    pending(seat) {
        for (const a of this._asks.values()) {
            if (a.seat === seat) return { askId: a.askId, kind: a.kind, unlimited: a.unlimited };
        }
        return null;
    }

    /** 每个座位是否卡着，供界面显示「正在等 X 出牌」 */
    pending_all() {
        const out = [];
        for (const a of this._asks.values()) {
            out.push({ seat: a.seat, askId: a.askId, kind: a.kind, unlimited: a.unlimited });
        }
        return out;
    }

    /** 玩家回答；非法值不生效但不断连，避免一条脏消息把整局搞崩 */
    answer(seat, askId, value) {
        const a = this._asks.get(Number(askId));
        if (!a) return { ok: false, code: 'NO_SUCH_ASK' };
        if (a.seat !== seat) return { ok: false, code: 'NOT_YOUR_ASK' };
        if (this._done) return { ok: false, code: 'GAME_OVER' };

        const v = this._validate(a, value);
        if (v === INVALID) {
            this.stats.invalid_answers++;
            return { ok: false, code: 'INVALID_ANSWER' };
        }

        clearTimeout(a.timer);
        this._asks.delete(a.askId);
        this._progress(a.seat, a.askId, a.kind, null);
        if (a.kind === 'dapai') this._discarded.add(a.seat);
        a.resolve(v);
        return { ok: true };
    }

    _validate(a, value) {
        const req = a.req;
        switch (a.kind) {
            case 'dapai':
                return (req.tiles || []).includes(value) ? value : INVALID;
            case 'chi': {
                if (value === null || value === false) return null;
                if (!Array.isArray(value)) return INVALID;
                /* 客户端可能把对子倒着回传，两种顺序都认 */
                return (req.options || []).find(o =>
                    (o[0] === value[0] && o[1] === value[1])
                    || (o[0] === value[1] && o[1] === value[0])) || INVALID;
            }
            case 'self_gang': {
                if (value === null || value === false) return null;
                return (req.options || []).find(o =>
                    value && o.type === value.type && o.tile === value.tile) || INVALID;
            }
            case 'hu_zimo':
            case 'hu_rong':
            case 'pon':
            case 'gang':
                return typeof value === 'boolean' ? value : INVALID;
            default:
                return value;
        }
    }

    /* ---------- 清理 ---------- */

    _cancel_all() {
        for (const a of this._asks.values()) {
            clearTimeout(a.timer);
            this._progress(a.seat, a.askId, a.kind, null);
        }
        this._asks.clear();
        for (const t of this._ai_timers) clearTimeout(t);
        this._ai_timers.clear();
    }

    /** 当前是否还有人在等决策（供 Room 判断是否空闲） */
    get pending_count() { return this._asks.size; }

    /** 某人是否正被问（重连时用来补发当前 ask） */
    pending_of(seat) {
        for (const a of this._asks.values()) if (a.seat === seat) return a.req;
        return null;
    }
}

module.exports = { GameHost, DEFAULT_TIMEOUTS, INVALID };
