/*
 *  MajiangOnline.NetPolicy —— 决策网关
 *
 *  引擎只认「给我一个答案」。这里把每个答案翻译成一次网络问答：
 *  发 ask 给该座位，挂一个带超时的 Promise，玩家回 answer 或超时兜底。
 *
 *  这正是 taizhou.js 里 ask() 的服务端版本——同一个思路，
 *  只是 resolve 的来源从 DOM 点击换成了网络包。
 */
"use strict";

/**
 * @param {object} host GameHost 实例，需提供 ask(seat, kind, data, fallback) 与 ai(seat)
 */
function make_policy(host) {

    const ask = (seat, kind, data, fallback) => host.ask(seat, kind, data, fallback);

    return {

        dapai: (h, c) => ask(c.player, 'dapai',
            { tiles: h.dapai_list.slice() },
            () => host.ai(c.player).dapai(h, c)),

        hu_zimo: (h, c) => ask(c.player, 'hu_zimo', {}, () => false),

        hu_rong: (h, t, c) => ask(c.player, 'hu_rong', { tile: t }, () => false),

        pon: (h, t, c) => ask(c.player, 'pon', { tile: t }, () => false),

        gang: (h, t, c) => ask(c.player, 'gang', { tile: t }, () => false),

        chi: (h, o, t, c) => ask(c.player, 'chi',
            { tile: t, options: o }, () => null),

        /*
         *  没有可杠的牌时必须同步返回 null，不能返回 Promise。
         *  引擎在这一步只判断真假，多绕一层的话「没有杠」也会白等一次超时。
         */
        self_gang: (h, c) => {
            const opts = h.kakan_options().map(t => ({ type: 'kakan', tile: t }))
                .concat(h.angang_options().map(t => ({ type: 'angang', tile: t })));
            if (!opts.length) return null;
            return ask(c.player, 'self_gang', { options: opts }, () => null);
        },
    };
}

module.exports = { make_policy };
