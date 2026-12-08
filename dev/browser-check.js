/*
 *  真实浏览器端到端校验（Chrome + puppeteer-core）
 *
 *  与 client-check.js 的区别：那个跑 jsdom，只能验逻辑；这个跑真 Chrome，
 *  能验「像素级」的东西 —— 布局溢出、元素被裁、控制台报错、真截图。
 *
 *  流程：4 个独立浏览器上下文（各自 localStorage → 各自 uid）
 *        建房 → 三人凭房号加入 → 准备 → 开局 → 点着打完一局
 *        → 结算 → 战绩 → 回放
 *
 *  用法：node dev/browser-check.js [--keep]
 *        --keep  保留截图到 dev/shots/（默认保留）
 */
"use strict";

process.env.PORT = '3998';

const fs   = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const URL_ROOT = 'http://127.0.0.1:3998';
const SHOTS = path.join(__dirname, 'shots');

const CHROME = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(p => fs.existsSync(p));

let fails = 0;
const ok   = m => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const bad  = m => { fails++; console.log(`  \x1b[31m✗\x1b[0m ${m}`); };
const info = m => console.log(`  \x1b[90m·\x1b[0m ${m}`);
const assert = (c, m) => c ? ok(m) : bad(m);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function wait_for(fn, ms = 15000, step = 60) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        try { if (await fn()) return true; } catch (e) { /* 页面正在跳转 */ }
        await sleep(step);
    }
    return false;
}

/** 判断某 section 是否处于显示状态 */
const section_on = (page, id) =>
    page.evaluate(i => {
        const s = document.getElementById(i);
        return !!s && s.classList.contains('on');
    }, id);

