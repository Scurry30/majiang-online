process.env.PORT = '3997';
const puppeteer = require('puppeteer-core');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fu(groups) {
  return `<div class="fu">${groups.map(g => `<span class="fu-set">${
    g.map(t => `<img class="pai fu-pai" src="img/${t}.gif">`).join('')
  }</span>`).join('')}</div>`;
}
function he(tiles) {
  return `<div class="he">${tiles.map((t, i) =>
    `<img class="pai ${i === tiles.length - 1 ? 'last' : ''}" src="img/${t}.gif">`).join('')}</div>`;
}
function pl(cls, nick, cnt, groups, discards) {
  return `<div class="pl ${cls}"><div class="nm"><span>${nick}</span><span class="cnt">${cnt} 张</span></div>${
    groups.length ? fu(groups) : '<div class="fu"></div>'}${he(discards)}</div>`;
}

const P = ['p1','p2','p3','p4','p5','p6','p7','p8','p9'];
const S = ['s1','s2','s3','s4','s5','s6','s7','s8','s9'];
const M = ['m1','m2','m3','m4','m5','m6','m7','m8','m9'];
const Z = ['z1','z2','z3','z4','z5','z6','z7'];

// 四组副露：碰碰胡（3+3+3+3），另加一家带杠（4 张）
const four = [['z1','z1','z1'], ['m5','m5','m5'], ['m7','m7','m7'], ['s3','s3','s3']];
const fourGang = [['z1','z1','z1'], ['m5','m5','m5'], ['m7','m7','m7'], ['s3','s3','s3','s3']];
const two = [[...Z.slice(0,3)], [...M.slice(2,5)]];

const narrow = process.env.NARROW === '1';
const board = narrow
  ? pl('top', '小陈', 1, [], P.concat(S.slice(0, 3)))
    + pl('left', '老王', 1, four, P.concat(S).concat(M).concat(['z1','z2','z3','z4','z5','z6','z7']).concat(['p1','p2']))
    + pl('right', '阿姨', 1, fourGang, S.concat(M).concat(['z1','z2','z3','z4']).concat(['s1','s2','s3','s4','s5']))
    + pl('me', '房主阿梁', 1, [], M.concat(P.slice(0, 2)))
  : pl('top', '小陈', 1, four, P.concat(S.slice(0, 3)))
    + pl('left', '老王', 13, [], P.concat(S.slice(0, 1)))
    + pl('right', '阿姨', 13, [], S.concat(M.slice(0, 1)))
    + pl('me', '房主阿梁', 1, fourGang, M.concat(P.slice(0, 2)))
  + '<div class="center"><div class="big">牌墙 42</div><div>东风局</div><div>赖子 8 万</div></div>';

const hand = M.concat(P.slice(0, 4)).map(t => `<img class="pai" src="img/${t}.gif">`).join('');

(async () => {
  require('../server'); await sleep(700);
  const b = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: 'new', args: ['--no-sandbox'],
    defaultViewport: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } });
  const p = await b.newPage();
  await p.goto('http://127.0.0.1:3997/online.html', { waitUntil: 'networkidle2' });
  await sleep(400);
  await p.evaluate((board, hand) => {
    document.querySelectorAll('#ol > section').forEach(s => s.classList.remove('on'));
    document.getElementById('ol-table').classList.add('on');
    document.getElementById('ol-board').innerHTML = board;
    document.getElementById('ol-hand').innerHTML = hand;
    const bd2 = document.getElementById('ol-board');
    bd2.classList.remove('grow');
    const cap2 = parseFloat(getComputedStyle(bd2).maxHeight);
    if (isFinite(cap2) && bd2.scrollHeight > cap2 + 1) bd2.classList.add('grow');
    const bd = document.getElementById('ol-board');
    bd.classList.remove('grow');
    const cap = parseFloat(getComputedStyle(bd).maxHeight);
    if (isFinite(cap) && bd.scrollHeight > cap + 1) bd.classList.add('grow');
    document.getElementById('ol-round').textContent = '第 3 / 4 局';
    document.getElementById('ol-turn').textContent = '轮到你';
  }, board, hand);
  await sleep(600);

  const measure = () => p.evaluate(() => {
    const b = document.getElementById('ol-board');
    return {
      vh: document.documentElement.clientHeight,
      scrollH: document.documentElement.scrollHeight,
      board: { h: b.offsetHeight, sh: b.scrollHeight, ch: b.clientHeight },
      hand: document.getElementById('ol-hand').getBoundingClientRect().toJSON(),
      acts: document.getElementById('ol-acts').getBoundingClientRect().toJSON(),
      pls: [...b.querySelectorAll('.pl')].map(x => ({ k: x.className.trim().split(' ').pop(), w: x.offsetWidth, h: x.offsetHeight })),
    };
  });
  console.log('竖屏', JSON.stringify(await measure()));
  await p.screenshot({ path: `dev/shots/meld-check-${narrow?'narrow':'wide'}-portrait.png` });

  await p.setViewport({ width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await sleep(400);
  await p.evaluate((board, hand) => {
    document.getElementById('ol-board').innerHTML = board;
    document.getElementById('ol-hand').innerHTML = hand;
    const bd2 = document.getElementById('ol-board');
    bd2.classList.remove('grow');
    const cap2 = parseFloat(getComputedStyle(bd2).maxHeight);
    if (isFinite(cap2) && bd2.scrollHeight > cap2 + 1) bd2.classList.add('grow');
  }, board, hand);
  await sleep(400);
  console.log('横屏', JSON.stringify(await measure()));
  await p.screenshot({ path: `dev/shots/meld-check-${narrow?'narrow':'wide'}-landscape.png` });
  await b.close(); process.exit(0);
})();
