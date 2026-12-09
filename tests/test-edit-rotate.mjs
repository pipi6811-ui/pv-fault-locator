import { chromium } from 'playwright';

// 三件事：
//   A. 上傳前可以改日期、檢查項目、備註
//   B. 拍照頁強制橫式
//   C. 拍照頁關掉手動縮放
//
// A 的重點不是「記錄有沒有改到」，是**浮水印有沒有跟著重蓋**。浮水印是燒進
// 像素的，只改記錄的話，照片上寫「模組」、資料夾卻是「逆變器」——而驗收的人
// 看的是照片上那行字。所以這裡會把像素拉出來量。
//
// B 在 iOS Safari 上沒辦法真的鎖定方向（沒有 screen.orientation.lock），
// 所以真正擋住的是那層遮罩。這裡驗的就是遮罩，不是鎖定。
const URL = process.env.TEST_URL || 'http://127.0.0.1:8088/photo-checklist.html';
let pass = 0, fail = 0;
const ok = (n, c, extra = '') => { c ? (pass++, console.log('  PASS ' + n)) : (fail++, console.log('  FAIL ' + n + (extra ? ' :: ' + extra : ''))); };

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--no-sandbox'] });

/* 按當下看得見的那顆快門。橫拍從 2026-12-09 起不顯示底下那顆大的
   （空間讓給維運選項），只剩黃色條右上角那顆。 */
async function tapShutter(page) {
  if (await page.isVisible('#shutter')) await page.click('#shutter');
  else await page.click('#shutter2');
}
const roc = (d) => { const p = n => String(n).padStart(2, '0');
  return String(d.getFullYear() - 1911).padStart(3, '0')
       + p(d.getMonth() + 1) + p(d.getDate()); };

