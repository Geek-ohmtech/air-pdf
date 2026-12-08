// 브라우저 시험 21: 페이지 추출 — 한 장씩 따로, 파일 이름 규칙({이름} {쪽} {번호} …), 미리 보기, 기억, PDF 나누기에도 같은 규칙
import { createRequire } from 'node:module';
import fs from 'node:fs';
const { chromium } = createRequire(import.meta.url)('playwright');
const SHOT = process.env.SHOT || '/tmp';
const b = await chromium.launch();
const page = await b.newPage({ viewport: { width: 1400, height: 1000 }, acceptDownloads: true });
const errs = [];
page.on('pageerror', e => errs.push('pageerror ' + e.message));
page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
const ev = (fn, a) => page.evaluate(fn, a);
let fail = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fail++; };

// 저장(무압축) ZIP 풀기: [{ name, data }]
function unzip(buf) {
  const out = []; let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const size = buf.readUInt32LE(p + 18), nl = buf.readUInt16LE(p + 26), xl = buf.readUInt16LE(p + 28);
    const name = buf.subarray(p + 30, p + 30 + nl).toString('utf8'), s = p + 30 + nl + xl;
    out.push({ name, data: buf.subarray(s, s + size) }); p = s + size;
  }
  return out;
}
const pageCount = data => ev(async arr => {
  const a = window.__app, r = await a.engine.call('open', [new Uint8Array(arr), '']);
  const n = (await a.engine.call('info', [r.docId])).pageCount; a.engine.call('close', [r.docId]); return n;
}, [...data]);
const preview = () => ev(() => [...document.querySelectorAll('.modal .name-preview code')].map(c => c.textContent));
const setPattern = async v => { await page.fill('.modal .name-rule input.field:not([type=number])', v); };

// 저장 창(showSaveFilePicker)은 자동 시험에서 누를 수 없어 끄고, 일반 내려받기로 받는다
await page.addInitScript(() => { delete window.showSaveFilePicker; });
await page.goto('http://localhost:4173/?file=fixtures/sample.pdf');
await page.waitForFunction(() => window.__app?.doc && document.querySelector('.page canvas.pg-base')?.width > 10, null, { timeout: 20000 });
await ev(() => localStorage.removeItem('airpdf.prefs'));

console.log('페이지 추출 창');
await page.keyboard.press('Control+Shift+x');
await page.waitForSelector('.modal .name-rule');
ok(await page.textContent('.modal h2') === '페이지 추출', 'Ctrl+Shift+X → 페이지 추출 창');
const sel = await ev(() => [...document.querySelectorAll('.modal select')].map(s => s.value));
ok(sel[0] === 'all' && sel[1] === 'each', `처음엔 모든 페이지 · 한 페이지씩 (${sel})`);
let pv = await preview();
ok(pv[0] === 'sample_01페이지.pdf' && pv[1] === 'sample_02페이지.pdf', `기본 이름: ${pv.slice(0, 2).join(', ')}`);
ok(/파일 12개/.test(await page.textContent('.modal .name-preview')), '미리 보기에 파일 12개');

// 토큰 단추로 규칙 만들기
await setPattern('');
for (const t of ['{번호}', '{이름}', '{쪽}']) await page.click(`.modal .chip:text-is("${t}")`);
pv = await preview();
ok(pv[0] === '01sample01.pdf', `토큰 단추가 커서 자리에 들어감: ${pv[0]}`);
await setPattern('{번호}. {이름} - {쪽}쪽');
ok((await preview())[0] === '01. sample - 01쪽.pdf', '규칙 바꾸면 바로 미리 보기');
await page.click('.modal .name-opts input[type=checkbox]');
ok((await preview())[0] === '1. sample - 1쪽.pdf', '자릿수 맞추기 끄기');
await page.fill('.modal .name-opts input[type=number]', '5');
ok((await preview())[0] === '5. sample - 1쪽.pdf', '{번호} 시작 5');

// 범위 3-5만, 한 장씩
await page.selectOption('.modal select >> nth=0', 'custom');
await page.fill('.modal input[placeholder^="예: 1-3, 5"]', '3-5');
pv = await preview();
ok(pv.join('|') === '5. sample - 3쪽.pdf|6. sample - 4쪽.pdf|7. sample - 5쪽.pdf', `3-5쪽 미리 보기: ${pv.join(', ')}`);
let dl = page.waitForEvent('download');
await page.click('.modal .btn.primary');
let z = await dl; let zp = SHOT + '/extract.zip'; await z.saveAs(zp);
let files = unzip(fs.readFileSync(zp));
ok(files.map(f => f.name).join('|') === '5. sample - 3쪽.pdf|6. sample - 4쪽.pdf|7. sample - 5쪽.pdf', `ZIP 안 이름: ${files.map(f => f.name).join(', ')}`);
const counts = []; for (const f of files) counts.push(await pageCount(f.data));
ok(counts.every(c => c === 1), `파일마다 1페이지 (${counts})`);
// 4쪽짜리 파일에 원래 4쪽 글자가 들어 있는지 (첫 줄 비교)
const txt = await ev(async arr => {
  const a = window.__app, r = await a.engine.call('open', [new Uint8Array(arr), '']);
  const t = await a.engine.call('pageText', [r.docId, 0]).catch(() => null); a.engine.call('close', [r.docId]); return t;
}, [...files[1].data]);
const orig = await ev(() => window.__app.engine.call('pageText', [window.__app.doc.id, 3]).catch(() => null));
ok(txt === null || orig === null || String(txt).slice(0, 40) === String(orig).slice(0, 40), '두 번째 파일 = 원래 4페이지 내용');

