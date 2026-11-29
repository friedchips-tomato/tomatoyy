// 续游专项回归（事项 56）。覆盖：采纳→浏览/讲解不推进→模拟到站推进→刷新继续→
// 看候选不丢→换路线才重置→P2 所选车场在刷新后保留→末站完成态→明确结束清除→非法旧存档安全恢复。
// 用法：
//   NODE_PATH=<含 playwright-core 的 node_modules> node prototype-paper/tests/resume.cjs http://127.0.0.1:8931/prototype-paper/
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
  const sheetText = () => page.locator('#sheet-body').innerText();
  const sheetKind = () => page.locator('#sheet').getAttribute('data-kind');
  const close = () => page.locator('.sheet-header .close-button').tap().catch(() => {});
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('cd-paper-v1')));
  const navText = () => page.locator('#navigation').innerText();
  const resumeText = () => page.locator('#resume-bar').innerText();
  const stopAudio = () => page.locator('[data-action="stop-audio"]').first().tap().catch(() => {});
  const waitMap = () => page.waitForFunction(() => getComputedStyle(document.querySelector('.map-base')).backgroundImage !== 'none');

  // 模拟到站并收走奖励/到站讲解（本轮所有点位均为首次点亮）
  const confirmArrival = async (last = false) => {
    await tap('arrived');
    await page.locator('.reward-card').waitFor();
    await tap('close-reward');
    if (last) {
      await page.locator('#sheet[data-kind="complete"]').waitFor();
    } else {
      await page.locator('#sheet[data-kind="listen"]').waitFor();
      await close();
      await stopAudio();
    }
  };

  try {
    await page.goto(url);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await waitMap();
    const data = await page.evaluate(() => CD_DATA);
    const R1 = data.routes.find(r => r.id === 'R1');

    // ① 采纳 R1（步行 60 分钟）→ 首页与导航显示第 1/5 站，落盘稳定 id + 站序
    await tap('menu', 'route');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    assert.equal(await page.locator('.route-card').count(), 2, '步行 60 应给 R1+R2');
    await tap('adopt', 'R1');
    await page.locator('#navigation:not([hidden])').waitFor();
    assert.match(await resumeText(), /经典必看 · 第 1 站 \/ 共 5 站/);
    assert.match(await navText(), /第 1\/5 站/);
    let s = await saved();
    assert.equal(s.route.id, 'R1');
    assert.equal(s.routeIndex, 0);
    assert.equal(s.route.startId, null);
    console.log('PASS · ① 采纳 R1 → 第 1/5 站 + 稳定 id/站序已落盘');

    // ② 浏览点位详情 / 听讲解：都不推进、不覆盖
    await tap('point', R1.points[0]);
    await tap('detail', R1.points[0]);
    assert.equal(await sheetKind(), 'detail');
    await close();
    assert.equal((await saved()).routeIndex, 0, '浏览详情不得推进站序');
    await tap('point', R1.points[0]);
    await tap('listen', R1.points[0]);
    assert.equal(await sheetKind(), 'listen');
    await close();
    await stopAudio();
    assert.equal((await saved()).routeIndex, 0, '听讲解不得推进站序');
    console.log('PASS · ② 详情 / 讲解不推进，站序保持 0');

    // ③ 确认第一站：模拟到站推进，短提示为「已到第 1 站」，导航另显示「继续第 2 站」
    await confirmArrival(false);
    assert.equal((await saved()).routeIndex, 1, '模拟到站后应推进到第 2 站');
    const step3Nav = await navText();
    assert.match(step3Nav, /第 2\/5 站/, '导航应显示继续第 2 站');
    assert.match(step3Nav, /已到第 1 站 · 经典必看/, '短提示应是刚确认的第 1 站，而非第 2 站');
    assert(!/已到第 2 站/.test(step3Nav), '短提示不得误写成第 2 站');
    console.log('PASS · ③ 模拟到站推进：短提示「已到第 1 站」+ 导航「继续第 2 站」');

    // ④ 刷新后从第 2 站继续
    await page.reload();
    await waitMap();
    assert.match(await resumeText(), /经典必看 · 第 2 站 \/ 共 5 站/);
    assert.match(await navText(), /第 2\/5 站/);
    assert.equal((await saved()).routeIndex, 1);
    console.log('PASS · ④ 刷新后从第 2 站继续');

    // ⑤ 看候选不丢：经停车入口浏览 drive 候选，关闭后 R1 仍在第 2 站
    await tap('menu', 'services');
    await tap('service-tab', 'parking');
    await page.locator('[data-action="parking-route"][data-id="P1"]').waitFor();
    await tap('parking-route', 'P1');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('duration', '30');
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    assert.equal(await page.locator('.route-card').count(), 1, 'drive+30 应只给 R3');
    assert.equal(await page.locator('.status-tag').count(), 0, 'R1 是步行路线，不应出现在 drive 候选并误标「当前行程」');
    await close();
    assert.match(await resumeText(), /经典必看 · 第 2 站 \/ 共 5 站/);
    assert.equal((await saved()).route.id, 'R1', '浏览候选不得覆盖当前行程');
    console.log('PASS · ⑤ 浏览候选不覆盖当前行程（R1 仍在第 2 站）');

    // ⑥ 换路线才重置：经 P2 采纳 R3（未估算），回到第 1 站并保留所选车场
    await tap('menu', 'services');
    await tap('service-tab', 'parking');
    await page.locator('[data-action="parking-route"][data-id="P2"]').waitFor();
    await tap('parking-route', 'P2');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('duration', '30');
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    await tap('adopt', 'R3');
    await page.locator('#navigation:not([hidden])').waitFor();
    assert.match(await resumeText(), /轻松少走 · 第 1 站 \/ 共 3 站/);
    let s3 = await saved();
    assert.equal(s3.route.id, 'R3');
    assert.equal(s3.route.startId, 'P2');
    assert.equal(s3.routeIndex, 0);
    await tap('itinerary');
    await page.locator('#sheet[data-kind="itinerary"]').waitFor();
    const p2Itin = await sheetText();
    assert(p2Itin.includes('所选车场：内街停车场'));
    assert(p2Itin.includes('时长待估算'));
    assert(!p2Itin.includes('600 米'));
    await close();
    console.log('PASS · ⑥ 换路线才重置为第 1 站 + P2 未估算语义保留');

    // ⑦ P2 刷新后仍是原所选车场（无地图点的车场也保留）
    await page.reload();
    await waitMap();
    assert.match(await resumeText(), /轻松少走 · 第 1 站 \/ 共 3 站/);
    await tap('itinerary');
    await page.locator('#sheet[data-kind="itinerary"]').waitFor();
    const p2Itin2 = await sheetText();
    assert(p2Itin2.includes('所选车场：内街停车场'));
    assert(p2Itin2.includes('时长待估算'));
    await close();
    console.log('PASS · ⑦ P2 刷新后仍保留原所选车场');

    // ⑧ 首页「继续游览」按钮：跳到当前站，不推进
    await tap('resume');
    await page.locator('#navigation:not([hidden])').waitFor();
    assert.equal((await saved()).routeIndex, 0, '「继续」只跳转，不推进站序');
    console.log('PASS · ⑧ 继续游览按钮可用且不推进');

    // ⑨ 候选卡对当前行程加「当前行程」角标
    await tap('menu', 'services');
    await tap('service-tab', 'parking');
    await page.locator('[data-action="parking-route"][data-id="P1"]').waitFor();
    await tap('parking-route', 'P1');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('duration', '30');
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    assert.equal(await page.locator('.route-card').count(), 1);
    assert.equal(await page.locator('.status-tag').count(), 1, 'R3 应在 drive 候选中标「当前行程」');
    assert.match(await page.locator('.status-tag').innerText(), /当前行程/);
    await close();
    assert.match(await resumeText(), /轻松少走 · 第 1 站 \/ 共 3 站/);
    console.log('PASS · ⑨ 候选卡标「当前行程」，关闭后行程不丢');

    // ⑩ 末站边界：走完 R3（P2，共 3 站）→ 完成态 + 清除行程 + 刷新无行程
    for (let i = 0; i < 3; i++) await confirmArrival(i === 2);
    assert.equal(await page.locator('#sheet-title').textContent(), '路线完成');
    assert.equal((await saved()).route, null, '跑完末站应清除已保存行程');
    await close();
    await page.reload();
    await waitMap();
    assert.equal(await page.locator('#resume-bar').isHidden(), true, '完成后刷新不应再有继续游览条');
    assert.equal(await page.locator('#navigation').isHidden(), true, '完成后刷新不应再有导航条');
    console.log('PASS · ⑩ 末站完成态 + 刷新后无行程');

    // ⑪ 明确结束（二次确认）：确认文案正确，取消仍保留、确认后清除
    await tap('menu', 'route');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    await tap('adopt', 'R1');
    await page.locator('#navigation:not([hidden])').waitFor();
    assert.match(await resumeText(), /经典必看 · 第 1 站/);

    // 取消：行程保留
    let confirmText = '';
    page.removeAllListeners('dialog');
    page.on('dialog', async dialog => { confirmText = dialog.message(); await dialog.dismiss(); });
    await tap('end-route');
    await page.waitForTimeout(150);
    assert.equal(confirmText, '结束后将清除当前行程，确定？', '结束确认文案应为清除当前行程');
    assert.equal((await saved()).route.id, 'R1', '取消结束确认应保留当前行程');
    assert.equal(await page.locator('#resume-bar').isHidden(), false, '取消后继续游览条应仍在');

    // 确认：行程清除
    page.removeAllListeners('dialog');
    page.on('dialog', async dialog => { confirmText = dialog.message(); await dialog.accept(); });
    await tap('end-route');
    await page.waitForTimeout(150);
    assert.equal(confirmText, '结束后将清除当前行程，确定？', '确认弹窗文案应为清除当前行程');
    assert.equal((await saved()).route, null, '确认结束应清除已保存行程');
    assert.equal(await page.locator('#resume-bar').isHidden(), true);
    page.removeAllListeners('dialog');
    page.on('dialog', dialog => dialog.accept());
    await page.reload();
    await waitMap();
    assert.equal(await page.locator('#resume-bar').isHidden(), true, '结束后刷新不应再有继续游览条');
    console.log('PASS · ⑪ 结束确认文案正确：取消保留 + 确认清除 + 刷新无行程');

    // ⑫ 非法旧存档安全恢复：坏路线/坏车场不崩溃、不清卡册
    await page.evaluate(() => {
      const base = JSON.parse(localStorage.getItem('cd-paper-v1')) || {};
      localStorage.setItem('cd-paper-v1', JSON.stringify({
        ...base,
        lit: ['CD-V01', 'CD-A01'],
        journal: [{ id: 'CD-V01', at: new Date().toISOString(), lit: true, langs: [] }],
        route: { id: 'R9', name: '不存在的路线', minutes: 45, stationCount: 3, startId: 'P9' },
        routeIndex: 2
      }));
    });
    await page.reload();
    await waitMap();
    assert.equal(await page.locator('#resume-bar').isHidden(), true, '坏路线不应出现继续游览条');
    assert.equal(await page.locator('#seals .seal.lit').count(), 2, '坏路线存档不得影响卡册');

    await page.evaluate(() => {
      const base = JSON.parse(localStorage.getItem('cd-paper-v1')) || {};
      localStorage.setItem('cd-paper-v1', JSON.stringify({
        ...base,
        route: { id: 'R3', name: '轻松少走', minutes: 30, stationCount: 4, startId: 'P9' },
        routeIndex: 1
      }));
    });
    await page.reload();
    await waitMap();
    assert.equal(await page.locator('#resume-bar').isHidden(), true, '车场不存在的行程应安全丢弃');
    assert.equal(await page.locator('#seals .seal.lit').count(), 2, '坏车场存档仍不得影响卡册');
    console.log('PASS · ⑫ 非法旧存档（坏路线/坏车场）安全恢复且不影响卡册');

    // ⑬ 越界/非法站序：行程有效时安全回到第一站（不清除行程）
    await page.evaluate(() => {
      const base = JSON.parse(localStorage.getItem('cd-paper-v1')) || {};
      localStorage.setItem('cd-paper-v1', JSON.stringify({
        ...base,
        route: { id: 'R1', name: '经典必看', minutes: 45, stationCount: 5, startId: null },
        routeIndex: 99
      }));
    });
    await page.reload();
    await waitMap();
    assert.match(await resumeText(), /经典必看 · 第 1 站 \/ 共 5 站/, '越界站序应安全回到第一站');
    assert.match(await navText(), /第 1\/5 站/, '导航应显示回到第一站');
    assert.equal((await saved()).route.id, 'R1', '越界站序只回首站，不应丢弃有效行程');
    console.log('PASS · ⑬ 越界/非法站序回到第一站，不清除有效行程');

    assert.deepEqual(errors, [], '页面出现脚本/控制台错误');
    console.log('续游专项通过 · 采纳/浏览不推进/到站推进/刷新继续/候选不丢/换路线重置/P2保留/完成与结束清除/非法存档恢复 全部通过 · 控制台错误 0');
  } finally {
    await browser.close();
  }
}

main(process.argv[2] || 'http://127.0.0.1:8931/prototype-paper/').catch(error => { console.error(error); process.exitCode = 1; });
