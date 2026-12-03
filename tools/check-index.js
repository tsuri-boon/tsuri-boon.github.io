// Google にインデックス登録されているかを Search Console の URL 検査 API で調べる
//   使い方：リポジトリのルートで
//     node tools/check-index.js --key <サービスアカウントの鍵JSON> --out <結果のJSON>
//   - 対象は sitemap.xml の全URL（--url <URL> で1件だけ、--limit <数> で件数を絞れる）
//   - 結果のJSONがすでにあれば、未登録のページとまだ調べていないページだけを調べる
//     （登録済みのページは前回から30日たったものだけ確認し直す。--fresh で全部やり直す）
//   - 調べる順番は「まだ調べていないページ → 未登録のページ → 30日たった登録済みのページ」
//   - 鍵ファイルと結果はリポジトリに置かない（鍵はパスワードと同じ）
//   - 別のプロパティを調べるときは --site <プロパティ>（例：sc-domain:tsuriboon.com）と --sitemap <sitemap.xml のパス>
//   - API の上限は 1日2,000件・1分600件。念のため1件ずつ少し間を空けて送る
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const SITE = process.argv.includes('--site') ? process.argv[process.argv.indexOf('--site') + 1] : 'sc-domain:tsuriboon.com';
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const KEY = arg('--key') || process.env.GSC_KEY;
const OUT = arg('--out');
if (!KEY || !OUT) {
  console.error('使い方: node tools/check-index.js --key <鍵JSON> --out <結果JSON> [--url <URL>] [--limit <数>] [--fresh]');
  process.exit(1);
}

// サービスアカウントの鍵でアクセストークンをもらう
async function token() {
  const key = JSON.parse(fs.readFileSync(KEY, 'utf8'));
  const now = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: key.client_email, scope: 'https://www.googleapis.com/auth/webmasters.readonly',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(key.private_key).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
  });
  const j = await res.json();
  if (!j.access_token) throw new Error('トークンを取得できませんでした: ' + JSON.stringify(j));
  return j.access_token;
}

async function inspect(tok, url) {
  const res = await fetch('https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', {
    method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inspectionUrl: url, siteUrl: SITE, languageCode: 'ja' }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(j.error || j)}`);
  const r = (j.inspectionResult || {}).indexStatusResult || {};
  return {
    verdict: r.verdict || '',               // PASS = 登録済み
    coverageState: r.coverageState || '',   // 「送信して登録されました」「クロール済み - インデックス未登録」など
    indexingState: r.indexingState || '',
    lastCrawlTime: r.lastCrawlTime || '',
    pageFetchState: r.pageFetchState || '',
    googleCanonical: r.googleCanonical || '',
    userCanonical: r.userCanonical || '',
  };
}

(async () => {
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
  let urls = arg('--url') ? [arg('--url')]
    : [...fs.readFileSync(arg('--sitemap') || path.join(ROOT, 'sitemap.xml'), 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  const out = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
  if (!process.argv.includes('--fresh')) {
    const days = d => (Date.parse(today) - Date.parse(d)) / 864e5;
    const order = u => { const r = out[u]; return !r ? 0 : r.verdict !== 'PASS' ? 1 : 2; };
    urls = urls.filter(u => {
      const r = out[u];
      if (!r) return true;
      if (r.checkedAt === today) return false;
      return r.verdict !== 'PASS' || days(r.checkedAt) >= 30;
    }).sort((a, b) => order(a) - order(b));
  }
  // --newest：作成日（初めてコミットした日）の新しい順に調べる
  if (process.argv.includes('--newest')) {
    const born = {};
    const log = require('child_process').execSync('git log --diff-filter=A --name-only --format=@%as', { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
    let d = '';
    for (const line of log.split('\n')) {
      if (line.startsWith('@')) d = line.slice(1);
      else if (line && !born[line]) born[line] = d; // 新しい順に読むので、消して足し直したファイルは最新の追加日になる
    }
    const fileOf = u => (u.replace(/^https:\/\/[^/]+\//, '') || 'index.html').replace(/\/$/, '/index.html');
    urls.sort((a, b) => (born[fileOf(b)] || '').localeCompare(born[fileOf(a)] || ''));
  }
  if (arg('--limit')) urls = urls.slice(0, Number(arg('--limit')));
  console.log(`チェックするURL: ${urls.length}件`);
  let tok = await token();
  let n = 0;
  for (const u of urls) {
    try {
      try {
        out[u] = { ...(await inspect(tok, u)), checkedAt: today };
      } catch (e) {
        if (!/^401 /.test(e.message)) throw e;
        tok = await token(); // アクセストークンは1時間で切れるので、切れたら取り直してもう一度
        out[u] = { ...(await inspect(tok, u)), checkedAt: today };
      }
    } catch (e) {
      console.error('失敗:', u, e.message);
      if (/429|RESOURCE_EXHAUSTED/.test(e.message)) { console.error('APIの上限に達したので止めます。明日また実行してください。'); break; }
      continue;
    }
    n++;
    if (n % 25 === 0) { fs.writeFileSync(OUT, JSON.stringify(out, null, 1)); console.log(`${n}件 完了`); }
    await new Promise(r => setTimeout(r, 300));
  }
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  const all = Object.values(out);
  console.log(`今回 ${n}件チェック。登録済み ${all.filter(x => x.verdict === 'PASS').length}件／記録 ${all.length}件 → ${OUT}`);
})().catch(e => { console.error(e.message); process.exit(1); });
