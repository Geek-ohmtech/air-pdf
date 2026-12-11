// 브라우저 시험 24: 대화상자·메뉴 키 처리, 입력란(Tab·연속 클릭·저장 단축키), 두 페이지 보기 이동, 같은 검색 반복
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
const b = await chromium.launch();
const page = await b.newPage({ viewport: { width: 1400, height: 1000 }, acceptDownloads: true });
const errs = [];
page.on('pageerror', e => errs.push('pageerror ' + e.message));
page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
const ev = (fn, a) => page.evaluate(fn, a);
let fail = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fail++; };
const ready = () => page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });

await page.addInitScript(() => { delete window.showSaveFilePicker; delete window.showOpenFilePicker; });
await page.goto('http://localhost:4173/?file=fixtures/form.pdf');
await ready();

console.log('입력란');
const fld = name => page.locator(`.pg-forms .fld[title^="${name}"]`);
const fields = () => ev(async () => { const a = window.__app; return Object.fromEntries((await a.engine.call('fields', [a.doc.id, 0])).map(f => [f.name, f.type === 'checkbox' ? f.checked : f.value])); });
await fld('name').click();
await page.waitForSelector('.fld-input');
await page.keyboard.type('홍길동');
await page.keyboard.press('Tab');
await page.waitForTimeout(400);
let v = await fields();
ok(v.name === '홍길동', 'Tab으로 값 확정');
ok(v.agree === false, 'Tab으로 체크 상자로 옮겨 가도 체크되지 않음');
ok(await ev(() => document.activeElement?.matches('.fld-checkbox')), '체크 상자에 초점');
await page.keyboard.press('Space');
await page.waitForTimeout(400);
ok((await fields()).agree === true, 'Space로 체크');
// 한 칸을 바꾼 뒤 다른 칸을 한 번만 클릭해도 입력 상자가 열린다
await fld('name').click();
await page.waitForSelector('.fld-input');
await page.keyboard.press('End'); await page.keyboard.type('님');
await fld('memo').click();
await page.waitForTimeout(600);
ok(await page.locator('.fld-input').count() === 1, '다른 칸 한 번 클릭으로 입력 상자 열림');
ok((await fields()).name === '홍길동님', '앞 칸 값 확정');
await page.keyboard.type('메모 내용');
const dlP = page.waitForEvent('download', { timeout: 10000 }).catch(() => null);
await page.keyboard.press('Control+s');
const dl = await dlP;
await page.waitForTimeout(300);
ok(!!dl, '입력 중 Ctrl+S로 저장');
ok((await fields()).memo === '메모 내용', '저장 전에 입력 중이던 값 확정');
ok(await ev(() => !window.__app.doc.dirty), '저장 후 저장 안 함 표시 없음');

console.log('대화상자');
await page.click('.more-btn');
await page.click('.menu-item:has-text("단축키")');
await page.waitForSelector('.modal.keys');
await page.locator('.key-chip').first().click();
ok(await page.isVisible('.key-chip.rec'), '단축키 녹화 시작');
await page.keyboard.press('Escape');
await page.waitForTimeout(150);
ok(await page.isVisible('.modal.keys'), '녹화 중 Esc는 대화상자를 닫지 않음');
ok(!(await page.isVisible('.key-chip.rec')), '녹화만 취소');
await page.keyboard.press('Escape');
await page.waitForTimeout(150);
ok(!(await page.isVisible('.modal.keys')), '다시 Esc로 대화상자 닫힘');
// 다른 버튼에 초점이 있으면 Enter는 그 버튼이 처리한다
await page.click('.more-btn');
await page.click('.menu-item:has-text("단축키")');
await page.waitForSelector('.modal.keys');
await page.locator('.modal.keys .btn:has-text("취소")').focus();
await page.keyboard.press('Enter');
await page.waitForTimeout(150);
ok(!(await page.isVisible('.modal.keys')), 'Enter는 초점이 있는 취소 버튼으로 처리');

console.log('메뉴 Esc');
await page.goto('http://localhost:4173/?file=fixtures/sample.pdf');
await ready();
const N = await ev(() => window.__app.view.pages.length);
await page.fill('.search-input', '계약');
await page.press('.search-input', 'Enter');
await page.waitForFunction(() => window.__app.hits.length > 0, null, { timeout: 10000 });
await page.waitForTimeout(800);
const hits1 = await ev(() => window.__app.hits.length);
await page.click('.more-btn');
await page.keyboard.press('Escape');
await page.waitForTimeout(150);
ok(!(await page.isVisible('.menu')), 'Esc로 메뉴 닫힘');
ok(await ev(() => window.__app.lastQuery === '계약' && window.__app.hits.length > 0), '메뉴의 Esc는 검색 결과를 지우지 않음');

console.log('같은 검색 반복');
await ev(() => { const a = window.__app; a.search('계약'); a.search('계약'); return a.search('계약'); });
await page.waitForTimeout(1500);
ok(await ev(() => window.__app.hits.length) === hits1, `결과 수 그대로 (${hits1})`);
ok(await ev(() => document.querySelectorAll('.sr-item').length) === hits1, '결과 목록이 중복되지 않음');

console.log('두 페이지 보기');
if (N >= 4) {
  await ev(() => { window.__app.clearSearch(); window.__app.view.setSpread(true); window.__app.goto(0); });
  await page.waitForTimeout(300);
  await page.locator('.doc-view').focus();
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(300);
  ok(await ev(() => window.__app.view.current) === 2, 'PageDown 한 번에 다음 줄(3페이지)');
  await page.keyboard.press('PageUp');
  await page.waitForTimeout(300);
  ok(await ev(() => window.__app.view.current) === 0, 'PageUp으로 첫 줄');
  await ev(() => { window.__app.view.setZoom(1.7); window.__app.goto(3); });
  await page.waitForTimeout(300);
  const c = await ev(() => window.__app.view.current); // 두 페이지 보기에서는 그 줄의 왼쪽 페이지
  await ev(() => window.__app.view.setSpread(false));
  await page.waitForTimeout(300);
  ok(c >= 2 && await ev(() => window.__app.view.current) === c, `보기를 바꿔도 보던 페이지 유지 (${c + 1}페이지)`);
} else console.log('  (페이지가 적어 건너뜀)');

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fail ? `실패 ${fail}` : '모두 통과');
process.exit(fail ? 1 : 0);
