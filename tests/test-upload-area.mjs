import { chromium } from 'playwright';

// 上傳的資料夾要照「照片自己記的案場」，不是設定頁現在設的那個。
//
// 真實情境：兩個案場離得近，拍完 A 場直接換 B 場，中間沒空上傳。
// 相簿裡於是同時躺著兩場的照片。舊版用當下設定決定資料夾，等於把 A 場
// 的照片全倒進 B 場；而且傳完就標成已上傳不會再傳，錯了也看不出來。
//
// 這支測試的重點不是「程式有沒有讀對欄位」，是去數實際發出的上傳請求裡
// path 是什麼——介面寫對、底下傳錯的話，這裡才抓得到。
const URL = process.env.TEST_URL || 'http://127.0.0.1:8088/photo-checklist.html';
let pass = 0, fail = 0;
const ok = (n, c, extra = '') => { c ? (pass++, console.log('  PASS ' + n)) : (fail++, console.log('  FAIL ' + n + (extra ? ' :: ' + extra : ''))); };

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--no-sandbox'] });

async function open() {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, permissions: ['camera'], isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [], ups = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.route('**/fake-nas**', async route => {
    const req = route.request();
    const u = req.url();
    const cgi = decodeURIComponent((/_cgi=([^&]+)/.exec(u) || [])[1] || '');
    const json = (o) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (cgi === 'auth.cgi') return json({ success: true, data: { sid: 'S' } });
    if (cgi === 'query.cgi') return json({ success: true, data: {
      'SYNO.FileStation.List': { maxVersion: 2 },
      'SYNO.FileStation.Download': { maxVersion: 2 },
      'SYNO.FileStation.Upload': { maxVersion: 2 } } });
    if (cgi !== 'entry.cgi') return json({ success: true });
    // 上傳是 multipart，從 raw body 裡把 path 和檔名挖出來
    const body = req.postData() || '';
    if (/SYNO\.FileStation\.Upload/.test(body)) {
      const path = (/name="path"\r?\n\r?\n([^\r\n]*)/.exec(body) || [])[1] || '';
      const fn = (/name="file";\s*filename="([^"]*)"/.exec(body) || [])[1] || '';
      ups.push({ path, file: fn });
    }
    return json({ success: true });
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  /* 這幾支測試跑的是直式視窗，但拍照頁從 2026-12-08 起直式會被擋住。
     這裡按掉遮罩（等同使用者按「仍要直式拍攝」），讓測試專注在自己要驗的
     東西上。遮罩本身另有 test-edit-rotate.mjs 在驗。 */
  await page.evaluate(() => window.__pv._setRotSkip(true));
  await page.evaluate(() => window.__pv._setNasUrl('/fake-nas.php'));
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  await page.fill('#nUser', 'u'); await page.fill('#nPass', 'p');
  await page.click('#btnNasSave'); await page.waitForTimeout(400);
  return { ctx, page, errors, ups };
}

// 在指定案場／維運內容下拍一張
async function shootAt(page, area, work, item) {
  await page.evaluate(([a, w, it]) => {
    window.__pv.set.area = a;
    if (w != null) window.__pv.set.work = w;
    window.__pv._fill();
    if (it) window.__pv.setCur(it);
  }, [area, work === undefined ? null : work, item || null]);
  await page.click('.tab[data-p="pShoot"]'); await page.waitForTimeout(250);
  await page.click('#shutter'); await page.waitForTimeout(700);
}
// 日期段是民國年 yyymmdd（年份補 3 位），例如 2026-12-04 → 1151204
const roc = (d) => { const p = n => String(n).padStart(2, '0');
  return String(d.getFullYear() - 1911).padStart(3, '0')
       + p(d.getMonth() + 1) + p(d.getDate()); };
const today = roc(new Date());

console.log('\n── 1. 資料夾名稱＝維運區域_維運內容_日期 ──');
{
  const { ctx, page, errors } = await open();
  const r = await page.evaluate(() => ({
    full: window.__pv._folderName('甲案場', '例行維護保養', '2026-03-07T08:30:00Z'),
    noArea: window.__pv._folderName('', '例行維護保養', '2026-03-07T08:30:00Z'),
    noWork: window.__pv._folderName('甲案場', '', '2026-03-07T08:30:00Z'),
    neither: window.__pv._folderName('', '', '2026-03-07T08:30:00Z'),
    badTime: window.__pv._folderName('甲案場', '例行維護保養', undefined),
    // 月、日都要補零
    pad: window.__pv._fmtDay('2026-01-05T00:00:00'),
    // 民國年換算與 3 位補零
    y2026: window.__pv._fmtDay('2026-12-04T00:00:00'),
    y2011: window.__pv._fmtDay('2011-06-30T00:00:00'),   // 民國 100
    y2010: window.__pv._fmtDay('2010-06-30T00:00:00'),   // 民國 99 → 099
    y1912: window.__pv._fmtDay('1912-06-30T00:00:00'),   // 民國 1  → 001
    y1900: window.__pv._fmtDay('1900-06-30T00:00:00'),   // 民國前，當壞時間
    // 破片流程的檔案自己帶 dest，不受這套規則影響
    dest: window.__pv._destOf({ dest: '/暘勤/98 破片管理/某場/0001' }),
    byRec: window.__pv._destOf({ area: '丙案場', work: '定期檢測',
                                 time: '2026-03-07T08:30:00Z' })
  }));
  Object.keys(r).forEach(k => console.log(`     ${k.padEnd(8)} ${r[k]}`));

  ok('三段都在，用底線相接', r.full === '甲案場_例行維護保養_1150307', r.full);
  ok('沒區域→未設定區域', r.noArea === '未設定區域_例行維護保養_1150307', r.noArea);
  ok('沒內容→未設定內容', r.noWork === '甲案場_未設定內容_1150307', r.noWork);
  ok('兩段都沒有也還是三段（格式固定）',
     r.neither === '未設定區域_未設定內容_1150307', r.neither);
  ok('壞掉的時間戳不會生出 NaN 資料夾', /_未知日期$/.test(r.badTime), r.badTime);
  ok('月日補零', r.pad === '1150105', r.pad);

  /* 民國年＝西元−1911。年份固定補到 3 位：NAS 上的資料夾是照字串排序的，
     寬度不固定排出來就亂了（99 會排在 100 後面）。 */
  ok('2026 → 民國 115', r.y2026 === '1151204', r.y2026);
  ok('2011 → 民國 100', r.y2011 === '1000630', r.y2011);
  ok('2010 → 民國 099（補 3 位）', r.y2010 === '0990630', r.y2010);
  ok('1912 → 民國 001', r.y1912 === '0010630', r.y1912);
  ok('民國前的時間當壞時間處理，不要生出負數', r.y1900 === '未知日期', r.y1900);
  ok('每一段都是 7 碼，寬度固定排序才對',
     [r.y2026, r.y2011, r.y2010, r.y1912, r.pad].every(x => x.length === 7),
     JSON.stringify([r.y2026, r.y2011, r.y2010, r.y1912, r.pad]));
  ok('照字串排序＝照時間排序',
     [r.y1912, r.y2010, r.y2011, r.y2026].join() ===
     [r.y2026, r.y2011, r.y2010, r.y1912].sort().join(),
     JSON.stringify([r.y1912, r.y2010, r.y2011, r.y2026]));
  ok('破片的 dest 優先，不被這套規則蓋掉',
     r.dest === '/暘勤/98 破片管理/某場/0001', r.dest);
  ok('一般照片照自己記的三段', /\/丙案場_定期檢測_1150307$/.test(r.byRec), r.byRec);
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 2. 兩場混在相簿裡，一起上傳要各回各家 ──');
{
  const { ctx, page, errors, ups } = await open();
  // 甲場拍 2 張、乙場拍 1 張，都還沒傳
  await shootAt(page, '甲案場', '例行維護保養');
  await shootAt(page, '甲案場', '例行維護保養');
  await shootAt(page, '乙案場', '定期檢測');
  // 設定停在乙案場（這就是舊版會出錯的條件）
  const n = await page.evaluate(() => window.__pv.photos.map(p => p.area));
  console.log('     相簿裡的案場：' + JSON.stringify(n));
  ok('相簿裡真的有兩場', n.filter(x => x === '甲案場').length === 2
     && n.filter(x => x === '乙案場').length === 1, JSON.stringify(n));

  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(300);
  await page.click('#btnSelAll'); await page.waitForTimeout(300);
  await page.click('#btnUpload'); await page.waitForTimeout(3500);

  console.log('     實際上傳的 path：');
  ups.forEach(u => console.log('       ' + u.path + '  ←  ' + u.file));
  const toA = ups.filter(u => u.path.endsWith(`/甲案場_例行維護保養_${today}`)).length;
  const toB = ups.filter(u => u.path.endsWith(`/乙案場_定期檢測_${today}`)).length;
  ok('甲案場的 2 張進甲案場資料夾', toA === 2, String(toA));
  ok('乙案場的 1 張進乙案場資料夾', toB === 1, String(toB));
  ok('沒有任何一張被倒進設定頁當下那一場', toB === 1 && toA === 2,
     JSON.stringify(ups.map(u => u.path)));
  ok('總共只傳 3 張', ups.length === 3, String(ups.length));

  const txt = await page.textContent('#actState');
  console.log('     ' + txt.trim().replace(/\s+/g, ' ').slice(0, 110));
  ok('訊息把兩個資料夾都列出來', /甲案場/.test(txt) && /乙案場/.test(txt), txt.slice(0, 120));
  ok('訊息說各幾張', /2 張/.test(txt) && /1 張/.test(txt), txt.slice(0, 120));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 3. 按下去之前就看得出會傳到幾個資料夾 ──');
{
  const { ctx, page } = await open();
  await shootAt(page, '甲案場', '例行維護保養');
  await shootAt(page, '乙案場', '定期檢測');
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(300);

  // 只選一張：同一場，不必囉嗦
  await page.click('#btnSelNone'); await page.waitForTimeout(200);
  await page.click('.thumb'); await page.waitForTimeout(300);
  ok('只選一場時不顯示提示', await page.isHidden('#destNote'));

  await page.click('#btnSelAll'); await page.waitForTimeout(300);
  ok('選到跨案場就跳出提示', await page.isVisible('#destNote'));
  const d = await page.textContent('#destNote');
  console.log('     ' + d.trim().replace(/\s+/g, ' ').slice(0, 110));
  ok('說有 2 個資料夾', /2 個不同的資料夾/.test(d), d.slice(0, 80));
  ok('兩場都列出來', /甲案場/.test(d) && /乙案場/.test(d), d.slice(0, 110));
  ok('講清楚不受設定頁影響', /不受設定頁/.test(d), d.slice(0, 110));
  await ctx.close();
}

console.log('\n── 4. 縮圖上看得出是哪一場 ──');
{
  const { ctx, page } = await open();
  await shootAt(page, '甲案場', '例行維護保養');
  await shootAt(page, '', '');      // 維運區域和內容都沒填就拍
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  const caps = await page.evaluate(() =>
    [...document.querySelectorAll('.thumb .cap b')].map(b => ({
      t: b.textContent, none: b.classList.contains('none') })));
  console.log('     ' + JSON.stringify(caps));
  ok('有案場的縮圖寫出案場名', caps.some(c => c.t === '甲案場' && !c.none), JSON.stringify(caps));
  ok('沒案場的縮圖標成未設定區域', caps.some(c => c.t === '未設定區域' && c.none), JSON.stringify(caps));
  await ctx.close();
}

console.log('\n── 5. 沒填維運區域不再擋住整個上傳 ──');
{
  // 舊版：設定頁的維運區域空白就整批拒絕上傳。
  // 現在每張照片自己帶案場，空白設定不該影響已經有案場的照片。
  const { ctx, page, ups } = await open();
  await shootAt(page, '甲案場', '例行維護保養');
  await page.evaluate(() => { window.__pv.set.area = ''; window.__pv._fill(); });
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(300);
  await page.click('#btnSelAll'); await page.waitForTimeout(300);
  await page.click('#btnUpload'); await page.waitForTimeout(3000);
  console.log('     ' + JSON.stringify(ups.map(u => u.path)));
  ok('照片還是傳出去了', ups.length === 1, String(ups.length));
  ok('而且進的是甲案場那一組',
     (ups[0] || {}).path === `/暘勤/99 維運上傳照片/甲案場_例行維護保養_${today}`,
     JSON.stringify(ups));
  const txt = await page.textContent('#actState');
  ok('沒有再叫人去填第 2 區', !/還沒填維運區域/.test(txt), txt.slice(0, 90));
  await ctx.close();
}

console.log('\n── 6. 昨天沒傳完的照片，今天傳要進昨天的資料夾 ──');
{
  /* 這是日期那一段真正要擋的事：收工時沒傳完，隔天開 App 一次傳。
     用「今天」會把昨天的工作歸到今天那一天，而且傳完就標成已上傳
     不會再傳，事後看不出來。 */
  const { ctx, page, ups } = await open();
  await shootAt(page, '甲案場', '例行維護保養');   // 這張當作「昨天拍的」
  await shootAt(page, '甲案場', '例行維護保養');   // 這張是今天的

  const backISO = await page.evaluate(() => {
    const d = new Date(Date.now() - 86400000);
    window.__pv.photos[0].time = d.toISOString();
    return d.toISOString();
  });
  const back = roc(new Date(backISO));
  console.log('     昨天 = ' + back + '　今天 = ' + today);

  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(300);
  await page.click('#btnSelAll'); await page.waitForTimeout(300);
  const d = await page.textContent('#destNote');
  console.log('     ' + d.trim().replace(/\s+/g, ' ').slice(0, 130));
  ok('按上傳前就看得出是兩個資料夾', /2 個不同的資料夾/.test(d), d.slice(0, 80));

  await page.click('#btnUpload'); await page.waitForTimeout(3000);
  console.log('     ' + JSON.stringify(ups.map(u => u.path)));
  ok('昨天那張進昨天的資料夾',
     ups.some(u => u.path.endsWith(`/甲案場_例行維護保養_${back}`)),
     JSON.stringify(ups.map(u => u.path)));
  ok('今天那張進今天的資料夾',
     ups.some(u => u.path.endsWith(`/甲案場_例行維護保養_${today}`)),
     JSON.stringify(ups.map(u => u.path)));
  ok('沒有把兩張併到同一天', new Set(ups.map(u => u.path)).size === 2,
     JSON.stringify(ups.map(u => u.path)));
  await ctx.close();
}

console.log('\n── 7. 同一天同一場，換了維運內容也要分開 ──');
{
  const { ctx, page, ups } = await open();
  await shootAt(page, '甲案場', '例行維護保養');
  await shootAt(page, '甲案場', '故障排除');
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(300);
  await page.click('#btnSelAll'); await page.waitForTimeout(300);
  await page.click('#btnUpload'); await page.waitForTimeout(3000);
  console.log('     ' + JSON.stringify(ups.map(u => u.path)));
  ok('例行維護保養自己一個資料夾',
     ups.some(u => u.path.endsWith(`/甲案場_例行維護保養_${today}`)), JSON.stringify(ups));
  ok('故障排除自己一個資料夾',
     ups.some(u => u.path.endsWith(`/甲案場_故障排除_${today}`)), JSON.stringify(ups));
  ok('兩個不同的資料夾', new Set(ups.map(u => u.path)).size === 2, JSON.stringify(ups));
  await ctx.close();
}

console.log('\n── 8. 設定頁的路徑預覽 ──');
{
  const { ctx, page } = await open();
  await page.evaluate(() => {
    window.__pv.set.area = '甲案場'; window.__pv.set.work = '例行維護保養';
    window.__pv._fill();
  });
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  let prev = await page.textContent('#pathPreview');
  console.log('     ' + prev.trim());
  ok('預覽顯示完整三段＋今天',
     prev.trim() === `/暘勤/99 維運上傳照片/甲案場_例行維護保養_${today}/`, prev);
  ok('都填了就不出現補填提醒', await page.isHidden('#pathMiss'));

  // 沒填的那幾段要照實顯示成預設字，不要把整個路徑藏起來——
  // 看不到實際名稱的話，填錯了也不會發現
  await page.fill('#sArea', ''); await page.waitForTimeout(300);
  prev = await page.textContent('#pathPreview');
  const miss = await page.textContent('#pathMiss');
  console.log('     ' + prev.trim() + '　｜　' + miss.trim());
  ok('沒填區域時預覽仍是完整路徑',
     prev.trim() === `/暘勤/99 維運上傳照片/未設定區域_例行維護保養_${today}/`, prev);
  ok('提醒指名是哪一欄沒填', /維運區域/.test(miss), miss);
  await ctx.close();
}

console.log('\n════════════════════════');
console.log(`  通過 ${pass} / 失敗 ${fail}`);
console.log('════════════════════════');
await browser.close();
process.exit(fail ? 1 : 0);
