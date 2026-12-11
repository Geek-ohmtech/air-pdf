// 브라우저 시험 23: 편집 뒤 "바뀐 곳만 다시 그리기"가 맞는지 — 화면에 보이는 그림이 페이지 전체를 새로 그린 것과 같아야 한다
// (옮기기·방향키·정렬·글자 수정(짧게·길게)·글자 추가·크기·색·굵게·기울임·밑줄·삭제·도형 모양·되돌리기·다시 하기)
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const SHOT = process.env.SHOT || '/tmp';
const DPR = +(process.env.DPR || 2);
const b = await chromium.launch();
const page = await b.newPage({ viewport: { width: 1500, height: 1000 }, deviceScaleFactor: DPR });
const errs = [];
page.on('pageerror', e => errs.push('pageerror ' + e.message));
page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
const ev = (fn, a) => page.evaluate(fn, a);
let fail = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fail++; };

await page.goto('http://localhost:4173/?file=fixtures/sample.pdf');
await page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });
// 엔진 호출 기록 (전체 다시 그리기를 했는지 보려고)
await ev(() => {
  const E = window.__app.engine, orig = E.call.bind(E);
  window.__renders = [];
  E.call = (m, a, o) => { if (m === 'render') window.__renders.push(a[3] ? 'region' : a[2] > 1 ? 'full' : 'thumb'); return orig(m, a, o); };
});
await page.click('.mode-b[data-m="edit"]');
await page.waitForSelector('.ribbon .rt');
await ev(z => { if (z) window.__app.view.setZoom(z); else window.__app.setFit('width'); window.__app.view.scrollToPage(0); }, +(process.env.ZOOM || 0));
if (process.env.ZOOM) await ev(() => { const v = window.__app.view; v.el.scrollTop += 100 * v.zoom; v.el.scrollLeft = 50 * v.zoom; });
await page.waitForTimeout(1200);

const idle = () => page.waitForFunction(() => new Promise(r => window.__app.view.whenIdle().then(() => r(true))), null, { timeout: 30000 });
// 보이는 바탕·세밀 그림을 새로 그린 것과 비교: 많이 다른 점의 수
const diff = () => ev(async () => {
  const a = window.__app, v = a.view, pe = v.pageEl(0), p = v.pages[0];
  const cmp = async (canvas, scale, region) => {
    const r = await a.engine.call('render', [a.doc.id, 0, scale, region]);
    const c = document.createElement('canvas'); c.width = r.width; c.height = r.height; const g = c.getContext('2d');
    if (r.bitmap) g.drawImage(r.bitmap, 0, 0); else g.putImageData(new ImageData(r.data, r.width, r.height), 0, 0);
    const want = g.getImageData(0, 0, c.width, c.height).data;
    const have = canvas.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let bad = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
    for (let i = 0; i < want.length; i += 4) if (Math.abs(want[i] - have[i]) + Math.abs(want[i + 1] - have[i + 1]) + Math.abs(want[i + 2] - have[i + 2]) > 90) {
      bad++; const px = (i / 4) % c.width, py = Math.floor(i / 4 / c.width); x0 = Math.min(x0, px); y0 = Math.min(y0, py); x1 = Math.max(x1, px); y1 = Math.max(y1, py);
    }
    if (bad) window.__bad = `[${(x0 / scale).toFixed(0)},${(y0 / scale).toFixed(0)}–${(x1 / scale).toFixed(0)},${(y1 / scale).toFixed(0)}pt]`;
    if (bad && !window.__crop) { const cw = (x1 - x0 + 40) | 0, chh = (y1 - y0 + 20) | 0, sx = Math.max(0, x0 - 20), sy = Math.max(0, y0 - 10); const k = document.createElement('canvas'); k.width = cw * 2 + 10; k.height = chh; const kg = k.getContext('2d'); kg.fillStyle = 'red'; kg.fillRect(0, 0, k.width, k.height); kg.drawImage(canvas, sx, sy, cw, chh, 0, 0, cw, chh); kg.drawImage(c, sx, sy, cw, chh, cw + 10, 0, cw, chh); window.__crop = k.toDataURL(); }
    return bad;
  };
  const base = await cmp(pe.base, pe.base.width / p.w);
  let detail = 0;
  const dp = (pe.detailKey || '').split(':');
  if (dp.length === 7 && !pe.detail.hidden) detail = await cmp(pe.detail, +dp[2], { x: +dp[3], y: +dp[4], w: pe.detail.width, h: pe.detail.height });
  const where = window.__bad || ''; window.__bad = '';
  return { base, detail, hasDetail: dp.length === 7 && !pe.detail.hidden, where };
});
const check = async (name) => {
  await idle(); await page.waitForTimeout(150); await idle();
  const full = await ev(() => { const n = window.__renders.filter(x => x === 'full').length; window.__renders = []; return n; });
  const d = await diff();
  await ev(() => { window.__renders = []; });
  ok(d.base <= 30 && d.detail <= 30, `${name}: 화면 = 새로 그린 것 (다른 점 바탕 ${d.base}${d.hasDetail ? `, 세밀 ${d.detail}` : ''}${d.where ? ' ' + d.where : ''}) · 전체 다시 그리기 ${full}번`);
  return full;
};

