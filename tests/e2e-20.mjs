// 브라우저 시험 20: Mac에서는 단축키 안내가 ⌘ ⌥ ⇧ 로 보이고, ⌘ 키로 단축키가 동작하는지 (Windows 표시는 그대로)
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const b = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fail++; };
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';

async function open(ua) {
  const ctx = await b.newContext({ viewport: { width: 1400, height: 900 }, ...(ua ? { userAgent: ua } : {}) });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push('pageerror ' + e.message));
  await page.addInitScript(ua => { if (ua) Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }); }, ua || '');
  await page.goto('http://localhost:4173/?file=fixtures/sample.pdf');
  await page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });
  return { ctx, page, errs };
}
const titles = page => page.evaluate(() => [...document.querySelectorAll('[title]')].map(e => e.title).join('\n'));

console.log('Mac');
{
  const { ctx, page, errs } = await open(MAC_UA);
  const t = await titles(page);
  ok(!/Ctrl\+/.test(t), '툴팁에 Ctrl+가 없음');
  ok(t.includes('편집 모드 (⌘E로 전환)'), '편집 단추: ⌘E');
  // ⌘E로 편집 모드
  await page.keyboard.press('Meta+e');
  await page.waitForFunction(() => !!window.__app.editor, null, { timeout: 8000 }).catch(() => {});
  ok(await page.evaluate(() => !!window.__app.editor), '⌘E로 편집 모드가 켜짐');
  const t2 = await titles(page);
  ok(t2.includes('(⌘Z)') && !/Ctrl\+/.test(t2), '편집 도구줄: 되돌리기 ⌘Z, Ctrl+ 없음');
  // 상태 줄 안내 (Shift+클릭 → ⇧클릭)
  const status = await page.evaluate(() => document.body.innerText);
  ok(!/\bCtrl\+/.test(status), '화면 글자에 Ctrl+ 없음');
  // 단축키 표 (F1)
  await page.keyboard.press('F1');
  await page.waitForSelector('kbd', { timeout: 5000, state: 'attached' });
  const kbd = await page.evaluate(() => [...document.querySelectorAll('kbd')].map(k => k.textContent));
  ok(kbd.includes('⌘S') && kbd.includes('⌘⇧S'), '단축키 표: ⌘S ' + kbd.filter(k => k.includes('S')).slice(0, 4).join(' '));
  ok(!kbd.some(k => k.includes('Ctrl')), '단축키 표에 Ctrl 없음');
  ok(!errs.length, '오류 없음 ' + errs.join(' | '));
  await ctx.close();
}

console.log('Windows(기본)');
{
  const { ctx, page, errs } = await open(null);
  const t = await titles(page);
  ok(t.includes('편집 모드 (Ctrl+E로 전환)'), '편집 단추: Ctrl+E 그대로');
  ok(!t.includes('⌘'), '⌘ 없음');
  ok(!errs.length, '오류 없음 ' + errs.join(' | '));
  await ctx.close();
}

await b.close();
console.log(fail ? `실패 ${fail}` : '모두 통과');
process.exit(fail ? 1 : 0);
