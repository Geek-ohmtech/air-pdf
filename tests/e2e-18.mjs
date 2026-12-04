// 브라우저 시험 18: 마우스로 끌어 옮길 때: 실제 모습(미리보기)이 따라오고, 놓으면 사라지며 제자리에 그려지는지
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const ZOOM = +(process.argv[2] || 1.5);
const b = await chromium.launch();
const page = await b.newPage({ viewport: { width: 1400, height: 1000 } });
const errs = [];
page.on('pageerror', e => errs.push('pageerror ' + e.message));
page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
const ev = (fn, a) => page.evaluate(fn, a);
let fail = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fail++; };

await page.goto('http://localhost:4173/?file=fixtures/sample.pdf');
await page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });
await ev(z => window.__app.view.setZoom(z), ZOOM);
await page.waitForTimeout(1200);
await page.keyboard.press('Control+e');
await page.waitForFunction(() => !!window.__app.editor, null, { timeout: 8000 });
await page.waitForTimeout(400);

// 보이는 곳에 파란 사각형을 하나 만든다
const sh = await ev(async () => {
  const a = window.__app, ed = a.editor, v = a.view, pe = v.pageEl(0), p = v.pages[0];
  const k = pe.root.clientWidth / p.w, br = pe.root.getBoundingClientRect();
  // 화면에 보이는 페이지 부분의 왼쪽 위 근처
  const vx = Math.max(0, -br.left) / k + 60, vy = Math.max(0, (v.el.getBoundingClientRect().top - br.top)) / k + 60;
  const ch = await a.engine.call('addShape', [a.doc.id, p.key, { kind: 'rect', x: vx, y: vy, w: 50, h: 30, stroke: '#0000ff', width: 1, fill: '#0000ff' }]);
  ed.objEntry('사각형', ch, { x: vx - 2, y: vy - 2, w: 54, h: 34 });
  await a.view.whenPainted(p.key);
  return { x: vx, y: vy, w: 50, h: 30 };
});
await page.waitForTimeout(400);
// 방금 만든 사각형을 고른 상태로 (글자 위에 겹쳐도 사각형을 끌도록)
await ev(async () => {
  const a = window.__app, ed = a.editor, k = a.view.pages[0].key;
  const objs = await ed.getObjs(0); const s = objs.filter(o => o.meta?.kind === 'rect').pop();
  ed.sel = { kind: 'obj', page: 0, key: k, obj: s }; ed.more = []; ed.paintPage(0);
});

const toScreen = (x, y) => ev(({ x, y }) => { const v = window.__app.view, pe = v.pageEl(0), p = v.pages[0]; const k = pe.root.clientWidth / p.w, br = pe.root.getBoundingClientRect(); return { sx: br.left + x * k, sy: br.top + y * k, k }; }, { x, y });
const c0 = await toScreen(sh.x + sh.w / 2, sh.y + sh.h / 2);
const DX = 80; // 포인트
const steps = 8;
await page.mouse.move(c0.sx, c0.sy);
await page.mouse.down();
let midShot = false, ghostSeen = 0, ghostFollow = true, lastT = '';
for (let i = 1; i <= steps; i++) {
  await page.mouse.move(c0.sx + (DX * c0.k) * i / steps, c0.sy, { steps: 1 });
  await page.waitForTimeout(16);
  const gs = await ev(() => { const g = document.querySelector('.drag-ghost'); return g ? g.style.transform : null; });
  if (gs) { ghostSeen++; if (gs === lastT) ghostFollow = false; lastT = gs; }
}
ok(ghostSeen >= steps - 1, `끄는 동안 미리보기가 떠 있음 (${ghostSeen}/${steps})`);
ok(ghostFollow, `미리보기가 마우스를 따라 움직임 (마지막 ${lastT})`);
const t0 = Date.now();
await page.mouse.up();
await page.waitForFunction(() => !document.querySelector('.drag-ghost'), null, { timeout: 3000 }).catch(() => {});
const dropMs = Date.now() - t0;
ok(!(await ev(() => !!document.querySelector('.drag-ghost'))), `놓으면 미리보기가 사라짐 (${dropMs}ms)`);
await page.waitForTimeout(300);

// 바탕 캔버스 픽셀: 옛 자리 흰색, 새 자리 파랑
const pix = await ev(({ ox, oy, nx }) => {
  const pe = window.__app.view.pageEl(0); const sc = pe.base.width / window.__app.view.pages[0].w;
  const ctx = pe.base.getContext('2d');
  const a = ctx.getImageData(Math.round(ox * sc), Math.round(oy * sc), 1, 1).data, b = ctx.getImageData(Math.round(nx * sc), Math.round(oy * sc), 1, 1).data;
  return { old: [a[0], a[1], a[2]], nw: [b[0], b[1], b[2]] };
}, { ox: sh.x + 10, oy: sh.y + sh.h / 2, nx: sh.x + 10 + DX });
const blue = c => c[2] > 150 && c[0] < 90 && c[1] < 90;
ok(!blue(pix.old), `옛 자리는 비었음 (rgb ${pix.old})`);
ok(blue(pix.nw), `새 자리에 그려짐 (rgb ${pix.nw})`);
const moved = await ev(async () => { const objs = await window.__app.editor.getObjs(0); const s = objs.filter(o => o.meta?.kind === 'rect').pop(); return s?.rect; });
ok(moved && Math.abs(moved.x - (sh.x + DX)) < 4, `도형 위치 ${sh.x.toFixed(0)}→${moved?.x.toFixed(0)} (기대 ${(sh.x + DX).toFixed(0)})`);

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fail ? `\n실패 ${fail}건` : '\n모두 통과');
process.exit(fail ? 1 : 0);