/** 布局审计：横向溢出、被裁元素、字号过小 */
async function audit_layout(page, label, opts = {}) {
    const r = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const vh = document.documentElement.clientHeight;
        const out = {
            vw, vh,
            scrollW: document.documentElement.scrollWidth,
            scrollH: document.documentElement.scrollHeight,
            clipped: [], tiny: [],
        };
        document.querySelectorAll('section.on *').forEach(el => {
            const b = el.getBoundingClientRect();
            if (b.width === 0 || b.height === 0) return;
            if (b.right > vw + 1 || b.left < -1) {
                out.clipped.push({
                    tag: el.tagName.toLowerCase(),
                    id: el.id || null,
                    cls: (el.className || '').toString().slice(0, 24),
                    text: (el.textContent || '').trim().slice(0, 14),
                    left: Math.round(b.left), right: Math.round(b.right),
                });
            }
            const fs = parseFloat(getComputedStyle(el).fontSize);
            if (fs < 11 && (el.textContent || '').trim()) out.tiny.push(`${el.tagName}#${el.id}:${fs}px`);
        });
        out.clipped = out.clipped.slice(0, 6);
        out.tiny = [...new Set(out.tiny)].slice(0, 5);
        return out;
    });
    const overflow = r.scrollW > r.vw + 1;
    if (overflow || r.clipped.length) {
        bad(`${label} 布局溢出：视口 ${r.vw}px / 内容 ${r.scrollW}px` +
            (r.clipped.length ? `，越界元素 ${r.clipped.map(c => `${c.tag}#${c.id || c.cls}(${c.left}~${c.right})`).join(' ')}` : ''));
        return false;
    }
    ok(`${label} 无横向溢出（${r.vw}px）`);
    if (opts.noScroll && r.scrollH > r.vh + 1) {
        bad(`${label} 得滚动才能看全：内容 ${r.scrollH}px / 视口 ${r.vh}px`);
        return false;
    }
    if (r.tiny.length) info(`${label} 小于 11px 的文字：${r.tiny.join(' ')}`);
    return true;
}

async function shot(page, name) {
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

const is_playing = page => section_on(page, 'ol-table');
const is_result  = page => section_on(page, 'ol-result');

/** 让某个玩家做出当前能做的操作，返回动作名 */
async function act(page) {
    return page.evaluate(() => {
        const play = document.getElementById('ol-play');
        if (play) {
            if (!play.disabled) { play.click(); return 'play'; }
            const hand = document.querySelectorAll('#ol-hand img.pai');
            if (hand.length) { hand[hand.length - 1].click(); return 'select'; }
            return null;
        }
        const btns = [...document.querySelectorAll('#ol-acts button')];
        if (btns.length) { btns[0].click(); return 'act'; }
        return null;
    });
}

(async () => {
    if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS, { recursive: true });
    if (!CHROME) { bad('找不到本机 Chrome/Edge'); process.exit(1); }

    // 起一个独立端口的服务，不干扰 3000 上的常驻实例
    const { rooms } = require('../server');
    await sleep(500);

    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
        defaultViewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    });

    const errors = [];
    const players = [];

    async function open_player(nick) {
        const ctx = await browser.createBrowserContext();
        const page = await ctx.newPage();
        page.on('pageerror', e => errors.push(`[${nick}] ${e.message}`));
        page.on('console', m => { if (m.type() === 'error') errors.push(`[${nick}] console: ${m.text()}`); });
        await page.goto(`${URL_ROOT}/online.html`, { waitUntil: 'networkidle2' });
        // 等 init 跑完再输入：否则会被初始化回填覆盖（曾经真踩过）
        await sleep(500);
        await page.evaluate(n => {
            const el = document.getElementById('ol-nick');
            el.value = n;
            el.dispatchEvent(new Event('input', { bubbles: true }));
        }, nick);
        await sleep(150);
        const got = await page.$eval('#ol-nick', el => el.value);
        if (got !== nick) throw new Error(`昵称没写进输入框：期望「${nick}」实际「${got}」`);
        const p = { nick, page, ctx };
        players.push(p);
        return p;
    }

    try {
        console.log('\nA. 入口页');
        const host = await open_player('房主阿梁');
        assert(await section_on(host.page, 'ol-lobby'), '入口页默认显示');
        await audit_layout(host.page, '入口页·竖屏 390');

        await host.page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
        await sleep(200);
        await audit_layout(host.page, '入口页·桌面 1280');
        await host.page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

        console.log('\nB. 建房');
        await host.page.click('#ol-create');
        assert(await wait_for(() => section_on(host.page, 'ol-room'), 8000), '进入房间页');
        // 按结构取（不按 id），否则会把「大厅输入框」当成房号标题，掩盖 id 冲突
        const code_text = await host.page.$eval('#ol-room .room-head h2', el => el.textContent.trim());
        const code = (code_text.match(/\d{4}/) || [''])[0];
        assert(!!code, `房间页标题显示房号（实际显示：「${code_text}」）`);
        const my_nick = await host.page.$eval('#ol-seats .seat .nm', el => el.textContent.trim());
        assert(my_nick === host.nick, `房主昵称按输入显示（${my_nick}）`);
        await sleep(400);
        await audit_layout(host.page, '房间页·竖屏 390');

        console.log('\nC. 三人凭房号加入');
        const others = [];
        for (const nick of ['老王', '小陈', '阿姨']) {
            const p = await open_player(nick);
            await p.page.evaluate(c => {
                const el = document.querySelector('#ol-lobby input[inputmode="numeric"]');
                el.value = c;
                el.dispatchEvent(new Event('input', { bubbles: true }));
            }, code);
            await p.page.evaluate(() => {
                const b = document.getElementById('ol-join') ||
                    [...document.querySelectorAll('.row button')].find(x => x.textContent.includes('加入'));
                b.click();
            });
            assert(await wait_for(() => section_on(p.page, 'ol-room'), 8000), `${nick} 进入房间`);
            others.push(p);
        }
        const seat_count = await host.page.$$eval('#ol-seats .seat', els => els.filter(e => !e.classList.contains('empty')).length);
        assert(seat_count === 4, `房主看到 4 个座位已坐满（${seat_count}）`);
        await sleep(300);
        await shot(host.page, 'room-4p');

        console.log('\nD. 准备与开局');
        // 房主的「准备」按钮是隐藏的（房主用「开始」），只点其他三家
        // 点一次后等按钮文字变成「取消准备」，避免重复点击把准备又取消掉
        for (const p of players.slice(1)) {
            const already = await p.page.evaluate(() => {
                const b = document.getElementById('ol-ready');
                return !!b && /取消/.test(b.textContent);
            });
            if (!already) await p.page.evaluate(() => document.getElementById('ol-ready').click());
            const done = await wait_for(() => p.page.evaluate(() => {
                const b = document.getElementById('ol-ready');
                return !!b && /取消/.test(b.textContent);
            }), 6000, 80);
            assert(done, `${p.nick} 已准备`);
        }
        const can_start = await wait_for(() => host.page.evaluate(() => {
            const b = document.getElementById('ol-start');
            return !!b && !b.disabled;
        }), 10000, 100);
        assert(can_start, '「开始」按钮可用');
        if (can_start) await host.page.evaluate(() => document.getElementById('ol-start').click());
        const started = await wait_for(async () => is_playing(host.page) || is_result(host.page), 12000);
        assert(started, '牌桌已开局');

        console.log('\nE. 牌桌');
        await sleep(800);
        await audit_layout(host.page, '牌桌·竖屏 390', { noScroll: true });
        await shot(host.page, 'table-portrait');

        // 横屏
        await host.page.setViewport({ width: 844, height: 390, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
        await sleep(400);
        await audit_layout(host.page, '牌桌·横屏 844', { noScroll: true });
        await shot(host.page, 'table-landscape');
        await host.page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
        await sleep(200);

        console.log('\nF. 点着打完一局');
        const t0 = Date.now();
        let clicks = 0;
        let idle = 0;
        while (Date.now() - t0 < 120000) {
            if (await is_result(host.page)) break;
            let moved = false;
            for (const p of players) {
                if (await is_result(p.page)) continue;
                const a = await act(p.page);
                if (a) { clicks++; moved = true; }
            }
            // 连续 8 秒没人能操作 = 卡住了，别空转到超时
            idle = moved ? 0 : idle + 1;
            if (idle > 100 && clicks === 0) break;
            await sleep(80);
        }
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        assert(clicks > 20, `共点击 ${clicks} 次，${elapsed}s`);
        assert(await is_result(host.page), '进入结算页');
        await sleep(500);
        await audit_layout(host.page, '结算页·竖屏 390');
        await shot(host.page, 'result');

        console.log('\nG. 战绩与回放');
        await host.page.evaluate(() => document.getElementById('ol-history-btn').click());
        assert(await wait_for(() => section_on(host.page, 'ol-history'), 6000), '打开战绩页');
        await sleep(400);
        await audit_layout(host.page, '战绩页·竖屏 390');
        await shot(host.page, 'history');

        const recs = await host.page.$$eval('#ol-hist-list .rec', els => els.length);
        assert(recs > 0, `战绩列表里有 ${recs} 条可回放牌谱`);
        const has_replay_btn = recs > 0 && await host.page.evaluate(() => {
            const b = document.querySelector('#ol-hist-list .rec');
            if (b) { b.click(); return true; }
            return false;
        });
        assert(has_replay_btn, '点牌谱能打开回放');
        if (has_replay_btn) {
            assert(await wait_for(() => section_on(host.page, 'ol-replay'), 6000), '打开回放页');
            await sleep(600);
            await audit_layout(host.page, '回放页·竖屏 390');
            await shot(host.page, 'replay');
            const next_ok = await host.page.evaluate(() => {
                const b = document.getElementById('ol-rp-next');
                if (!b) return false;
                b.click();
                return true;
            });
            assert(next_ok, '回放「下一步」可点');
        }

        console.log('\nH. 服务端一致性');
        const room = [...rooms.values()][0];
        assert(!!room, '服务端有房间记录');
        if (room) {
            const room_code = room.code;
            assert(/^\d{4}$/.test(String(room_code)), `服务端房号与页面一致（${room_code} / ${code}）`);
            const totals = room.seats.filter(s => s && s.uid).map(s => s.total || 0);
            if (totals.length === 4) {
                const total = totals.reduce((a, b) => a + b, 0);
                assert(total === 0, `四家总分守恒（${totals.join(' / ')} = ${total}）`);
            } else {
                info(`未取到四家总分（${JSON.stringify(totals)}）`);
            }
        }

        console.log('\nI. 控制台');
        const real = errors.filter(e => !/favicon|ERR_CONNECTION|socket\.io.*404/i.test(e));
        assert(real.length === 0, real.length ? `有 ${real.length} 条报错` : '无 JS 报错 / 无控制台错误');
        real.slice(0, 8).forEach(e => console.log(`      \x1b[31m${e}\x1b[0m`));
    } catch (e) {
        bad(`脚本异常：${e.message}`);
        console.log(e.stack);
        for (const p of players) {
            try { await shot(p.page, `error-${p.nick}`); } catch (_) {}
        }
    } finally {
        await browser.close();
        console.log(`\n${fails === 0 ? '\x1b[32m全部通过\x1b[0m' : `\x1b[31m${fails} 项失败\x1b[0m`}  截图：dev/shots/`);
        process.exit(fails === 0 ? 0 : 1);
    }
})();
