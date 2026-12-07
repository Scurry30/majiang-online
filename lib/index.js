/*
 *  MajiangOnline —— 四人麻将联机对战服务
 *
 *  分层：
 *    Rulesets   规则注册表（联机层唯一的规则耦合点）
 *    GameHost   一局的生命周期：跑引擎、裁剪广播、决策问答、超时兜底
 *    NetPolicy  把引擎的决策请求翻译成网络问答
 *    Identity   轻身份：uid / 恢复码 / 昵称规范化
 *    Store      身份与对局记录落库（node:sqlite，零依赖）
 *    Room       成员、座位、准备、房主转移（P1）
 */
"use strict";

const Rulesets = require('./rulesets');
const { GameHost, DEFAULT_TIMEOUTS } = require('./game-host');
const { make_policy } = require('./net-policy');
const { Store, slim_record } = require('./store');
const { Room, TIMEOUT_PRESETS, ROUNDS_ALLOWED } = require('./room');
const Identity = require('./identity');

module.exports = {
    Rulesets,
    GameHost,
    Room,
    Store,
    Identity,
    make_policy,
    slim_record,
    DEFAULT_TIMEOUTS,
    TIMEOUT_PRESETS,
    ROUNDS_ALLOWED,
    get_ruleset: Rulesets.get,
    list_rulesets: Rulesets.list,
    sanitize: Rulesets.sanitize,
};