const pg = await page.locator('.page[data-i="0"]').boundingBox();
const z = await ev(() => window.__app.view.zoom);
const at = (x, y) => [pg.x + x * z, pg.y + y * z];
const runs = () => ev(async () => (await window.__app.engine.call('textRuns', [window.__app.doc.id, window.__app.view.pages[0].key])).map(r => ({ t: r.text, ...r.rect })));
let R = await runs();
const line = t => R.find(r => r.t.includes(t));
await ev(() => { window.__renders = []; });
let fulls = 0;

console.log('옮기기·정렬');
await page.click('.rt[data-tool="select"]');
let r = line('제2조');
let [x, y] = at(r.x + 10, r.y + r.h / 2);
await page.mouse.click(x, y); await page.waitForSelector('.ed .sel-box');
await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 60 * z, y + 25 * z, { steps: 6 }); await page.mouse.up();
fulls += await check('끌어 옮기기');
for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
await page.waitForTimeout(300);
fulls += await check('방향키 4번');
await page.click('.rb-props button:has-text("정렬")'); await page.click('.menu-item:has-text("가운데") >> nth=0');
fulls += await check('정렬(가운데)');
await page.keyboard.press('Control+z'); fulls += await check('정렬 되돌리기');
await page.keyboard.press('Control+y'); fulls += await check('정렬 다시 하기');

console.log('글자 모양');
const props = async (label) => page.click(`.rb-props [title*="${label}"], .rb-props button:has-text("${label}")`);
await page.keyboard.press('Control+b'); fulls += await check('굵게');
await page.keyboard.press('Control+i'); fulls += await check('기울임');
await page.keyboard.press('Control+u'); fulls += await check('밑줄');
await page.keyboard.press('Control+z'); fulls += await check('밑줄 되돌리기');
// 글자 크기 키우기
const sizeIn = page.locator('.rb-props input[type=number]').first();
if (await sizeIn.count()) { await sizeIn.fill('16'); await sizeIn.press('Enter'); fulls += await check('글자 크기 16'); }

console.log('글자 수정·추가·삭제');
await page.keyboard.press('Escape');
await page.click('.rt[data-tool="editText"]');
R = await runs(); r = line('제3조');
await page.mouse.click(...at(r.x + 5, r.y + r.h / 2));
await page.waitForSelector('textarea.ed-text');
await page.fill('textarea.ed-text', '제3조 짧게');
await page.keyboard.press('Enter');
fulls += await check('글자 수정(짧게)');
R = await runs(); r = line('제4조');
await page.mouse.click(...at(r.x + 5, r.y + r.h / 2));
await page.waitForSelector('textarea.ed-text');
await page.fill('textarea.ed-text', r.t + ' — 뒤에 글자를 길게 더 붙여서 줄이 길어지게 합니다');
await page.keyboard.press('Enter');
fulls += await check('글자 수정(길게)');
await page.keyboard.press('Control+z'); fulls += await check('글자 수정 되돌리기');
await page.click('.rt[data-tool="addText"]');
await page.mouse.click(...at(90, 260));
await page.waitForSelector('textarea.ed-text');
await page.keyboard.type('새로 넣은 글자');
await page.keyboard.press('Enter');
fulls += await check('텍스트 추가');
await page.keyboard.press('Escape');
await page.click('.rt[data-tool="select"]');
R = await runs(); r = line('제5조');
await page.mouse.click(...at(r.x + 10, r.y + r.h / 2)); await page.waitForSelector('.ed .sel-box');
await page.keyboard.press('Delete');
fulls += await check('글자 줄 삭제');
await page.keyboard.press('Control+z'); fulls += await check('삭제 되돌리기');

console.log('도형');
await page.click('.rt[data-tool="rect"]');
await page.mouse.move(...at(300, 230)); await page.mouse.down(); await page.mouse.move(...at(420, 300), { steps: 4 }); await page.mouse.up();
fulls += await check('사각형 그리기');
const widthIn = page.locator('.rb-props input[type=number]').first();
if (await widthIn.count()) { await widthIn.fill('8'); await widthIn.press('Enter'); fulls += await check('선 굵기 8'); }
await page.keyboard.press('Control+z'); fulls += await check('굵기 되돌리기');

ok(fulls === 0, `편집할 때 페이지 전체를 다시 그리지 않음 (${fulls}번)`);
await page.screenshot({ path: SHOT + '/e23.png' });
const crop = await ev(() => window.__crop); if (crop) (await import('node:fs')).writeFileSync(SHOT + '/e23-crop.png', Buffer.from(crop.split(',')[1], 'base64'));
ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fail ? `실패 ${fail}` : '모두 통과');
process.exit(fail ? 1 : 0);
