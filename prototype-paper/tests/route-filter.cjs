// 路线条件筛选回归（事项 55）。覆盖：先按时长上限 + 出行方式硬过滤，再按兴趣排序；
// 空态两个出口；兴趣全未命中的诚实提示；自驾换到第二车场后不得沿用旧总距/旧总时长、原 reason 或停车页步行时间。
// 用法：
//   NODE_PATH=<含 playwright-core 的 node_modules> node prototype-paper/tests/route-filter.cjs http://127.0.0.1:8931/prototype-paper/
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

  const readCards = async () => {
    const cards = page.locator('.route-card');
    const list = [];
    for (let i = 0; i < await cards.count(); i++) {
      list.push({ id: await cards.nth(i).getAttribute('data-route-id'), text: await cards.nth(i).innerText() });
    }
    return list;
  };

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
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.map-base')).backgroundImage !== 'none');
    const data = await page.evaluate(() => CD_DATA);
    const parkingPointIds = new Set(data.points.filter(p => p.parking).map(p => p.id));

    // ①a/①b/①c 步行 + 最多 30 分钟：空态，无超时、无车场起步路线
    await openForm('walk', 30);
    const walk30 = await readCards();
    assert.equal(walk30.length, 0, `步行+30 应无候选，实际 ${JSON.stringify(walk30.map(c => c.id))}`);
    const emptyText = await sheetText();
    assert(/当前没有符合|没有符合|暂无符合/.test(emptyText), `空态需明说没有，实际：${emptyText.trim().slice(0, 80)}`);
    assert.equal(await page.locator('[data-action="route-relax"]').count(), 1, '空态应有一个「放宽」按钮');
    assert.equal(await page.locator('[data-action="route-single-point"]').count(), 1, '空态应有一个「只看一个点位」按钮');
    assert.match(await page.locator('[data-action="route-relax"]').innerText(), /放宽到 45 分钟/, '步行+30 应放宽到 45 分钟（不要写死 60）');
    console.log('PASS · ①a/b/c 步行+30：空态 + 无超时/无车场起步 + 放宽到 45 分钟');

    // 空态两个按钮都真的可用
    await tap('route-single-point');
    assert.equal(await sheetKind(), 'point', '「只看一个点位」应进入点位浏览路径');
    await close();
    await openForm('walk', 30);
    await tap('route-relax');
    await page.locator('.route-card').first().waitFor();
    assert.deepEqual((await readCards()).map(c => c.id), ['R1'], '放宽到 45 分钟应给出 R1');
    console.log('PASS · 空态两个按钮均可操作（单点进详情 + 放宽出结果）');
    await close();

    // 兴趣排序 + 时长相等（60 分钟含 R2）
    await tap('menu', 'route');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('interest', '骑楼建筑');
    await tap('interest', '侨乡历史');
    await tap('duration', '60');
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    assert.deepEqual((await readCards()).map(c => c.id), ['R1', 'R2'], '兴趣排序应 R1 在前');
    const walk60Body = await sheetText();
    assert(walk60Body.includes('共 2 条满足'), '未换起点的步行候选应保留确定性计数提示');
    assert(walk60Body.includes('每条路线均已满足'), '未换起点的步行候选应保留时长满足脚注');
    console.log('PASS · 兴趣排序（R1>R2）+ 时长相等保留 R2 + 确定性提示');
    await close();

    // 兴趣全未命中 → 诚实提示，不放宽硬条件
    await tap('menu', 'route');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('interest', '影视取景');
    await tap('duration', '60');
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    assert(/所选兴趣暂无匹配/.test(await sheetText()), '兴趣全未命中应给诚实提示');
    assert.equal((await readCards()).length, 2, '兴趣只排序、不放宽硬条件');
    console.log('PASS · 兴趣全未命中提示，且不因兴趣放宽硬条件');
    await close();

    // 表单文案/档位/保留自驾/移除无效字段/off 标记
    await tap('menu', 'route');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    const formText = await sheetText();
    assert(formText.includes('最多游览多久'), '表单应写「最多游览多久」');
    assert(formText.includes('只显示时长不超过这个数的示范路线'), '表单应有「只显示时长不超过这个数的示范路线」说明');
    assert(formText.includes('暂无可匹配的示范路线'), '表单应提示哪些兴趣永远匹配不到路线');
    const durationIds = await page.evaluate(() => [...document.querySelectorAll('[data-action="duration"]')].map(el => el.getAttribute('data-id')).sort());
    assert.deepEqual(durationIds, ['120', '30', '45', '60'], '时长档位应为 30/45/60/120');
    assert.equal(await page.locator('[data-action="transport"][data-id="drive"]').count(), 1, '仍应保留「自驾」出行方式');
    assert.equal(await page.locator('[data-route-arrive]').count(), 0, '路线表单应移除不参与计算的到达时刻');
    assert.equal(await page.locator('[data-action="route-preference"]').count(), 0, '路线表单应移除不参与计算的停车偏好');
    console.log('PASS · 表单文案/档位/保留自驾/移除无效字段');
    await close();

    // ①e 自驾 + 最多 30 分钟（未携停车起点）：R3 正常展示，不混入步行路线
    await openForm('drive', 30);
    const drive30 = await readCards();
    assert.deepEqual(drive30.map(c => c.id), ['R3'], `自驾+30 应只给 R3，实际 ${JSON.stringify(drive30.map(c => c.id))}`);
    assert(drive30[0].text.includes('600 米'), '未携停车起点的 R3 应正常展示旧总距（原路线数据）');
    assert(drive30[0].text.includes('从停车场出发'), '未携停车起点的 R3 应正常展示原 reason');
    console.log('PASS · ①e 自驾+30（无停车起点）：R3 正常展示，不混入步行路线');
    await close();

    // 原 P1 基准：从 P1 进入，R3 正常展示，采用后行程单显示原 30 分钟/600 米
    await openFromParking('P1');
    const p1Form = await sheetText();
    assert(/起点：沿江停车场/.test(p1Form), `P1 表单应写起点，实际：${p1Form.trim().slice(0, 80)}`);
    assert(!p1Form.includes('步行接驳'), 'P1 表单不应把停车页步行时间当接驳');
    await tap('duration', '30');
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    const p1Cards = await readCards();
    assert.deepEqual(p1Cards.map(c => c.id), ['R3'], 'P1 应只给 R3');
    const p1Body = await sheetText();
    assert(p1Body.includes('共 1 条满足'), 'P1 未换起点应保留确定性计数提示');
    assert(p1Body.includes('每条路线均已满足'), 'P1 未换起点应保留时长满足脚注');
    assert(p1Cards[0].text.includes('30 分钟 · 600 米'), 'P1 基准应正常展示 30 分钟 · 600 米');
    assert(p1Cards[0].text.includes('从停车场出发'), 'P1 基准应保留原 reason');
    await tap('adopt', 'R3');
    await page.locator('#navigation').waitFor();
    await tap('itinerary');
    await page.locator('#sheet[data-kind="itinerary"]').waitFor();
    const p1Itinerary = await sheetText();
    assert(p1Itinerary.includes('30 分钟 · 600 米'), 'P1 采用后行程单应展示原 30 分钟 · 600 米');
    await page.locator('#sheet-body [data-action="end-route"]').first().tap();
    await page.waitForTimeout(200);
    console.log('PASS · 原 P1 基准：R3 正常展示 + 采用后行程单正常');

    // ①f/①g 自驾换到第二车场 P2：不得沿用旧总距/旧总时长、原 reason 或停车页步行时间
    await openFromParking('P2');
    const p2Form = await sheetText();
    assert(/起点：内街停车场/.test(p2Form), `P2 表单应写所选车场名，实际：${p2Form.trim().slice(0, 80)}`);
    assert(!p2Form.includes('步行接驳'), 'P2 表单不应把停车页步行时间当接驳');
    await tap('duration', '30');
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    const p2Body = await sheetText();
    const p2Cards = await readCards();
    assert.deepEqual(p2Cards.map(c => c.id), ['R3'], '换到 P2 后仍应只给 R3（保留为街区段候选）');
    assert(p2Body.includes('内街停车场'), 'P2 结果页应写明所选车场「内街停车场」');
    assert(p2Body.includes('按原示范时长筛出的候选'), 'P2 结果标题应改为「按原示范时长筛出的候选」');
    assert(p2Body.includes('新起点总耗时未知'), 'P2 结果应明确新起点总耗时未知');
    assert(!p2Body.includes('满足'), `P2 结果不得出现「满足时长上限」的保证句，实际：${p2Body.trim().slice(0, 160)}`);
    assert(p2Body.includes('时长待估算'), 'P2 应明确「时长待估算」');
    assert(p2Body.includes('距离待估算'), 'P2 应明确「距离待估算」');
    assert(p2Body.includes('30 分钟为原路线筛选参考口径'), '应说明 30 分钟仅为原路线筛选参考口径');
    assert(!p2Body.includes('600 米'), `换到 P2 后不得沿用旧总距 600 米，实际：${p2Body.trim().slice(0, 120)}`);
    assert(!p2Body.includes('从停车场出发'), `换到 P2 后不得沿用原 reason，实际：${p2Body.trim().slice(0, 120)}`);
    assert(!p2Body.includes('步行接驳'), '换到 P2 后不得把停车页步行时间当接驳');
    await tap('adopt', 'R3');
    await page.locator('#navigation').waitFor();
    await tap('itinerary');
    await page.locator('#sheet[data-kind="itinerary"]').waitFor();
    const p2Itinerary = await sheetText();
    assert(p2Itinerary.includes('所选车场：内街停车场'), 'P2 采用后行程单顶部应显示「所选车场：内街停车场」');
    assert(p2Itinerary.includes('时长待估算'), 'P2 采用后行程单应标注时长待估算');
    assert(p2Itinerary.includes('距离待估算'), 'P2 采用后行程单应标注距离待估算');
    assert(!p2Itinerary.includes('600 米'), 'P2 采用后行程单不得沿用旧总距 600 米');
    assert(!p2Itinerary.includes('30 分钟 · 600 米'), 'P2 采用后行程单不得沿用旧总时长/总距离');
    console.log('PASS · ①f/g 换第二车场：结果标题不保证时长、采用后仍见所选车场、均不沿用旧总距/旧总时长');
    await close();

    assert.deepEqual(errors, [], '页面出现脚本/控制台错误');
    console.log('路线条件筛选回归通过 · 空态/排序/兴趣提示/P1基准/P2换车场 全部通过 · 控制台错误 0');
  } finally {
    await browser.close();
  }
}

main(process.argv[2] || 'http://127.0.0.1:8931/prototype-paper/').catch(error => { console.error(error); process.exitCode = 1; });