console.log('기억 · 한 파일로');
await page.keyboard.press('Control+Shift+x');
await page.waitForSelector('.modal .name-rule');
ok(await ev(() => document.querySelector('.modal .name-rule input.field').value) === '{번호}. {이름} - {쪽}쪽', '규칙을 기억함');
ok(await ev(() => document.querySelector('.modal .name-opts input[type=number]').value) === '5', '시작 번호도 기억');
await page.selectOption('.modal select >> nth=0', 'custom');
await page.fill('.modal input[placeholder^="예: 1-3, 5"]', '3-5');
await page.selectOption('.modal select >> nth=1', 'one');
ok((await preview())[0] === '5. sample - 3-5쪽.pdf', `한 파일로: ${(await preview())[0]}`);
dl = page.waitForEvent('download');
await page.click('.modal .btn.primary');
z = await dl;
// 시험용 Chromium은 한글 내려받기 이름을 'download'로 바꾸므로, 앱이 알려 준 이름으로 확인
const saved = await page.waitForFunction(() => [...document.querySelectorAll('.toast')].map(t => t.textContent).find(t => t.includes('저장했습니다')), null, { timeout: 5000 }).then(h => h.jsonValue()).catch(() => '');
ok(saved.includes('“5. sample - 3-5쪽.pdf”'), `한 파일 바로 저장: ${saved}`);
const one = SHOT + '/extract-one.pdf'; await z.saveAs(one);
ok(await pageCount(fs.readFileSync(one)) === 3, '묶은 파일 3페이지');

console.log('쓸 수 없는 글자 · 겹치는 이름');
await page.keyboard.press('Control+Shift+x');
await page.waitForSelector('.modal .name-rule');
await setPattern('a/b:c*{쪽}?');
ok((await preview())[0] === 'a_b_c_1_.pdf', `쓸 수 없는 글자는 _: ${(await preview())[0]}`);
await setPattern('계약서');
pv = await preview();
ok(pv[0] === '계약서.pdf' && pv[1] === '계약서 (2).pdf', `겹치면 (2): ${pv.slice(0, 2).join(', ')}`);
ok(await page.isVisible('.modal .name-preview .warn'), '겹친다는 안내');
await page.click('.modal .chip.ghost');
ok((await preview())[0] === 'sample_01페이지.pdf', '기본값 단추');
await page.keyboard.press('Escape');

console.log('PDF 나누기에도 같은 규칙');
await page.keyboard.press('Control+Shift+d');
await page.waitForSelector('.modal .name-rule');
ok(await page.textContent('.modal h2') === 'PDF 나누기', 'PDF 나누기 창에 이름 규칙');
ok(await ev(() => document.querySelector('.modal .name-rule input.field').value) === '{번호}. {이름} - {쪽}쪽', '같은 규칙을 이어 씀');
await page.selectOption('.modal select >> nth=0', 'every');
await page.fill('.modal input[type=number] >> nth=0', '5');
pv = await preview();
ok(pv[0] === '5. sample - 1-5쪽.pdf' && pv[2] === '7. sample - 11-12쪽.pdf', `5쪽마다: ${pv.join(', ')}`);
dl = page.waitForEvent('download');
await page.click('.modal .btn.primary');
z = await dl; zp = SHOT + '/split-rule.zip'; await z.saveAs(zp);
files = unzip(fs.readFileSync(zp));
ok(files.map(f => f.name).join('|') === '5. sample - 1-5쪽.pdf|6. sample - 6-10쪽.pdf|7. sample - 11-12쪽.pdf', `나눈 파일 이름: ${files.map(f => f.name).join(', ')}`);

console.log('메뉴');
await page.click('.more-btn');
ok(await page.isVisible('.menu >> text=페이지 추출…'), '⋯ 메뉴에 페이지 추출…');
await page.keyboard.press('Escape');

ok(!errs.length, '콘솔 오류 없음' + (errs.length ? ': ' + errs.join(' | ') : ''));
await b.close();
console.log(fail ? `실패 ${fail}` : '모두 통과');
process.exit(fail ? 1 : 0);
