/*
 *  身份与对局记录校验
 *
 *  A. 恢复码：格式、字符集、容错输入
 *  B. 昵称：规范化与房间内重名
 *  C. 身份：创建 → 认领 → 重置后旧码失效
 *  D. 记录：不落 states、能完整回放、房间隔离、中断局不计入战绩
 *
 *  用法：node --disable-warning=ExperimentalWarning dev/identity-check.js
 */
"use strict";

const Identity = require('../lib/identity');
const { Store } = require('../lib/store');
const T = require('../../majiang-taizhou');

let fails = 0;
const ok  = m => console.log(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = m => { fails++; console.log(`  \x1b[31m✗\x1b[0m ${m}`); };
const assert = (cond, msg) => cond ? ok(msg) : bad(msg);

(async () => {

    /* ---------- A. 恢复码 ---------- */
    console.log('\n\x1b[1mA. 恢复码\x1b[0m');

    const codes = new Set();
    for (let i = 0; i < 2000; i++) codes.add(Identity.new_code());
    const sample = [...codes][0];

    assert(sample.length === 6, `长度 6（示例 ${sample}）`);
    assert([...sample].every(c => Identity.CODE_ALPHABET.includes(c)), '字符都在可用集内');
    assert(!/[OIL01]/.test(sample), '不含易混字符 O/I/L/0/1');
    assert(codes.size === 2000, '2000 次生成无重复');
    assert(Identity.is_code(sample.toLowerCase()), '小写输入被接受');
    assert(Identity.is_code(` ${sample.slice(0, 3)}-${sample.slice(3)} `), '带空格与连字符被接受');
    assert(!Identity.is_code('OOOOOO'), '含 O 的串被拒绝（不猜测性映射）');

    /* ---------- B. 昵称 ---------- */
    console.log('\n\x1b[1mB. 昵称\x1b[0m');

    assert(Identity.normalize_nick('  阿  强  ') === '阿 强', '多空格压成一个、去首尾');
    assert(Identity.normalize_nick('') === '玩家', '空昵称回退');
    assert([...Identity.normalize_nick('一二三四五六七八九十')].length === 8, '超长截到 8 字');
    assert(Identity.normalize_nick('   ') === '玩家', '纯空白回退');
    assert(Identity.unique_nick('张三', ['张三']) === '张三#2', '重名加 #2');
    assert(Identity.unique_nick('张三', ['张三', '张三#2']) === '张三#3', '再次重名加 #3');
    assert(Identity.unique_nick('李四', ['张三']) === '李四', '不重名不动');

    /* ---------- C. 身份 ---------- */
    console.log('\n\x1b[1mC. 身份\x1b[0m');

    const store = new Store(':memory:');

    const alice = store.create_player({ nick: '阿强' });
    assert(!!alice.uid && !!alice.code, '创建成功并返回一次性恢复码');

    const claimed = store.claim(alice.code);
    assert(claimed && claimed.uid === alice.uid, '恢复码能认领回原 uid');

    assert(store.claim('OOOOOO') === null, '非法格式直接拒绝');
    assert(store.claim('ZZZZZZ') === null, '不存在的码返回 null');

    const new_code = store.reset_code(alice.uid);
    assert(store.claim(alice.code) === null, '重置后旧码失效');
    assert(store.claim(new_code)?.uid === alice.uid, '重置后新码可用');

    const stored = store.db.prepare('SELECT code_hash, code_salt, code_plain FROM players WHERE uid = ?').get(alice.uid);
    assert(stored.code_hash && stored.code_hash !== new_code, '认领比对仍走哈希，不拿明文比');
    assert(store.get_code(alice.uid) === new_code, '房间页能常驻读到明文（有意降级，见 §11.1）');
    assert(store.get_code('不存在的uid') === null, '未知 uid 取码返回 null');

    /* ---------- D. 对局记录 ---------- */
    console.log('\n\x1b[1mD. 对局记录\x1b[0m');

    /* 找一个和牌局，让胜负统计有意义 */
    let rec = null, res = null, seed_used = 0;
    for (let s = 1; s <= 60 && !rec; s++) {
        const r = await T.record_game(T.rule(), T.create_policy(), { seed: s, dealer: 0 });
        if (r.result.type === 'hule') { rec = r.record; res = r.result; seed_used = s; }
    }
    if (!rec) { bad('60 个 seed 内没找到和牌局，测试无法继续'); process.exit(1); }
    ok(`取到和牌局（seed ${seed_used}），带 ${rec.states.length} 份状态快照`);

    const uids = [alice.uid, null, null, null];
    for (let i = 1; i < 4; i++) {
        uids[i] = store.create_player({ nick: `玩家${i}` }).uid;
    }

    const rid = store.save_record({
        room_code: '4821', rule_id: 'taizhou',
        record: rec, result: res, seats: uids,
    });
    assert(rid > 0, '牌谱落库成功');

    const saved = store.get_record(rid);
    assert(saved.record.states === undefined, '落库后不含 states（手牌快照不入库）');
    assert(saved.record.decisions.length === rec.decisions.length, '决策序列完整保留');

    /* 关键论证：没有 states 也能完全回放 */
    let replay_ok = false, replay_err = '';
    try {
        const rp = await T.replay_game(saved.record);
        replay_ok = rp.result.type === res.type
            && JSON.stringify(rp.result.delta) === JSON.stringify(res.delta);
        if (!replay_ok) replay_err = '回放结果与原始不一致';
    } catch (e) { replay_err = e.message; }
    assert(replay_ok, `不含 states 的牌谱可完整回放${replay_err ? ' — ' + replay_err : ''}`);

    /* 房间隔离 */
    assert(store.list_records('4821', uids[0]).length === 1, '本房间能查到自己的牌谱');
    assert(store.list_records('9999', uids[0]).length === 0, '别的房间查不到（战绩只在房间内）');

    /* 战绩聚合 */
    const stats = store.room_stats('4821');
    assert(stats.length === 4, `战绩返回 4 人（实得 ${stats.length}）`);
    const winner = stats.find(s => s.total > 0);
    assert(!!winner && winner.games === 1 && winner.wins === 1,
        `赢家统计正确（${winner && winner.nick}：1 局 1 胜 +${winner && winner.total}）`);
    const total_sum = stats.reduce((a, b) => a + Number(b.total), 0);
    assert(total_sum === 0, `四人总分和为 0（实得 ${total_sum}）`);

    /* 中断局不计入 */
    store.save_record({ room_code: '4821', rule_id: 'taizhou', record: rec, result: null, seats: uids });
    const after = store.room_stats('4821');
    assert(after.every(s => s.games === 1), '中断局不计入局数');

    store.close();
    console.log(fails ? `\n\x1b[31m${fails} 项失败\x1b[0m` : '\n\x1b[32m全部通过\x1b[0m');
    process.exit(fails ? 1 : 0);
})();
