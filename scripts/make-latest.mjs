// 자동 업데이트 안내(release/latest.json)를 만들고 설치 파일을 나눠 둔다
// 쓰는 법: node scripts/make-latest.mjs [--from <빌드 결과 폴더>]
//  - 보통은 GitHub Actions(release.yml의 publish)가 태그(v*)마다 부른다. --from 아래를 통째로 뒤져 파일을 찾는다.
//  - 바뀐 점은 src/changelog.json에서 읽는다 (이 버전 항목이 없으면 멈춘다).
//  - Windows: release/AirPDF_<버전>_x64-setup.exe(자동 업데이트용)와 release/AirPDF-setup.exe(고정 링크)를 git에 둔다
//  - macOS·Linux: 파일이 커서 git 대신 GitHub Release(v<버전>)에 고정 이름으로 올린다 → release-assets/
//      AirPDF-mac.dmg, AirPDF-mac.app.tar.gz(업데이트용), AirPDF-linux.AppImage, AirPDF-linux.deb
//  - 빌드에 없는 운영체제는 latest.json에서 빠진다 (그 운영체제 사용자는 다음 버전까지 기다림)
import fs from 'node:fs';
import path from 'node:path';

const REPO = 'Geek-ohmtech/air-pdf';
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const from = arg('--from', 'src-tauri/target');
const conf = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8'));
const v = conf.version;

const all = [];
const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!e.name.endsWith('.app') && !e.name.endsWith('.AppDir')) walk(p); } else all.push(p); } };
if (fs.existsSync(from)) walk(from);
// 이 버전 파일만 (지난 빌드가 남아 있어도 섞이지 않게)
const find = re => all.filter(p => re.test(path.basename(p))).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
const sig = f => f && fs.existsSync(f + '.sig') ? fs.readFileSync(f + '.sig', 'utf8').trim() : null;
const ve = v.replace(/\./g, '\\.');

const log = JSON.parse(fs.readFileSync('src/changelog.json', 'utf8'));
if (log[0]?.version !== v) { console.error(`src/changelog.json 맨 위에 ${v} 항목(변경사항)을 먼저 적으세요. (지금 맨 위: ${log[0]?.version})`); process.exit(1); }
// 몇 버전 건너뛴 사람도 그사이 변경사항을 볼 수 있게 최근 여러 버전을 함께 싣는다 (앱이 자기 버전 이후 것만 골라 보여 줌)
const notes = log.slice(0, 8).map(e => `## ${e.version}${e.date ? ` (${e.date})` : ''}\n` + e.items.map(t => `- ${t}`).join('\n')).join('\n\n');

const platforms = {};
const assets = 'release-assets';
fs.rmSync(assets, { recursive: true, force: true });
fs.mkdirSync(assets, { recursive: true });
fs.mkdirSync('release', { recursive: true });
const relUrl = name => `https://github.com/${REPO}/releases/download/v${v}/${name}`;
const dl = {}; // 홈페이지 내려받기 카드용: 링크와 크기
const put = (src, name) => { fs.copyFileSync(src, path.join(assets, name)); return relUrl(name); };
const note = (k, url, src) => { dl[k] = { url, size: fs.statSync(src).size }; };
const done = [];

// Windows (NSIS)
const exe = find(new RegExp(`^AirPDF_${ve}_x64-setup\\.exe$`));
if (!exe || !sig(exe)) { console.error(`Windows 설치 파일이나 서명(.sig)이 없습니다 (${from}). 서명 키를 넣고 빌드했는지 확인하세요.`); process.exit(1); }
{
  const name = path.basename(exe), signature = sig(exe);
  const url = `https://raw.githubusercontent.com/${REPO}/main/release/${name}`;
  platforms['windows-x86_64'] = platforms['windows-x86_64-nsis'] = { signature, url };
  for (const f of fs.readdirSync('release')) if (/^AirPDF_[\d.]+_x64-setup\.exe$/.test(f) && f !== name) { fs.rmSync(path.join('release', f)); console.log('지움:', f); }
  fs.copyFileSync(exe, path.join('release', name));
  fs.copyFileSync(exe, path.join('release', 'AirPDF-setup.exe'));
  put(exe, 'AirPDF-setup.exe');
  note('windows', `https://raw.githubusercontent.com/${REPO}/main/release/AirPDF-setup.exe`, exe);
  done.push('Windows');
}

// macOS (Intel·Apple 칩 한 파일)
const mac = find(/\.app\.tar\.gz$/), dmg = find(new RegExp(`^AirPDF_${ve}_.*\\.dmg$`));
if (mac && sig(mac) && dmg) {
  const entry = { signature: sig(mac), url: put(mac, 'AirPDF-mac.app.tar.gz') };
  platforms['darwin-aarch64'] = platforms['darwin-x86_64'] = entry;
  note('mac', put(dmg, 'AirPDF-mac.dmg'), dmg);
  done.push('macOS');
}

// Linux: AppImage는 스스로 바꿔 끼우고, deb로 깐 경우엔 deb로 업데이트한다
const appimage = find(new RegExp(`^AirPDF_${ve}_amd64\\.AppImage$`)), deb = find(new RegExp(`^AirPDF_${ve}_amd64\\.deb$`));
if (appimage && sig(appimage)) {
  const entry = { signature: sig(appimage), url: put(appimage, 'AirPDF-linux.AppImage') };
  note('appimage', entry.url, appimage);
  platforms['linux-x86_64'] = platforms['linux-x86_64-appimage'] = entry;
  done.push('Linux(AppImage)');
}
if (deb) {
  const url = put(deb, 'AirPDF-linux.deb');
  note('deb', url, deb);
  if (sig(deb)) platforms['linux-x86_64-deb'] = { signature: sig(deb), url };
  done.push('Linux(deb)');
}

const out = { version: v, notes, pub_date: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), platforms };
fs.writeFileSync('release/latest.json', JSON.stringify(out, null, 2) + '\n');
fs.copyFileSync('release/latest.json', path.join(assets, 'latest.json'));
fs.writeFileSync('release/downloads.json', JSON.stringify({ version: v, files: dl }, null, 2) + '\n');
// Release 본문: 이번 버전 변경사항 + 다운로드 안내
fs.writeFileSync('release-notes.md', [
  '### 변경사항',
  ...log[0].items.map(t => `- ${t}`), '',
  '### 다운로드',
  '- Windows: `AirPDF-setup.exe`',
  '- macOS (Apple 칩·Intel): `AirPDF-mac.dmg` — 처음 열 때 시스템 설정 → 개인정보 보호 및 보안 → "그래도 열기"',
  '- Linux: `AirPDF-linux.AppImage` (실행 권한 부여 후 실행) 또는 `AirPDF-linux.deb`',
  '', '설치 후에는 자동으로 업데이트됩니다.',
].join('\n') + '\n');
console.log(`latest.json ${v}: ${done.join(', ')}  →  release/, ${assets}/ (${fs.readdirSync(assets).join(', ')})`);
