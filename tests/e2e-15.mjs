// 브라우저 시험 15: 원본 글자 굵게·기울임·밑줄 (Ctrl+B/I/U, 해제 포함) + 여러 줄 일괄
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

// 보통(굵게·기울임·밑줄 아닌) 글자 줄 두 개의 손잡이를 받아 둔다
const runInfo = await ev(async () => {
  const ed = window.__app.editor;
  const runs = await ed.getRuns(0);
  return runs.filter(r => !r.bold && !r.italic && !r.underline && r.text.trim().length >= 2)
    .slice(0, 2).map(r => ({ first: r.objs[0], text: r.text, size: r.size }));
});
ok(runInfo.length >= 2, `보통 글자 줄 ${runInfo.length}개 이상 있음`);

// 손잡이로 줄 하나를 고른다
const selectRun = (first) => ev(async (h0) => {
  const ed = window.__app.editor;
  const runs = await ed.getRuns(0);
  const r = runs.find(x => x.objs.includes(h0));
  ed.sel = { kind: 'run', page: 0, key: window.__app.view.pages[0].key, run: r };
  ed.more = []; ed.paintPage(0); ed.renderProps();
  return !!r;
}, first);
// 현재 상태 읽기
const stateOf = (first) => ev(async (h0) => {
  const ed = window.__app.editor;
  const runs = await ed.getRuns(0);
  const r = runs.find(x => x.objs.includes(h0));
  return r ? { bold: r.bold, italic: r.italic, underline: r.underline } : null;
}, first);

await selectRun(runInfo[0].first);
let st = await stateOf(runInfo[0].first);
ok(st && !st.bold && !st.italic && !st.underline, '처음엔 보통 글자');

// Ctrl+B 켜고 끄기 (해제 버그 회귀)
await page.keyboard.press('Control+b'); await page.waitForTimeout(400);
ok((await stateOf(runInfo[0].first)).bold, 'Ctrl+B로 굵게 켜짐');
await selectRun(runInfo[0].first);
await page.keyboard.press('Control+b'); await page.waitForTimeout(400);
ok(!(await stateOf(runInfo[0].first)).bold, 'Ctrl+B 다시 눌러 굵게 풀림(해제 동작)');

// Ctrl+I 켜고 끄기
await selectRun(runInfo[0].first);
await page.keyboard.press('Control+i'); await page.waitForTimeout(400);
ok((await stateOf(runInfo[0].first)).italic, 'Ctrl+I로 기울임 켜짐');
await selectRun(runInfo[0].first);
await page.keyboard.press('Control+i'); await page.waitForTimeout(400);
ok(!(await stateOf(runInfo[0].first)).italic, 'Ctrl+I 다시 눌러 기울임 풀림');

// Ctrl+U 켜고 끄기
await selectRun(runInfo[0].first);
await page.keyboard.press('Control+u'); await page.waitForTimeout(400);
ok((await stateOf(runInfo[0].first)).underline, 'Ctrl+U로 밑줄 켜짐');
await selectRun(runInfo[0].first);
await page.keyboard.press('Control+u'); await page.waitForTimeout(400);
ok(!(await stateOf(runInfo[0].first)).underline, 'Ctrl+U 다시 눌러 밑줄 풀림');

// 되돌리기로 밑줄이 되살아나는지 (objEntry 경로)
await page.keyboard.press('Control+z'); await page.waitForTimeout(500);
ok((await stateOf(runInfo[0].first)).underline, '되돌리기로 밑줄 되살아남');
await page.keyboard.press('Control+y'); await page.waitForTimeout(500);
ok(!(await stateOf(runInfo[0].first)).underline, '다시 실행으로 밑줄 다시 사라짐');

// 여러 줄 일괄: 두 줄 고르고 Ctrl+B → 둘 다 굵게, 다시 → 둘 다 풀림
await ev(async (hs) => {
  const ed = window.__app.editor;
  const runs = await ed.getRuns(0);
  const sels = hs.map(h0 => runs.find(x => x.objs.includes(h0))).filter(Boolean).map(run => ({ kind: 'run', page: 0, key: window.__app.view.pages[0].key, run }));
  ed.sel = sels[0]; ed.more = sels.slice(1); ed.paintPage(0); ed.renderProps();
}, [runInfo[0].first, runInfo[1].first]);
ok(await ev(() => window.__app.editor.more.length) === 1, '두 줄 선택됨');
await page.keyboard.press('Control+b'); await page.waitForTimeout(500);
const b0 = await stateOf(runInfo[0].first), b1 = await stateOf(runInfo[1].first);
ok(b0.bold && b1.bold, '여러 줄 Ctrl+B로 둘 다 굵게');

// 일괄 선택 패널에 글꼴·크기 조절이 보이는지
const panelInfo = await ev(() => ({
  size: !!document.querySelector('.rb-props .num'),
  font: !!document.querySelector('.rb-props select'),
  toggles: document.querySelectorAll('.rb-props .tg').length,
}));
ok(panelInfo.size && panelInfo.font, '여러 줄 패널에 글꼴·크기 조절 있음');
ok(panelInfo.toggles >= 3, `여러 줄 패널에 굵게·기울임·밑줄 토글 있음 (${panelInfo.toggles}개)`);

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fails ? `\n실패 ${fails}건` : '\n모두 통과');
process.exit(fails ? 1 : 0);
