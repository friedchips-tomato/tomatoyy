// 反馈入口的两条补充路径验收：真实后端 + 真实接入层 + 真实浏览器。
//
//   路径 A：带一张合成照片提交 → 拿到后端工单编号 → 用同一个编号在管理端查到工单和照片。
//   路径 B：把后端真的关掉再提交一次 → 页面必须提示故障或结果未确认，绝不能出现「已受理」。
//
// 这两条是 changdi-intake/guide-bridge/browser-check.cjs 之外的路径：那里没有带照片、
// 没有用同一编号回管理端查、也没真的把后端关掉再试。
//
// 用法：node changdi-intake/guide-bridge/acceptance-feedback.cjs
// 浏览器：优先 CHROMIUM_PATH，其次自动探测本机 Microsoft Edge。断言失败即以非零状态退出。
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright-core');
const { crc32, deflateSync } = require('node:zlib');

const BROWSER_HELPER = join(__dirname, '..', '..', 'prototype-paper', 'tests', 'browser.cjs');
function resolveBrowserPath() {
  if (existsSync(BROWSER_HELPER)) {
    const { resolveChromiumPath } = require(BROWSER_HELPER);
    return resolveChromiumPath();
  }
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  throw new Error('找不到可用的 Chromium 内核浏览器：请设置 CHROMIUM_PATH 指向本机 Edge/Chrome 可执行文件');
}

// 合成一张真 PNG（8 位 RGB，无交错），只为当"现场照片"用，不含任何真实拍摄内容。
function syntheticPhoto(width = 64, height = 48) {
  const chunk = (kind, value) => {
    const out = Buffer.alloc(value.length + 12);
    out.writeUInt32BE(value.length, 0);
    out.write(kind, 4, 'ascii');
    value.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 3;
      raw[p] = (x * 4) % 256;
      raw[p + 1] = (y * 5) % 256;
      raw[p + 2] = 160;
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const checks = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail: detail || '' });
    console.log(`PASS · ${name}${detail ? ' · ' + detail : ''}`);
  } catch (error) {
    checks.push({ name, ok: false, detail: error.message });
    console.log(`FAIL · ${name}\n      ${error.message}`);
  }
}

