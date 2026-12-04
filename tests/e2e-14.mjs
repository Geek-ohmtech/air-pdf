// 브라우저 시험 14: Ctrl(⌘)·Alt 끌기로 객체 복사
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const base = 'http://localhost:4173/';
const b = await chromium.launch();
const page = await b.newPage({ viewport: { width: 1400, height: 1000 } });
const errs = [];
page.on('pageerror', e => errs.push('pageerror ' + e.message));
page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
let fails = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };
const ev = fn => page.evaluate(fn);
const shapes = async () => (await ev(() => window.__app.editor.getObjs(0))).filter(o => o.type === 'shape' && o.meta?.kind === 'rect');

await page.goto(base + '?file=fixtures/sample.pdf');
await page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });
await page.keyboard.press('Control+e');
await page.waitForFunction(() => !!window.__app.editor, null, { timeout: 8000 });
await ev(() => { window.__app.setFit('page'); window.__app.view.scrollToPage(0); });
await page.waitForTimeout(500);
const pg = await page.locator('.page[data-i="0"]').boundingBox();
const z = await ev(() => window.__app.view.zoom);
const at = (x, y) => [pg.x + x * z, pg.y + y * z];

// 빨간 사각형 하나 그린다
await page.click('.rt[data-tool="rect"]');
await ev(() => { window.__app.editor.props.stroke = '#dd0000'; window.__app.editor.props.width = 2; });
await page.mouse.move(...at(120, 150)); await page.mouse.down(); await page.mouse.move(...at(190, 200), { steps: 5 }); await page.mouse.up();
await page.waitForTimeout(600);
await page.keyboard.press('Escape');
await page.click('.rt[data-tool="select"]');
let s0 = await shapes();
ok(s0.length === 1, '사각형 1개 그림');
const r0 = s0[0].rect;

// Ctrl 끌기로 복사 (선택은 API로 확실히 잡아 둔다)
const selFirst = async () => ev(() => { const ed = window.__app.editor; const o = ed.nowObjs ? null : null; return ed.getObjs(0).then(os => { const s = os.find(x => x.type === 'shape' && x.meta?.kind === 'rect'); ed.sel = { kind: 'obj', page: 0, key: window.__app.view.pages[0].key, obj: s }; ed.more = []; ed.paintPage(0); return !!s; }); });
await selFirst(); await page.waitForTimeout(150);
ok(await ev(() => window.__app.editor.sel?.obj?.type) === 'shape', '사각형 선택됨');
await page.keyboard.down('Control');
await page.mouse.move(...at(r0.x + r0.w / 2, r0.y + r0.h / 2)); await page.mouse.down();
await page.mouse.move(...at(r0.x + r0.w / 2 + 140, r0.y + r0.h / 2 + 90), { steps: 8 });
await page.mouse.up(); await page.keyboard.up('Control');
await page.waitForTimeout(800);
let s1 = await shapes();
ok(s1.length === 2, `Ctrl 끌기로 복사됨 (1→${s1.length})`);
// 원본은 그대로, 복사본은 약 (140,90) 떨어진 곳
const orig = s1.find(s => Math.abs(s.rect.x - r0.x) < 3 && Math.abs(s.rect.y - r0.y) < 3);
const dup = s1.find(s => s !== orig);
ok(!!orig, '원본은 제자리에 그대로');
ok(dup && Math.abs(dup.rect.x - r0.x - 140) < 6 && Math.abs(dup.rect.y - r0.y - 90) < 6, `복사본이 끈 만큼 떨어짐 (Δ${Math.round(dup.rect.x - r0.x)},${Math.round(dup.rect.y - r0.y)})`);
ok(dup && Math.abs(dup.rect.w - r0.w) < 2 && Math.abs(dup.rect.h - r0.h) < 2, '복사본 크기가 원본과 같음');
ok(dup && dup.meta?.stroke?.toLowerCase() === '#dd0000', '복사본 색도 같음: ' + dup?.meta?.stroke);
ok(await ev(() => window.__app.editor.sel?.obj?.type) === 'shape', '복사 후 복사본이 선택됨');

