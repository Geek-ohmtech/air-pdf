// 브라우저 시험 16: 밑줄이 글자 따라 이동(고아 방지), 글자+도형 묶기, 사각형 곡률 손잡이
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
const ev = (fn, a) => page.evaluate(fn, a);

await page.goto(base + '?file=fixtures/sample.pdf');
await page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });
await page.keyboard.press('Control+e');
await page.waitForFunction(() => !!window.__app.editor, null, { timeout: 8000 });
await page.waitForTimeout(400);

// 보통(굵게·기울임·밑줄 아닌) 글자 줄 하나
const info = await ev(async () => {
  const ed = window.__app.editor; const runs = await ed.getRuns(0);
  const r = runs.find(r => !r.bold && !r.italic && !r.underline && r.text.trim().length >= 2);
  return r ? { first: r.objs[0], text: r.text, x: r.rect.x, y: r.rect.y } : null;
});
ok(info, '보통 글자 줄 있음');

const selectRun = first => ev(async h0 => {
  const ed = window.__app.editor; const runs = await ed.getRuns(0);
  const r = runs.find(x => x.objs.includes(h0)); if (!r) return false;
  ed.sel = { kind: 'run', page: 0, key: window.__app.view.pages[0].key, run: r }; ed.more = []; ed.paintPage(0); ed.renderProps(); return true;
}, first);
const runState = first => ev(async h0 => {
  const ed = window.__app.editor; const runs = await ed.getRuns(0);
  const r = runs.find(x => x.objs.includes(h0));
  return r ? { underline: r.underline, y: r.rect.y, uobjs: (r.uobjs || []).length } : null;
}, first);

// (1) 밑줄 켜기 → 글줄에 귀속
await selectRun(info.first);
await page.keyboard.press('Control+u'); await page.waitForTimeout(450);
let st = await runState(info.first);
ok(st && st.underline && st.uobjs >= 1, '밑줄 켜짐 + 글줄에 귀속(uobjs)');

// (2) 선택도구로 아래로 옮겨도 밑줄이 따라온다 (고아 방지)
await selectRun(info.first);
for (let i = 0; i < 3; i++) { await page.keyboard.press('Shift+ArrowDown'); await page.waitForTimeout(200); }
await page.waitForTimeout(450);
st = await runState(info.first);
ok(st && st.underline && st.y > info.y + 10, `글자를 옮겨도 밑줄이 따라옴 (y ${Math.round(info.y)}→${Math.round(st?.y)})`);

// (3) 글자+도형 묶기
const shapeH = await ev(async () => {
  const a = window.__app, ed = a.editor, id = a.doc.id, k = a.view.pages[0].key;
  const ch = await a.engine.call('addShape', [id, k, { kind: 'rect', x: 320, y: 520, w: 80, h: 50, stroke: '#111', width: 1 }]);
  ed.changed(k); return ch.added[0].h;
});
await page.waitForTimeout(350);
await ev(async (data) => {
  const a = window.__app, ed = a.editor, k = a.view.pages[0].key;
  const runs = await ed.getRuns(0), objs = await ed.getObjs(0);
  const run = runs.find(x => x.objs.includes(data.first)), shp = objs.find(o => (o.objs || [o.h]).includes(data.shapeH));
  ed.sel = { kind: 'run', page: 0, key: k, run }; ed.more = [{ kind: 'obj', page: 0, key: k, obj: shp }];
  await ed.group();
}, { first: info.first, shapeH });
await page.waitForTimeout(450);
const grouped = await ev(async (data) => {
  const ed = window.__app.editor;
  const runs = await ed.getRuns(0), objs = await ed.getObjs(0);
  const run = runs.find(x => x.objs.includes(data.first)), shp = objs.find(o => (o.objs || [o.h]).includes(data.shapeH));
  return { runG: run?.g || 0, shapeG: shp?.meta?.g || 0 };
}, { first: info.first, shapeH });
ok(grouped.runG && grouped.runG === grouped.shapeG, `글자와 도형이 같은 묶음 번호 (${grouped.runG})`);

// (4) 도형 하나만 골라도 묶인 글자까지 함께 선택
await ev(async (data) => {
  const a = window.__app, ed = a.editor, k = a.view.pages[0].key;
  const objs = await ed.getObjs(0); const shp = objs.find(o => (o.objs || [o.h]).includes(data.shapeH));
  ed.sel = { kind: 'obj', page: 0, key: k, obj: shp }; ed.more = []; ed.expandGroup(ed.sel);
}, { shapeH });
const expanded = await ev(() => ({ more: window.__app.editor.more.length, hasRun: window.__app.editor.more.some(m => m.kind === 'run') }));
ok(expanded.more >= 1 && expanded.hasRun, '도형을 고르면 묶인 글자도 함께 선택됨');

// (5) 묶음 풀기
await ev(() => window.__app.editor.ungroup());
await page.waitForTimeout(400);
const ung = await ev(async (data) => {
  const objs = await window.__app.editor.getObjs(0);
  const shp = objs.find(o => (o.objs || [o.h]).includes(data.shapeH));
  return shp?.meta?.g || 0;
}, { shapeH });
ok(!ung, '묶음을 풀면 번호가 사라짐');

// (6) 사각형 선택 시 곡률 손잡이 4개 + 한 모서리만 둥글게
await ev(async (data) => {
  const a = window.__app, ed = a.editor, k = a.view.pages[0].key;
  const objs = await ed.getObjs(0); const shp = objs.find(o => (o.objs || [o.h]).includes(data.shapeH));
  ed.sel = { kind: 'obj', page: 0, key: k, obj: shp }; ed.more = []; ed.paintPage(0);
}, { shapeH });
await page.waitForTimeout(250);
ok(await ev(() => document.querySelectorAll('.rc-handle').length) === 4, '사각형에 곡률 손잡이 4개');
await ev(async (data) => {
  const a = window.__app, ed = a.editor, k = a.view.pages[0].key;
  const objs = await ed.getObjs(0); const shp = objs.find(o => (o.objs || [o.h]).includes(data.shapeH));
  ed.sel = { kind: 'obj', page: 0, key: k, obj: shp }; ed.more = [];
  await ed.applyCorners(shp.rect, [12, 0, 0, 0]);
}, { shapeH });
await page.waitForTimeout(350);
const rr = await ev(async () => { const objs = await window.__app.editor.getObjs(0); const shp = objs.find(o => o.meta?.kind === 'rect'); return shp?.meta?.r || null; });
ok(rr && Math.abs(rr[0] - 12) < 0.5 && rr[1] === 0, `한 모서리만 둥글게 (곡률 [${rr?.map(v => Math.round(v)).join(',')}])`);

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fails ? `\n실패 ${fails}건` : '\n모두 통과');
process.exit(fails ? 1 : 0);