(async () => {
  const { createIntakeServer } = await import('../server/src/server.js');
  const { createBridge } = await import('./server.js');
  const dir = await mkdtemp(join(tmpdir(), 'guide-feedback-'));
  const token = randomBytes(32).toString('base64url');
  const metricsToken = randomBytes(32).toString('base64url');
  const duty = randomBytes(32).toString('base64url');
  const supervisor = randomBytes(32).toString('base64url');
  const intake = createIntakeServer({
    dbPath: join(dir, 'db.sqlite'),
    receiptKey: randomBytes(32),
    integrations: [{ source: 'acceptance-feedback', token }],
    tourism: {
      sources: [{
        id: 'guide-demo', kind: 'guide_h5', evidence: 'demo', token: metricsToken,
        subjects: { route_exposed: ['R1', 'R2', 'R3'], route_adopted: ['R1'] }
      }]
    },
    staff: [
      { id: 'desk', role: 'duty', token: duty },
      { id: 'boss', role: 'supervisor', department: 'city', token: supervisor, readContact: true }
    ]
  });
  let bridge;
  let browser;
  let intakeClosed = false;
  try {
    intake.listen(0, '127.0.0.1');
    await once(intake, 'listening');
    const upstream = `http://127.0.0.1:${intake.address().port}`;
    bridge = createBridge({ upstream, token, metricsToken });
    bridge.listen(0, '127.0.0.1');
    await once(bridge, 'listening');
    const guideUrl = `http://127.0.0.1:${bridge.address().port}/`;

    const photoPath = join(dir, 'synthetic-photo.png');
    await writeFile(photoPath, syntheticPhoto());

    browser = await chromium.launch({
      executablePath: resolveBrowserPath(), headless: true,
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
    });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(guideUrl);

    await check('A0 原导览进 3D、打开点位卡、回平面后保留第 2 站与原 flowId', async () => {
      const button = (name, id) => page.locator(`button[data-action="${name}"]${id ? `[data-id="${id}"]` : ''}`);
      const savedJourney = () => page.evaluate(() => {
        const { route, routeIndex } = JSON.parse(localStorage.getItem('cd-paper-v1'));
        return { route, routeIndex };
      });
      assert.equal(await page.locator('#map-scroll').isVisible(), true);
      assert.equal(await page.locator('#map-3d').isVisible(), false);
      await button('menu', 'route').click();
      await button('generate').click();
      const adopted = page.waitForResponse(response =>
        response.url().endsWith('/bridge/tourism-events') &&
        response.request().postDataJSON()?.type === 'route_adopted');
      await button('adopt', 'R1').click();
      const adoption = await adopted;
      assert.equal(adoption.status(), 204);
      const { flowId } = adoption.request().postDataJSON();
      assert.match(flowId, /^[a-f0-9]{24}$/);
      await button('arrived').click();
      await button('close-reward').click();
      await page.locator('.sheet-header .close-button').click();
      const before = await savedJourney();
      const nav = await page.locator('#navigation').innerText();
      assert.equal(before.route.id, 'R1');
      assert.equal(before.route.flowId, flowId);
      assert.equal(before.routeIndex, 1);
      assert.match(nav, /第 2\/5 站/);

      await button('switch-map').click();
      const frame = page.frameLocator('#map-3d');
      const names = frame.locator('.map-note');
      await names.first().waitFor({ state: 'attached', timeout: 45000 });
      assert.equal(await names.count(), 5);
      const iframe = await page.locator('#map-3d').elementHandle();
      const map = await iframe.contentFrame();
      await map.waitForFunction(() => window.__CD3D__?.isWebGL && window.__CD3D__.getState().atlasReady, null, { timeout: 45000 });
      assert.equal(await frame.locator('.tabbar').isVisible(), false);
      assert.match(await page.locator('#navigation').innerText(), /第 2\/5 站/);
      await page.locator('#resume-bar [data-action="resume"]').click();
      assert.deepEqual(await savedJourney(), before);
      if (process.env.GUIDE_QA_OUTPUT_DIR) {
        await page.screenshot({ path: join(process.env.GUIDE_QA_OUTPUT_DIR, 'guide-3d-route.png') });
      }
      const point = frame.locator('[data-action="point"][data-id="CD-S01"]');
      await point.click();
      await frame.getByRole('button', { name: '打开导览卡' }).click();
      await page.locator('#sheet[data-kind="point"]').waitFor();
      assert.match(await page.locator('#sheet-title').innerText(), /堤东路骑楼/);
      await page.locator('.sheet-header .close-button').click();
      await frame.locator('[data-action="zoom"][data-id="1"]').click();
      await map.waitForFunction(() => window.__CD3D__.getState().zoomPercent === 150);
      await button('switch-map').click();
      assert.equal(await page.locator('#map-scroll').isVisible(), true);
      assert.equal(await page.locator('#navigation').innerText(), nav);
      assert.deepEqual(await savedJourney(), before);
      await button('switch-map').click();
      assert.equal(await map.evaluate(() => window.__CD3D__.getState().zoomPercent), 150);
      await button('switch-map').click();
      assert.equal(await page.evaluate(() => localStorage.getItem('cd-paper-3d-pixel-v1')), null);
    });

    // ── 路径 A：带合成照片提交 → 同一编号回管理端查 ────────────────────────
    await page.locator('[data-action="menu"][data-id="services"]').click();
    await page.locator('[data-action="service-tab"][data-id="feedback"]').click();
    const form = page.locator('form[data-form="feedback"][data-bridge]');
    await form.waitFor();
    await form.locator('[name=occurredAt]').fill('2026-11-27T09:30');
    await form.locator('[name=location]').fill('合成地点·水埠头石阶');
    await form.locator('[name=category]').fill('街面维护');
    await form.locator('[name=description]').fill('合成测试诉求：水埠头石阶第三级松动');
    await form.locator('[name=contact]').fill('synthetic-private-contact');
    await form.locator('[name=photos]').setInputFiles(photoPath);
    await form.locator('button[type=submit]').click();
    await form.getByText('诉求已提交').waitFor();

    const receiptText = await form.innerText();
    const caseNumber = /工单编号：\s*(CD-[0-9A-F]{32})/.exec(receiptText)?.[1];
    const publicLookupCode = /公开查询码：\s*([A-Za-z0-9_-]{24})/.exec(receiptText)?.[1];

    await check('A1 提交后拿到后端工单编号', async () => {
      assert(caseNumber, `回执里没有后端工单编号，实际：${receiptText.replace(/\s+/g, ' ').slice(0, 120)}`);
      assert.match(caseNumber, /^CD-[0-9A-F]{32}$/);
      return '后端编号格式有效';
    });
    await check('A2 页面不出现「已受理」', async () => {
      const text = receiptText.replace(/\s+/g, '');
      assert(!text.includes('已受理'), `接入层页面不得出现「已受理」，实际：${text.slice(0, 120)}`);
      return '未出现';
    });
    await check('A3 本机只留工单号与公开查询码，私密凭证不落本机', async () => {
      const stored = await page.evaluate(() => JSON.stringify(localStorage));
      assert(stored.includes(caseNumber), '工单编号应保存在本机');
      assert(publicLookupCode && stored.includes(publicLookupCode), '公开查询码应保存在本机');
      assert.doesNotMatch(stored, /synthetic-private-contact|privateLookupToken/,
        '私密凭证与联系方式不得落本机');
      return '只留工单号与查询码';
    });

    // 管理端：用同一个编号查工单
    const staffResponse = await fetch(`${upstream}/api/v1/staff/cases/${caseNumber}`, {
      headers: { Authorization: `Bearer ${duty}` }
    });
    const staffBody = await staffResponse.json().catch(() => null);
    await check('A4 管理端用同一编号查到工单', async () => {
      assert.equal(staffResponse.status, 200, `管理端按同号查询应返回 200，实际 ${staffResponse.status}`);
      assert(staffBody && JSON.stringify(staffBody).includes(caseNumber),
        '管理端返回的工单里应带同一个编号');
      const text = JSON.stringify(staffBody);
      assert(text.includes('合成地点·水埠头石阶'), '管理端查到的工单应是本次提交的地点');
      assert(text.includes('合成测试诉求'), '管理端查到的工单应是本次提交的描述');
      return '值班账号查得同一编号';
    });
    await check('A5 管理端队列里能看到这张工单', async () => {
      return fetch(`${upstream}/api/v1/staff/cases?queue=pending_intake`, {
        headers: { Authorization: `Bearer ${duty}` }
      }).then(async response => {
        const queue = await response.json();
        assert.equal(response.status, 200);
        assert.equal(queue.items.length, 1, `管理端队列应有 1 张工单，实际 ${queue.items.length}`);
        assert.equal(queue.items[0].caseNumber ?? queue.items[0].id, caseNumber);
        return '队列命中同一编号';
      });
    });
    await check('A6 照片确实存进了后端（不是只在前端预览）', async () => {
      // 接入层把照片随表单一起转给后端，后端把原始附件写进 attachments 表。
      // 静态演示版恰恰是「照片没存却显示已受理」，所以这里直接查库确认附件在。
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(join(dir, 'db.sqlite'));
      try {
        const rows = db.prepare(`
          SELECT a.position, a.media_type, a.size FROM attachments a
          JOIN cases c ON c.id = a.case_id WHERE c.case_number = ?
        `).all(caseNumber);
        assert.equal(rows.length, 1, `后端应存到 1 张现场照片，实际 ${rows.length}`);
        assert.equal(rows[0].media_type, 'image/png');
        assert.equal(rows[0].position, 0);
        assert(rows[0].size > 45, '存下来的照片内容为空');
        return `${rows[0].media_type} · ${rows[0].size} 字节`;
      } finally {
        db.close();
      }
    });
    await check('A7 公开查询码能查到同一张工单', async () => {
      return fetch(`${upstream}/api/v1/public/cases/${publicLookupCode}`).then(async response => {
        assert.equal(response.status, 200, `公开查询应返回 200，实际 ${response.status}`);
        const body = await response.json();
        assert.equal(body.caseNumber ?? body.id, caseNumber, '公开查询查到的应是同一张工单');
        return '同号命中';
      });
    });

    // ── 路径 B：把后端真的关掉再提交一次 ──────────────────────────────────
    const closed = once(intake, 'close');
    intake.close();
    intake.closeAllConnections();
    await closed;
    intakeClosed = true;

    await form.getByRole('button', { name: '提交另一条诉求' }).click();
    await form.locator('[name=occurredAt]').fill('2026-11-27T10:00');
    await form.locator('[name=location]').fill('合成地点·后端关闭后重试');
    await form.locator('[name=category]').fill('街面维护');
    await form.locator('[name=description]').fill('合成测试诉求：后端关闭后重试');
    await form.locator('[name=photos]').setInputFiles(photoPath);
    await form.locator('button[type=submit]').click();
    await form.locator('[data-bridge-status]').getByText(/未确认|中断|超时|故障|失败/).waitFor();

    const failedText = (await form.innerText()).replace(/\s+/g, ' ');
    await check('B1 后端关闭后提示故障或结果未确认', async () => {
      assert(/未确认|中断|超时|故障|失败/.test(failedText),
        `后端关闭后必须提示故障或结果未确认，实际：${failedText.slice(0, 140)}`);
      return failedText.match(/[^ ]*(未确认|中断|超时|故障|失败)[^ ]*/)?.[0] ?? '已提示';
    });
    await check('B2 后端关闭后绝不出现「已受理」或「诉求已提交」', async () => {
      const whole = failedText.replace(/\s+/g, '');
      assert(!whole.includes('已受理'), `后端关闭时不得出现「已受理」，实际：${whole.slice(0, 140)}`);
      assert(!whole.includes('诉求已提交'), `后端关闭时不得出现「诉求已提交」，实际：${whole.slice(0, 140)}`);
      return '未出现';
    });
    await check('B3 后端关闭后表单锁住，提示按原内容重试', async () => {
      const status = (await form.locator('[data-bridge-status]').innerText()).trim();
      assert(status.length > 0, '必须给出失败或未确认的状态说明');
      const buttonText = (await form.locator('button[type=submit]').innerText()).trim();
      assert(buttonText.includes('重试'), `失败后应提示按原内容重试，按钮文字：${buttonText}`);
      return `${status.slice(0, 40)} · 按钮「${buttonText}」`;
    });
    await check('B4 后端关闭期间没有伪造出第二张工单', async () => {
      // 后端已关，这里用本机留下的回执确认：失败的这次没有生成新的工单号。
      const stored = await page.evaluate(() =>
        JSON.parse(localStorage.getItem('cd-bridge-receipts-v1') ?? '[]'));
      assert(Array.isArray(stored), '本机回执格式不对');
      assert.equal(stored.length, 1, `本机只应留下 1 条回执，实际 ${stored.length}`);
      assert.equal(stored[0].caseNumber, caseNumber, '本机回执应仍是第一条那张工单');
      assert(!JSON.stringify(stored).includes('CD-') || stored.length === 1, '失败重试不得新增工单号');
      return '仍是 1 条回执，未伪造新工单号';
    });

    await check('C1 独立 3D 入口仅演示，历史本地反馈也不显示受理', async () => {
      const standalone = await browser.newPage({ viewport: { width: 393, height: 852 }, locale: 'zh-CN' });
      try {
        await standalone.addInitScript(() => {
          localStorage.setItem('cd-paper-3d-pixel-v1', JSON.stringify({
            requests: [{ id: 'demo-obsolete-receipt', description: 'synthetic-legacy-feedback' }]
          }));
        });
        await standalone.goto(new URL('prototype-paper-3d-full-coarse/', guideUrl).href);
        await standalone.locator('[data-action="menu"][data-id="services"]').click();
        await standalone.locator('[data-action="service-tab"][data-id="feedback"]').click();
        assert.match(await standalone.locator('#sheet').innerText(), /仅作演示/);
        assert.equal(await standalone.locator('#sheet form, script[src="/bridge/client.js"]').count(), 0);
        await standalone.locator('.sheet-header .close-button').click();
        await standalone.locator('[data-action="menu"][data-id="mine"]').click();
        assert.doesNotMatch(await standalone.locator('#sheet').innerText(), /已受理|demo-obsolete-receipt|synthetic-legacy-feedback/);
      } finally {
        await standalone.close();
      }
    });

    await check('⑤ 页面无脚本错误', async () => {
      assert.deepEqual(errors, [], '页面出现脚本错误');
      return '0 个错误';
    });

    const failed = checks.filter(c => !c.ok);
    console.log(`\n反馈入口补充路径验收：${checks.length - failed.length}/${checks.length} 通过`);
    if (failed.length) {
      console.error('未通过：\n- ' + failed.map(c => c.name).join('\n- '));
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close();
    for (const server of [bridge, intake]) {
      if (server?.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
    }
    await rm(dir, { recursive: true, force: true });
    void intakeClosed;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
