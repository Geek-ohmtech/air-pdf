// 브라우저 시험 19: 업데이트 전 ‘변경사항’ 보기, 업데이트 후 ‘변경사항’ 안내 (설치판 기능을 흉내 내어 확인)
import { createRequire } from 'node:module';
import fs from 'node:fs';
// 최신 버전은 지금 앱 버전 (변경사항 목록 맨 위에 아직 내놓지 않은 다음 버전이 먼저 적혀 있을 수 있음)
const TOP = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const { chromium } = createRequire(import.meta.url)('playwright');
const shots = process.argv[2] || '';
const b = await chromium.launch();
const page = await b.newPage({ viewport: { width: 1280, height: 860 } });
const errs = [];
page.on('pageerror', e => errs.push('pageerror ' + e.message));
page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
const ev = (fn, a) => page.evaluate(fn, a);
let fail = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fail++; };

await page.goto('http://localhost:4173/');
await page.waitForFunction(() => !!window.__app, null, { timeout: 20000 });
await page.waitForTimeout(600);
await ev(() => document.querySelectorAll('.modal-back').forEach(e => e.remove()));

// (1) 업데이트 알림 → ‘변경사항’ (지금 0.9.12 → 새 0.9.14: 0.9.13, 0.9.14만 보여야 함)
const notes = '## 0.9.14 (2026-12-07)\n- 새 기능 A\n- 새 기능 B\n\n## 0.9.13 (2026-12-04)\n- 빨라짐\n\n## 0.9.12 (2026-12-04)\n- 예전 것';
let installed = 0;
await ev(n => {
  const P = window.__app.platform;
  P.version = async () => '0.9.12';
  P.checkUpdate = async () => ({ version: '0.9.14', notes: n, install: async () => { window.__installed = (window.__installed || 0) + 1; } });
}, notes);
await ev(() => window.__app.checkUpdate(true));
await page.waitForSelector('.update-bar');
const btns = await ev(() => [...document.querySelectorAll('.update-bar button')].map(b => b.textContent));
ok(btns.includes('변경사항') && btns.includes('지금 업데이트'), `업데이트 알림 단추: ${btns.join(' / ')}`);
await page.click('.update-bar button:has-text("변경사항")');
await page.waitForSelector('.modal .notes');
const pre = await ev(() => ({ title: document.querySelector('.modal h2').textContent, vers: [...document.querySelectorAll('.notes-ver h3')].map(x => x.firstChild.textContent), items: [...document.querySelectorAll('.notes li')].map(x => x.textContent) }));
ok(pre.title.includes('0.9.14'), `제목: ${pre.title}`);
ok(pre.vers.join() === '버전 0.9.14,버전 0.9.13', `지금 버전 이후 것만, 새 것부터 (${pre.vers.join(', ')})`);
ok(pre.items.includes('새 기능 A') && !pre.items.includes('예전 것'), '항목 내용');
if (shots) await page.screenshot({ path: shots + '/notes-before.png' });
await page.click('.modal button:has-text("지금 업데이트")');
await page.waitForTimeout(300);
ok(await ev(() => window.__installed === 1), '변경사항 창에서 바로 업데이트 시작');
await ev(() => document.querySelectorAll('.busy').forEach(e => e.remove())); // 실제로는 여기서 다시 시작됨
ok(await ev(() => !document.querySelector('.update-bar')), '업데이트 알림 닫힘');

// (2) 옛 형식(한 줄) 안내도 보여 준다
await ev(() => { window.__app.platform.checkUpdate = async () => ({ version: '0.9.14', notes: '한 줄 설명', install: async () => {} }); });
await ev(() => window.__app.checkUpdate(true));
await page.click('.update-bar button:has-text("변경사항")');
await page.waitForSelector('.modal .notes li');
ok(await ev(() => document.querySelector('.notes li')?.textContent === '한 줄 설명'), '한 줄짜리 옛 안내도 표시');
await page.keyboard.press('Escape');
await ev(() => document.querySelector('.update-bar')?.remove());

// (3) 업데이트 후 첫 실행 안내: 지난 버전 0.9.11 → 0.9.12~지금 버전 내역
await ev(() => { window.__app.whatsNew('0.9.11'); }); // 창이 닫힐 때까지 기다리지 않게
await page.waitForSelector('.modal .notes');
const post = await ev(() => ({ title: document.querySelector('.modal h2').textContent, vers: [...document.querySelectorAll('.notes-ver h3')].map(x => x.firstChild.textContent), btns: [...document.querySelectorAll('.modal-actions button')].map(b => b.textContent) }));
ok(/업데이트되었습니다/.test(post.title), `제목: ${post.title}`);
ok(post.vers[0] === `버전 ${TOP}` && post.vers.at(-1) === '버전 0.9.12' && !post.vers.includes('버전 0.9.11'), `0.9.11 이후 것만 (${post.vers.join(', ')})`);
if (shots) await page.screenshot({ path: shots + '/notes-after.png' });
await page.keyboard.press('Escape');

// (4) 정보 창에 ‘변경사항’ 단추
const aboutP = ev(() => window.__app.about());
await page.waitForSelector('.about-links .linkbtn:has-text("변경사항")');
await page.click('.about-links .linkbtn:has-text("변경사항")');
await page.waitForSelector('.modal .notes');
ok(await ev(() => document.querySelectorAll('.notes-ver').length >= 1), '정보 창 → 변경사항 보기');
await page.keyboard.press('Escape');
await aboutP;

// (5) 후원 링크: 홈페이지의 donate.json을 받아 오면 정보 창에 ‘후원하기’가 붙고, 누르면 그 링크를 연다
await page.route('https://geek-ohmtech.github.io/air-pdf/donate.json', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ message: '시험 후원 문구', links: [{ label: '시험 후원', url: 'https://example.com/donate' }] }) }));
await ev(() => { window.__opened = []; window.__app.platform.openUrl = u => window.__opened.push(u); window.__app.donateP = null; window.__app.about(); });
await page.waitForSelector('.linkbtn.donate', { timeout: 5000 }).catch(() => {});
ok(await ev(() => !!document.querySelector('.linkbtn.donate')), '홈페이지 설정을 받아 정보 창에 후원하기가 붙음');
await page.click('.linkbtn.donate');
await page.waitForSelector('.donate-links');
ok(await ev(() => document.querySelector('.modal .form p')?.textContent === '시험 후원 문구'), '후원 창에 받아 온 문구');
await page.click('.donate-links .btn');
ok(await ev(() => window.__opened.includes('https://example.com/donate')), '후원 링크를 엶');
await page.keyboard.press('Escape');

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fail ? `\n실패 ${fail}건` : '\n모두 통과');
process.exit(fail ? 1 : 0);
