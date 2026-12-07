// 홈페이지(소개·다운로드·업데이트 소식) + 웹판(/app/)을 _site/에 모은다 → GitHub Pages로 올림
// 쓰는 법: npm run site   (웹판을 빌드한 뒤 이 스크립트를 실행)
import fs from 'node:fs';
import path from 'node:path';

const SITE = 'https://geek-ohmtech.github.io/air-pdf/';
const DOWNLOAD = 'https://raw.githubusercontent.com/Geek-ohmtech/air-pdf/main/release/AirPDF-setup.exe';
const out = '_site';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

if (!fs.existsSync('dist/index.html')) { console.error('dist/가 없습니다. 먼저 npm run build 하세요.'); process.exit(1); }
const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const log = JSON.parse(fs.readFileSync('src/changelog.json', 'utf8'));
// 홈페이지의 ‘최신 버전’은 실제로 받을 수 있는 설치 파일 기준 (아직 설치 파일을 안 올린 버전은 소식에서 빼지 않되 ‘준비 중’으로)
const latest = fs.existsSync('release/latest.json') ? JSON.parse(fs.readFileSync('release/latest.json', 'utf8')) : null;
const shipped = latest?.version || version;
const exe = 'release/AirPDF-setup.exe';
const size = fs.existsSync(exe) ? `${(fs.statSync(exe).size / 1048576).toFixed(1)}MB` : '';
const entry = log.find(e => e.version === shipped) || log[0];
const donate = JSON.parse(fs.readFileSync('src/donate.json', 'utf8'));
const hasDonate = donate.links?.length > 0;
const donateSec = hasDonate ? `
  <section id="donate" class="sec">
    <div class="wrap narrow donate">
      <h2 class="title center">♥ 후원하기</h2>
      <p class="lead">${esc(donate.message)}</p>
      <div class="cta">${donate.links.map((l, i) => `<a class="pill${i ? ' ghost' : ''}" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join('')}</div>
    </div>
  </section>` : '';

const item = (e, i) => `
      <article class="news-item" id="v${esc(e.version)}">
        <header><h3>버전 ${esc(e.version)}</h3>${e.date ? `<time datetime="${esc(e.date)}">${esc(e.date)}</time>` : ''}${e.version === shipped ? '<span class="badge">최신</span>' : ''}</header>
        <ul>${e.items.map(t => `<li>${esc(t)}</li>`).join('')}</ul>
      </article>`;
const visible = log.filter(e => !latest || cmp(e.version, shipped) <= 0); // 아직 내놓지 않은 버전은 숨김
const head = visible.slice(0, 4), rest = visible.slice(4);
const news = `<div class="news">${head.map(item).join('')}
      ${rest.length ? `<details class="news-more"><summary>이전 소식 ${rest.length}개 더 보기</summary><div class="news">${rest.map(item).join('')}</div></details>` : ''}
    </div>`;

function cmp(a, b) { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; }

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
// 웹판
fs.cpSync('dist', path.join(out, 'app'), { recursive: true, filter: src => !src.includes(`${path.sep}fixtures`) });
// 홈페이지
let html = fs.readFileSync('site/index.html', 'utf8');
if (!size) html = html.replaceAll(' · {{SIZE}}', '');
html = html
  .replaceAll('{{VERSION}}', esc(shipped)).replaceAll('{{DATE}}', esc(entry?.date || ''))
  .replaceAll('{{SIZE}}', esc(size)).replaceAll('{{DOWNLOAD}}', DOWNLOAD).replaceAll('{{SITE}}', SITE)
  .replace('{{NEWS}}', news)
  .replace('{{DONATE}}', donateSec)
  .replace('{{DONATE_NAV}}', hasDonate ? '      <a href="#donate">후원</a>\n' : '')
  .replace('{{DONATE_FAQ}}', hasDonate ? ' 도움이 되었다면 <a href="#donate">후원</a>으로 응원해 주세요.' : '');
fs.writeFileSync(path.join(out, 'index.html'), html);
for (const f of ['site.css', 'site.js']) fs.copyFileSync(path.join('site', f), path.join(out, f));
for (const f of ['shot.jpg', 'shot-dark.jpg', 'shot-pages.jpg', 'shot-edit.jpg']) if (fs.existsSync(path.join('site', f))) fs.copyFileSync(path.join('site', f), path.join(out, f));
for (const f of ['logo.png', 'logo-dark.png', 'icon.png']) fs.copyFileSync(path.join('public', f), path.join(out, f));
// 업데이트 소식 피드 (Atom)
const feed = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Air PDF 업데이트 소식</title>
  <link href="${SITE}"/><link rel="self" href="${SITE}feed.xml"/>
  <id>${SITE}</id>
  <updated>${(visible[0]?.date || new Date().toISOString().slice(0, 10))}T00:00:00Z</updated>
${visible.slice(0, 20).map(e => `  <entry>
    <title>Air PDF ${esc(e.version)}</title>
    <link href="${SITE}#v${esc(e.version)}"/>
    <id>${SITE}#v${esc(e.version)}</id>
    <updated>${esc(e.date || '')}T00:00:00Z</updated>
    <content type="html">${esc('<ul>' + e.items.map(t => `<li>${esc(t)}</li>`).join('') + '</ul>')}</content>
  </entry>`).join('\n')}
</feed>
`;
fs.writeFileSync(path.join(out, 'feed.xml'), feed);
// 앱이 받아 가는 후원 설정 (링크만 바꿀 때 앱을 다시 내지 않아도 됨)
fs.writeFileSync(path.join(out, 'donate.json'), JSON.stringify({ message: donate.message, links: donate.links || [] }, null, 2) + '\n');
fs.writeFileSync(path.join(out, '.nojekyll'), '');
console.log(`_site/ → 홈페이지(버전 ${shipped}${size ? ', ' + size : ''}, 소식 ${visible.length}개) + 웹판 app/ + feed.xml`);