// 預設用橫式開，因為拍照頁本來就該是橫的
async function open({ w = 900, h = 430, skipRot = false } = {}) {
  const ctx = await browser.newContext({
    viewport: { width: w, height: h }, permissions: ['camera', 'microphone'],
    isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [], ups = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.route('**/fake-nas**', async route => {
    const req = route.request(), u = req.url();
    const cgi = decodeURIComponent((/_cgi=([^&]+)/.exec(u) || [])[1] || '');
    const json = (o) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (cgi === 'auth.cgi') return json({ success: true, data: { sid: 'S' } });
    if (cgi === 'query.cgi') return json({ success: true, data: {
      'SYNO.FileStation.Upload': { maxVersion: 2 } } });
    if (cgi !== 'entry.cgi') return json({ success: true });
    const body = req.postData() || '';
    if (/SYNO\.FileStation\.Upload/.test(body)) {
      ups.push({
        path: (/name="path"\r?\n\r?\n([^\r\n]*)/.exec(body) || [])[1] || '',
        file: (/name="file";\s*filename="([^"]*)"/.exec(body) || [])[1] || '' });
    }
    return json({ success: true });
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  if (skipRot) await page.evaluate(() => window.__pv._setRotSkip(true));
  await page.evaluate(() => window.__pv._setNasUrl('/fake-nas.php'));
  return { ctx, page, errors, ups };
}

async function shootOne(page, area, work, item) {
  await page.evaluate(([a, w, it]) => {
    window.__pv.set.area = a; window.__pv.set.work = w;
    window.__pv._fill();
    if (it) window.__pv.setCur(it);
  }, [area, work, item || null]);
  await page.click('.tab[data-p="pShoot"]'); await page.waitForTimeout(250);
  await tapShutter(page); await page.waitForTimeout(900);
}

/* 量浮水印白框的上緣與右緣。框是不透明白底，底圖是深綠的假相機畫面，
   所以掃得出來。框越高／越寬，上緣越上面、右緣越右邊。 */
async function boxEdges(page, id) {
  return page.evaluate(async (pid) => {
    const p = window.__pv.photos.filter(x => x.id === pid)[0];
    /* 2b 那一節把 createImageBitmap 換成一定失敗的版本，
       量測不能跟著壞掉——那裡會把原版存在 __realCIB。 */
    const cib = window.__realCIB || createImageBitmap;
    const im = await cib(p.blob);
    const cv = document.createElement('canvas');
    cv.width = im.width; cv.height = im.height;
    cv.getContext('2d').drawImage(im, 0, 0);
    const c = cv.getContext('2d');
    const white = (x, y) => { const d = c.getImageData(x, y, 1, 1).data;
      return d[0] > 170 && d[1] > 170 && d[2] > 170; };
    /* 框的左緣是 18*(max(W,H)/1000)，圖越大越靠右，所以掃描的那一欄
       不能寫死——寫死在 30 的話大圖會掃到框外面，永遠掃不到白色。 */
    const col = Math.round(cv.width * 0.06);
    let top = -1;
    for (let y = 0; y < cv.height; y++) if (white(col, y)) { top = y; break; }
    let right = -1;
    if (top >= 0) {
      // 避開藍色標題列，往下一點才量得到白底的右緣
      const probe = Math.min(cv.height - 1, top + Math.round(cv.height * 0.06));
      for (let x = cv.width - 1; x >= 0; x--) if (white(x, probe)) { right = x; break; }
    }
    return { top, right, col, w: cv.width, h: cv.height };
  }, id);
}

/* 浮水印框裡的像素和。沒有重畫的話 blob 根本沒換過，這個數字會一模一樣。 */
async function boxSum(page, id) {
  return page.evaluate(async (pid) => {
    const p = window.__pv.photos.filter(x => x.id === pid)[0];
    /* 2b 那一節把 createImageBitmap 換成一定失敗的版本，
       量測不能跟著壞掉——那裡會把原版存在 __realCIB。 */
    const cib = window.__realCIB || createImageBitmap;
    const im = await cib(p.blob);
    const cv = document.createElement('canvas');
    cv.width = im.width; cv.height = im.height;
    const c = cv.getContext('2d');
    c.drawImage(im, 0, 0);
    const u = Math.max(cv.width, cv.height) / 1000;
    const x = Math.round(18 * u), w = Math.round((p.box ? p.box.w : 600));
    const h = Math.round((p.box ? p.box.h : 300));
    const y = cv.height - h - Math.round(18 * u);
    const d = c.getImageData(x, Math.max(0, y), Math.min(w, cv.width - x),
                             Math.min(h, cv.height - Math.max(0, y))).data;
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s = (s + d[i] * 3 + d[i + 1] * 5 + d[i + 2] * 7) % 2147483647;
    return s;
  }, id);
}

console.log('\n── 1. 修改鈕只出現在還能改的照片上 ──');
{
  const { ctx, page, errors } = await open();
  await shootOne(page, '甲案場', '例行維護保養', '模組');
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  ok('還沒上傳的有修改鈕', (await page.locator('.thumb .edit').count()) === 1,
     String(await page.locator('.thumb .edit').count()));

  // 標成已上傳之後就不給改：NAS 上那份不會跟著變
  await page.evaluate(async () => {
    await window.__pv._markUploaded(window.__pv.photos[0].id);
  });
  await page.waitForTimeout(500);
  ok('已上傳的沒有修改鈕', (await page.locator('.thumb .edit').count()) === 0,
     String(await page.locator('.thumb .edit').count()));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 2. 改了項目，浮水印要跟著重蓋 ──');
{
  const { ctx, page, errors } = await open();
  await shootOne(page, '甲案場', '例行維護保養', '模組');
  const id = await page.evaluate(() => window.__pv.photos[0].id);
  const before = await boxEdges(page, id);
  const sumBefore = await boxSum(page, id);

  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  await page.click('.thumb .edit'); await page.waitForTimeout(400);
  ok('對話框打開了', await page.isVisible('#edit'));
  ok('項目帶出目前的值', (await page.inputValue('#edItem')) === '模組',
     await page.inputValue('#edItem'));

  /* 橫拍只有 430px 高，對話框整個要放得下——存檔鈕被推到畫面外的話，
     這個功能等於不能用，而且捲動在覆蓋層裡很容易沒人發現。 */
  const fit = await page.evaluate(() => {
    const c = document.querySelector('#edit .ovl-card');
    const r = c.getBoundingClientRect();
    const b = document.getElementById('btnEdSave').getBoundingClientRect();
    const h = document.querySelector('#edit .ovl-card h3').getBoundingClientRect();
    return { cardTop: Math.round(r.top), cardBottom: Math.round(r.bottom),
             h3Top: Math.round(h.top),
             saveTop: Math.round(b.top), saveBottom: Math.round(b.bottom),
             vh: window.innerHeight, scroll: c.scrollHeight > c.clientHeight + 1 };
  });
  console.log('     ' + JSON.stringify(fit));
  ok('標題沒有被推到畫面外', fit.h3Top >= 0, JSON.stringify(fit));
  ok('存檔鈕整顆在畫面內', fit.saveTop >= 0 && fit.saveBottom <= fit.vh,
     JSON.stringify(fit));
  ok('橫拍時不需要捲動就看得完', fit.scroll === false, JSON.stringify(fit));

  /* 卡片底色要是不透明的。先前寫 background:var(--paper)，而 --paper
     從來沒定義過＝無效值＝透明，底下的頁面內容會透出來跟欄位疊在一起。 */
  const bg = await page.evaluate(() => {
    const c = getComputedStyle(document.querySelector('#edit .ovl-card')).backgroundColor;
    const m = /rgba?\(([^)]+)\)/.exec(c);
    const v = m ? m[1].split(',').map(x => parseFloat(x)) : [];
    return { css: c, alpha: v.length > 3 ? v[3] : 1 };
  });
  console.log('     卡片底色：' + JSON.stringify(bg));
  ok('卡片底色不是透明的', bg.alpha === 1 && bg.css !== 'rgba(0, 0, 0, 0)',
     JSON.stringify(bg));

  await page.selectOption('#edItem', '逆變器'); await page.waitForTimeout(150);
  await page.click('#btnEdSave');
  await page.waitForFunction(() => !document.getElementById('edit').classList.contains('on'),
    null, { timeout: 15000 });
  await page.waitForTimeout(400);

  const rec = await page.evaluate(() => {
    const p = window.__pv.photos[0];
    return { item: p.item, box: p.box, uploaded: p.uploaded };
  });
  console.log('     ' + JSON.stringify(rec));
  ok('記錄的項目改了', rec.item === '逆變器', JSON.stringify(rec));
  ok('box 也更新了（下次重蓋才蓋得掉）', rec.box && rec.box.w > 0, JSON.stringify(rec.box));

  /* 框的寬度是由最長那一行決定的，而「拍攝時間: 2026.12.08 06:47」通常
     比任何項目名都長，所以換項目不會讓框變寬——不能拿寬度當「有沒有重畫」
     的證據。改成比對框裡的像素：沒重畫的話 p.blob 根本沒換過，像素會一模
     一樣。 */
  const after = await boxEdges(page, id);
  const sumAfter = await boxSum(page, id);
  console.log(`     框內像素和：改前 ${sumBefore}　改後 ${sumAfter}`);
  // ±2px：JPEG 重壓後邊緣像素會差一點，不是框真的移動
  ok('框的位置沒跑掉', Math.abs(after.top - before.top) <= 2
     && Math.abs(after.right - before.right) <= 2, JSON.stringify({ before, after }));
  ok('浮水印真的重畫了（框裡的像素變了）', sumBefore !== sumAfter,
     JSON.stringify({ sumBefore, sumAfter }));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 2b. createImageBitmap 壞掉時，改照片仍然要成功 ──');
{
  /* 使用者實機回報：按「存檔並重蓋浮水印」跳出
       改不了：An error occured reading the Blob argument to createImageBitmap
     （occured 是 WebKit 自己的拼字錯誤，所以這行是 Safari 丟的）

     關鍵線索是對話框上面那張預覽圖**有正常顯示出來**。預覽用的是
     URL.createObjectURL(p.blob) 配 <img>，跟 createImageBitmap 同一顆 blob——
     也就是 blob 讀得到，只有 createImageBitmap 這條路讀不到。

     對應 WebKit Bug 240216「Safari corrupts already-rendered blobs after
     saving to IndexedDB」：blob 存進 IndexedDB、頁面重載、再用同一個 key
     存回去之後，size 看起來正常但讀不出內容。本專案上傳成功後會做
     `p.uploaded=true; dbPut(p)`，正是用同一個 key 重存整筆（含 blob）。

     blobToImg() 本來就有 <img> 的備援路徑，但寫成「有 createImageBitmap
     就直接用」，沒有 catch——所以備援永遠不會被走到。

     這條測試把 createImageBitmap 換成一定失敗的版本，驗證備援真的接得住。 */
  const { ctx, page, errors } = await open();
  await page.addInitScript(() => {
    // 留一份原始的給量測用，順便確認「真的是走備援」而不是悄悄沒被呼叫
    window.__realCIB = window.createImageBitmap.bind(window);
    window.__cibCalls = 0;
    window.createImageBitmap = function () {
      window.__cibCalls++;
      return Promise.reject(new Error(
        'An error occured reading the Blob argument to createImageBitmap'));
    };
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  await page.evaluate(() => window.__pv._setRotSkip(true));
  await page.evaluate(() => window.__pv._setNasUrl('/fake-nas.php'));

  await shootOne(page, '甲案場', '例行維護保養', '模組');
  const id = await page.evaluate(() => window.__pv.photos[0].id);
  const sumBefore = await boxSum(page, id);

  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  await page.click('.thumb .edit'); await page.waitForTimeout(400);
  ok('對話框打開了', await page.isVisible('#edit'));

  await page.selectOption('#edItem', '監控箱'); await page.waitForTimeout(150);
  await page.click('#btnEdSave');
  await page.waitForTimeout(2500);

  const state = await page.evaluate(() => ({
    open: document.getElementById('edit').classList.contains('on'),
    msg: (document.getElementById('edState') || {}).textContent || '',
    calls: window.__cibCalls,
    item: window.__pv.photos[0].item,
  }));
  console.log('     ' + JSON.stringify(state));

  ok('createImageBitmap 真的被呼叫過（測試有打中那條路）', state.calls > 0,
     String(state.calls));
  ok('沒有留下「改不了」的錯誤', state.msg.indexOf('改不了') < 0, state.msg.slice(0, 90));
  ok('對話框關起來了（代表存檔成功）', state.open === false, JSON.stringify(state));
  ok('記錄的項目真的改了', state.item === '監控箱', state.item);

  /* 光是「沒有報錯」不夠——浮水印必須真的重蓋過。
     只改記錄不改像素的話，照片上還是寫著舊項目，而驗收的人看的是照片。 */
  const sumAfter = await boxSum(page, id);
  ok('浮水印真的重蓋了（像素變了）', sumAfter !== sumBefore,
     JSON.stringify({ before: sumBefore, after: sumAfter }));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 3. 改日期：浮水印、資料夾、檔名都要跟著走 ──');
{
  const { ctx, page, errors, ups } = await open();
  await shootOne(page, '甲案場', '例行維護保養', '模組');
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  await page.click('.thumb .edit'); await page.waitForTimeout(400);

  const origTime = await page.evaluate(() => window.__pv.photos[0].time);
  await page.fill('#edDate', '2026-03-07'); await page.waitForTimeout(150);
  await page.click('#btnEdSave');
  await page.waitForFunction(() => !document.getElementById('edit').classList.contains('on'),
    null, { timeout: 15000 });
  await page.waitForTimeout(400);

  const t = await page.evaluate(() => window.__pv.photos[0].time);
  const od = new Date(origTime), nd = new Date(t);
  console.log(`     ${origTime}  →  ${t}`);
  ok('年月日換成指定的那天', roc(nd) === '1150307', roc(nd));
  /* 時分秒要沿用原本拍的那一刻：檔名是到秒的，歸零會讓同一天拍的好幾張
     撞檔名互相覆蓋 */
  ok('時分秒沒有被歸零',
     nd.getHours() === od.getHours() && nd.getMinutes() === od.getMinutes()
     && nd.getSeconds() === od.getSeconds(),
     JSON.stringify({ old: origTime, now: t }));

  // 設定頁還停在今天，但這張要進 1150307 的資料夾
  await page.click('#btnSelAll'); await page.waitForTimeout(300);
  await page.evaluate(() => { window.__pv.set.nas = 1; });
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(250);
  await page.fill('#nUser', 'u'); await page.fill('#nPass', 'p');
  await page.click('#btnNasSave'); await page.waitForTimeout(400);
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(300);
  await page.click('#btnSelAll'); await page.waitForTimeout(300);
  await page.click('#btnUpload'); await page.waitForTimeout(3000);
  console.log('     ' + JSON.stringify(ups));
  ok('上傳到改過的那一天', ups.length === 1 && /_1150307$/.test(ups[0].path),
     JSON.stringify(ups));
  ok('檔名的日期也跟著改', ups.length === 1 && /^20260307-/.test(ups[0].file),
     JSON.stringify(ups));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 4. 備註：加上去、改掉、清掉 ──');
{
  const { ctx, page, errors } = await open();
  await shootOne(page, '甲案場', '例行維護保養', '模組');   // 拍的時候沒備註
  const id = await page.evaluate(() => window.__pv.photos[0].id);
  const bare = await boxEdges(page, id);

  const edit = async (note) => {
    await page.click('.thumb .edit'); await page.waitForTimeout(400);
    await page.fill('#edNote', note); await page.waitForTimeout(150);
    await page.click('#btnEdSave');
    await page.waitForFunction(() => !document.getElementById('edit').classList.contains('on'),
      null, { timeout: 15000 });
    await page.waitForTimeout(400);
  };
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);

  await edit('第3串匯流箱溫度偏高');
  let withNote = await boxEdges(page, id);
  console.log(`     框上緣：沒備註 ${bare.top}　加了備註 ${withNote.top}`);
  ok('記錄有 note', (await page.evaluate(() => window.__pv.photos[0].note)) === '第3串匯流箱溫度偏高');
  ok('浮水印變高了（備註真的印上去）', withNote.top < bare.top,
     JSON.stringify({ bare: bare.top, note: withNote.top }));

  const darkWithNote = await page.evaluate(async (pid) => {
    const p = window.__pv.photos.filter(x => x.id === pid)[0];
    /* 2b 那一節把 createImageBitmap 換成一定失敗的版本，
       量測不能跟著壞掉——那裡會把原版存在 __realCIB。 */
    const cib = window.__realCIB || createImageBitmap;
    const im = await cib(p.blob);
    const cv = document.createElement('canvas');
    cv.width = im.width; cv.height = im.height;
    const c = cv.getContext('2d');
    c.drawImage(im, 0, 0);
    const u = Math.max(cv.width, cv.height) / 1000;
    const pad = Math.round(24 * u);
    const x = Math.round(18 * u) + pad;
    const y = cv.height - Math.round(18 * u) - Math.round(p.box.h) + pad;
    const w = Math.round(p.box.w) - pad * 2, h = Math.round(p.box.h) - pad * 2;
    const d = c.getImageData(x, y, w, h).data;
    let dark = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 140 && d[i + 1] < 140) dark++;
    return dark;
  }, id);

  /* 清掉備註時，框不會縮回去——舊框得整個蓋掉，所以新框至少一樣大。
     寧可框裡多一點留白，也不要露出半截舊字。 */
  await edit('');
  const cleared = await boxEdges(page, id);
  console.log(`     清掉備註後 ${cleared.top}`);
  ok('記錄的 note 清掉了',
     (await page.evaluate(() => window.__pv.photos[0].note)) === undefined);
  ok('框沒有縮回去（不然會露出舊字）', cleared.top <= withNote.top + 1,
     JSON.stringify({ withNote: withNote.top, cleared: cleared.top }));

  /* 框底色是 86% 不透明，直接蓋上去舊框會透出來，兩行字疊在一起變重影。
     重蓋前要先用不透明白填掉舊框。

     這裡不去算「第幾行應該是空的」——那要跟著行高、內距等一堆常數走，
     改個字級就會假性失敗。改成數整個框裡的深色像素：備註清掉之後，
     那兩行字不見了，深色像素一定要明顯變少；有殘影的話會幾乎不變。 */
  const darkIn = (pid) => page.evaluate(async (id2) => {
    const p = window.__pv.photos.filter(x => x.id === id2)[0];
    /* 2b 那一節把 createImageBitmap 換成一定失敗的版本，
       量測不能跟著壞掉——那裡會把原版存在 __realCIB。 */
    const cib = window.__realCIB || createImageBitmap;
    const im = await cib(p.blob);
    const cv = document.createElement('canvas');
    cv.width = im.width; cv.height = im.height;
    const c = cv.getContext('2d');
    c.drawImage(im, 0, 0);
    const u = Math.max(cv.width, cv.height) / 1000;
    // 內縮 24u，避開圓角露出來的底圖
    const pad = Math.round(24 * u);
    const x = Math.round(18 * u) + pad;
    const y = cv.height - Math.round(18 * u) - Math.round(p.box.h) + pad;
    const w = Math.round(p.box.w) - pad * 2, h = Math.round(p.box.h) - pad * 2;
    const d = c.getImageData(x, y, w, h).data;
    let dark = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 140 && d[i + 1] < 140) dark++;
    return dark;
  }, pid);

  const darkCleared = await darkIn(id);
  console.log(`     框裡的深色像素：有備註 ${darkWithNote}　清掉後 ${darkCleared}`);
  ok('清掉備註後字真的不見了（沒有殘影）',
     darkCleared < darkWithNote * 0.85,
     JSON.stringify({ withNote: darkWithNote, cleared: darkCleared }));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 5. 取消不會改到東西 ──');
{
  const { ctx, page } = await open();
  await shootOne(page, '甲案場', '例行維護保養', '模組');
  const before = await page.evaluate(() => {
    const p = window.__pv.photos[0];
    return { item: p.item, time: p.time, size: p.blob.size };
  });
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  await page.click('.thumb .edit'); await page.waitForTimeout(400);
  await page.selectOption('#edItem', '逆變器');
  await page.fill('#edNote', '不該存進去');
  await page.click('#btnEdCancel'); await page.waitForTimeout(400);
  ok('對話框關了', await page.isHidden('#edit'));
  const after = await page.evaluate(() => {
    const p = window.__pv.photos[0];
    return { item: p.item, time: p.time, size: p.blob.size, note: p.note };
  });
  console.log('     ' + JSON.stringify(after));
  ok('項目沒變', after.item === before.item, JSON.stringify({ before, after }));
  ok('時間沒變', after.time === before.time);
  ok('照片沒有被重壓', after.size === before.size,
     JSON.stringify({ before: before.size, after: after.size }));
  ok('沒有寫進備註', after.note === undefined, String(after.note));
  await ctx.close();
}

console.log('\n── 6. 直式時擋住拍照頁 ──');
{
  const { ctx, page, errors } = await open({ w: 390, h: 844 });
  ok('直式會被擋', await page.evaluate(() => window.__pv._rotBlocked()) === true);
  ok('遮罩看得見', await page.isVisible('#rotGate'));
  const txt = await page.textContent('#rotGate');
  ok('有說要轉成橫式', /橫式/.test(txt), txt.slice(0, 50));
  ok('有提到手機自己的方向鎖定', /方向鎖定/.test(txt), txt.slice(0, 120));

  /* 遮罩蓋住快門了，但藍牙遙控器和鍵盤按得到——所以 shoot() 自己也要擋，
     不然「擋住」只是擋住看得見的那條路。 */
  const n0 = await page.evaluate(() => window.__pv.photos.length);
  await page.evaluate(() => window.__pv._shoot());
  await page.waitForTimeout(800);
  ok('直式時 shoot() 不會真的拍',
     (await page.evaluate(() => window.__pv.photos.length)) === n0,
     String(await page.evaluate(() => window.__pv.photos.length)));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 7. 橫式就放行；其他分頁不擋 ──');
{
  const { ctx, page } = await open({ w: 900, h: 430 });
  ok('橫式不擋', await page.evaluate(() => window.__pv._rotBlocked()) === false);
  ok('遮罩收起來', await page.isHidden('#rotGate'));
  await tapShutter(page); await page.waitForTimeout(900);
  ok('橫式拍得成', (await page.evaluate(() => window.__pv.photos.length)) === 1);
  await ctx.close();
}
{
  // 照片／設定／描圖是看清單和打字，直式反而好用，不該被擋
  const { ctx, page } = await open({ w: 390, h: 844 });
  for (const [tab, name] of [['pShots', '照片'], ['pSet', '設定'], ['pTrace', '描圖']]) {
    await page.click(`.tab[data-p="${tab}"]`); await page.waitForTimeout(300);
    ok(`${name}頁直式不擋`, await page.isHidden('#rotGate'));
  }
  await page.click('.tab[data-p="pShoot"]'); await page.waitForTimeout(300);
  ok('回到拍照頁又擋起來', await page.isVisible('#rotGate'));

  /* 擋住的時候分頁列還是要按得到。遮罩是整頁 fixed，如果連分頁也蓋住，
     直式時就被鎖在拍照頁出不去——連去設定頁改東西都不行。 */
  const z = await page.evaluate(() => {
    const t = document.querySelector('.tabs').getBoundingClientRect();
    const el = document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2);
    return el ? (el.className || el.tagName) : null;
  });
  console.log('     分頁列中心點上的元素：' + z);
  ok('遮罩沒有蓋住分頁列', !/rot/.test(String(z)), String(z));
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(400);
  ok('被擋住時還是切得到設定頁',
     await page.evaluate(() => document.getElementById('pSet').classList.contains('on')));
  await ctx.close();
}

console.log('\n── 8. 手機開了方向鎖定時要有出口 ──');
{
  /* 手機本身開了螢幕方向鎖定的話，怎麼轉都不會變橫的。
     沒有出口＝整個 App 用不了，這比直式拍照嚴重得多。 */
  const { ctx, page } = await open({ w: 390, h: 844 });
  ok('一開始是擋住的', await page.isVisible('#rotGate'));
  await page.click('#btnRotSkip'); await page.waitForTimeout(300);
  ok('按了之後放行', await page.isHidden('#rotGate'));
  ok('_rotBlocked 也跟著放行',
     await page.evaluate(() => window.__pv._rotBlocked()) === false);
  await tapShutter(page); await page.waitForTimeout(900);
  ok('直式也拍得成了', (await page.evaluate(() => window.__pv.photos.length)) === 1);

  // 只記在記憶體：重開又回到預設要橫式，免得按過一次就永遠不提醒
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  ok('重開之後又回到要橫式', await page.isVisible('#rotGate'));
  await ctx.close();
}

console.log('\n── 9. 拍照頁關掉手動縮放 ──');
{
  const { ctx, page } = await open({ w: 900, h: 430 });
  const ta = await page.evaluate(() => ({
    shoot: getComputedStyle(document.getElementById('pShoot')).touchAction,
    cam: getComputedStyle(document.querySelector('#pShoot .cam')).touchAction
  }));
  console.log('     ' + JSON.stringify(ta));
  ok('拍照頁不給雙指縮放', ta.shoot === 'pan-y', ta.shoot);
  ok('取景框完全不吃手勢', ta.cam === 'none', ta.cam);

  // iOS Safari 不理 touch-action 的部分，要靠攔 gesture 事件
  const blocked = await page.evaluate(() => {
    const ev = new Event('gesturestart', { bubbles: true, cancelable: true });
    document.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  ok('拍照頁會攔 gesturestart（iOS 的雙指縮放）', blocked === true);

  // 描圖台靠雙指縮放定位網格，不能跟著關掉
  await page.click('.tab[data-p="pTrace"]'); await page.waitForTimeout(300);
  const stillBlocked = await page.evaluate(() => {
    const ev = new Event('gesturestart', { bubbles: true, cancelable: true });
    document.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  ok('描圖頁不攔，縮放還能用', stillBlocked === false);
  await ctx.close();
}

console.log('\n── 10. 黃色條右上角多一顆小快門 ──');
{
  /* 底下那顆大的是主要的，這顆只是順手多一個。兩顆都要能拍，而且
     停用狀態一定要同步——只設一顆的話，另一顆看起來還能按，按下去
     卻沒反應，或對著已經中斷的串流拍。 */
  const { ctx, page, errors } = await open({ w: 900, h: 430 });
  ok('小快門在黃色條右欄', await page.evaluate(() =>
     !!document.querySelector('.now .now-side #shutter2')));
  // 橫拍不顯示大快門（空間讓給維運選項）；直拍還在，由第 13 節顧
  ok('橫拍不顯示大快門', await page.isHidden('#shutter'));

  const box = await page.locator('#shutter2').boundingBox();
  const now = await page.locator('.now').boundingBox();
  const cam = await page.locator('#camBox').boundingBox();
  console.log(`     小快門 ${Math.round(box.width)}×${Math.round(box.height)}　`
    + `x ${Math.round(box.x)}　取景框右緣 ${Math.round(cam.x + cam.width)}`);
  ok('戴手套按得到（≥ 40px 高）', box.height >= 40, String(box.height));
  ok('真的在右邊（取景框右側）', box.x >= cam.x + cam.width - 1,
     JSON.stringify({ shot: Math.round(box.x), camRight: Math.round(cam.x + cam.width) }));
  ok('在黃色條範圍內', box.y >= now.y - 1
     && box.y + box.height <= now.y + now.height + 1,
     JSON.stringify({ now: Math.round(now.y), shot: Math.round(box.y) }));
  /* 位置的依據是藍牙相機手把實體點的那個點，不是看起來順不順眼。
     快門在上、按住說話在下，中間留一條不接受點擊的死區。
     真正釘住手把座標的那條在下面「手把點」那一節。 */
  const mic = await page.locator('#vnMic').boundingBox();
  console.log(`     拍照 y ${Math.round(box.y)}–${Math.round(box.y + box.height)}　`
    + `麥克風 y ${Math.round(mic.y)}–${Math.round(mic.y + mic.height)}`);
  ok('按住說話在拍照下面', mic.y >= box.y + box.height - 1,
     JSON.stringify({ shotBottom: Math.round(box.y + box.height), micTop: Math.round(mic.y) }));
  ok('兩顆之間留了死區（≥ 4px）', mic.y - (box.y + box.height) >= 4,
     String(Math.round(mic.y - (box.y + box.height))));
  ok('橫拍時快門長得夠高（≥ 60px）', box.height >= 60, String(Math.round(box.height)));
  ok('橫拍時麥克風仍按得到（≥ 40px）', mic.height >= 40, String(Math.round(mic.height)));
  ok('黃色條沒有被撐高', Math.round(now.height) <= 150, String(Math.round(now.height)));

  /* 橫拍只剩小快門（大的讓位給維運選項），所以這裡只測小的；
     大快門在直拍還在，由第 13 節顧。 */
  await page.click('#shutter2'); await page.waitForTimeout(900);
  ok('小快門拍得成', (await page.evaluate(() => window.__pv.photos.length)) === 1,
     String(await page.evaluate(() => window.__pv.photos.length)));
  ok('橫拍時大快門是收起來的', await page.isHidden('#shutter'));

  // 停用狀態要一起走
  const both = await page.evaluate(() => {
    window.__pv._stopCam();
    return { a: document.getElementById('shutter').disabled,
             b: document.getElementById('shutter2').disabled };
  });
  console.log('     相機中斷後：' + JSON.stringify(both));
  ok('相機中斷時兩顆一起停用', both.a === true && both.b === true, JSON.stringify(both));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 10b. 藍牙相機手把點得到快門 ──');
{
  /* 這一節是整個右欄版面的唯一依據，其他都是附帶的。

     使用者用藍牙相機手把，它實體點的是螢幕上一個固定的點：原生相機
     App 那顆翻轉鏡頭鍵的位置。在他那支 iPhone（2778×1284，DPR 3）量到
     圓心是實體像素 (1109, 2605)，直拍 CSS (370, 868)；轉成橫拍是

         x = 直拍 y        = 868
         y = 428 - 直拍 x  = 58

     所以橫拍 926×428 時，(868, 58) 必須命中快門，而且要留邊距——
     接觸面有半徑，上緣貼著 58 的話 pointerdown 會落到隔壁去。
     先前就是這樣：快門 52–99，使用者回報「會拍照，但也會按到按住說話」。

     要改右欄的高度、順序或間距，先讓這一節過。 */
  const GX = 868, GY = 58, PAD = 12;
  const { ctx, page } = await open({ w: 926, h: 428, skipRot: true });
  await page.click('.tab[data-p="pShoot"]'); await page.waitForTimeout(300);

  const hit = await page.evaluate(([x, y]) => {
    const e = document.elementFromPoint(x, y);
    return e ? (e.id || e.className || e.tagName) : 'none';
  }, [GX, GY]);
  const sh = await page.locator('#shutter2').boundingBox();
  const mic = await page.locator('#vnMic').boundingBox();
  console.log(`     手把點 (${GX},${GY}) 命中 ${hit}　`
    + `拍照 y ${Math.round(sh.y)}–${Math.round(sh.y + sh.height)}　`
    + `麥克風 y ${Math.round(mic.y)}–${Math.round(mic.y + mic.height)}`);

  ok('手把點命中快門', hit === 'shutter2', hit);
  ok(`手把點離快門上緣 ≥ ${PAD}px`, GY - sh.y >= PAD, String(Math.round(GY - sh.y)));
  ok(`手把點離快門下緣 ≥ ${PAD}px`, (sh.y + sh.height) - GY >= PAD,
     String(Math.round((sh.y + sh.height) - GY)));
  ok('手把點在快門的水平範圍內', GX >= sh.x && GX <= sh.x + sh.width,
     JSON.stringify({ x: GX, shot: [Math.round(sh.x), Math.round(sh.x + sh.width)] }));

  /* 接觸面有半徑，所以不是一個點，是一小段。整段都要落在快門上。 */
  for (const dy of [-PAD, 0, PAD]) {
    const h = await page.evaluate(([x, y]) => {
      const e = document.elementFromPoint(x, y);
      return e ? (e.id || '') : '';
    }, [GX, GY + dy]);
    ok(`y=${GY + dy} 仍命中快門`, h === 'shutter2', h || 'none');
  }
  /* 麥克風絕對不能出現在手把那一帶，不然就回到「兩顆一起觸發」。 */
  ok('麥克風離手把點夠遠', mic.y > GY + PAD,
     JSON.stringify({ micTop: Math.round(mic.y), grip: GY }));
  await ctx.close();
}

console.log('\n── 11. 直式被擋時，小快門也不能拍 ──');
{
  // 遮罩蓋住大快門，但小快門在黃色條裡——要確認它也走同一條擋法
  const { ctx, page } = await open({ w: 390, h: 844 });
  ok('直式是擋住的', await page.evaluate(() => window.__pv._rotBlocked()) === true);
  const n0 = await page.evaluate(() => window.__pv.photos.length);
  await page.evaluate(() => document.getElementById('shutter2').click());
  await page.waitForTimeout(800);
  ok('小快門在直式時拍不出東西',
     (await page.evaluate(() => window.__pv.photos.length)) === n0,
     String(await page.evaluate(() => window.__pv.photos.length)));
  await ctx.close();
}

console.log('\n── 12. 橫拍時分頁列排到最下面 ──');
{
  /* 分頁列在上面會吃掉取景的高度，而且橫拍兩手握著時拇指在下緣。
     只動拍照頁——其他頁內容很長，分頁列排在後面要捲到最底才按得到。 */
  const { ctx, page, errors } = await open({ w: 900, h: 430 });
  const L = await page.evaluate(() => {
    const t = document.querySelector('.tabs').getBoundingClientRect();
    const c = document.getElementById('camBox').getBoundingClientRect();
    const s = document.getElementById('shutter').getBoundingClientRect();
    return { tabTop: Math.round(t.top), tabBottom: Math.round(t.bottom),
             camTop: Math.round(c.top), shotBottom: Math.round(s.bottom),
             vh: window.innerHeight,
             docH: document.documentElement.scrollHeight,
             cls: document.body.classList.contains('shoot-on') };
  });
  console.log('     ' + JSON.stringify(L));
  ok('body 掛上 shoot-on', L.cls === true);
  ok('分頁列在取景框下面', L.tabTop >= L.camTop, JSON.stringify(L));
  ok('分頁列在快門下面（最底下那一排）', L.tabTop >= L.shotBottom - 1, JSON.stringify(L));
  ok('分頁列還在畫面內', L.tabBottom <= L.vh + 1, JSON.stringify(L));
  ok('整頁還是不需要捲動', L.docH <= L.vh + 2, `docH=${L.docH} vh=${L.vh}`);

  // 排到下面還是要按得到（之前遮罩蓋住分頁列踩過一次）
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(400);
  ok('排到下面照樣按得到',
     await page.evaluate(() => document.getElementById('pSet').classList.contains('on')));
  ok('離開拍照頁就拿掉 shoot-on',
     await page.evaluate(() => !document.body.classList.contains('shoot-on')));

  // 其他頁不套用：內容很長，分頁列要留在上面
  const other = await page.evaluate(() => {
    const t = document.querySelector('.tabs').getBoundingClientRect();
    const p = document.getElementById('pSet').getBoundingClientRect();
    return { tabTop: Math.round(t.top), pageTop: Math.round(p.top) };
  });
  console.log('     設定頁：' + JSON.stringify(other));
  ok('設定頁的分頁列還在上面', other.tabTop <= other.pageTop, JSON.stringify(other));

  await page.click('.tab[data-p="pShoot"]'); await page.waitForTimeout(400);
  ok('回到拍照頁又排到下面',
     await page.evaluate(() => document.body.classList.contains('shoot-on')));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 13. 直拍不改動分頁列位置 ──');
{
  const { ctx, page } = await open({ w: 390, h: 844, skipRot: true });
  const P = await page.evaluate(() => {
    const t = document.querySelector('.tabs').getBoundingClientRect();
    const c = document.getElementById('camBox').getBoundingClientRect();
    return { tabTop: Math.round(t.top), camTop: Math.round(c.top) };
  });
  console.log('     ' + JSON.stringify(P));
  ok('直拍時分頁列仍在取景框上面', P.tabTop < P.camTop, JSON.stringify(P));
  await ctx.close();
}

console.log('\n── 14. 上傳前也能改維運區域與維運內容 ──');
{
  /* 這兩樣決定資料夾名（區域_內容_民國年日期），所以改了之後資料夾要跟著變，
     浮水印也要重蓋——照片上寫 A 場、卻傳到 B 場的資料夾是最糟的情況。 */
  const { ctx, page, errors, ups } = await open();
  await shootOne(page, '拍錯的案場', '拍錯的內容', '模組');
  const id = await page.evaluate(() => window.__pv.photos[0].id);
  const sumBefore = await boxSum(page, id);

  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  await page.click('.thumb .edit'); await page.waitForTimeout(400);
  ok('帶出目前的維運區域', (await page.inputValue('#edArea')) === '拍錯的案場',
     await page.inputValue('#edArea'));
  ok('帶出目前的維運內容', (await page.inputValue('#edWork')) === '拍錯的內容',
     await page.inputValue('#edWork'));
  ok('區域欄接上案場候選清單',
     (await page.getAttribute('#edArea', 'list')) === 'areaList');
  ok('內容欄接上內容候選清單',
     (await page.getAttribute('#edWork', 'list')) === 'workList');

  await page.fill('#edArea', '正確的案場');
  await page.fill('#edWork', '正確的內容');
  await page.fill('#edDate', '2026-03-07');
  await page.click('#btnEdSave');
  await page.waitForFunction(() => !document.getElementById('edit').classList.contains('on'),
    null, { timeout: 20000 });
  await page.waitForTimeout(500);

  const rec = await page.evaluate(() => {
    const p = window.__pv.photos[0];
    return { area: p.area, work: p.work, dest: window.__pv._destOf(p) };
  });
  console.log('     ' + JSON.stringify(rec));
  ok('記錄的區域改了', rec.area === '正確的案場', JSON.stringify(rec));
  ok('記錄的內容改了', rec.work === '正確的內容', JSON.stringify(rec));
  ok('資料夾三段都跟著變',
     /\/正確的案場_正確的內容_1150307$/.test(rec.dest), rec.dest);

  // 浮水印要真的重畫過，不是只改記錄
  const sumAfter = await boxSum(page, id);
  ok('浮水印重畫了', sumBefore !== sumAfter,
     JSON.stringify({ sumBefore, sumAfter }));

  // 在對話框裡打的新案場／新內容也要記起來
  const mem = await page.evaluate(() => ({
    a: window.__pv.set.areas || [], w: window.__pv.set.works || [] }));
  ok('新案場記進候選清單', mem.a.indexOf('正確的案場') >= 0, JSON.stringify(mem.a));
  ok('新內容記進候選清單', mem.w.indexOf('正確的內容') >= 0, JSON.stringify(mem.w));

  // 實際上傳要進改過的那個資料夾
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(250);
  await page.fill('#nUser', 'u'); await page.fill('#nPass', 'p');
  await page.click('#btnNasSave'); await page.waitForTimeout(400);
  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(300);
  await page.click('#btnSelAll'); await page.waitForTimeout(300);
  await page.click('#btnUpload'); await page.waitForTimeout(3000);
  console.log('     ' + JSON.stringify(ups.map(u => u.path)));
  ok('上傳進改過的資料夾',
     ups.length === 1 && /\/正確的案場_正確的內容_1150307$/.test(ups[0].path),
     JSON.stringify(ups));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 15. 區域改短了，框不能縮到露出舊字 ──');
{
  /* 框寬是由最長那一行決定的。長案場名改成短的，框會想變窄——
     但舊框還在底下，縮回去就會露出半截舊字。minW 要擋住。 */
  const { ctx, page } = await open();
  await shootOne(page, '高雄三民國小-風雨球場屋頂型區域名稱很長', '例行維護保養', '模組');
  const id = await page.evaluate(() => window.__pv.photos[0].id);
  const wide = await boxEdges(page, id);

  await page.click('.tab[data-p="pShots"]'); await page.waitForTimeout(400);
  await page.click('.thumb .edit'); await page.waitForTimeout(400);
  await page.fill('#edArea', '甲');
  await page.click('#btnEdSave');
  await page.waitForFunction(() => !document.getElementById('edit').classList.contains('on'),
    null, { timeout: 20000 });
  await page.waitForTimeout(500);

  const narrow = await boxEdges(page, id);
  console.log(`     框右緣：改前 ${wide.right}　改後 ${narrow.right}`);
  ok('框沒有縮回去', narrow.right >= wide.right - 2,
     JSON.stringify({ wide: wide.right, narrow: narrow.right }));

  // 框裡不該還留著舊的長案場名——深色像素要變少
  const dark = (pid) => page.evaluate(async (i2) => {
    const p = window.__pv.photos.filter(x => x.id === i2)[0];
    /* 2b 那一節把 createImageBitmap 換成一定失敗的版本，
       量測不能跟著壞掉——那裡會把原版存在 __realCIB。 */
    const cib = window.__realCIB || createImageBitmap;
    const im = await cib(p.blob);
    const cv = document.createElement('canvas');
    cv.width = im.width; cv.height = im.height;
    const c = cv.getContext('2d'); c.drawImage(im, 0, 0);
    const u = Math.max(cv.width, cv.height) / 1000;
    const pad = Math.round(24 * u);
    const x = Math.round(18 * u) + pad;
    const y = cv.height - Math.round(18 * u) - Math.round(p.box.h) + pad;
    const d = c.getImageData(x, y, Math.round(p.box.w) - pad * 2,
                             Math.round(p.box.h) - pad * 2).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 140 && d[i + 1] < 140) n++;
    return n;
  }, pid);
  const after = await dark(id);
  console.log('     框裡深色像素（改後）：' + after);
  ok('框裡有字（不是整片空白）', after > 500, String(after));
  await ctx.close();
}

console.log('\n── 16. 開啟時只啟動相機一次（快門不能卡住） ──');
{
  /* 2026-12-09 的回報：拍照按鈕卡住，按了沒反應。

     原因是初始化時多呼叫了一次 onTabShoot()，它裡面會 camResume()；
     那時候還沒有串流，camResume 會走 stopCam()+wakeCam() 先啟動相機一次，
     底下的 startCam() 就變成第二次。兩個 getUserMedia 重疊在 iOS 上很容易
     丟 AbortError，重試次數用完 camReady 就停在 false——快門永遠是停用的。

     所以這裡數的是「開啟到相機就緒之間，getUserMedia 被呼叫幾次」。 */
  const ctx = await browser.newContext({
    viewport: { width: 900, height: 430 }, permissions: ['camera', 'microphone'],
    isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.addInitScript(() => {
    window.__gum = 0;
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = function (c) { window.__gum++; return real(c); };
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2600);
  await page.waitForFunction(() => !document.getElementById('shutter2').disabled,
    null, { timeout: 15000 });

  const n = await page.evaluate(() => window.__gum);
  console.log('     getUserMedia 被呼叫 ' + n + ' 次');
  ok('開啟時只啟動相機一次', n === 1, String(n));
  ok('快門是可以按的', !(await page.isDisabled('#shutter2')));
  ok('body 有掛 shoot-on（橫拍分頁列靠它排到下面）',
     await page.evaluate(() => document.body.classList.contains('shoot-on')));

  // 連拍幾張，確認不會卡住
  for (let i = 1; i <= 3; i++) {
    await page.click('#shutter2');
    await page.waitForTimeout(900);
    const stuck = await page.isDisabled('#shutter2');
    ok(`第 ${i} 張拍完快門沒卡住`, !stuck);
  }
  ok('三張都存進去了', (await page.evaluate(() => window.__pv.photos.length)) === 3,
     String(await page.evaluate(() => window.__pv.photos.length)));
  ok('相機沒有被重啟（還是 1 次）', (await page.evaluate(() => window.__gum)) === 1,
     String(await page.evaluate(() => window.__gum)));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n════════════════════════');
console.log(`  通過 ${pass} / 失敗 ${fail}`);
console.log('════════════════════════');
await browser.close();
process.exit(fail ? 1 : 0);
