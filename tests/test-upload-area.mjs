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

console.log('\n── 9. 標成已上傳不可以重寫照片記錄 ──');
{
  /* 根因修補。

     WebKit Bug 240216：blob 存進 IndexedDB、頁面重載、再用同一個 key 存回去
     之後，size 看起來正常但讀不出內容。使用者 2026-12-09 就踩到——改照片時
     跳 An error occured reading the Blob argument to createImageBitmap。
     https://bugs.webkit.org/show_bug.cgi?id=240216

     觸發點就是上傳成功後的 `p.uploaded=true; dbPut(p)`：只是要記一個布林值，
     卻把整筆（含幾 MB 的照片 blob）用同一個 key 重寫一次。

     所以把 uploaded 搬去另一個 store。這一節直接數「photos 這個 store 被
     put 了幾次」——這才是真正要守的不變量。看 p.uploaded 有沒有變成 true
     是不夠的：那兩種寫法都會過。 */
  const { ctx, page, errors } = await open();
  await page.addInitScript(() => {
    /* 攔 IDBObjectStore.prototype.put，分別數 photos 和其他 store。
       要在 addInitScript 裡攔，App 的程式碼才會用到被包過的版本。 */
    window.__puts = { photos: 0, other: 0 };
    const orig = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function () {
      if (this.name === 'photos') window.__puts.photos++;
      else window.__puts.other++;
      return orig.apply(this, arguments);
    };
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  await page.evaluate(() => window.__pv._setRotSkip(true));
  await page.evaluate(() => window.__pv._setNasUrl('/fake-nas.php'));

  await shootAt(page, '甲案場', '例行維護保養', '模組');
  const id = await page.evaluate(() => window.__pv.photos[0].id);
  const base = await page.evaluate(() => ({ ...window.__puts }));

  await page.evaluate((i) => window.__pv._markUploaded(i), id);
  await page.waitForTimeout(600);

  const after = await page.evaluate(() => ({ ...window.__puts }));
  console.log(`     標記前 ${JSON.stringify(base)}　標記後 ${JSON.stringify(after)}`);

  ok('標成已上傳沒有重寫 photos（這是根因）',
     after.photos === base.photos,
     JSON.stringify({ before: base.photos, after: after.photos }));
  ok('旗標寫到別的 store 去了', after.other > base.other,
     JSON.stringify({ before: base.other, after: after.other }));
  ok('畫面上仍然看得出已上傳',
     (await page.evaluate(() => window.__pv.photos[0].uploaded)) === true);

  /* 重載之後還要記得——旗標如果只活在記憶體，關掉 App 就全忘了，
     等於每張照片都會被重傳一次。 */
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  /* reload 會把直式遮罩叫回來，不按掉的話後面每個 click 都會被它吃掉。
     open() 裡按過一次，但那是上一個頁面生命週期的事。 */
  await page.evaluate(() => window.__pv._setRotSkip(true));
  await page.evaluate(() => window.__pv._setNasUrl('/fake-nas.php'));
  ok('重載之後還記得已上傳',
     (await page.evaluate(() => window.__pv.photos[0].uploaded)) === true,
     String(await page.evaluate(() => window.__pv.photos[0].uploaded)));

  /* 照片真的改了（重蓋浮水印）就必須寫 photos——那是內容變了，不是旗標。
     這一條是防止修過頭：把 dbPut 整個拔掉也會讓上面那幾條過。

     已上傳的照片不給改（renderGrid 只對沒上傳的放 ✎），所以另外拍一張來驗。 */
  await shootAt(page, '甲案場', '例行維護保養', '模組');
  const b2 = await page.evaluate(() => ({ ...window.__puts }));
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  ok('已上傳的那張沒有 ✎（只有新拍的那張有）',
     (await page.locator('.thumb .edit').count()) === 1,
     String(await page.locator('.thumb .edit').count()));
  await page.click('.thumb .edit'); await page.waitForTimeout(400);
  await page.selectOption('#edItem', '逆變器'); await page.waitForTimeout(150);
  await page.click('#btnEdSave');
  await page.waitForFunction(() => !document.getElementById('edit').classList.contains('on'),
    null, { timeout: 15000 });
  await page.waitForTimeout(400);
  const a2 = await page.evaluate(() => ({ ...window.__puts }));
  ok('重蓋浮水印仍然要寫 photos（內容真的變了）', a2.photos > b2.photos,
     JSON.stringify({ before: b2.photos, after: a2.photos }));
  /* 改別張不可以把已上傳那張的旗標弄掉。dbPut 會 stripFlags，萬一寫錯成
     「連 flags 一起清掉」，這條會紅。 */
  ok('改完別張之後，已上傳那張的旗標還在',
     (await page.evaluate((i) => window.__pv._uploadedFlag(i), id)) === true);

  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 10. 舊照片（旗標還在記錄裡）要照樣認得 ──');
{
  /* 搬 store 不可以把已經拍好的照片弄成「沒傳過」——那會害使用者重傳一輪，
     而且看不出哪些是重複的。

     舊記錄的 uploaded 寫在照片記錄裡面。這裡刻意不做「搬移寫入」：
     要把舊記錄改寫成新格式，就得把整筆（含 blob）重寫一次，正是這次要
     消滅的動作。所以改成「讀的時候當備援」——舊資料一個位元組都不動。 */
  const { ctx, page, errors } = await open();

  // 直接塞一筆舊格式的記錄：uploaded 在照片記錄裡，flags 裡什麼都沒有
  const id = await page.evaluate(async () => {
    const db = await new Promise((res, rej) => {
      const q = indexedDB.open('pvshoot');
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    });
    const blob = await new Promise(r => {
      const c = document.createElement('canvas'); c.width = c.height = 8;
      const x = c.getContext('2d'); x.fillStyle = '#123'; x.fillRect(0, 0, 8, 8);
      c.toBlob(r, 'image/jpeg', 0.8);
    });
    return await new Promise((res, rej) => {
      const t = db.transaction('photos', 'readwrite');
      const r = t.objectStore('photos').add({
        item: '模組', area: '舊案場', work: '例行維護保養',
        time: new Date().toISOString(), blob: blob, uploaded: true });
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  await page.evaluate(() => window.__pv._setRotSkip(true));

  const seen = await page.evaluate((i) => {
    const p = window.__pv.photos.filter(x => x.id === i)[0];
    return p ? { found: true, uploaded: p.uploaded, area: p.area } : { found: false };
  }, id);
  console.log('     舊記錄讀回來：' + JSON.stringify(seen));
  ok('舊記錄讀得到', seen.found === true, JSON.stringify(seen));
  ok('舊記錄仍然算已上傳（不會害使用者重傳）', seen.uploaded === true,
     JSON.stringify(seen));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 11. 刪照片要把旗標一起刪掉 ──');
{
  /* id 是 autoIncrement，刪掉之後新照片不會馬上重用同一個 id，但留著孤兒
     旗標沒有好處，而且萬一將來改了 id 配法，新照片會莫名變成「已上傳」。 */
  const { ctx, page, errors } = await open();
  await shootAt(page, '甲案場', '例行維護保養', '模組');
  const id = await page.evaluate(() => window.__pv.photos[0].id);
  await page.evaluate((i) => window.__pv._markUploaded(i), id);
  await page.waitForTimeout(500);

  const before = await page.evaluate((i) => window.__pv._uploadedFlag(i), id);
  ok('旗標寫進去了', before === true, String(before));

  await page.evaluate(async (i) => { await window.__pv._delPhotos([i]); }, id);
  await page.waitForTimeout(600);

  const after = await page.evaluate((i) => window.__pv._uploadedFlag(i), id);
  console.log(`     刪除前 ${before}　刪除後 ${after}`);
  ok('刪照片之後旗標也不見了', after === false, String(after));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 12. 批次修改：只動勾起來的欄位 ──');
{
  /* 這一節守的是批次修改唯一重要的規則。

     一次選 20 張，它們的檢查項目本來就各不相同。沒勾的欄位要是被當成
     「清空」或「設成同一個」，使用者會在不知不覺中把整批壓成一個值，
     而浮水印已經燒進像素，發現時沒得還原。

     所以這裡拍三張不同項目的照片，只勾「維運內容」，然後確認：
     維運內容三張都變了，檢查項目三張都沒變。 */
  const { ctx, page, errors } = await open();
  await shootAt(page, '甲案場', '例行維護保養', '模組');
  await shootAt(page, '甲案場', '例行維護保養', '逆變器');
  await shootAt(page, '甲案場', '例行維護保養', '線槽');

  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  const ids = await page.evaluate(() => window.__pv.photos.map(p => p.id));
  ok('拍了三張', ids.length === 3, String(ids.length));
  const before = await page.evaluate(() => window.__pv.photos.map(
    p => ({ id: p.id, item: p.item, work: p.work, time: p.time })));

  await page.evaluate((v) => window.__pv._select(v), ids);
  await page.waitForTimeout(200);
  ok('批次修改鈕寫出張數', (await page.textContent('#btnBatchEdit')).indexOf('3') >= 0,
     await page.textContent('#btnBatchEdit'));

  await page.evaluate(() => window.__pv._openBatchEdit());
  await page.waitForTimeout(300);
  ok('對話框打開了', await page.isVisible('#bedit'));
  /* 分頁列（.tabs）的 z-index 是 71，為了蓋過直式遮罩；但它連帶也壓過了
     對話框（.ovl 本來是 50）。單張修改的卡片矮，沒伸到分頁列那一帶所以
     沒人發現；批次修改五個欄位比較高，點到那一帶會按到「設定」。
     對話框打開時，整個畫面都該是對話框的。 */
  const overTabs = await page.evaluate(() => {
    const t = document.querySelector('.tabs').getBoundingClientRect();
    const e = document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2);
    return { hit: e ? (e.id || e.className || e.tagName) : 'none',
             inDialog: !!(e && e.closest('#bedit')) };
  });
  console.log('     分頁列那一帶點到：' + JSON.stringify(overTabs));
  ok('對話框蓋得過分頁列（不然會按到設定）', overTabs.inDialog === true,
     JSON.stringify(overTabs));
  ok('沒勾之前存檔鈕是鎖的', await page.isDisabled('#btnBedSave'));
  ok('沒勾的欄位也是鎖的', await page.isDisabled('#bedWork'));
  /* 項目不一樣時不可以隨便挑一個帶出來——帶了使用者會以為那是現況。
     這裡三張項目都不同，所以選單不該預選任何一張的項目當「共同值」。 */
  ok('三張項目不同時，備註欄留空', (await page.inputValue('#bedNote')) === '');

  await page.check('#bedUseWork'); await page.waitForTimeout(200);
  ok('勾了就解鎖欄位', !(await page.isDisabled('#bedWork')));
  ok('勾了就解鎖存檔鈕', !(await page.isDisabled('#btnBedSave')));
  ok('沒勾的那一欄還是鎖的', await page.isDisabled('#bedItem'));

  await page.fill('#bedWork', 'Q4定檢');
  await page.click('#btnBedSave');
  await page.waitForFunction(() => !document.getElementById('bedit').classList.contains('on'),
    null, { timeout: 30000 });
  await page.waitForTimeout(500);

  const after = await page.evaluate(() => window.__pv.photos.map(
    p => ({ id: p.id, item: p.item, work: p.work, time: p.time })));
  console.log('     改後：' + JSON.stringify(after.map(p => [p.item, p.work])));

  ok('三張的維運內容都改了',
     after.every(p => p.work === 'Q4定檢'), JSON.stringify(after.map(p => p.work)));
  /* 這是整節的重點：沒勾的欄位，每張維持自己原本的值。 */
  ok('沒勾的檢查項目，每張都維持原值',
     after.every(p => p.item === before.filter(b => b.id === p.id)[0].item),
     JSON.stringify({ before: before.map(b => b.item), after: after.map(a => a.item) }));
  ok('沒勾的日期也沒被動到',
     after.every(p => p.time === before.filter(b => b.id === p.id)[0].time),
     JSON.stringify({ before: before.map(b => b.time), after: after.map(a => a.time) }));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 13. 批次改日期：各張保留自己的時分秒 ──');
{
  /* 檔名是到秒的。批次改日期若把時分秒歸零，同一天拍的好幾張會撞檔名、
     上傳時互相覆蓋——而且是安靜地覆蓋，使用者只會發現照片少了幾張。 */
  const { ctx, page, errors } = await open();
  await shootAt(page, '甲案場', '例行維護保養', '模組');
  await page.waitForTimeout(1100);          // 讓兩張的秒數不一樣
  await shootAt(page, '甲案場', '例行維護保養', '逆變器');

  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  const ids = await page.evaluate(() => window.__pv.photos.map(p => p.id));
  const hms = (t) => new Date(t).toISOString().slice(11, 19);
  const before = await page.evaluate(() => window.__pv.photos.map(
    p => ({ id: p.id, time: p.time })));
  ok('兩張的時分秒本來就不一樣',
     hms(before[0].time) !== hms(before[1].time),
     JSON.stringify(before.map(b => b.time)));

  await page.evaluate((v) => window.__pv._select(v), ids);
  await page.evaluate(() => window.__pv._openBatchEdit());
  await page.waitForTimeout(300);
  await page.check('#bedUseDate'); await page.waitForTimeout(150);
  await page.fill('#bedDate', '2026-11-03');
  await page.click('#btnBedSave');
  await page.waitForFunction(() => !document.getElementById('bedit').classList.contains('on'),
    null, { timeout: 30000 });
  await page.waitForTimeout(500);

  const after = await page.evaluate(() => window.__pv.photos.map(
    p => ({ id: p.id, time: p.time })));
  console.log('     ' + JSON.stringify({ before: before.map(b => b.time), after: after.map(a => a.time) }));

  ok('兩張的日期都換成 11/03',
     after.every(p => new Date(p.time).getFullYear() === 2026
       && new Date(p.time).getMonth() === 10 && new Date(p.time).getDate() === 3),
     JSON.stringify(after.map(a => a.time)));
  ok('各張的時分秒照舊（不然檔名會撞）',
     after.every(p => hms(p.time) === hms(before.filter(b => b.id === p.id)[0].time)),
     JSON.stringify({ before: before.map(b => hms(b.time)), after: after.map(a => hms(a.time)) }));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 14. 批次修改不可以碰已上傳的照片 ──');
{
  /* NAS 上那一份不會跟著變。改了只會讓兩邊對不起來，而且使用者不會發現，
     因為 App 這邊看起來是對的。單張修改本來就擋（✎ 只給沒上傳的），
     批次這條路是新開的，得自己擋。 */
  const { ctx, page, errors } = await open();
  await shootAt(page, '甲案場', '例行維護保養', '模組');
  await shootAt(page, '甲案場', '例行維護保養', '逆變器');
  const ids = await page.evaluate(() => window.__pv.photos.map(p => p.id));
  // 把其中一張標成已上傳
  await page.evaluate((i) => window.__pv._markUploaded(i), ids[0]);
  await page.waitForTimeout(500);

  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  await page.evaluate((v) => window.__pv._select(v), ids);
  await page.waitForTimeout(200);

  const able = await page.evaluate(() => window.__pv._bedEditable());
  console.log(`     選了 ${ids.length} 張，可改 ${able.length} 張`);
  ok('已上傳的那張不算在可改範圍', able.length === 1 && able[0] === ids[1],
     JSON.stringify({ able, uploaded: ids[0] }));
  ok('鈕上寫的是可改的張數（1 張）',
     (await page.textContent('#btnBatchEdit')).indexOf('1') >= 0,
     await page.textContent('#btnBatchEdit'));

  await page.evaluate(() => window.__pv._openBatchEdit());
  await page.waitForTimeout(300);
  const who = await page.textContent('#bedWho');
  console.log('     ' + who.trim());
  ok('有講出會跳過幾張', /跳過/.test(who), who);

  const before = await page.evaluate(() => window.__pv.photos.map(
    p => ({ id: p.id, item: p.item })));
  await page.check('#bedUseItem'); await page.waitForTimeout(150);
  await page.selectOption('#bedItem', '線槽');
  await page.click('#btnBedSave');
  await page.waitForFunction(() => !document.getElementById('bedit').classList.contains('on'),
    null, { timeout: 30000 });
  await page.waitForTimeout(500);

  const after = await page.evaluate(() => window.__pv.photos.map(
    p => ({ id: p.id, item: p.item, uploaded: p.uploaded })));
  const up = after.filter(p => p.id === ids[0])[0];
  const free = after.filter(p => p.id === ids[1])[0];
  console.log('     ' + JSON.stringify(after.map(p => [p.item, !!p.uploaded])));
  ok('已上傳那張的項目沒被動到',
     up.item === before.filter(b => b.id === ids[0])[0].item, JSON.stringify(up));
  ok('沒上傳那張有改到', free.item === '線槽', JSON.stringify(free));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 15. 批次修改：浮水印要真的重蓋，失敗要講出來 ──');
{
  /* 只改記錄不改像素的話，照片上還是舊的值，而驗收的人看的是照片。
     後半段驗的是部分失敗：關掉對話框只說「好了」，使用者會帶著沒改到的
     照片去上傳。 */
  const { ctx, page, errors } = await open();
  await shootAt(page, '甲案場', '例行維護保養', '模組');
  const id = await page.evaluate(() => window.__pv.photos[0].id);
  const sumBefore = await page.evaluate(async (pid) => {
    const p = window.__pv.photos.filter(x => x.id === pid)[0];
    const im = await createImageBitmap(p.blob);
    const cv = document.createElement('canvas');
    cv.width = im.width; cv.height = im.height;
    cv.getContext('2d').drawImage(im, 0, 0);
    const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let s = 0; for (let i = 0; i < d.length; i += 997) s += d[i];
    return s;
  }, id);

  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  await page.evaluate((v) => window.__pv._select(v), [id]);
  await page.evaluate(() => window.__pv._openBatchEdit());
  await page.waitForTimeout(300);
  await page.check('#bedUseArea'); await page.waitForTimeout(150);
  await page.fill('#bedArea', '乙案場');
  await page.click('#btnBedSave');
  await page.waitForFunction(() => !document.getElementById('bedit').classList.contains('on'),
    null, { timeout: 30000 });
  await page.waitForTimeout(500);

  const sumAfter = await page.evaluate(async (pid) => {
    const p = window.__pv.photos.filter(x => x.id === pid)[0];
    const im = await createImageBitmap(p.blob);
    const cv = document.createElement('canvas');
    cv.width = im.width; cv.height = im.height;
    cv.getContext('2d').drawImage(im, 0, 0);
    const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let s = 0; for (let i = 0; i < d.length; i += 997) s += d[i];
    return s;
  }, id);
  ok('浮水印真的重蓋了（像素變了）', sumAfter !== sumBefore,
     JSON.stringify({ before: sumBefore, after: sumAfter }));
  ok('記錄也跟著改', (await page.evaluate(() => window.__pv.photos[0].area)) === '乙案場');

  // 部分失敗：讓重蓋一定壞掉，確認不會假裝成功
  await page.evaluate(() => {
    window.__realCIB2 = window.createImageBitmap;
    window.createImageBitmap = () => Promise.reject(new Error('測試故意弄壞'));
    const I = Image;
    window.Image = function () { const im = new I(); setTimeout(() => im.onerror && im.onerror(), 0); return im; };
  });
  await page.evaluate((v) => window.__pv._select(v), [id]);
  await page.evaluate(() => window.__pv._openBatchEdit());
  await page.waitForTimeout(300);
  await page.check('#bedUseArea'); await page.waitForTimeout(150);
  await page.fill('#bedArea', '丙案場');
  await page.click('#btnBedSave');
  await page.waitForTimeout(3000);

  const stillOpen = await page.isVisible('#bedit');
  const msg = (await page.textContent('#bedState')).trim();
  console.log('     失敗訊息：' + msg.slice(0, 80));
  ok('改不成時對話框不會關掉', stillOpen === true, String(stillOpen));
  ok('有講出幾張沒改到', /沒改到/.test(msg), msg.slice(0, 80));
  ok('記錄沒有被改成沒蓋成的值',
     (await page.evaluate(() => window.__pv.photos[0].area)) === '乙案場',
     await page.evaluate(() => window.__pv.photos[0].area));
  await ctx.close();
}

console.log('\n════════════════════════');
console.log(`  通過 ${pass} / 失敗 ${fail}`);
console.log('════════════════════════');
await browser.close();
process.exit(fail ? 1 : 0);
