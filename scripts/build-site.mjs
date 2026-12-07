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
const mb = n => `${(n / 1048576).toFixed(1)}MB`;
// 운영체제별 내려받기 (release.yml이 만든 release/downloads.json. 없으면 Windows만)
const dlConf = fs.existsSync('release/downloads.json') ? JSON.parse(fs.readFileSync('release/downloads.json', 'utf8')).files : {};
if (!dlConf.windows && fs.existsSync(exe)) dlConf.windows = { url: DOWNLOAD, size: fs.statSync(exe).size };
const size = dlConf.windows ? mb(dlConf.windows.size) : '';
const ICON = {
  windows: '<path stroke="url(#g1)" d="M7 11l15-2v14H7zM26 8.5 41 6v17H26zM7 26h15v14L7 38zM26 26h15v17l-15-2.5z"/>',
  mac: '<rect stroke="url(#g1)" x="6" y="9" width="36" height="24" rx="3"/><path stroke="url(#g2)" d="M17 40h14M24 33v7"/>',
  linux: '<rect stroke="url(#g3)" x="6" y="8" width="36" height="32" rx="4"/><path stroke="url(#g3)" d="m14 19 6 5-6 5M24 31h10"/>',
  web: '<circle stroke="url(#g3)" cx="24" cy="24" r="17"/><path stroke="url(#g3)" d="M7 24h34M24 7c5 4.7 7.5 10.3 7.5 17S29 36.3 24 41c-5-4.7-7.5-10.3-7.5-17S19 11.7 24 7Z"/>',
};
const card = (ico, title, text, btns, fine) => `        <div class="dl-card reveal">
          <svg class="ico" viewBox="0 0 48 48" aria-hidden="true">${ICON[ico]}</svg>
          <h3>${title}</h3>
          <p>${text}</p>
          <div class="dl-btns">${btns}</div>
          <p class="fine">${fine}</p>
        </div>`;
const D = dlConf;
const cards = [
  D.windows && card('windows', 'Windows', `Windows 10 / 11 · ${mb(D.windows.size)}<br>한 번 설치하면 자동으로 최신 버전.`, `<a class="pill" href="${esc(D.windows.url)}" data-dl>무료 다운로드</a>`, `버전 ${esc(shipped)}`),
  D.mac && card('mac', 'macOS', `macOS 11 이상 · Apple 칩·Intel · ${mb(D.mac.size)}<br>내려받아 응용 프로그램으로 끌어 넣기.`, `<a class="pill" href="${esc(D.mac.url)}" data-dl>무료 다운로드</a>`, `<a href="#mac-first">처음 열 때 안내 ›</a>`),
  (D.appimage || D.deb) && card('linux', 'Linux', `Ubuntu 22.04+ · Debian 12+ 등 x86_64<br>AppImage는 설치 없이 바로 실행.`, [D.appimage && `<a class="pill" href="${esc(D.appimage.url)}" data-dl>AppImage · ${mb(D.appimage.size)}</a>`, D.deb && `<a class="pill ghost" href="${esc(D.deb.url)}" data-dl>.deb · ${mb(D.deb.size)}</a>`].filter(Boolean).join(''), `<a href="#linux-first">실행 방법 ›</a>`),
  card('web', '웹', `태블릿·다른 사람 컴퓨터 어디서나<br>설치 없이 브라우저에서.`, `<a class="pill ghost" href="app/">웹에서 열기</a>`, '항상 최신'),
].filter(Boolean);
const qa = (id, q, a) => `      <details class="qa narrowbox reveal"${id ? ` id="${id}"` : ''}>
        <summary>${q}</summary>
        <p>${a}</p>
      </details>`;
const dlCards = `      <div class="dl n${cards.length}">
${cards.join('\n')}
      </div>
${[
  D.windows && qa('', '설치할 때 “Windows의 PC 보호” 창이 뜨면?', '아직 마이크로소프트 코드 서명 인증서가 없는 새 프로그램이라 처음 한 번 뜨는 안내입니다. <b>추가 정보 → 실행</b>을 누르면 설치됩니다.'),
  D.mac && qa('mac-first', 'Mac에서 “확인할 수 없음” 창이 뜨면?', '아직 Apple 공증을 받지 않은 새 프로그램이라 처음 한 번 뜨는 안내입니다. <b>완료</b>를 누른 뒤 <b>시스템 설정 → 개인정보 보호 및 보안</b> 맨 아래의 <b>그래도 열기</b>를 누르세요. 한 번만 하면 다음부터는 그냥 열립니다.'),
  (D.appimage || D.deb) && qa('linux-first', 'Linux에서는 어떻게 실행하나요?', '<b>AppImage</b>: 파일 속성에서 “실행 허용”을 켜거나 <code>chmod +x AirPDF-linux.AppImage</code> 한 뒤 두 번 누르면 됩니다. <b>.deb</b>: <code>sudo apt install ./AirPDF-linux.deb</code> — 프로그램 목록에 생기고 PDF 열기 프로그램으로 고를 수 있습니다. 둘 다 자동 업데이트됩니다.'),
].filter(Boolean).join('\n')}`;
const OSES = [D.windows && 'Windows', D.mac && 'macOS', (D.appimage || D.deb) && 'Linux'].filter(Boolean).join(' · ') || 'Windows';
// 첫 화면 단추: 방문자 운영체제에 맞는 파일로 바꿔 준다 (site.js)
const osCta = [D.mac && ` data-mac="${esc(D.mac.url)}"`, D.appimage && ` data-linux="${esc(D.appimage.url)}"`].filter(Boolean).join('');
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
  .replace('{{DL_CARDS}}', dlCards).replace('{{OSES}}', OSES).replace('{{OS_CTA_DATA}}', osCta)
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
