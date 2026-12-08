/*
 *  MajiangOnline.Store —— 身份与对局记录的持久化
 *
 *  用 Node 22 内置的 node:sqlite（零第三方依赖）。
 *  它是实验性 API，所以全部封装在这一个文件里：对外只有下面这些方法，
 *  将来要换 JSON 文件或换库，改这一个文件即可，调用方不动。
 *
 *  两条硬约束：
 *    1. 不落 states —— 那是每步四家完整手牌的快照，存下来等于永久档案
 *    2. 历史牌谱只给本人视角 —— 裁剪在服务层做，本层只如实返回
 */
"use strict";

const { DatabaseSync } = require('node:sqlite');
const Identity = require('./identity');

/** 剔除手牌快照，只留可回放的 seed + decisions */
function slim_record(record) {
    const out = Object.assign({}, record);
    delete out.states;
    return out;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS players (
    uid        TEXT PRIMARY KEY,
    nick       TEXT NOT NULL,
    code_hash  TEXT,
    code_salt  TEXT,
    code_plain TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS records (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    room_code   TEXT NOT NULL,
    rule_id     TEXT NOT NULL,
    seed        INTEGER,
    dealer      INTEGER,
    jushu       INTEGER,
    changbang   INTEGER,
    record_json TEXT NOT NULL,
    result_json TEXT,
    completed   INTEGER NOT NULL DEFAULT 0,
    started_at  INTEGER NOT NULL,
    ended_at    INTEGER
);

CREATE TABLE IF NOT EXISTS record_players (
    record_id INTEGER NOT NULL,
    seat      INTEGER NOT NULL,
    uid       TEXT,
    delta     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (record_id, seat)
);

CREATE INDEX IF NOT EXISTS idx_rp_uid    ON record_players(uid);
CREATE INDEX IF NOT EXISTS idx_rec_room  ON records(room_code);
`;

class Store {

    /** @param {string} path 数据库文件路径；测试可用 ':memory:' */
    constructor(path = ':memory:') {
        this.db = new DatabaseSync(path);
        this.db.exec(SCHEMA);
        /* 旧库补列：恢复码改为「房间页常驻可见」后需要明文列 */
        try { this.db.exec('ALTER TABLE players ADD COLUMN code_plain TEXT'); } catch (e) { /* 已存在 */ }
        this._closed = false;
    }

    /* ---------- 身份 ---------- */

    /**
     * 建人。
     * 恢复码连同哈希一起存：哈希用于认领比对，明文供房间页常驻显示
     * （这是产品决策带来的有意降级，边界见 online-design §11.1）。
     * @returns {{uid, nick, code}}
     */
    create_player({ uid, nick } = {}) {
        const id   = uid || Identity.new_uid();
        const name = Identity.normalize_nick(nick, Identity.default_nick());
        const code = Identity.new_code();
        const salt = Identity.make_salt();

        this.db.prepare(
            `INSERT INTO players (uid, nick, code_hash, code_salt, code_plain, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
        ).run(id, name, Identity.hash_code(code, salt), salt, code, Date.now());

        return { uid: id, nick: name, code };
    }

    /**
     * 取或建。客户端带 uid 回来时用它认人；库里没有就按这个 uid 建。
     */
    ensure_player(uid, nick) {
        if (uid) {
            const p = this.get_player(uid);
            if (p) return { uid: p.uid, nick: p.nick, code: this.get_code(p.uid) };
            return this.create_player({ uid, nick });
        }
        return this.create_player({ nick });
    }

    /**
     * 用恢复码认领。命中返回原 uid，不命中返回 null。
     * 暴力尝试的限流在连接层做（这里只负责比对）。
     */
    claim(code) {
        if (!Identity.is_code(code)) return null;
        const rows = this.db.prepare(
            'SELECT uid, code_salt, code_hash FROM players WHERE code_hash IS NOT NULL'
        ).all();

        for (const r of rows) {
            if (Identity.hash_code(code, r.code_salt) === r.code_hash) {
                return { uid: r.uid };
            }
        }
        return null;
    }

    get_player(uid) {
        const r = this.db.prepare('SELECT uid, nick, created_at FROM players WHERE uid = ?').get(uid);
        return r || null;
    }

    rename(uid, nick) {
        const name = Identity.normalize_nick(nick);
        this.db.prepare('UPDATE players SET nick = ? WHERE uid = ?').run(name, uid);
        return name;
    }

    /** 重置恢复码：旧码立即失效 */
    reset_code(uid) {
        const code = Identity.new_code();
        const salt = Identity.make_salt();
        this.db.prepare(
            'UPDATE players SET code_hash = ?, code_salt = ?, code_plain = ? WHERE uid = ?'
        ).run(Identity.hash_code(code, salt), salt, code, uid);
        return code;
    }

    /**
     * 取自己的恢复码，供房间页显示。
     * 只应发给该 uid 自己的连接，不能广播给全房间。
     */
    get_code(uid) {
        const r = this.db.prepare('SELECT code_plain FROM players WHERE uid = ?').get(uid);
        return r ? r.code_plain : null;
    }

    /* ---------- 对局记录 ---------- */

    /**
     * 存一局。result 为 null 表示中断局（不计入战绩）。
     * @param {object} o {room_code, rule_id, record, result, seats:[uid|null]}
     */
    save_record(o) {
        const rec    = o.record || {};
        const result = o.result || null;
        const now    = Date.now();

        const info = this.db.prepare(
            `INSERT INTO records
             (room_code, rule_id, seed, dealer, jushu, changbang,
              record_json, result_json, completed, started_at, ended_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            String(o.room_code), String(o.rule_id),
            rec.seed == null ? null : rec.seed,
            rec.dealer == null ? null : rec.dealer,
            (rec.state && rec.state.jushu) == null ? null : rec.state.jushu,
            (rec.state && rec.state.changbang) == null ? null : rec.state.changbang,
            JSON.stringify(slim_record(rec)),
            result ? JSON.stringify(result) : null,
            result ? 1 : 0,
            o.started_at || now,
            result ? now : null
        );

        const id = Number(info.lastInsertRowid);
        const deltas = (result && result.delta) || [];
        const seats = o.seats || [];

        const ins = this.db.prepare(
            'INSERT INTO record_players (record_id, seat, uid, delta) VALUES (?, ?, ?, ?)'
        );
        for (let s = 0; s < 4; s++) {
            ins.run(id, s, seats[s] || null, deltas[s] || 0);
        }
        return id;
    }

    /** 牌谱元信息列表；默认不含 record_json（要看再单独取，且需裁剪） */
    list_records(room_code, uid, limit = 30, offset = 0) {
        return this.db.prepare(
            `SELECT r.id, r.rule_id, r.completed, r.ended_at, rp.delta
               FROM records r
               JOIN record_players rp ON rp.record_id = r.id
              WHERE r.room_code = ? AND rp.uid = ?
              ORDER BY r.id DESC LIMIT ? OFFSET ?`
        ).all(String(room_code), String(uid), limit, offset);
    }

    get_record(id) {
        const r = this.db.prepare('SELECT * FROM records WHERE id = ?').get(id);
        if (!r) return null;
        return {
            id:         r.id,
            room_code:  r.room_code,
            rule_id:    r.rule_id,
            completed:  !!r.completed,
            record:     JSON.parse(r.record_json),
            result:     r.result_json ? JSON.parse(r.result_json) : null,
            ended_at:   r.ended_at,
        };
    }

    /**
     * 这个 uid 在这局里坐哪。返回 -1 表示不在这局里——
     * 查历史牌谱前必须先过这一关，否则「能看牌谱」就成了「能看别人手牌」的后门。
     */
    record_seat(record_id, uid) {
        const r = this.db.prepare(
            'SELECT seat FROM record_players WHERE record_id = ? AND uid = ?'
        ).get(Number(record_id), String(uid));
        return r ? r.seat : -1;
    }

    /** 房间内战绩：局数 / 胜局 / 总分 / 最高单局。中断局不计入 */
    room_stats(room_code) {
        return this.db.prepare(
            `SELECT rp.uid            AS uid,
                    p.nick            AS nick,
                    COUNT(*)          AS games,
                    SUM(CASE WHEN rp.delta > 0 THEN 1 ELSE 0 END) AS wins,
                    SUM(rp.delta)     AS total,
                    MAX(rp.delta)     AS best
               FROM record_players rp
               JOIN records r      ON r.id = rp.record_id
               LEFT JOIN players p ON p.uid = rp.uid
              WHERE r.room_code = ? AND r.completed = 1 AND rp.uid IS NOT NULL
              GROUP BY rp.uid
              ORDER BY total DESC`
        ).all(String(room_code));
    }

    close() {
        if (this._closed) return;
        this._closed = true;
        this.db.close();
    }
}

module.exports = { Store, slim_record };
