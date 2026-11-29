// 续游指标链回归（事项 56 亲审修正）：接入版采纳路线后刷新，走完末站应沿用采纳时的 flowId，
// 只发一次 route_completed_self_reported，且 subjectId 与采纳一致。用受控 CD_TOURISM 测试桩，
// 事件跨刷新存入 sessionStorage；不依赖真实后端。
// 用法：
//   NODE_PATH=<含 playwright-core 的 node_modules> node prototype-paper/tests/resume-flowid.cjs http://127.0.0.1:8931/prototype-paper/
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

  // 受控 CD_TOURISM 测试桩：newId 生成 24 位小写十六进制匿名 ID，record 把事件写入 sessionStorage 跨刷新保留。
  await page.addInitScript(() => {
    const KEY = '__cd_tourism_events__';
    const read = () => { try { return JSON.parse(sessionStorage.getItem(KEY)) || []; } catch { return []; } };
    let counter = 0;
    window.CD_TOURISM = {
      newId: () => { counter += 1; return counter.toString(16).padStart(24, '0'); },
      record: (type, subjectId, flowId, durationSeconds) => {
        const events = read();
        events.push({ type, subjectId, flowId: typeof flowId === 'string' ? flowId : null, durationSeconds: durationSeconds ?? null });
        sessionStorage.setItem(KEY, JSON.stringify(events));
      }
    };
  });

  const action = (name, id) => page.locator(`[data-action="${name}"]${id ? `[data-id="${id}"]` : ''}`);
  const tap = async (name, id) => { await action(name, id).first().tap(); };
  const close = () => page.locator('.sheet-header .close-button').tap().catch(() => {});
  const stopAudio = () => page.locator('[data-action="stop-audio"]').first().tap().catch(() => {});
  const navText = () => page.locator('#navigation').innerText();
  const waitMap = () => page.waitForFunction(() => getComputedStyle(document.querySelector('.map-base')).backgroundImage !== 'none');
  const events = () => page.evaluate(() => {
    try { return JSON.parse(sessionStorage.getItem('__cd_tourism_events__')) || []; } catch { return []; }
  });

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

    // ① 采纳 R1：应产生一次 route_adopted 并携带合法 flowId
    await tap('menu', 'route');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
    await tap('adopt', 'R1');
    await page.locator('#navigation:not([hidden])').waitFor();
    const adopted = (await events()).filter(e => e.type === 'route_adopted' && e.subjectId === 'R1');
    assert.equal(adopted.length, 1, '采纳 R1 应只发一次 route_adopted');
    const adoptedFlowId = adopted[0].flowId;
    assert.match(adoptedFlowId, /^[a-f0-9]{24}$/, '采纳 flowId 应为 24 位小写十六进制匿名 ID');
    console.log('PASS · ① 采纳 R1 发一次 route_adopted，flowId 合法');

    // ② 走到末站前（第 5/5 站）
    for (let i = 0; i < 4; i++) await confirmArrival(false);
    assert.match(await navText(), /第 5\/5 站/);
    console.log('PASS · ② 走至第 5/5 站');

    // ③ 刷新续游，确认末站：完成事件应沿用采纳 flowId 且只发一次
    await page.reload();
    await waitMap();
    assert.match(await navText(), /第 5\/5 站/, '刷新后应回到第 5 站');
    await confirmArrival(true);
    await page.locator('#sheet[data-kind="complete"]').waitFor();

    const completed = (await events()).filter(e => e.type === 'route_completed_self_reported');
    assert.equal(completed.length, 1, '走完末站应只发一次 route_completed_self_reported');
    assert.equal(completed[0].subjectId, 'R1', '完成事件 subjectId 应与采纳一致');
    assert.equal(completed[0].flowId, adoptedFlowId, '完成事件 flowId 应与采纳一致（刷新后仍续用）');
    assert.equal((await events()).filter(e => e.type === 'route_adopted').length, 1, '采纳事件不得因刷新重复');
    console.log('PASS · ③ 刷新后完成沿用采纳 flowId，subjectId/flowId 一致且只发一次');

    assert.deepEqual(errors, [], '页面出现脚本/控制台错误');
    console.log('续游指标链回归通过 · 刷新后完成事件的 routeId/flowId 与采纳一致且只发一次 · 控制台错误 0');
  } finally {
    await browser.close();
  }
}

main(process.argv[2] || 'http://127.0.0.1:8931/prototype-paper/').catch(error => { console.error(error); process.exitCode = 1; });
