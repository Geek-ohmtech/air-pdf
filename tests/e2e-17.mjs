// 브라우저 시험 17: 세밀 타일(고배율) 위에서 추가·이동 시 부분 덧그리기가 픽셀까지 정확한지
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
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
await ev(() => window.__app.view.setZoom(8));
await page.waitForFunction(() => { const pe = window.__app.view.pageEl(0); return pe && !pe.detail.hidden && pe.detailKey; }, null, { timeout: 15000 });
await page.keyboard.press('Control+e');
await page.waitForFunction(() => !!window.__app.editor, null, { timeout: 8000 });
await page.waitForTimeout(500);

// 세밀 타일이 덮는 영역(포인트)의 가운데에 도형을 둔다
const g = await ev(() => {
  const pe = window.__app.view.pageEl(0); const p = pe.detailKey.split(':');
  const need = +p[2], ox = +p[3], oy = +p[4], w = +p[5], h = +p[6];
  return { need, ox, oy, w, h, cx: (ox + w / 2) / need, cy: (oy + h / 2) / need };
});
console.log(`세밀 타일: 배율 ${g.need}, 원점(${g.ox},${g.oy}) ${g.w}x${g.h}px → 가운데 ${g.cx.toFixed(1)},${g.cy.toFixed(1)}pt`);

// 렌더 호출 기록
await ev(() => {
  const a = window.__app; const orig = a.engine.call.bind(a.engine); window.__renders = [];
  a.engine.call = (m, args) => { if (m === 'render') window.__renders.push({ s: args[2], rg: args[3] ? { w: Math.round(args[3].w), h: Math.round(args[3].h) } : null }); return orig(m, args); };
});

// 세밀 타일 캔버스에서 (포인트 좌표) 픽셀 읽기
const px = (x, y) => ev(({ x, y }) => {
  const pe = window.__app.view.pageEl(0); const p = pe.detailKey.split(':');
  const need = +p[2], ox = +p[3], oy = +p[4];
  const d = pe.detail.getContext('2d').getImageData(Math.round(x * need - ox), Math.round(y * need - oy), 1, 1).data;
  return [d[0], d[1], d[2]];
}, { x, y });
const isRed = c => c[0] > 150 && c[1] < 90 && c[2] < 90;

// (1) 도형 추가 (편집기 경로: areaDone 와 같은 범위 계산) — 채운 빨간 사각형
const W = 12, H = 8, x0 = g.cx - W / 2, y0 = g.cy - H / 2;
await ev(async ({ x0, y0, W, H }) => {
  const a = window.__app, ed = a.editor, id = a.doc.id, k = a.view.pages[0].key;
  window.__renders.length = 0;
  const ch = await a.engine.call('addShape', [id, k, { kind: 'rect', x: x0, y: y0, w: W, h: H, stroke: '#ff0000', width: 1, fill: '#ff0000' }]);
  ed.objEntry('사각형', ch, { x: x0 - 2, y: y0 - 2, w: W + 4, h: H + 4 });
}, { x0, y0, W, H });
await page.waitForTimeout(600);
let rs = await ev(() => window.__renders.slice());
console.log('추가 렌더: ' + rs.map(r => (r.rg ? `${r.rg.w}x${r.rg.h}` : 'FULL') + '@' + r.s.toFixed(2)).join(', '));
ok(rs.some(r => r.rg && Math.abs(r.s - g.need) < 0.01), '세밀 타일 배율로 부분 렌더가 일어남');
ok(!rs.some(r => !r.rg && r.s >= 0.5), '페이지 전체 재렌더 없음');
const c1 = await px(g.cx, g.cy);
ok(isRed(c1), `세밀 타일에 새 도형이 바로 보임 (가운데 픽셀 rgb ${c1})`);

// (2) 오른쪽으로 옮기기 (moveSel 경로)
await ev(async () => {
  const a = window.__app, ed = a.editor, k = a.view.pages[0].key;
  const objs = await ed.getObjs(0); const shp = objs.filter(o => o.meta?.kind === 'rect').pop();
  ed.sel = { kind: 'obj', page: 0, key: k, obj: shp }; ed.more = []; ed.paintPage(0);
  window.__renders.length = 0;
  await ed.moveSel(20, 0);
});
await page.waitForTimeout(600);
rs = await ev(() => window.__renders.slice());
console.log('이동 렌더: ' + rs.map(r => (r.rg ? `${r.rg.w}x${r.rg.h}` : 'FULL') + '@' + r.s.toFixed(2)).join(', '));
ok(!rs.some(r => !r.rg && r.s >= 0.5), '이동: 페이지 전체 재렌더 없음');
const old = await px(g.cx, g.cy), nw = await px(g.cx + 20, g.cy);
ok(!isRed(old), `옛 자리는 지워짐 (rgb ${old})`);
ok(isRed(nw), `새 자리에 보임 (rgb ${nw})`);

// (3) 바탕(저해상도)도 같이 맞는지: 바탕 캔버스 픽셀
const bp = await ev(({ x, y }) => {
  const pe = window.__app.view.pageEl(0); const sc = parseFloat(pe.baseKey.split(':')[2]);
  const ctx = pe.base.getContext('2d');
  const a = ctx.getImageData(Math.round(x * sc), Math.round(y * sc), 1, 1).data;
  const b2 = ctx.getImageData(Math.round((x + 20) * sc), Math.round(y * sc), 1, 1).data;
  return { old: [a[0], a[1], a[2]], nw: [b2[0], b2[1], b2[2]] };
}, { x: g.cx, y: g.cy });
ok(!isRed(bp.old) && isRed(bp.nw), `바탕 그림도 맞음 (옛 ${bp.old} / 새 ${bp.nw})`);

// (4) 되돌리기 후에도 정확 (undo는 전체 재렌더 경로 — 회귀 확인)
await page.keyboard.press('Control+z');
await page.waitForTimeout(900);
const u = await px(g.cx, g.cy);
ok(isRed(u), `되돌리면 원래 자리로 (rgb ${u})`);

// (5) 멀리 스크롤했다 돌아와도 고친 모습 그대로 (캐시/다시 그리기)
await ev(() => { const v = window.__app.view; v.el.scrollTop = v.el.scrollHeight; });
await page.waitForTimeout(800);
ok(await ev(() => !window.__app.view.live.has(0)), '첫 페이지가 화면 밖으로 빠짐');
await ev(() => { const v = window.__app.view; v.el.scrollTop = 0; });
await page.waitForFunction(() => { const pe = window.__app.view.pageEl(0); return pe && !pe.detail.hidden && pe.detailKey && pe.baseKey; }, null, { timeout: 15000 });
await page.waitForTimeout(600);
const back = await ev(({ x, y }) => {
  const pe = window.__app.view.pageEl(0); const sc = parseFloat(pe.baseKey.split(':')[2]);
  const d = pe.base.getContext('2d').getImageData(Math.round(x * sc), Math.round(y * sc), 1, 1).data; return [d[0], d[1], d[2]];
}, { x: g.cx, y: g.cy });
ok(isRed(back), `스크롤로 돌아와도 그대로 (rgb ${back})`);

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fail ? `\n실패 ${fail}건` : '\n모두 통과');
process.exit(fail ? 1 : 0);
