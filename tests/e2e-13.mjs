// 브라우저 시험 13: 서명 그리기(굵기 보정·펜 질감)·기억·다시 쓰기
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
const imgs = () => ev(async () => ((await window.__app.editor.getObjs(0)) || []).filter(o => o.type === 'image').length);

await page.goto(base + '?file=fixtures/sample.pdf');
await page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });
await ev(() => { try { localStorage.removeItem('airpdf.signatures'); } catch {} });
await page.keyboard.press('Control+e');
await page.waitForFunction(() => !!window.__app.editor, null, { timeout: 8000 });
await page.waitForTimeout(300);

// 서명 도구 → 그리기 창
const openPad = async () => { await ev(() => window.__app.editor.setTool('sign')); await page.waitForSelector('canvas.sign-pad', { timeout: 5000 }); await page.waitForTimeout(150); };
const draw = async () => {
  const bb = await page.locator('canvas.sign-pad').boundingBox();
  const X = x => bb.x + bb.width * x, Y = y => bb.y + bb.height * y;
  await page.mouse.move(X(0.15), Y(0.6)); await page.mouse.down();
  for (const [px, py] of [[0.25, 0.3], [0.35, 0.7], [0.45, 0.35], [0.55, 0.65], [0.7, 0.4]]) { await page.mouse.move(X(px), Y(py), { steps: 6 }); }
  await page.mouse.up(); await page.waitForTimeout(100);
};

await openPad();
ok(await page.locator('canvas.sign-pad').count() === 1, '서명 그리기 창이 열림');
ok(await page.locator('.sign-saved .empty').count() === 1, '처음엔 저장된 서명이 없음');
await draw();
// 뭔가 그려졌는지(캔버스에 칠해진 점이 있는지) 확인
const painted = await ev(() => { const c = document.querySelector('canvas.sign-pad'); const g = c.getContext('2d'); const d = g.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4 * 97) if (d[i] > 10) n++; return n; });
ok(painted > 0, '캔버스에 서명이 그려짐 (' + painted + '점)');
// 기억하기 켜고 삽입
await page.locator('.sign-opt:has-text("이 서명 저장") input').check();
const n0 = await imgs();
await page.locator('.modal .btn.primary').click();
await page.waitForTimeout(800);
ok(await imgs() === n0 + 1, '그린 서명이 이미지로 들어감');
const savedCnt = await ev(() => { try { return JSON.parse(localStorage.getItem('airpdf.signatures') || '[]').length; } catch { return 0; } });
ok(savedCnt === 1, '서명이 기억됨 (저장 ' + savedCnt + '개)');

// 다시 열면 저장된 서명 썸네일이 보이고, 눌러서 바로 넣을 수 있다
await openPad();
ok(await page.locator('.sign-thumb').count() === 1, '저장된 서명 썸네일이 보임');
const n1 = await imgs();
await page.locator('.sign-thumb').first().click();
await page.waitForTimeout(800);
ok(await imgs() === n1 + 1, '저장된 서명을 눌러 다시 넣음');

// “서명 저장”(저장 전용): 문서엔 넣지 않고 목록에만 쌓이며 창이 닫히지 않음 → 여러 개 등록
await openPad();
const before = await imgs();
await draw();
await page.locator('.sign-tools .btn:has-text("서명 저장")').click();
await page.waitForTimeout(250);
ok(await page.locator('canvas.sign-pad').count() === 1, '저장 뒤에도 그리기 창이 열려 있음');
ok(await imgs() === before, '저장 전용은 문서에 이미지를 넣지 않음');
await draw();
await page.locator('.sign-tools .btn:has-text("서명 저장")').click();
await page.waitForTimeout(250);
const saved2 = await ev(() => { try { return JSON.parse(localStorage.getItem('airpdf.signatures') || '[]').length; } catch { return 0; } });
ok(saved2 === 3, '서명을 연달아 여러 개 저장함 (저장 ' + saved2 + '개)');
ok(await page.locator('.sign-thumb').count() === 3, '목록에 저장된 서명 썸네일 3개');
await page.locator('.modal .btn:not(.primary)').first().click(); // 취소로 닫기

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fails ? `\n실패 ${fails}건` : '\n모두 통과');
process.exit(fails ? 1 : 0);
