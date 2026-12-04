// 브라우저 시험 12: 체크 표시가 문서의 네모 칸을 찾아 반듯하게 들어가기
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
const objs = () => ev(() => window.__app.editor.getObjs(0));

await page.goto(base + '?file=fixtures/sample.pdf');
await page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });
await page.keyboard.press('Control+e');
await page.waitForFunction(() => !!window.__app.editor, null, { timeout: 8000 });
await ev(() => { window.__app.setFit('page'); window.__app.view.scrollToPage(0); });
await page.waitForTimeout(500);
const pg = await page.locator('.page[data-i="0"]').boundingBox();
const z = await ev(() => window.__app.view.zoom);
const at = (x, y) => [pg.x + x * z, pg.y + y * z];

// 1) 반듯한 네모 칸을 하나 그린다 (선 굵게)
await page.click('.rt[data-tool="rect"]');
await ev(() => { window.__app.editor.props.width = 1.5; });
const BX = 120, BY = 500, BS = 34;
await page.mouse.move(...at(BX, BY)); await page.mouse.down(); await page.mouse.move(...at(BX + BS, BY + BS), { steps: 5 }); await page.mouse.up();
await page.waitForTimeout(700);
await page.keyboard.press('Escape');
const n0 = (await objs()).length;

// 2) 체크 도구로 칸 안을 누른다 → 칸을 찾아 맞춰 들어가야 한다
await page.click('.rt[data-tool="check"]');
await page.mouse.click(...at(BX + BS / 2 + 3, BY + BS / 2 - 2)); // 복판에서 살짝 벗어난 곳
await page.waitForTimeout(700);
const added = (await objs()).slice(n0);
ok(added.length === 1, `체크 표시 1개 생김 (${added.length})`);
const m = added[0]?.rect;
// 체크는 칸(≈120~154) 안에 들어가고, 복판이 칸 복판과 비슷해야 한다
const cx = BX + BS / 2, cy = BY + BS / 2;
const mcx = m.x + m.w / 2, mcy = m.y + m.h / 2;
ok(m && m.x >= BX - 2 && m.y >= BY - 2 && m.x + m.w <= BX + BS + 2 && m.y + m.h <= BY + BS + 2, `체크가 칸 안에 들어감 (${Math.round(m.x)},${Math.round(m.y)} ${Math.round(m.w)}×${Math.round(m.h)})`);
ok(Math.abs(mcx - cx) < 6 && Math.abs(mcy - cy) < 6, `체크 복판이 칸 복판과 맞음 (Δ${Math.round(mcx - cx)},${Math.round(mcy - cy)})`);

// 3) 칸이 없는 빈 곳을 누르면 기본 크기로 그냥 찍힌다
const n1 = (await objs()).length;
await page.mouse.click(...at(300, 760));
await page.waitForTimeout(600);
const added2 = (await objs()).slice(n1);
ok(added2.length === 1 && added2[0].rect.w >= 8 && added2[0].rect.w <= 30, `칸이 없으면 기본 크기로 찍힘 (${Math.round(added2[0]?.rect.w)}px)`);

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fails ? `\n실패 ${fails}건` : '\n모두 통과');
process.exit(fails ? 1 : 0);
