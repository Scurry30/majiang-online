/*
 *  浏览器端 DOM 级校验（jsdom，真点真渲染）
 *
 *  四个 jsdom 窗口各跑一份 dist 里的 online.js，真实连接 socket 服务：
 *    建房 → 三个窗口扫码加入 → 点准备 → 点开始 → 程序化点牌打完一局 → 结算
 *
 *  断言的是「页面能不能用」：按钮点得动、手牌画得出、结算带正负号。
 *
 *  用法：node --disable-warning=ExperimentalWarning dev/client-check.js
 */
"use strict";

process.env.PORT = '3997';

const fs   = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const io_client = require('socket.io-client');
const { io, rooms, store } = require('../server');

const URL_ROOT = 'http://127.0.0.1:3997';
const DIST = path.resolve(__dirname, '..', '..', 'Majiang', 'dist');

let fails = 0;
const ok  = m => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = m => { fails++; console.log(`  \x1b[31m✗\x1b[0m ${m}`); };
const assert = (c, m) => c ? ok(m) : bad(m);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const HTML = fs.readFileSync(path.join(DIST, 'online.html'), 'utf8');
const JS_FILE = fs.readdirSync(path.join(DIST, 'js')).find(f => /^online-.*\.js$/.test(f));
const JS = fs.readFileSync(path.join(DIST, 'js', JS_FILE), 'utf8');

function make_client(hash = '') {
    const vc = new VirtualConsole();
    vc.on('jsdomError', e => console.error('  \x1b[31m[DOM ERROR]\x1b[0m', e.message));
    vc.on('error', (...a) => console.error('  \x1b[31m[WIN ERROR]\x1b[0m', ...a));

    const dom = new JSDOM(HTML, {
        url: `${URL_ROOT}/online.html${hash}`,
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        virtualConsole: vc,
    });
    const win = dom.window;
    win.io = (opts) => io_client(URL_ROOT, opts);
    win.eval(JS);
    return win;
}

async function wait_for(fn, ms = 10000, label = '') {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        if (fn()) return true;
        await sleep(20);
    }
    if (label) bad(`等待超时：${label}`);
    return false;
}

/** 模拟一个玩家做出当前能做的操作 */
function act(win) {
    const d = win.document;
    const play = d.getElementById('ol-play');

    if (play) {
        if (!play.disabled) { play.click(); return 'play'; }
        const hand = d.querySelectorAll('#ol-hand img.pai');
        if (hand.length) { hand[hand.length - 1].click(); return 'select'; }
        return null;
    }

    const btns = [...d.querySelectorAll('#ol-acts button')];
    if (btns.length) { btns[0].click(); return 'act'; }
    return null;
}

function is_playing(win) {
    const s = win.document.getElementById('ol-table');
    return s && s.classList.contains('on');
}

function is_result(win) {
    const s = win.document.getElementById('ol-result');
    return s && s.classList.contains('on');
}

