import { chromium } from 'playwright';

// 兩個新功能：
//   A. 按住說話 → 辨識 → 字進備註欄 → 印在照片浮水印上
//   B. 真的閃光燈（torch）
//
// 語音辨識本身在無頭瀏覽器裡跑不起來（沒有 Google 的語音服務、也沒有麥克風），
// 所以這裡驗的是「辨識結果進來之後」的每一段：進欄位、進浮水印、進記錄、
// 換頁要放掉麥克風、不支援時要停用按鈕而不是假裝能用。
// 真正的辨識準不準只能在實機上試——這點在報告裡要講清楚，不要用通過的
// 測試項數冒充。
//
// 閃光燈同理：假相機沒有 LED，getCapabilities() 不會有 torch。
// 所以把能力值灌進去，驗兩條分支都對（有燈給按鈕、沒燈說清楚並隱藏）。
const URL = process.env.TEST_URL || 'http://127.0.0.1:8088/photo-checklist.html';
let pass = 0, fail = 0;
const ok = (n, c, extra = '') => { c ? (pass++, console.log('  PASS ' + n)) : (fail++, console.log('  FAIL ' + n + (extra ? ' :: ' + extra : ''))); };

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--no-sandbox'] });

async function open() {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, permissions: ['camera', 'microphone'],
    isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  /* 這幾支測試跑的是直式視窗，但拍照頁從 2026-12-08 起直式會被擋住。
     這裡按掉遮罩（等同使用者按「仍要直式拍攝」），讓測試專注在自己要驗的
     東西上。遮罩本身另有 test-edit-rotate.mjs 在驗。 */
  await page.evaluate(() => window.__pv._setRotSkip(true));
  return { ctx, page, errors };
}

// 浮水印白底框的上緣在第幾個 pixel row。有備註的話框會變高，上緣就會往上跑。
async function boxTop(page, note) {
  return page.evaluate((n) => {
    const cv = document.createElement('canvas');
    cv.width = 1200; cv.height = 900;
    const c = cv.getContext('2d');
    c.fillStyle = '#204060'; c.fillRect(0, 0, 1200, 900);   // 深色底，白框才看得出來
    window.__pv.stamp(cv, { area: '甲案場', work: '例行維護保養',
                            item: '模組', when: new Date(), note: n });
    const d = c.getImageData(30, 0, 1, 900).data;           // 掃左邊一條直線
    for (let y = 0; y < 900; y++) {
      const i = y * 4;
      if (d[i] > 180 && d[i + 1] > 180 && d[i + 2] > 180) return y;
    }
    return -1;
  }, note);
}

