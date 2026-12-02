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
  await page.evaluate(() => window.__pv._setNasUrl('/fake-nas.php'));
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  await page.fill('#nUser', 'u'); await page.fill('#nPass', 'p');
  await page.click('#btnNasSave'); await page.waitForTimeout(400);
  return { ctx, page, errors, ups };
}

// 在指定案場下拍一張
async function shootAt(page, area, item) {
  await page.evaluate(([a, it]) => {
    window.__pv.set.area = a;
    window.__pv._fill();
    if (it) window.__pv.setCur(it);
  }, [area, item || null]);
  await page.click('.tab[data-p="pShoot"]'); await page.waitForTimeout(250);
  await page.click('#shutter'); await page.waitForTimeout(700);
}

console.log('\n── 1. 路徑由照片自己的案場決定 ──');
{
  const { ctx, page, errors } = await open();
  const r = await page.evaluate(() => ({
    a: window.__pv._nasPathFor('甲案場'),
    b: window.__pv._nasPathFor('乙案場'),
    none: window.__pv._nasPathFor(''),
    // 破片流程的檔案自己帶 dest，不受案場影響
    dest: window.__pv._destOf({ dest: '/暘勤/98 破片管理/某場/0001' }),
    byArea: window.__pv._destOf({ area: '丙案場' }),
    noArea: window.__pv._destOf({ area: '' })
  }));
  console.log('     ' + JSON.stringify(r, null, 0));
  ok('甲案場有自己的資料夾', /\/甲案場$/.test(r.a), r.a);
  ok('乙案場有自己的資料夾', /\/乙案場$/.test(r.b), r.b);
  ok('沒案場的進「未設定區域」', /\/未設定區域$/.test(r.none), r.none);
  ok('破片的 dest 優先，不被案場蓋掉', r.dest === '/暘勤/98 破片管理/某場/0001', r.dest);
  ok('一般照片照自己的 area', /\/丙案場$/.test(r.byArea), r.byArea);
  ok('沒 area 的一般照片也進未設定區域', /\/未設定區域$/.test(r.noArea), r.noArea);
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 2. 兩場混在相簿裡，一起上傳要各回各家 ──');
{
  const { ctx, page, errors, ups } = await open();
  // 甲場拍 2 張、乙場拍 1 張，都還沒傳
  await shootAt(page, '甲案場');
  await shootAt(page, '甲案場');
  await shootAt(page, '乙案場');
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
  const toA = ups.filter(u => /\/甲案場$/.test(u.path)).length;
  const toB = ups.filter(u => /\/乙案場$/.test(u.path)).length;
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
  await shootAt(page, '甲案場');
  await shootAt(page, '乙案場');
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
  await shootAt(page, '甲案場');
  await shootAt(page, '');          // 沒填維運區域就拍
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
  await shootAt(page, '甲案場');
  await page.evaluate(() => { window.__pv.set.area = ''; window.__pv._fill(); });
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(300);
  await page.click('#btnSelAll'); await page.waitForTimeout(300);
  await page.click('#btnUpload'); await page.waitForTimeout(3000);
  console.log('     ' + JSON.stringify(ups.map(u => u.path)));
  ok('照片還是傳出去了', ups.length === 1, String(ups.length));
  ok('而且進的是甲案場', /\/甲案場$/.test(ups[0] ? ups[0].path : ''), JSON.stringify(ups));
  const txt = await page.textContent('#actState');
  ok('沒有再叫人去填第 2 區', !/還沒填維運區域/.test(txt), txt.slice(0, 90));
  await ctx.close();
}

console.log('\n════════════════════════');
console.log(`  通過 ${pass} / 失敗 ${fail}`);
console.log('════════════════════════');
await browser.close();
process.exit(fail ? 1 : 0);
