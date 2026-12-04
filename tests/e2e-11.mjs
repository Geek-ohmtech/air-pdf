// 브라우저 시험 11: 형광펜을 고를 수 있는 글자가 없는 곳(스캔·이미지·여백)에도 칠하기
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

await page.goto(base + '?file=fixtures/sample.pdf');
await page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });
await page.keyboard.press('Control+e');
await page.waitForFunction(() => !!window.__app.editor, null, { timeout: 8000 });
await ev(() => { window.__app.setFit('page'); window.__app.view.scrollToPage(0); });
await page.waitForTimeout(500);

const HL = 9; // ANNOT.HIGHLIGHT
const hiCount = async () => (await ev(() => window.__app.engine.call('annots', [window.__app.doc.id, 0]))).filter(a => a.subtype === HL).length;
const pg = await page.locator('.page[data-i="0"]').boundingBox();
const z = await ev(() => window.__app.view.zoom);
const at = (x, y) => [pg.x + x * z, pg.y + y * z];

await ev(() => window.__app.editor.setTool('highlight'));
ok(await ev(() => window.__app.editor.tool) === 'highlight', '형광펜 도구 선택');

// 1) 글자가 없는 왼쪽 위 여백을 끌면 네모로 칠해진다 (예전엔 아무 일도 없었음)
const n0 = await hiCount();
await page.mouse.move(...at(12, 12)); await page.mouse.down();
await page.mouse.move(...at(64, 44), { steps: 6 }); await page.mouse.up();
await page.waitForTimeout(600);
const n1 = await hiCount();
ok(n1 === n0 + 1, `빈 여백을 끌면 형광펜 주석 1개 생김 (${n0}→${n1})`);
const last = (await ev(() => window.__app.engine.call('annots', [window.__app.doc.id, 0]))).filter(a => a.subtype === HL).pop();
// 끌어 만든 네모는 글자줄에 붙지 않고 내가 끈 크기(≈52×32)와 비슷해야 한다
ok(last && Math.abs(last.rect.w - 52) < 14 && Math.abs(last.rect.h - 32) < 14, `끈 크기만큼 칠해짐 (${Math.round(last?.rect.w)}×${Math.round(last?.rect.h)})`);

// 2) 되돌리기로 사라진다
await page.keyboard.press('Control+z'); await page.waitForTimeout(500);
ok(await hiCount() === n0, '되돌리기로 사라짐');

// 3) 그냥 한 번 누르기(끌지 않음)로는 아무것도 안 생긴다
await page.mouse.click(...at(30, 30)); await page.waitForTimeout(300);
ok(await hiCount() === n0, '끌지 않고 한 번 누르면 생기지 않음');

// 4) 글자 위를 끌면 예전처럼 글자를 골라 칠한다(내용이 담김)
const run = await ev(async () => {
  const rs = await window.__app.engine.call('textRuns', [window.__app.doc.id, window.__app.view.pages[0].key]);
  return rs.filter(r => !r.invisible && r.rect.w > 40 && r.text.trim().length > 2).sort((a, c) => a.rect.y - c.rect.y)[0] || null;
});
if (run) {
  const m = await hiCount();
  await page.mouse.move(...at(run.rect.x + 2, run.rect.y + run.rect.h / 2)); await page.mouse.down();
  await page.mouse.move(...at(run.rect.x + run.rect.w - 2, run.rect.y + run.rect.h / 2), { steps: 8 }); await page.mouse.up();
  await page.waitForTimeout(600);
  ok(await hiCount() === m + 1, '글자 위를 끌면 형광펜 1개 생김');
  const hl = (await ev(() => window.__app.engine.call('annots', [window.__app.doc.id, 0]))).filter(a => a.subtype === HL).pop();
  ok(hl && (hl.contents || '').trim().length > 0, '글자에서 칠한 형광펜은 글자 내용이 담김: "' + (hl?.contents || '').slice(0, 20) + '"');
} else { ok(true, '글자 run을 찾지 못해 글자 칠하기 검사는 건너뜀'); }

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fails ? `\n실패 ${fails}건` : '\n모두 통과');
process.exit(fails ? 1 : 0);
