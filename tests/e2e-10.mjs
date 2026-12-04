// 브라우저 시험 10: 객체 정렬 (왼쪽/오른쪽/가운데·위/아래, 고르게 벌리기, 되돌리기)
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
await page.goto(base + '?file=fixtures/sample.pdf');
await page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });
await page.keyboard.press('Control+e');
await page.waitForFunction(() => !!window.__app.editor, null, { timeout: 8000 });
await page.waitForTimeout(300);

const U = a => new Set(a.map(v => Math.round(v))).size;
const res = await page.evaluate(async () => {
  const a = window.__app, ed = a.editor, id = a.doc.id, k = a.view.pages[0].key, page = 0;
  const base = ((await ed.getObjs(page)) || []).length;
  await a.engine.call('addShape', [id, k, { kind: 'rect', x: 60, y: 100, w: 40, h: 20, stroke: '#d00', width: 2 }]);
  await a.engine.call('addShape', [id, k, { kind: 'rect', x: 200, y: 160, w: 80, h: 30, stroke: '#0a0', width: 2 }]);
  await a.engine.call('addShape', [id, k, { kind: 'rect', x: 360, y: 130, w: 20, h: 50, stroke: '#00d', width: 2 }]);
  ed.changed(k);
  const fresh = () => ed.getObjs(page).then(os => os.slice(base));
  const sel = async () => { const o = await fresh(); ed.sel = { kind: 'obj', page, key: k, obj: o[0] }; ed.more = o.slice(1).map(x => ({ kind: 'obj', page, key: k, obj: x })); return o; };
  const R = os => os.map(o => ({ x: o.rect.x, y: o.rect.y, w: o.rect.w, h: o.rect.h }));
  const o0 = await sel(); const before = R(o0);
  // 벌려 둔 원래 상태에서 가로 고르게 벌리기 → 되돌리기
  const preHd = before;
  await ed.alignSel('hdist'); const hd = R(await fresh());
  await ed.undo(); const undo = R(await fresh());
  // 맞춤들
  await sel(); await ed.alignSel('left'); const left = R(await fresh());
  await sel(); await ed.alignSel('right'); const right = R(await fresh());
  await sel(); await ed.alignSel('top'); const top = R(await fresh());
  await sel(); await ed.alignSel('bottom'); const bottom = R(await fresh());
  return { n: before.length, left, right, top, bottom, hd, undo, preHd };
});

ok(res.n === 3, `사각형 3개 넣고 고름 (${res.n})`);
ok(U(res.left.map(o => o.x)) === 1, '왼쪽 맞춤: 왼쪽 변이 모두 같음 ' + res.left.map(o => Math.round(o.x)));
ok(U(res.right.map(o => o.x + o.w)) === 1, '오른쪽 맞춤: 오른쪽 변이 모두 같음 ' + res.right.map(o => Math.round(o.x + o.w)));
ok(U(res.top.map(o => o.y)) === 1, '위 맞춤: 위 변이 모두 같음 ' + res.top.map(o => Math.round(o.y)));
ok(U(res.bottom.map(o => o.y + o.h)) === 1, '아래 맞춤: 아래 변이 모두 같음 ' + res.bottom.map(o => Math.round(o.y + o.h)));
const sorted = res.hd.slice().sort((a, c) => a.x - c.x);
const g = []; for (let i = 1; i < sorted.length; i++) g.push((sorted[i].x) - (sorted[i - 1].x + sorted[i - 1].w));
ok(Math.max(...g) - Math.min(...g) < 1.5, '가로 고르게 벌리기: 사이 간격이 균등 ' + g.map(v => Math.round(v)));
const sameXY = (a, c) => a.length === c.length && a.every((o, i) => Math.abs(o.x - c[i].x) < 1 && Math.abs(o.y - c[i].y) < 1);
ok(sameXY(res.undo, res.preHd), '되돌리기로 분배 전 상태 복원');

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fails ? `\n실패 ${fails}건` : '\n모두 통과');
process.exit(fails ? 1 : 0);