console.log('\n── 1. 備註欄在拍照頁，預設是空的 ──');
{
  const { ctx, page, errors } = await open();
  ok('看得到按住說話的按鈕', await page.isVisible('#vnMic'));
  /* 麥克風鈕在黃色條右欄，位置沒動過。2026-12-08 右欄上方多了一顆小快門，
     AI 勾選讓位移到左欄，但麥克風留在原地。 */
  ok('麥克風鈕在黃色條右欄', await page.evaluate(() =>
     !!document.querySelector('.now .now-side #vnMic')));
  ok('AI 勾選移到左欄了', await page.evaluate(() =>
     !!document.querySelector('.now .now-main #nowAi')));
  {
    // boundingBox() 給的是 {x,y,width,height}，沒有 top/bottom
    const m = await page.locator('#vnMic').boundingBox();
    const sh = await page.locator('#shutter2').boundingBox();
    console.log(`     麥克風 y ${Math.round(m.y)}–${Math.round(m.y + m.height)}　小快門 y ${Math.round(sh.y)}–${Math.round(sh.y + sh.height)}`);
    /* 2026-12-09：快門在上、按住說話在下，而且兩顆之間要留一條不接受
       點擊的死區。死區是給藍牙相機手把用的——它點在快門邊緣時，擦到的
       應該是空白，不是麥克風。真正釘住手把座標的那條在 edit-rotate，
       這裡只確認上下關係和死區還在。 */
    ok('按住說話在拍照下面', m.y >= sh.y + sh.height - 1,
       JSON.stringify({ shotBottom: Math.round(sh.y + sh.height), micTop: Math.round(m.y) }));
    ok('兩顆之間留了死區（≥ 4px）', m.y - (sh.y + sh.height) >= 4,
       String(Math.round(m.y - (sh.y + sh.height))));
    ok('死區不吃點擊', await page.evaluate(([mt, sb, x]) => {
      const e = document.elementFromPoint(x, (mt + sb) / 2);
      return !e || (e.id !== 'vnMic' && e.id !== 'shutter2');
    }, [m.y, sh.y + sh.height, m.x + m.width / 2]));
    ok('直拍時麥克風鈕夠大（≥ 44px）', m.height >= 44, String(m.height));
  }
  /* 長案場名不能跑到右欄底下——那一行要看得出現在在哪個案場。
     注意一定要從設定頁真的改下去：_fill() 只填表單，不會重畫黃色條，
     用它來設值的話這裡量到的還是舊案場，斷言就變成假的。 */
  const LONG = '高雄三民國小-風雨球場屋頂型';
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(250);
  await page.fill('#sArea', LONG); await page.waitForTimeout(250);
  await page.click('.tab[data-p="pShoot"]'); await page.waitForTimeout(300);

  const shown = await page.textContent('#nowMeta');
  console.log('     黃色條：' + shown.trim());
  // 這一條本身就是個 bug 的迴歸測試：以前改了維運區域，黃色條還停在舊值
  ok('改了維運區域，黃色條立刻跟著變', shown.indexOf(LONG) >= 0, shown);

  const hit = await page.evaluate(() => {
    const r = (s) => { const e = document.querySelector(s); const b = e.getBoundingClientRect();
      return { left: Math.round(b.left), right: Math.round(b.right) }; };
    return { meta: r('#nowMeta'), item: r('#nowItem'), side: r('.now-side') };
  });
  console.log('     ' + JSON.stringify(hit));
  ok('長案場名沒有伸到右欄底下', hit.meta.right <= hit.side.left + 1, JSON.stringify(hit));
  ok('項目名稱也沒有', hit.item.right <= hit.side.left + 1, JSON.stringify(hit));

  // 提示文字裡的排版標記要真的變成粗體，不是把 <b> 印出來
  const hint = await page.$eval('#vnHint', el => ({ html: el.innerHTML, text: el.textContent }));
  ok('提示沒有把標籤當字面印出來', hint.text.indexOf('<b>') < 0, hint.text.slice(0, 70));
  ok('提示的重點真的是粗體', /<b>/.test(hint.html), hint.html.slice(0, 70));

  /* 2026-12-09 起備註欄平常是收起來的，空間讓給維運選項。
     按過「按住說話」之後才打開，直到備註清掉或拍完才收回去。 */
  ok('備註欄平常收起來', await page.isHidden('#vnBox'));
  ok('_vnOpen() 是 false', (await page.evaluate(() => window.__pv._vnOpen())) === false);
  ok('還沒按過麥克風', (await page.evaluate(() => window.__pv._vnUsed)) === false);
  ok('備註預設是空的', (await page.evaluate(() => window.__pv._note())) === '');
  ok('清除鈕一開始是停用的', await page.isDisabled('#vnClear'));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 2. 辨識出來的字會接進備註欄 ──');
{
  const { ctx, page } = await open();
  await page.evaluate(() => window.__pv._vnAppend('第3串匯流箱溫度偏高'));
  await page.waitForTimeout(200);
  ok('字進了欄位', (await page.inputValue('#vnText')) === '第3串匯流箱溫度偏高',
     await page.inputValue('#vnText'));
  ok('_note() 讀得到', (await page.evaluate(() => window.__pv._note())) === '第3串匯流箱溫度偏高');
  ok('外框變成作用中', await page.evaluate(() =>
     document.getElementById('vnBox').classList.contains('on')));
  ok('有字之後備註欄就打開了', await page.isVisible('#vnBox'));
  ok('清除鈕可以按了', !(await page.isDisabled('#vnClear')));

  // 再說一段要接在後面，不是把前面蓋掉
  await page.evaluate(() => window.__pv._vnAppend('已回報'));
  await page.waitForTimeout(150);
  const v = await page.inputValue('#vnText');
  console.log('     ' + v);
  ok('第二段接在後面', /第3串匯流箱溫度偏高/.test(v) && /已回報/.test(v), v);

  // 可以直接改（語音對這類專業詞不會準，能改才可用）
  // 欄位是開著的（上面已經有字），可以直接改
  await page.fill('#vnText', '第3串匯流箱溫度偏高，已回報');
  await page.waitForTimeout(150);
  ok('可以手動改掉', (await page.evaluate(() => window.__pv._note())) === '第3串匯流箱溫度偏高，已回報');

  await page.click('#vnClear'); await page.waitForTimeout(200);
  ok('清除鈕清得掉', (await page.evaluate(() => window.__pv._note())) === '');
  ok('清掉後外框回到一般狀態', await page.evaluate(() =>
     !document.getElementById('vnBox').classList.contains('on')));
  ok('清掉後又收起來', await page.isHidden('#vnBox'));
  await ctx.close();
}

console.log('\n── 3. 備註真的印進照片，也存進記錄 ──');
{
  const { ctx, page, errors } = await open();
  const bare = await boxTop(page, '');
  const withNote = await boxTop(page, '第3串匯流箱溫度偏高');
  console.log(`     浮水印框上緣：沒備註 y=${bare}　有備註 y=${withNote}`);
  ok('沒備註時畫得出浮水印', bare > 0, String(bare));
  ok('加了備註框會變高（字真的畫進去了）', withNote > 0 && withNote < bare,
     `bare=${bare} note=${withNote}`);

  // 長備註要折行，框會更高
  const long = await boxTop(page,
    '第3串匯流箱溫度偏高，紅外線量到 78 度，旁邊兩串正常，初判是端子鬆動，已回報並安排複檢');
  console.log(`     長備註 y=${long}`);
  ok('長備註會折行（框比短備註更高）', long > 0 && long < withNote,
     `note=${withNote} long=${long}`);

  // 拍一張，備註要同時燒進像素、也寫進記錄
  await page.evaluate(() => {
    window.__pv.set.area = '甲案場'; window.__pv._fill();
    window.__pv._vnAppend('端子鬆動');
  });
  await page.waitForTimeout(200);
  await page.click('#shutter'); await page.waitForTimeout(900);
  const rec = await page.evaluate(() => {
    const p = window.__pv.photos[0];
    return p ? { note: p.note, area: p.area } : null;
  });
  console.log('     ' + JSON.stringify(rec));
  ok('記錄裡有 note（像素裡的字沒辦法用程式讀回來）', rec && rec.note === '端子鬆動',
     JSON.stringify(rec));
  ok('案場也記對了', rec && rec.area === '甲案場', JSON.stringify(rec));

  /* 拍完就清掉。備註是「這一張」的，不是接下來每一張的——留著的話，
     下一張不需要備註的照片會被蓋上同一行字，而且那種錯沒人會發現。 */
  ok('拍完備註自動清掉', (await page.evaluate(() => window.__pv._note())) === '',
     await page.inputValue('#vnText'));
  const h = await page.textContent('#vnHint');
  ok('有說清掉了，不是莫名其妙消失', /清掉/.test(h), h);

  // 下一張就不該再帶著上一張的備註
  await page.click('#shutter'); await page.waitForTimeout(900);
  const two = await page.evaluate(() => window.__pv.photos.map(p => p.note || null));
  console.log('     兩張的 note：' + JSON.stringify(two));
  ok('只有第一張有備註', two.filter(n => n === '端子鬆動').length === 1, JSON.stringify(two));
  ok('第二張沒有被蓋上同一句', two.filter(n => n === null).length === 1, JSON.stringify(two));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 4. 沒備註的照片不要多一行空的「備註:」 ──');
{
  const { ctx, page } = await open();
  const r = await page.evaluate(() => {
    const mk = (n) => {
      const cv = document.createElement('canvas');
      cv.width = 1200; cv.height = 900;
      const c = cv.getContext('2d');
      c.fillStyle = '#204060'; c.fillRect(0, 0, 1200, 900);
      window.__pv.stamp(cv, { area: '甲案場', work: '例行維護保養',
                            item: '模組', when: new Date(), note: n });
      const d = c.getImageData(30, 0, 1, 900).data;
      for (let y = 0; y < 900; y++) {
        const i = y * 4;
        if (d[i] > 180 && d[i + 1] > 180 && d[i + 2] > 180) return y;
      }
      return -1;
    };
    return { empty: mk(''), spaces: mk('   '), nul: mk(null), undef: mk(undefined) };
  });
  console.log('     ' + JSON.stringify(r));
  ok('空字串和 null／undefined 框一樣高', r.empty === r.nul && r.empty === r.undef,
     JSON.stringify(r));
  ok('只有空白的備註不算備註', r.spaces === r.empty, JSON.stringify(r));
  await ctx.close();
}

console.log('\n── 5. 折行本身 ──');
{
  const { ctx, page } = await open();
  const r = await page.evaluate(() => {
    const c = document.createElement('canvas').getContext('2d');
    c.font = '700 25px sans-serif';
    return {
      short: window.__pv._wrapText(c, '短', 400).length,
      long: window.__pv._wrapText(c, '一'.repeat(60), 400).length,
      nl: window.__pv._wrapText(c, 'A\nB', 400),
      empty: window.__pv._wrapText(c, '', 400)
    };
  });
  console.log('     ' + JSON.stringify(r));
  ok('短的不折', r.short === 1, JSON.stringify(r));
  ok('長的會折成多行', r.long > 1, JSON.stringify(r));
  ok('換行符自己成一行', r.nl.length === 2 && r.nl[0] === 'A' && r.nl[1] === 'B', JSON.stringify(r.nl));
  ok('空字串不會爆（回一個空行）', r.empty.length === 1, JSON.stringify(r.empty));
  await ctx.close();
}

console.log('\n── 6. 不支援語音辨識的瀏覽器要說清楚，不要假裝能用 ──');
{
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, permissions: ['camera'], isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // 在任何程式跑之前就把兩個介面拿掉，模擬 iOS 舊版
  await page.addInitScript(() => {
    try { delete window.SpeechRecognition; } catch (e) {}
    try { delete window.webkitSpeechRecognition; } catch (e) {}
    Object.defineProperty(window, 'SpeechRecognition', { value: undefined, configurable: true });
    Object.defineProperty(window, 'webkitSpeechRecognition', { value: undefined, configurable: true });
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  /* 這幾支測試跑的是直式視窗，但拍照頁從 2026-12-08 起直式會被擋住。
     這裡按掉遮罩（等同使用者按「仍要直式拍攝」），讓測試專注在自己要驗的
     東西上。遮罩本身另有 test-edit-rotate.mjs 在驗。 */
  await page.evaluate(() => window.__pv._setRotSkip(true));

  ok('程式知道不支援', (await page.evaluate(() => window.__pv._hasSR)) === false);
  ok('麥克風按鈕停用', await page.isDisabled('#vnMic'));
  /* 不支援語音時備註欄要一直開著：麥克風鈕是停用的，打字是唯一的路，
     跟著藏起來的話這支手機就完全沒辦法加備註。 */
  ok('不支援語音時備註欄一直開著', await page.isVisible('#vnBox'));
  ok('_vnOpen() 是 true', (await page.evaluate(() => window.__pv._vnOpen())) === true);
  const hint = await page.textContent('#vnHint');
  console.log('     ' + hint.trim());
  ok('說明有提到不支援', /不支援/.test(hint), hint);
  ok('說明告訴他可以打字', /打字/.test(hint), hint);
  // 重點：打字這條路不能跟著壞掉
  await page.fill('#vnText', '手打的備註');
  await page.waitForTimeout(150);
  ok('還是可以打字', (await page.evaluate(() => window.__pv._note())) === '手打的備註');
  ok('打字的備註也印得進照片', (await boxTop(page, '手打的備註')) < (await boxTop(page, '')));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 7. 換頁要放掉麥克風 ──');
{
  const { ctx, page } = await open();
  // 不真的啟動辨識（無頭環境起不來），驗的是換頁會呼叫到 vnStop 這條路
  ok('一開始不在錄音', (await page.evaluate(() => window.__pv._recing)) === false);
  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(300);
  ok('換到設定頁後也不在錄音', (await page.evaluate(() => window.__pv._recing)) === false);
  await page.click('.tab[data-p="pShoot"]'); await page.waitForTimeout(300);
  ok('回到拍照頁備註欄仍是收起來的（沒有字也沒在錄音）',
     await page.isHidden('#vnBox'));

  await ctx.close();
}

console.log('\n── 7b. 沒有閃光燈的手機，換頁一樣要放掉麥克風 ──');
{
  /* 2026-12-08 之前 onTabShoot 裡的 `if(!torchCaps) return;` 擋在 vnStop
     前面，所以沒有閃光燈的手機（多數 iPhone）換頁時麥克風一直開著，
     而且完全看不出來。

     驗這條不能去換 window.__pv._vnStop——onTabShoot 呼叫的是模組內部那個
     函式，換外面的 hook 攔不到，測試會變成永遠通過的假測試。
     所以改成灌一個假的 SpeechRecognition，讓它真的進入錄音狀態，
     再看換頁之後有沒有停下來。 */
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, permissions: ['camera', 'microphone'],
    isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.addInitScript(() => {
    function FakeSR() {}
    FakeSR.prototype.start = function () {
      if (this.onstart) this.onstart();
    };
    FakeSR.prototype.stop = function () {
      if (this.onend) this.onend();
    };
    FakeSR.prototype.abort = FakeSR.prototype.stop;
    window.SpeechRecognition = FakeSR;
    window.webkitSpeechRecognition = FakeSR;
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  await page.evaluate(() => window.__pv._setRotSkip(true));

  ok('假的語音介面有被認到', (await page.evaluate(() => window.__pv._hasSR)) === true);
  // 明確模擬「這支手機沒有閃光燈」——就是會踩到那個 return 的情況
  await page.evaluate(() => window.__pv._setTorchCaps(false));

  await page.dispatchEvent('#vnMic', 'pointerdown', { pointerId: 1, bubbles: true });
  await page.waitForTimeout(300);
  ok('按住之後真的在錄音', (await page.evaluate(() => window.__pv._recing)) === true,
     String(await page.evaluate(() => window.__pv._recing)));

  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(400);
  ok('換頁之後麥克風放掉了', (await page.evaluate(() => window.__pv._recing)) === false,
     String(await page.evaluate(() => window.__pv._recing)));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 7c. 按過「按住說話」就打開備註欄，沒辨識到也要留著 ──');
{
  /* 按了卻沒辨識到東西才最需要那個欄位——「沒聽到聲音，再按住說一次」
     那行提示就寫在裡面。用「現在有沒有字」當條件的話，這種時候欄位會
     縮回去，連錯誤訊息都看不到。 */
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, permissions: ['camera', 'microphone'],
    isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  // 假的語音介面：按得起來，但什麼都沒辨識到
  await page.addInitScript(() => {
    function FakeSR() {}
    FakeSR.prototype.start = function () { if (this.onstart) this.onstart(); };
    FakeSR.prototype.stop = function () { if (this.onend) this.onend(); };
    FakeSR.prototype.abort = FakeSR.prototype.stop;
    window.SpeechRecognition = FakeSR;
    window.webkitSpeechRecognition = FakeSR;
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  await page.evaluate(() => window.__pv._setRotSkip(true));

  ok('一開始收起來', await page.isHidden('#vnBox'));

  await page.dispatchEvent('#vnMic', 'pointerdown', { pointerId: 1, bubbles: true });
  await page.waitForTimeout(250);
  ok('按住時打開', await page.isVisible('#vnBox'));

  await page.dispatchEvent('#vnMic', 'pointerup', { pointerId: 1, bubbles: true });
  await page.waitForTimeout(400);
  ok('放開後沒辨識到東西', (await page.evaluate(() => window.__pv._note())) === '');
  ok('欄位還是開著的（不然看不到錯誤訊息）', await page.isVisible('#vnBox'));
  const h = await page.textContent('#vnHint');
  console.log('     ' + h.trim());
  ok('看得到「再試一次」之類的提示', h.trim().length > 0, h);

  /* 清掉就收回去。✕ 這時候要是能按的——沒有字但欄位開著，
     停用的話就沒辦法把它收回去，只能等拍完。 */
  ok('沒有字時 ✕ 仍然可以按（不然收不回去）',
     !(await page.isDisabled('#vnClear')));
  await page.click('#vnClear'); await page.waitForTimeout(300);
  ok('按了清除就收回去', await page.isHidden('#vnBox'));
  ok('_vnUsed 歸零', (await page.evaluate(() => window.__pv._vnUsed)) === false);

  // 拍完也要收回去（就算當時沒打出字）
  await page.dispatchEvent('#vnMic', 'pointerdown', { pointerId: 1, bubbles: true });
  await page.waitForTimeout(200);
  await page.dispatchEvent('#vnMic', 'pointerup', { pointerId: 1, bubbles: true });
  await page.waitForTimeout(300);
  ok('再按一次又打開', await page.isVisible('#vnBox'));
  await page.click('#shutter'); await page.waitForTimeout(1000);
  ok('拍完收回去', await page.isHidden('#vnBox'));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 7d. 一按就放＝誤觸，不要留下紅字也不要打開備註欄 ──');
{
  /* 藍牙相機手把點在快門邊緣時會擦到麥克風鈕，產生一次「按下去馬上放開」
     的點擊。那不是要說話：
       - 備註欄不該因此打開（使用者沒有要寫備註）
       - 也不該留「沒有辨識到內容，再試一次」那行紅字，看起來像壞了

     180ms 是門檻。7c 那一節按住 250ms，是真的要說話，不受這條影響——
     兩節一起跑才看得出門檻有沒有抓對。 */
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, permissions: ['camera', 'microphone'],
    isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.addInitScript(() => {
    function FakeSR() {}
    FakeSR.prototype.start = function () { if (this.onstart) this.onstart(); };
    FakeSR.prototype.stop = function () { if (this.onend) this.onend(); };
    FakeSR.prototype.abort = FakeSR.prototype.stop;
    window.SpeechRecognition = FakeSR;
    window.webkitSpeechRecognition = FakeSR;
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  await page.evaluate(() => window.__pv._setRotSkip(true));

  ok('一開始收起來', await page.isHidden('#vnBox'));

  // 一按就放：同一個 tick 內 down + up
  await page.evaluate(() => {
    const m = document.getElementById('vnMic');
    const o = { pointerId: 1, bubbles: true, cancelable: true };
    m.dispatchEvent(new PointerEvent('pointerdown', o));
    m.dispatchEvent(new PointerEvent('pointerup', o));
  });
  await page.waitForTimeout(400);

  ok('誤觸之後沒有在錄音', (await page.evaluate(() => window.__pv._recing)) === false,
     String(await page.evaluate(() => window.__pv._recing)));
  ok('誤觸不打開備註欄', await page.isHidden('#vnBox'));
  ok('_vnUsed 沒有被設起來', (await page.evaluate(() => window.__pv._vnUsed)) === false,
     String(await page.evaluate(() => window.__pv._vnUsed)));
  const hint = (await page.textContent('#vnHint')).trim();
  console.log('     誤觸後的提示：' + (hint || '(空的)'));
  ok('誤觸不留紅字', hint === '', hint);

  // 真的按住還是要能用——門檻不能把正常使用也擋掉
  await page.dispatchEvent('#vnMic', 'pointerdown', { pointerId: 2, bubbles: true });
  await page.waitForTimeout(300);
  ok('按住 300ms 仍然會錄音', (await page.evaluate(() => window.__pv._recing)) === true,
     String(await page.evaluate(() => window.__pv._recing)));
  await page.dispatchEvent('#vnMic', 'pointerup', { pointerId: 2, bubbles: true });
  await page.waitForTimeout(300);
  ok('正常按住之後備註欄是開的', await page.isVisible('#vnBox'));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 8. 閃光燈：裝置沒有就不給按鈕 ──');
{
  const { ctx, page, errors } = await open();
  // 假相機沒有 LED，所以這是真實的「不支援」狀態
  const t = await page.evaluate(() => window.__pv._torch);
  console.log('     ' + JSON.stringify(t));
  ok('偵測結果是沒有閃光燈', t.caps === false, JSON.stringify(t));
  ok('按鈕藏起來', await page.isHidden('#btnTorch'));
  const h = await page.textContent('#torchHint');
  console.log('     ' + h.trim());
  ok('說明講出為什麼沒有', /不支援/.test(h), h);
  ok('說明提到 iPhone 與 Android 的差別', /iPhone/.test(h) && /Android/.test(h), h);
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 9. 閃光燈：有燈就給按鈕，開關要能切 ──');
{
  const { ctx, page, errors } = await open();
  // 灌進「這台有燈」，並讓 applyConstraints 收下 torch
  const applied = await page.evaluate(() => {
    const got = [];
    const t = window.__pv._track();
    t.applyConstraints = function (c) {
      const adv = (c && c.advanced && c.advanced[0]) || {};
      if ('torch' in adv) got.push(adv.torch);
      return Promise.resolve();
    };
    window.__torchLog = got;
    window.__pv._setTorchCaps(true);
    return true;
  });
  ok('能力值灌進去了', applied);
  ok('按鈕顯示出來', await page.isVisible('#btnTorch'));
  const h = await page.textContent('#torchHint');
  ok('說明改成「可以開關」', /可以開關閃光燈/.test(h), h);

  await page.click('#btnTorch'); await page.waitForTimeout(400);
  let t = await page.evaluate(() => window.__pv._torch);
  console.log('     開燈後：' + JSON.stringify(t));
  ok('狀態變成開', t.on === true, JSON.stringify(t));
  ok('按鈕亮起來', await page.evaluate(() =>
     document.getElementById('btnTorch').classList.contains('on')));
  ok('aria-pressed 跟著變', (await page.getAttribute('#btnTorch', 'aria-pressed')) === 'true');
  ok('真的對 track 下了 torch:true', await page.evaluate(() =>
     window.__torchLog.slice(-1)[0] === true), await page.evaluate(() => JSON.stringify(window.__torchLog)));

  await page.click('#btnTorch'); await page.waitForTimeout(400);
  t = await page.evaluate(() => window.__pv._torch);
  ok('再按一次關掉', t.on === false, JSON.stringify(t));
  ok('也真的下了 torch:false', await page.evaluate(() =>
     window.__torchLog.slice(-1)[0] === false));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 10. 閃光燈：離開拍照頁要滅掉 ──');
{
  // 屋頂上忘記關會一路燒電池還發燙，而且按鈕不在眼前根本想不到燈還開著
  const { ctx, page } = await open();
  await page.evaluate(() => {
    const got = [];
    const t = window.__pv._track();
    t.applyConstraints = function (c) {
      const adv = (c && c.advanced && c.advanced[0]) || {};
      if ('torch' in adv) got.push(adv.torch);
      return Promise.resolve();
    };
    window.__torchLog = got;
    window.__pv._setTorchCaps(true);
  });
  await page.click('#btnTorch'); await page.waitForTimeout(350);
  ok('先確認燈是開的', (await page.evaluate(() => window.__pv._torch)).on === true);

  await page.click('.tab[data-p="pSet"]'); await page.waitForTimeout(400);
  ok('離開拍照頁時下了 torch:false', await page.evaluate(() =>
     window.__torchLog.slice(-1)[0] === false),
     await page.evaluate(() => JSON.stringify(window.__torchLog)));
  // 使用者的意思還記著，按鈕也還是亮的——不是替他決定關燈
  ok('使用者原本要開的意思還記著', (await page.evaluate(() => window.__pv._torch)).wanted === true);

  await page.click('.tab[data-p="pShoot"]'); await page.waitForTimeout(400);
  ok('回到拍照頁又點回去', await page.evaluate(() =>
     window.__torchLog.slice(-1)[0] === true),
     await page.evaluate(() => JSON.stringify(window.__torchLog)));
  await ctx.close();
}

console.log('\n── 11. 閃光燈：說支援卻打不開，要收回狀態 ──');
{
  // getCapabilities 說有、applyConstraints 被拒的裝置是存在的
  //（鏡頭被別的 App 占用、或這顆鏡頭沒燈）。
  // 不能讓按鈕亮著卻沒燈——那比沒有這個功能更糟。
  const { ctx, page } = await open();
  await page.evaluate(() => {
    const t = window.__pv._track();
    t.applyConstraints = function () { return Promise.reject(new Error('NotSupportedError')); };
    window.__pv._setTorchCaps(true);
  });
  await page.click('#btnTorch'); await page.waitForTimeout(500);
  const t = await page.evaluate(() => window.__pv._torch);
  console.log('     ' + JSON.stringify(t));
  ok('狀態收回去，不是停在開', t.on === false && t.wanted === false, JSON.stringify(t));
  ok('按鈕沒有亮著', await page.evaluate(() =>
     !document.getElementById('btnTorch').classList.contains('on')));
  const n = await page.textContent('#torchNote');
  console.log('     ' + n.trim());
  ok('有講打不開的原因', /打不開/.test(n), n);
  await ctx.close();
}

console.log('\n── 12. 橫拍版面：所有東西都要收在一個畫面裡 ──');
{
  /* 2026-12-02 踩過的雷：橫拍用的是 CSS grid，而 grid-template-areas 只排
     有指名的元素。新加的 #vnBox 和 #torchNote 沒有 grid-area，被自動塞進
     額外的隱式列，整個版面被撐出螢幕外——項目按鈕被切掉、快門疊上去、
     取景框下面空一大塊。

     所以這裡釘兩件事：
       (1) #pShoot 的每一個直接子元素都在格線內（沒有人被自動放置）
       (2) 右欄由上到下不重疊，而且整頁不會高過視窗 */
  const ctx = await browser.newContext({
    viewport: { width: 900, height: 430 },      // 典型手機橫拍
    permissions: ['camera', 'microphone'], isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2200);
  await page.waitForFunction(() => !document.getElementById('shutter').disabled, null, { timeout: 15000 });
  /* 這幾支測試跑的是直式視窗，但拍照頁從 2026-12-08 起直式會被擋住。
     這裡按掉遮罩（等同使用者按「仍要直式拍攝」），讓測試專注在自己要驗的
     東西上。遮罩本身另有 test-edit-rotate.mjs 在驗。 */
  await page.evaluate(() => window.__pv._setRotSkip(true));

  const L = await page.evaluate(() => {
    const p = document.getElementById('pShoot');
    const grid = getComputedStyle(p).display === 'grid';
    const kids = [...p.children].filter(el => getComputedStyle(el).display !== 'none');
    const info = kids.map(el => {
      const r = el.getBoundingClientRect();
      return { tag: el.tagName.toLowerCase(), id: el.id || null,
               area: getComputedStyle(el).gridArea,
               top: Math.round(r.top), bottom: Math.round(r.bottom),
               left: Math.round(r.left), right: Math.round(r.right) };
    });
    return { grid, info, vh: window.innerHeight,
             docH: document.documentElement.scrollHeight };
  });
  console.log('     display:grid = ' + L.grid + '　視窗高 ' + L.vh);
  L.info.forEach(i => console.log(`       ${(i.id || i.tag).padEnd(10)} area=${i.area.padEnd(22)} y ${i.top}–${i.bottom}`));

  ok('橫拍版面有生效', L.grid === true);
  const auto = L.info.filter(i => i.area === 'auto / auto / auto / auto' || i.area === 'auto');
  ok('沒有任何子元素被自動放置（都有 grid-area）', auto.length === 0,
     JSON.stringify(auto.map(a => a.id || a.tag)));

  const byId = (id) => L.info.find(i => i.id === id);
  const cam = byId('camBox');
  ok('取景框在左半邊', cam && cam.left < 20 && cam.right <= 900, JSON.stringify(cam));
  /* 2026-12-09 起橫拍不顯示底下那顆大快門：黃色條右上角已經有一顆，
     這裡的空間讓給維運選項。 */
  ok('橫拍不顯示大快門', await page.isHidden('#shutter'));
  ok('小快門還在（橫拍時唯一的那顆）', await page.isVisible('#shutter2'));
  // 備註欄平常收起來，所以它那一列是 0 高
  ok('備註欄平常收起來', await page.isHidden('#vnBox'));
  ok('整頁不需要捲動', L.docH <= L.vh + 2, `docH=${L.docH} vh=${L.vh}`);

  /* 讓出來的空間要真的進到維運選項。原本大快門佔掉一塊，那排按鈕只
     露得出兩列半；現在應該撐到黃色條底下一路到畫面底。 */
  const sec = L.info.find(i => i.tag === 'section');
  const now = L.info.find(i => i.id === null && i.area === 'now')
           || L.info.filter(i => i.area === 'now')[0];
  console.log(`     維運選項 y ${sec.top}–${sec.bottom}（高 ${sec.bottom - sec.top}）`);
  ok('項目區還有高度（沒有被壓成 0）', sec && (sec.bottom - sec.top) > 40,
     JSON.stringify(sec));
  ok('項目區沒有超出視窗', sec && sec.bottom <= L.vh + 1, JSON.stringify(sec));
  ok('項目區吃到原本大快門的空間（高度 > 視窗的一半）',
     (sec.bottom - sec.top) > L.vh * 0.5,
     JSON.stringify({ h: sec.bottom - sec.top, vh: L.vh }));

  // 備註欄打開時要落在右欄、在維運選項下面
  await page.evaluate(() => window.__pv._vnAppend('測試備註'));
  await page.waitForTimeout(300);
  const vnBox = await page.locator('#vnBox').boundingBox();
  console.log(`     備註欄打開後 x ${Math.round(vnBox.x)} y ${Math.round(vnBox.y)}`);
  ok('打開後在右欄', vnBox.x >= cam.right - 1,
     JSON.stringify({ vn: Math.round(vnBox.x), camRight: cam.right }));
  ok('打開後在維運選項下面', vnBox.y >= sec.top,
     JSON.stringify({ vn: Math.round(vnBox.y), secTop: sec.top }));
  ok('打開後整頁還是不需要捲動', await page.evaluate(() =>
     document.documentElement.scrollHeight <= window.innerHeight + 2),
     await page.evaluate(() => document.documentElement.scrollHeight + '/' + window.innerHeight));
  await page.evaluate(() => { document.getElementById('vnClear').click(); });
  await page.waitForTimeout(250);

  // 備註在橫拍要壓扁，但還能按
  const mic = await page.locator('#vnMic').boundingBox();
  const nowB = await page.locator('.now').boundingBox();
  console.log(`     麥克風鈕 ${Math.round(mic.width)} × ${Math.round(mic.height)}`);
  ok('麥克風鈕還是按得到（高度 ≥ 38px）', mic.height >= 38, String(mic.height));
  ok('麥克風鈕沒有溢出黃色條', (mic.y + mic.height) <= (nowB.y + nowB.height) + 1,
     JSON.stringify({ micBottom: Math.round(mic.y + mic.height),
                      nowBottom: Math.round(nowB.y + nowB.height) }));
  ok('橫拍時說明文字收起來', await page.isHidden('#vnHint'));

  // 閃光燈的錯誤訊息不能再跑到格線裡
  ok('torchNote 現在在取景框裡面', await page.evaluate(() =>
     !!document.querySelector('.cam #torchNote')));
  ok('沒有 pageerror', errors.length === 0, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

console.log('\n── 13. 直拍版面沒有被橫拍的修改弄壞 ──');
{
  const { ctx, page } = await open();
  const P = await page.evaluate(() => {
    const p = document.getElementById('pShoot');
    const r = (id) => { const e = document.getElementById(id);
      const b = e.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom) }; };
    return { display: getComputedStyle(p).display,
             cam: r('camBox'), sh: r('shutter'), vn: r('vnBox') };
  });
  console.log('     ' + JSON.stringify(P));
  ok('直拍不是 grid（維持原本的直排）', P.display !== 'grid', P.display);
  // 直拍保留大快門：那裡空間夠，而且直拍本來就是備用的模式
  ok('直拍時大快門還在', await page.isVisible('#shutter'));
  ok('順序是 取景 → 快門', P.cam.bottom <= P.sh.top, JSON.stringify(P));
  // 備註欄打開之後要排在快門後面
  await page.evaluate(() => window.__pv._vnAppend('測試備註'));
  await page.waitForTimeout(300);
  const vnP = await page.locator('#vnBox').boundingBox();
  ok('備註欄打開後排在快門下面', vnP.y >= P.sh.bottom - 1,
     JSON.stringify({ shBottom: P.sh.bottom, vn: Math.round(vnP.y) }));
  await page.evaluate(() => { document.getElementById('vnClear').click(); });
  await page.waitForTimeout(250);
  /* 說明文字在備註欄裡面，備註欄收起來它就跟著不見。
     麥克風鈕上面就寫著「按住說話」，不靠這行字也看得懂。 */
  ok('備註欄收起來時說明文字也跟著收', await page.isHidden('#vnHint'));
  ok('直拍時版本號看得到', await page.isVisible('#ver'));
  await ctx.close();
}

console.log('\n════════════════════════');
console.log(`  通過 ${pass} / 失敗 ${fail}`);
console.log('════════════════════════');
await browser.close();
process.exit(fail ? 1 : 0);