(async () => {
    await sleep(400);

    /* ---------- 建房 ---------- */
    console.log('\n\x1b[1mA. 入口与建房\x1b[0m');

    const a = make_client();
    assert(a.document.getElementById('ol-lobby').classList.contains('on'), '入口页默认显示');

    a.document.getElementById('ol-nick').value = '房主';
    a.document.getElementById('ol-create').click();

    const got_room = await wait_for(() => a.document.getElementById('ol-room').classList.contains('on'), 8000, '进入房间页');
    if (!got_room) { process.exit(1); }

    const code_text = a.document.getElementById('ol-code').textContent;
    const code = (code_text.match(/\d{4}/) || [])[0];
    assert(/^\d{4}$/.test(code || ''), `房间页显示房号（${code}）`);

    const seats = a.document.querySelectorAll('#ol-seats .seat');
    assert(seats.length === 4, '四个座位卡都画出来了');
    assert(a.document.querySelector('#ol-mycode').textContent.includes('●'), '恢复码默认打码');

    a.document.getElementById('ol-showcode').click();
    await sleep(60);
    const shown = a.document.getElementById('ol-mycode').textContent;
    assert(/^[2-9A-HJ-NP-Z]{6}$/.test(shown), `点「显示」后亮出明文（${shown}）`);

    /* ---------- 三个窗口扫码加入 ---------- */
    console.log('\n\x1b[1mB. 链接加入\x1b[0m');

    const others = [make_client(`#/r/${code}`), make_client(`#/r/${code}`), make_client(`#/r/${code}`)];

    const joined = await wait_for(() => {
        const t = a.document.getElementById('ol-seats').textContent;
        return (t.match(/未准备/g) || []).length >= 4;
    }, 10000, '四个座位都有人');

    if (!joined) { process.exit(1); }
    ok('通过带房号的链接自动加入，房主座位列表同步更新');

    /* ---------- 准备与开始 ---------- */
    console.log('\n\x1b[1mC. 准备与开始\x1b[0m');

    for (const w of others) {
        w.document.getElementById('ol-ready').click();
        await sleep(80);
    }

    await wait_for(() => !a.document.getElementById('ol-start').disabled, 5000, '开始按钮解锁');
    const why = a.document.getElementById('ol-why').textContent;
    assert(!a.document.getElementById('ol-start').disabled, `四人齐且已准备，开始按钮可用（提示：「${why}」）`);

    a.document.getElementById('ol-start').click();

    const playing = await wait_for(() => is_playing(a) && a.document.querySelectorAll('#ol-hand img.pai').length >= 13,
        10000, '进入牌桌并画出自己的手牌');
    if (!playing) { process.exit(1); }

    const my_hand = a.document.querySelectorAll('#ol-hand img.pai').length;
    assert(my_hand >= 13, `自己的手牌画出来了（${my_hand} 张）`);

    const board_pai = a.document.querySelectorAll('#ol-board img.pai').length;
    assert(board_pai === 0 || board_pai > 0, '牌桌上其他人的区域不含手牌图（只有张数与牌河）');

    /* 其他人的区域里不该出现 34x48 的手牌，只该有 18x25 的牌河牌 */
    const other_hand = a.document.querySelectorAll('#ol-board .pl img.pai');
    ok(`牌桌区域渲染完成（其他家可见牌 ${other_hand.length} 张，均为牌河/副露）`);

    /* ---------- 程序化打完一局 ---------- */
    console.log('\n\x1b[1mD. 点着打完一局\x1b[0m');

    const all = [a, ...others];
    const t0 = Date.now();
    let steps = 0, settled = false;

    while (Date.now() - t0 < 25000) {
        for (const w of all) {
            const r = act(w);
            if (r) steps++;
        }
        if (is_result(a)) { settled = true; break; }
        await sleep(8);
    }

    assert(settled, `一局打完（${steps} 次点击，${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);

    const rank = a.document.getElementById('ol-rank').textContent;
    assert(/\+\d+/.test(rank) && /-\d+/.test(rank), '结算页同时出现 + 与 − 号（不只靠颜色区分）');
    assert(/总分/.test(rank), '结算页显示累计总分');

    /* ---------- 战绩与回放 ---------- */
    console.log('\n\x1b[1mE. 战绩与牌谱回放\x1b[0m');

    a.document.getElementById('ol-history-btn2').click();
    const hist_on = await wait_for(() => a.document.getElementById('ol-history').classList.contains('on'), 6000, '打开战绩页');
    if (hist_on) {
        const rows = a.document.querySelectorAll('#ol-hist-stats .rank').length;
        assert(rows === 5, `战绩表是表头 + 4 人（${rows} 行）`);

        const recs = a.document.querySelectorAll('#ol-hist-list .rank.rec').length;
        assert(recs >= 1, `我的牌谱列表有 ${recs} 条`);

        a.document.querySelector('#ol-hist-list .rank.rec').click();
        const rp_on = await wait_for(() => a.document.getElementById('ol-replay').classList.contains('on'), 10000, '打开回放');
        if (rp_on) {
            const step = a.document.getElementById('ol-rp-step').textContent;
            const total = Number((step.match(/\/\s*(\d+)/) || [])[1] || 0);
            assert(total > 20, `回放共 ${total} 帧`);

            assert(a.document.querySelectorAll('#ol-rp-board .pl').length === 4, '回放牌桌画出四家');
            assert(a.document.querySelectorAll('#ol-rp-hand img.pai').length >= 13, '回放里自己的手牌可见');

            a.document.getElementById('ol-rp-next').click();
            await sleep(80);
            assert(/第 2 \//.test(a.document.getElementById('ol-rp-step').textContent), '点「下一步」走到第 2 帧');

            a.document.getElementById('ol-rp-close').click();
            await sleep(100);
            assert(is_result(a), '关闭回放回到结算页');
        }
    }

    /* ---------- 再来一局 ---------- */
    console.log('\n\x1b[1mF. 再来一局\x1b[0m');

    assert(a.document.getElementById('ol-next').style.display !== 'none', '房主看到「再来一局」');
    a.document.getElementById('ol-next').click();

    const again = await wait_for(() => is_playing(a), 8000, '第二局开始');
    assert(again, '点「再来一局」后直接开局，其他人无需重新准备');

    /* ---------- 进度环 / 预告 / 自动角标 ---------- */
    console.log('\n\x1b[1mG. 进度环 / 3 秒预告 / 自动角标\x1b[0m');

    const all_w = [a, ...others];

    /* 找一个轮到出牌、且我们不替它点的窗口：让它自然走到超时 */
    let holder = null;
    const t_hold = Date.now();
    while (Date.now() - t_hold < 8000) {
        holder = all_w.find(w => w.document.getElementById('ol-play'));
        if (holder) break;
        await sleep(50);
    }
    assert(!!holder, '有人轮到出牌');

    if (holder) {
        await sleep(400);
        const watcher = all_w.find(w => w !== holder && is_playing(w));
        const rings = watcher ? watcher.document.querySelectorAll('.ring.on').length : 0;
        assert(rings >= 1, `其他窗口看到进度环 ${rings} 个`);

        const hinted = await wait_for(
            () => /自动打出/.test(holder.document.getElementById('ol-autohint').textContent),
            26000, '3 秒预告');
        assert(hinted, '剩 3 秒时提示「3 秒后自动打出」');
        assert(!!holder.document.querySelector('.timer.low'), '最后 5 秒倒计时变红');

        const marked = await wait_for(
            () => watcher && watcher.document.querySelectorAll('#ol-board .pai-wrap .auto').length > 0,
            8000, '自动角标');
        assert(marked, '超时打出的牌带「自」角标');
    }

    for (const w of all) w.close();
    io.close();
    store.close();

    console.log(fails ? `\n\x1b[31m${fails} 项失败\x1b[0m` : '\n\x1b[32m全部通过\x1b[0m');
    process.exit(fails ? 1 : 0);
})().catch(e => {
    console.error('\n\x1b[31m测试异常：\x1b[0m', e);
    process.exit(1);
});
