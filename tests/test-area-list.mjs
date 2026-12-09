import { chromium } from 'playwright';

// 維運區域改成可以打開頭就跳出用過的案場（原生 datalist）。
//
// 重點有兩個：
//   1. 新案場一定要還能直接打進去——所以用 datalist 不用 select
//   2. 打錯的字也會被記住，之後可能被選到，做出一個錯的資料夾。
//      那跟先前「上傳跑錯案場」是同一類問題：看起來正常，錯了沒人發現。
//      所以要有清掉的方式，而且判斷依據要客觀（有沒有照片／網格／底圖）。
const URL = process.env.TEST_URL || 'http://127.0.0.1:8088/photo-checklist.html';
let pass = 0, fail = 0;
const ok = (n, c, extra = '') => { c ? (pass++, console.log('  PASS ' + n)) : (fail++, console.log('  FAIL ' + n + (extra ? ' :: ' + extra : ''))); };

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--no-sandbox'] });

async function open() {
  const ctx = await browser.newContext({
    viewport: { width: 900, height: 430 }, permissions: ['camera'],
    isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  return { ctx, page, errors };
}
/* 按當下看得見的那顆快門。橫拍從 2026-12-09 起不顯示底下那顆大的
   （空間讓給維運選項），只剩黃色條右上角那顆。 */
async function tapShutter(page) {
  if (await page.isVisible('#shutter')) await page.click('#shutter');
  else await page.click('#shutter2');
}
const opts = (page) => page.evaluate(() =>
  [...document.querySelectorAll('#areaList option')].map(o => o.value));

async function shootAt(page, area) {
  await page.evaluate((a) => { window.__pv.set.area = a; window.__pv._fill(); }, area);
  await page.click('.tab[data-p="pShoot"]'); await page.waitForTimeout(250);
  await tapShutter(page); await page.waitForTimeout(900);
}

console.log('\n── 1. 欄位還是能自由輸入（新案場打得進去） ──');
{
  const { ctx, page, errors } = await open();
  const f = await page.evaluate(() => {
    const el = document.getElementById('sArea');
    return { tag: el.tagName.toLowerCase(), type: el.type, list: el.getAttribute('list'),
             hasDatalist: !!document.getElementById('areaList') };
  });
  console.log('     ' + JSON.stringify(f));
  ok('是 input 不是 select（新案場才打得進去）', f.tag === 'input', f.tag);
  ok('接上 datalist', f.list === 'areaList' && f.hasDatalist, JSON.stringify(f));

  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  await page.fill('#sArea', '一個全新的案場'); await page.waitForTimeout(250);
  ok('沒在清單裡的名字也打得進去',
     (await page.evaluate(() => window.__pv.set.area)) === '一個全新的案場');
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 2. 一開始就有東西可選（內建範本） ──');
{
  const { ctx, page } = await open();
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  const list = await opts(page);
  console.log('     ' + JSON.stringify(list));
  ok('清單不是空的', list.length > 0, String(list.length));
  ok('內建範本的案場在裡面', list.indexOf('祥利一期') >= 0, JSON.stringify(list));
  const hint = await page.textContent('#areaHint');
  ok('說明寫出目前有幾個', /\d+ 個/.test(hint), hint);
  ok('說明有講新案場直接打', /新案場/.test(hint), hint);
  await ctx.close();
}

console.log('\n── 3. 按儲存才記起來，打到一半不記 ──');
{
  const { ctx, page } = await open();
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);

  // 一個字一個字打，不該每打一個就多一筆「打到一半」的記錄
  await page.fill('#sArea', ''); await page.waitForTimeout(150);
  for (const ch of '柏緯二期') {
    await page.evaluate((c) => {
      const el = document.getElementById('sArea');
      el.value += c;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, ch);
    await page.waitForTimeout(60);
  }
  let typed = await page.evaluate(() => window.__pv.set.areas || []);
  console.log('     打完還沒存：' + JSON.stringify(typed));
  ok('打字過程中沒有記進去', typed.length === 0, JSON.stringify(typed));

  await page.click('#btnSaveSet'); await page.waitForTimeout(500);
  typed = await page.evaluate(() => window.__pv.set.areas || []);
  console.log('     存完：' + JSON.stringify(typed));
  ok('按了儲存才記起來', typed.indexOf('柏緯二期') >= 0, JSON.stringify(typed));
  ok('只記一筆完整的，沒有半截字', typed.length === 1, JSON.stringify(typed));
  ok('出現在候選清單裡', (await opts(page)).indexOf('柏緯二期') >= 0);
  await ctx.close();
}

console.log('\n── 4. 最近用的排最前面，不重複 ──');
{
  const { ctx, page } = await open();
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  for (const a of ['甲案場', '乙案場', '丙案場']) {
    await page.fill('#sArea', a); await page.waitForTimeout(120);
    await page.click('#btnSaveSet'); await page.waitForTimeout(350);
  }
  let typed = await page.evaluate(() => window.__pv.set.areas);
  console.log('     ' + JSON.stringify(typed));
  ok('最近存的排第一', typed[0] === '丙案場', JSON.stringify(typed));
  ok('三筆都在', typed.length === 3, JSON.stringify(typed));

  // 再存一次甲案場，應該移到最前面而不是多一筆
  await page.fill('#sArea', '甲案場'); await page.waitForTimeout(120);
  await page.click('#btnSaveSet'); await page.waitForTimeout(400);
  typed = await page.evaluate(() => window.__pv.set.areas);
  console.log('     ' + JSON.stringify(typed));
  ok('重複的移到最前面', typed[0] === '甲案場', JSON.stringify(typed));
  ok('沒有變成四筆', typed.length === 3, JSON.stringify(typed));

  const list = await opts(page);
  ok('候選清單也是最近的排前面', list[0] === '甲案場', JSON.stringify(list.slice(0, 4)));
  await ctx.close();
}

console.log('\n── 5. 拍了照片就記起來（不用另外按儲存） ──');
{
  const { ctx, page } = await open();
  await shootAt(page, '現場臨時加的案場');
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(350);
  const typed = await page.evaluate(() => window.__pv.set.areas || []);
  console.log('     ' + JSON.stringify(typed));
  ok('拍過的案場自己記起來', typed.indexOf('現場臨時加的案場') >= 0, JSON.stringify(typed));
  await ctx.close();
}

console.log('\n── 6. 相簿裡的案場也會出現在清單（即使沒輸入過） ──');
{
  const { ctx, page } = await open();
  await shootAt(page, '只拍過沒存過');
  // 把輸入記錄清空，只剩照片這個來源
  await page.evaluate(() => { window.__pv.set.areas = []; window.__pv._fill(); });
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(350);
  const list = await opts(page);
  ok('照片記的案場也在清單裡', list.indexOf('只拍過沒存過') >= 0,
     JSON.stringify(list.slice(0, 6)));
  await ctx.close();
}

console.log('\n── 7. 清掉打錯的：判斷依據是有沒有在用 ──');
{
  /* 打錯字也會被記住，之後可能被選到，做出一個錯的資料夾。
     「有在用」的依據要客觀：有照片、有網格、或有底圖；目前設定用的也留著。 */
  const { ctx, page, errors } = await open();
  await shootAt(page, '真的有拍的案場');          // 有照片 → 要留
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  for (const a of ['祥利一期', '打錯的案場甲', '打錯的案場乙']) {
    await page.fill('#sArea', a); await page.waitForTimeout(120);
    await page.click('#btnSaveSet'); await page.waitForTimeout(350);
  }
  // 最後停在一個不相干的名字，免得「目前設定用的」把要清的那筆留下來
  await page.fill('#sArea', '真的有拍的案場'); await page.waitForTimeout(120);
  await page.click('#btnSaveSet'); await page.waitForTimeout(400);

  const use = await page.evaluate(() => ({
    photo: window.__pv._areaInUse('真的有拍的案場'),
    seed: window.__pv._areaInUse('祥利一期'),
    typo: window.__pv._areaInUse('打錯的案場甲'),
    cur: window.__pv._areaInUse(window.__pv.set.area)
  }));
  console.log('     ' + JSON.stringify(use));
  ok('有照片的算在用', use.photo === true);
  ok('有內建網格的算在用', use.seed === true);
  ok('沒照片沒圖的不算在用', use.typo === false);
  ok('目前設定用的一律留著', use.cur === true);

  const before = await page.evaluate(() => (window.__pv.set.areas || []).slice());
  console.log('     清之前：' + JSON.stringify(before));
  await page.click('#btnAreaPrune'); await page.waitForTimeout(600);
  const after = await page.evaluate(() => (window.__pv.set.areas || []).slice());
  console.log('     清之後：' + JSON.stringify(after));
  ok('兩筆打錯的清掉了',
     after.indexOf('打錯的案場甲') < 0 && after.indexOf('打錯的案場乙') < 0,
     JSON.stringify(after));
  ok('有照片的留著', after.indexOf('真的有拍的案場') >= 0, JSON.stringify(after));
  ok('有內建網格的留著', after.indexOf('祥利一期') >= 0, JSON.stringify(after));

  const st = await page.textContent('#setState');
  console.log('     ' + st.trim().slice(0, 90));
  ok('有說清掉哪幾筆', /打錯的案場甲/.test(st), st.slice(0, 90));
  ok('有講沒動到照片和 NAS', /沒有動到/.test(st), st.slice(0, 90));

  // 照片不能被動到——清的只是候選清單
  ok('照片一張都沒少', (await page.evaluate(() => window.__pv.photos.length)) === 1);
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 8. 沒有輸入記錄時不顯示清除鈕 ──');
{
  const { ctx, page } = await open();
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  ok('一開始沒有東西可清，鈕收起來', await page.isHidden('#areaPruneRow'));
  await page.fill('#sArea', '某案場'); await page.waitForTimeout(120);
  await page.click('#btnSaveSet'); await page.waitForTimeout(400);
  ok('存過之後鈕才出現', await page.isVisible('#areaPruneRow'));
  await ctx.close();
}

console.log('\n── 9. 記錄撐不爆（上限 40 筆） ──');
{
  const { ctx, page } = await open();
  await page.evaluate(() => {
    for (let i = 0; i < 60; i++) window.__pv._rememberArea('案場' + i);
  });
  const n = await page.evaluate(() => window.__pv.set.areas.length);
  const first = await page.evaluate(() => window.__pv.set.areas[0]);
  console.log(`     ${n} 筆，第一筆 ${first}`);
  ok('上限 40 筆', n === 40, String(n));
  ok('留下來的是最近的', first === '案場59', first);
  await ctx.close();
}

console.log('\n── 10. 維運內容也是同一套下拉 ──');
{
  /* 資料夾名是 區域_內容_日期，維運內容打錯一樣會做出錯的資料夾。
     來源比案場少兩種：維運內容沒有網格也沒有底圖。 */
  const { ctx, page, errors } = await open();
  const f = await page.evaluate(() => {
    const el = document.getElementById('sWork');
    return { tag: el.tagName.toLowerCase(), list: el.getAttribute('list'),
             hasDatalist: !!document.getElementById('workList') };
  });
  ok('是 input 接 datalist', f.tag === 'input' && f.list === 'workList'
     && f.hasDatalist, JSON.stringify(f));

  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  ok('一開始沒有記錄，清除鈕收起來', await page.isHidden('#workPruneRow'));

  await page.fill('#sWork', 'Q4定檢'); await page.waitForTimeout(120);
  await page.click('#btnSaveSet'); await page.waitForTimeout(450);
  const w = await page.evaluate(() =>
    [...document.querySelectorAll('#workList option')].map(o => o.value));
  console.log('     ' + JSON.stringify(w));
  ok('存了就記起來', w.indexOf('Q4定檢') >= 0, JSON.stringify(w));
  ok('清除鈕出現了', await page.isVisible('#workPruneRow'));
  const hint = await page.textContent('#workHint');
  ok('說明寫出目前有幾個', /\d+ 個/.test(hint), hint);
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 11. 維運內容的「有在用」只看照片和目前設定 ──');
{
  const { ctx, page } = await open();
  await shootAt(page, '某案場');   // 會用到當下的維運內容
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  const usedWork = await page.evaluate(() => window.__pv.photos[0].work);
  for (const w of ['打錯的內容甲', '打錯的內容乙']) {
    await page.fill('#sWork', w); await page.waitForTimeout(120);
    await page.click('#btnSaveSet'); await page.waitForTimeout(350);
  }
  // 停回有照片在用的那個，免得「目前設定用的」把要清的留下來
  await page.fill('#sWork', usedWork); await page.waitForTimeout(120);
  await page.click('#btnSaveSet'); await page.waitForTimeout(400);

  const use = await page.evaluate((uw) => ({
    photo: window.__pv._workInUse(uw),
    typo: window.__pv._workInUse('打錯的內容甲')
  }), usedWork);
  console.log('     ' + JSON.stringify(use));
  ok('有照片在用的算在用', use.photo === true);
  ok('沒照片的不算在用', use.typo === false);

  await page.click('#btnWorkPrune'); await page.waitForTimeout(600);
  const after = await page.evaluate(() => window.__pv.set.works || []);
  console.log('     清之後：' + JSON.stringify(after));
  ok('打錯的清掉了', after.indexOf('打錯的內容甲') < 0
     && after.indexOf('打錯的內容乙') < 0, JSON.stringify(after));
  ok('有照片在用的留著', after.indexOf(usedWork) >= 0, JSON.stringify(after));
  ok('照片一張都沒少', (await page.evaluate(() => window.__pv.photos.length)) === 1);
  await ctx.close();
}

console.log('\n════════════════════════');
console.log(`  通過 ${pass} / 失敗 ${fail}`);
console.log('════════════════════════');
await browser.close();
process.exit(fail ? 1 : 0);
