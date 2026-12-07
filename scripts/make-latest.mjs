// 자동 업데이트 안내(release/latest.json)를 만들고 설치 파일을 release/에 올린다
// 쓰는 법: node scripts/make-latest.mjs
//  - 앞서 서명 키(TAURI_SIGNING_PRIVATE_KEY)로 Windows 설치 파일을 빌드해 .exe와 .sig가 있어야 한다.
//  - 바뀐 점은 src/changelog.json에서 읽는다 (이 버전 항목이 없으면 멈춘다).
//  - release/AirPDF_<버전>_x64-setup.exe : 자동 업데이트가 받는 파일 (버전마다 이름이 달라 캐시가 섞이지 않음)
//  - release/AirPDF-setup.exe            : 고정 다운로드 링크용 (항상 최신, 내용이 같아 git 용량은 늘지 않음)
import fs from 'node:fs';
import path from 'node:path';
const conf = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8'));
const v = conf.version, exe = `AirPDF_${v}_x64-setup.exe`;
const dir = ['src-tauri/target/x86_64-pc-windows-gnu/release/bundle/nsis', 'src-tauri/target/release/bundle/nsis'].find(d => fs.existsSync(path.join(d, exe + '.sig')));
if (!dir) { console.error(`서명 파일(${exe}.sig)이 없습니다. 서명 키를 넣고 먼저 빌드하세요.`); process.exit(1); }
const signature = fs.readFileSync(path.join(dir, exe + '.sig'), 'utf8').trim();

const log = JSON.parse(fs.readFileSync('src/changelog.json', 'utf8'));
if (log[0]?.version !== v) { console.error(`src/changelog.json 맨 위에 ${v} 항목(바뀐 점)을 먼저 적으세요. (지금 맨 위: ${log[0]?.version})`); process.exit(1); }
// 몇 버전 건너뛴 사람도 그사이 바뀐 점을 볼 수 있게 최근 여러 버전을 함께 싣는다 (앱이 자기 버전 이후 것만 골라 보여 줌)
const notes = log.slice(0, 8).map(e => `## ${e.version}${e.date ? ` (${e.date})` : ''}\n` + e.items.map(t => `- ${t}`).join('\n')).join('\n\n');

const url = `https://raw.githubusercontent.com/Geek-ohmtech/air-pdf/main/release/${exe}`;
const out = {
  version: v, notes,
  pub_date: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  platforms: { 'windows-x86_64': { signature, url }, 'windows-x86_64-nsis': { signature, url } },
};
fs.mkdirSync('release', { recursive: true });
for (const f of fs.readdirSync('release')) if (/^AirPDF_[\d.]+_x64-setup\.exe$/.test(f) && f !== exe) { fs.rmSync(path.join('release', f)); console.log('지움:', f); }
fs.copyFileSync(path.join(dir, exe), path.join('release', exe));
fs.copyFileSync(path.join(dir, exe), path.join('release', 'AirPDF-setup.exe'));
fs.writeFileSync('release/latest.json', JSON.stringify(out, null, 2) + '\n');
console.log(`release/ → ${exe}, AirPDF-setup.exe, latest.json (${v})`);
