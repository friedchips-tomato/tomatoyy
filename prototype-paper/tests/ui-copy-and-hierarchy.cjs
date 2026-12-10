// 文案与层级回归（事项 116）。覆盖 M1/M2/M3 三处 UI 修复，不看图即可回归：
//   M1 结果页标题随条数取词（0 条→暂无可选路线，N 条→N 条候选路线）+ 空态无路线卡 + 换车场分支条数一致；
//   M2 预约四处口径（按钮/成功态标题/正文不锁定真人档期/我的预约列表带演示限定）；
//   M3 行程进行中同屏只有一个红色实心主操作（「模拟到站」），「继续」降为描边次按钮。
// 用法：
//   NODE_PATH=<含 playwright-core 的 node_modules> node prototype-paper/tests/ui-copy-and-hierarchy.cjs http://127.0.0.1:8931/prototype-paper/
// 浏览器：默认自动探测本机 Microsoft Edge，可用环境变量 CHROMIUM_PATH 覆盖。
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { resolveChromiumPath } = require('./browser.cjs');
const executablePath = resolveChromiumPath();

async function main(url) {
  const browser = await chromium.launch({ executablePath });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());

  const action = (name, id) => page.locator(`[data-action="${name}"]${id ? `[data-id="${id}"]` : ''}`);
  const tap = async (name, id) => { await action(name, id).first().tap(); };
  const title = () => page.locator('#sheet-title').textContent();
  const sheetText = () => page.locator('#sheet-body').innerText();
  const sheetKind = () => page.locator('#sheet').getAttribute('data-kind');
  const close = () => page.locator('.sheet-header .close-button').tap().catch(() => {});
  const waitMap = () => page.waitForFunction(() => getComputedStyle(document.querySelector('.map-base')).backgroundImage !== 'none');

  const openForm = async (mode, minutes) => {
    await tap('menu', 'route');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('transport', mode);
    await tap('duration', String(minutes));
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
  };

  const openFromParking = async lotId => {
    await tap('menu', 'services');
    await tap('service-tab', 'parking');
    await page.locator(`[data-action="parking-route"][data-id="${lotId}"]`).waitFor();
    await tap('parking-route', lotId);
    await page.locator('#sheet[data-kind="route"]').waitFor();
  };

  try {
    await page.goto(url);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await waitMap();
    const data = await page.evaluate(() => CD_DATA);

    // —— M1 · 标题随条数取词 + 空态无卡片 ——
    // 0 条：步行 + 30 分钟（R1=45 / R2=60 / R3 自驾均不满足）
    await openForm('walk', 30);
    assert.equal(await title(), '暂无可选路线', '0 条时标题应为「暂无可选路线」');
    assert.equal(await page.locator('.route-card').count(), 0, '0 条空态不得显示任何路线卡');
    assert((await sheetText()).includes('当前没有符合条件的示范路线'), '空态卡应在正文出现');
    console.log('PASS · M1 标题 0 条 → 「暂无可选路线」+ 无路线卡 + 空态卡');
    await close();

    // 1 条：步行 + 45 分钟 → 仅 R1
    await openForm('walk', 45);
    assert.equal(await page.locator('.route-card').count(), 1, '步行+45 应仅 1 条');
    assert.equal(await title(), '1 条候选路线', '1 条时标题应为「1 条候选路线」');
    console.log('PASS · M1 标题 1 条 → 「1 条候选路线」');
    await close();

    // 2 条：步行 + 60 分钟 → R1 + R2
    await openForm('walk', 60);
    assert.equal(await page.locator('.route-card').count(), 2, '步行+60 应 2 条');
    assert.equal(await title(), '2 条候选路线', '2 条时标题应为「2 条候选路线」');
    console.log('PASS · M1 标题 2 条 → 「2 条候选路线」');
    await close();

    // 换车场（changedOrigin）分支：标题条数与实际卡片数仍一致（自驾从 P2 进入，R3 原生起点为 P1）
    await openFromParking('P2');
    await tap('duration', '30');
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    assert((await sheetText()).includes('新起点总耗时未知'), '应处于换车场 changedOrigin 分支');
    const changedCards = await page.locator('.route-card').count();
    assert.equal(changedCards, 1, '换到 P2 后应仍只 1 条（R3）');
    assert.equal(await title(), `${changedCards} 条候选路线`, '换车场分支标题条数应与实际卡片数一致');
    console.log('PASS · M1 换车场分支：标题「1 条候选路线」与 1 张卡片一致');
    await close();

    // 3 条：演示数据任何模式下最多 2 条同屏（步行 R1+R2，自驾 R3）。为覆盖「3 条」口径，
    // 临时注入一条同长的步行示范路线（只读内存，不落盘），验证标题公式对 N=3 同样成立。
    await page.evaluate(() => {
      const src = CD_DATA.routes.find(r => r.id === 'R2');
      CD_DATA.routes.push({ ...src, id: 'R2X', name: '测试第三条（临时）' });
    });
    await openForm('walk', 60);
    assert.equal(await page.locator('.route-card').count(), 3, '注入后步行+60 应 3 条');
    assert.equal(await title(), '3 条候选路线', '3 条时标题应为「3 条候选路线」');
    console.log('PASS · M1 标题 3 条 → 「3 条候选路线」');
    await close();

    // —— M2 · 预约四处口径 ——
    await tap('menu', 'services');
    await page.locator('#sheet[data-kind="services"]').waitFor();
    await tap('service-tab', 'guides');
    const guide = data.guides[0];
    await tap('book', guide.id);
    await page.locator('#sheet[data-kind="booking"]').waitFor();
    const submitButton = page.locator('form[data-form="booking"] button[type="submit"]');
    assert.equal(await submitButton.innerText(), '提交模拟预约', '预约按钮应为「提交模拟预约」');
    assert(!(await sheetText()).includes('提交预约'), '不得残留旧「提交预约」字样');
    // 预约表单页本身也要写明模拟口径 + 不锁定真人档期（不仅成功页）
    assert((await sheetText()).includes('模拟预约不锁定真人档期'), '预约表单页应写明不锁定真人档期');
    assert(!(await sheetText()).includes('提交后由讲解员确认'), '预约表单页不应再写「提交后由讲解员确认」真预约口径');
    await page.locator('.chip.slot').nth(1).tap();
    await page.locator('[name=people]').fill('2');
    await submitButton.tap();
    await page.locator('#sheet[data-kind="booking-success"]').waitFor();
    assert.equal(await title(), '模拟预约已提交', '成功态标题应为「模拟预约已提交」');
    const successText = await sheetText();
    assert(successText.includes('待讲解员确认'), '成功态正文应保留「待讲解员确认」语义');
    assert(successText.includes('模拟预约不锁定真人档期'), '成功态正文应写明不锁定真人档期');
    assert(successText.includes('模拟预约已提交'), '成功态正文应出现「模拟预约已提交」');
    assert(!/已受理|提交成功/.test(successText), '不得出现「已受理」「提交成功」越界字样');
    console.log('PASS · M2 预约四处口径：按钮「提交模拟预约」/ 标题「模拟预约已提交」/ 正文不锁定真人档期 / 我的预约列表带演示限定');
    await close();

    // M2 第四处：我的预约列表（mine 页）必须含模拟/演示字样，状态词不伪装真实受理
    const bookingId = await page.evaluate(() => JSON.parse(localStorage.getItem('cd-paper-v1')).bookings[0]?.id);
    await tap('menu', 'mine');
    await page.locator('#sheet[data-kind="mine"]').waitFor();
    let mineText = await page.locator('#my-bookings').innerText();
    assert(/模拟|演示/.test(mineText), '我的预约列表应含「模拟」/「演示」字样');
    assert(!/已确认(?!（演示）)/.test(mineText), '「已确认」不得无演示限定出现');
    // 模拟运营台把该预约置为「已确认」，验证列表里显示为「已确认（演示）」而非裸「已确认」
    await page.evaluate(id => {
      const ops = JSON.parse(localStorage.getItem('cd-paper-ops-v1') || '{}');
      ops.bookings = { ...(ops.bookings || {}), [id]: '已确认' };
      localStorage.setItem('cd-paper-ops-v1', JSON.stringify(ops));
    }, bookingId);
    await page.reload();
    await waitMap();
    await tap('menu', 'mine');
    await page.locator('#sheet[data-kind="mine"]').waitFor();
    mineText = await page.locator('#my-bookings').innerText();
    assert(mineText.includes('已确认（演示）'), '运营台置「已确认」后列表应显示「已确认（演示）」');
    assert(!/已确认(?!（演示）)/.test(mineText), '不得出现无演示限定的「已确认」');
    console.log('PASS · M2 我的预约列表：含模拟/演示字样，状态词带演示限定（无裸「已确认」）');
    await close();

    // —— M3 · 行程进行中同屏只有一个红色实心主操作 ——
    await tap('menu', 'route');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    await tap('adopt', 'R1');
    await page.locator('#navigation:not([hidden])').waitFor();
    // 「模拟到站」保持红色实心（唯一主操作）
    assert((await page.locator('#navigation [data-action="arrived"]').getAttribute('class')).includes('primary'), '「模拟到站」应是主操作');
    // 「继续」「结束行程」「行程单」均为描边次按钮（非 primary）
    for (const [name, scope] of [['resume', '#resume-bar'], ['end-route', '#resume-bar'], ['itinerary', '#navigation']]) {
      const cls = await page.locator(`${scope} [data-action="${name}"]`).getAttribute('class');
      assert(!cls.includes('primary'), `「${name}」应降为描边次按钮，不应是红色实心主操作`);
    }
    // 同屏（顶部继续条 + 底部行程导航）红色实心主操作总数恰好为 1
    const primaryCount =
      (await page.locator('#resume-bar button.primary:visible').count())
      + (await page.locator('#navigation button.primary:visible').count());
    assert.equal(primaryCount, 1, '行程进行中同屏红色实心主操作应只有「模拟到站」一个');
    console.log('PASS · M3 行程同屏仅 1 个红色实心主操作（模拟到站），继续/结束行程/行程单均为描边');

    assert.equal(errors.length, 0, `控制台错误：${errors.join(' | ')}`);
    console.log('文案与层级回归通过 · M1 标题随条数 + 空态无卡片 + 换车场一致 / M2 预约四处口径 / M3 唯一主操作 · 控制台错误 0');
  } finally {
    await browser.close();
  }
}

main(process.argv[2]).catch(error => {
  console.error(error);
  process.exit(1);
});
