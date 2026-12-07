/*
 *  MajiangOnline.Identity —— 轻身份（无账号）
 *
 *  这里只放无状态的纯逻辑，方便单测：
 *    uid      服务端签发
 *    恢复码    6 位、口头念不错、只存哈希
 *    昵称      规范化与重名处理
 *
 *  持久化与限流分别在 store.js 与连接层，不混在这里。
 */
"use strict";

const crypto = require('crypto');

/* 去掉 0/O/1/I/L：这几个字符在手机屏上、口头念的时候最容易混 */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LEN = 6;

/** 服务端签发 uid。客户端不能自己造——自己造就等于换个值就是另一个人 */
function new_uid() {
    return crypto.randomUUID();
}

function new_code() {
    const bytes = crypto.randomBytes(CODE_LEN);
    let s = '';
    for (let i = 0; i < CODE_LEN; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return s;
}

/** 允许用户输入小写、带空格或连字符，一律归一后再比对。
    不做「O→0」这类猜测性映射：码里本来就没有 O/I/L/0/1，
    猜错了反而更难解释，不如明确告诉他这几个字符不在恢复码里。 */
function normalize_code(input) {
    return String(input || '')
        .toUpperCase()
        .replace(/[^0-9A-Z]/g, '');
}

function is_code(s) {
    const c = normalize_code(s);
    return c.length === CODE_LEN && [...c].every(ch => CODE_ALPHABET.includes(ch));
}

function make_salt() {
    return crypto.randomBytes(16).toString('hex');
}

function hash_code(code, salt) {
    return crypto.createHash('sha256')
        .update(`${salt}:${normalize_code(code)}`)
        .digest('hex');
}

/** 1–8 字；空白压成单个空格；超长截断；空则回退 */
function normalize_nick(nick, fallback = '玩家') {
    let s = String(nick == null ? '' : nick)
        .replace(/\s+/g, ' ')
        .trim();
    if (!s) s = fallback;
    /* 按字符数截断，避免把 emoji 的代理对切断 */
    const chars = [...s];
    if (chars.length > 8) s = chars.slice(0, 8).join('');
    return s;
}

/** 房间内重名：张三 / 张三#2 / 张三#3 */
function unique_nick(nick, taken) {
    const used = new Set(taken || []);
    if (!used.has(nick)) return nick;
    for (let i = 2; i < 100; i++) {
        const cand = `${nick}#${i}`;
        if (!used.has(cand)) return cand;
    }
    return `${nick}#${Date.now() % 1000}`;
}

/** 默认昵称：玩家 + 三位数，避免四个人都叫「玩家」 */
function default_nick() {
    return `玩家${crypto.randomInt(100, 1000)}`;
}

module.exports = {
    CODE_ALPHABET, CODE_LEN,
    new_uid, new_code, normalize_code, is_code,
    make_salt, hash_code,
    normalize_nick, unique_nick, default_nick,
};