// 되돌리기로 복사본만 사라진다
await page.keyboard.press('Control+z'); await page.waitForTimeout(700);
ok((await shapes()).length === 1, '되돌리기로 복사본 사라짐');
await page.keyboard.press('Control+y'); await page.waitForTimeout(700);
ok((await shapes()).length === 2, '다시 실행으로 복사본 돌아옴');

// Alt 끌기로도 복사된다
let n2 = (await shapes()).length;
const base2 = (await shapes())[0].rect;
await selFirst(); await page.waitForTimeout(120);
await page.keyboard.down('Alt');
await page.mouse.move(...at(base2.x + base2.w / 2, base2.y + base2.h / 2)); await page.mouse.down();
await page.mouse.move(...at(base2.x + base2.w / 2 + 40, base2.y + base2.h / 2 + 160), { steps: 6 });
await page.mouse.up(); await page.keyboard.up('Alt');
await page.waitForTimeout(800);
ok((await shapes()).length === n2 + 1, `Alt 끌기로도 복사됨 (${n2}→${(await shapes()).length})`);

// Ctrl+Shift 끌기: 축 고정(수평/수직) + 복사
{
  const before = (await shapes()).length;
  const b3 = (await shapes())[0].rect;
  await selFirst(); await page.waitForTimeout(120);
  await page.keyboard.down('Control'); await page.keyboard.down('Shift');
  await page.mouse.move(...at(b3.x + b3.w / 2, b3.y + b3.h / 2)); await page.mouse.down();
  // 주로 가로로, 세로로도 조금 — 축 고정이면 세로가 0이 되어야 한다
  await page.mouse.move(...at(b3.x + b3.w / 2 + 120, b3.y + b3.h / 2 + 25), { steps: 8 });
  await page.mouse.up(); await page.keyboard.up('Shift'); await page.keyboard.up('Control');
  await page.waitForTimeout(800);
  const after = await shapes();
  ok(after.length === before + 1, `Ctrl+Shift 끌기로도 복사됨 (${before}→${after.length})`);
  const made = after.find(s => Math.abs(s.rect.x - b3.x - 120) < 10 && Math.abs(s.rect.y - b3.y) < 6);
  ok(!!made, `복사본이 가로로만 이동(세로 고정) Δ${made ? Math.round(made.rect.x - b3.x) + ',' + Math.round(made.rect.y - b3.y) : '없음'}`);
}

// 이미지도 복사된다(서명·사진 등 — 비트맵 복제 경로)
const imgCount = () => ev(() => window.__app.editor.getObjs(0).then(os => os.filter(o => o.type === 'image').length));
await ev(async () => { const blob = await (await fetch('fixtures/logo.png')).blob(); await window.__app.editor.insertImage(blob, { widthPt: 80 }); });
await page.waitForTimeout(700);
const im0 = await imgCount();
ok(im0 >= 1, '이미지 넣음');
const imgRect = await ev(() => window.__app.editor.getObjs(0).then(os => { const im = os.find(o => o.type === 'image'); window.__app.editor.sel = { kind: 'obj', page: 0, key: window.__app.view.pages[0].key, obj: im }; window.__app.editor.more = []; window.__app.editor.paintPage(0); return im.rect; }));
await page.waitForTimeout(150);
await page.keyboard.down('Alt');
await page.mouse.move(...at(imgRect.x + imgRect.w / 2, imgRect.y + imgRect.h / 2)); await page.mouse.down();
await page.mouse.move(...at(imgRect.x + imgRect.w / 2 + 60, imgRect.y + imgRect.h / 2 + 60), { steps: 6 });
await page.mouse.up(); await page.keyboard.up('Alt');
await page.waitForTimeout(800);
ok(await imgCount() === im0 + 1, `이미지도 복사됨 (${im0}→${await imgCount()})`);

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fails ? `\n실패 ${fails}건` : '\n모두 통과');
process.exit(fails ? 1 : 0);
