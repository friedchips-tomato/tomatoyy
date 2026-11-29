// 游客端三项改动的验收脚本（真实浏览器 + 真实页面，不 mock 任何业务逻辑）。
//
// 覆盖业主 2026-11-27 提出的三项改动，每项都按「老师打开程序就能判断」的动作写成断言：
//   ① 路线推荐要真的按所选条件办事：先按「最多游览多久 + 出行方式」过滤，再按兴趣排序。
//      选「步行、最多 30 分钟」，页面上不得出现 45/60 分钟的路线，也不得出现以车场起步的路线；
//      一条都不匹配时，必须明确告诉用户没有，并给出放宽条件的入口。
//   ② 行程状态要能接着走：选了路线、模拟到达第一站、看过讲解、刷新页面后仍能从第二站继续；
//      途中打开另一条候选看看再返回，原行程不能丢；浏览点位听讲解不推进站点，确认到达才推进。
//   ③ 反馈入口只认后端回执：静态演示版不得出现「已受理」，要么禁用提交，要么写明「仅演示，不会生成工单」。
//
// 用法：
//   node prototype-paper/tests/acceptance.cjs
//   node prototype-paper/tests/acceptance.cjs http://127.0.0.1:8931/prototype-paper/
// 不传地址时脚本自己起一个静态服务器，任何机器上都能单跑。逐项独立记录，出现失败不中断后面的检查。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { resolveChromiumPath } = require('./browser.cjs');

const root = path.resolve(__dirname, '..');
const executablePath = resolveChromiumPath();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml'
};

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let file = path.join(root, decodeURIComponent(url.pathname));
    if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, 'index.html');
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}/`,
      close: () => new Promise(done => server.close(done))
    }));
  });
}

const flat = text => String(text || '').replace(/\s+/g, '');
const minutesOf = text => {
  const match = /(\d+)\s*分钟/.exec(text);
  return match ? Number(match[1]) : null;
};

async function main(externalUrl) {
  const server = externalUrl ? null : await startServer();
  const url = externalUrl || server.url;
  const browser = await chromium.launch({ executablePath });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
    isMobile: true, hasTouch: true, locale: 'zh-CN'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', error => errors.push(error.message));

  const action = (name, id) => page.locator(`[data-action="${name}"]${id ? `[data-id="${id}"]` : ''}`);
  const tap = async (name, id) => { await action(name, id).first().tap(); };
  const sheetText = () => page.locator('#sheet-body').innerText();
  const navText = () => page.locator('#navigation').innerText();
  const navVisible = () => page.locator('#navigation').isVisible();
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('cd-paper-v1') || 'null'));
  const closeSheet = () => page.locator('.sheet-header .close-button').tap().catch(() => {});

  const checks = [];
  // 每项独立记录：一项挂了不挡住后面的检查，方便一次跑完看清全貌。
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

  // 打开路线表单并按条件生成候选。duration 单位分钟；mode 为 walk / drive。
  async function openRouteForm(mode, minutes) {
    await tap('menu', 'route');
    if (await page.locator('#sheet[data-kind="itinerary"]').isVisible()) await tap('replan');
    await page.locator('#sheet[data-kind="route"]').waitFor();
    await tap('transport', mode);
    await tap('duration', String(minutes));
    await tap('generate');
    await page.locator('#sheet[data-kind="route-results"]').waitFor();
    await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
  }

  // 读出结果页上的全部候选路线，并逐条核对时长与起点。
  async function readCards() {
    const cards = page.locator('.route-card');
    const count = await cards.count();
    const list = [];
    for (let i = 0; i < count; i++) {
      const card = cards.nth(i);
      list.push({
        id: await card.getAttribute('data-route-id'),
        text: await card.innerText(),
        minutes: minutesOf(await card.innerText())
      });
    }
    return list;
  }

  try {
    await page.goto(url);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.map-base')).backgroundImage !== 'none');
    const data = await page.evaluate(() => CD_DATA);
    const parkingPointIds = new Set(data.points.filter(p => p.parking).map(p => p.id));
    const routeById = new Map(data.routes.map(r => [r.id, r]));

    // ── ① 路线推荐按条件过滤 ──────────────────────────────────────────────
    // 1a. 步行 + 最多 30 分钟：不得出现超时路线，也不得出现以车场起步的路线。
    await openRouteForm('walk', 30);
    const walk30 = await readCards();
    await check('①a 步行+30分钟：没有超时路线', async () => {
      for (const card of walk30) {
        assert(card.minutes !== null, `路线卡片读不到时长：${card.text}`);
        assert(card.minutes <= 30, `选了「最多 30 分钟」却出现 ${card.minutes} 分钟的路线：${card.id}`);
      }
      return `${walk30.length} 条候选`;
    });
    await check('①b 步行+30分钟：没有车场起步/自驾路线', async () => {
      for (const card of walk30) {
        const route = routeById.get(card.id);
        assert(!route.drive, `选了「步行」却出现自驾路线：${card.id}`);
        assert(!parkingPointIds.has(route.points[0]),
          `选了「步行」却出现以车场起步的路线：${card.id} 起点 ${route.points[0]}`);
      }
      return `候选 ${JSON.stringify(walk30.map(c => c.id))}`;
    });
    await check('①c 步行+30分钟：一条都不匹配时要说清楚并给出放宽入口', async () => {
      if (walk30.length) return '有匹配路线，无需空态提示';
      const text = await sheetText();
      assert(/没有符合|没有合适|暂无符合|不符合|没有可走|没有可选/.test(text),
        `没有匹配路线时必须明确告诉用户，页面只写了：${text.trim().slice(0, 80)}`);
      assert(/延长|放宽|加长|多给|只看|单点|更多时间|换个条件/.test(text),
        `没有匹配路线时必须给出放宽条件的入口，页面只写了：${text.trim().slice(0, 80)}`);
      return '已给出提示与放宽入口';
    });
    // 空态的两个动作要点通，不能只在页面上摆着。按按钮文字找，不绑 data-action，
    // 这样整合版本改控件名也不影响这条断言。
    if (!walk30.length) {
      const emptyText = (await sheetText()).replace(/\s+/g, ' ');
      await check('①c1 空态动作「只看一个点位」点得通', async () => {
        const before = emptyText;
        const button = page.locator('#overlay button').filter({ hasText: /只看|单点/ }).first();
        await button.waitFor({ timeout: 3000 });
        await button.tap();
        await page.waitForTimeout(400);
        const after = (await sheetText()).replace(/\s+/g, ' ');
        assert(after !== before, '点「只看一个点位」之后页面应有变化');
        const cards = await readCards();
        if (cards.length) {
          const route = routeById.get(cards[0].id);
          assert(route.points.length === 1, `「只看一个点位」应给出 1 个点位的路线，实际 ${route.points.length} 个`);
          return `给出了 ${cards.length} 条单点路线`;
        }
        return '页面已响应（暂未给出路线卡）';
      });
      // 回到空态，再点「延长时间」。
      await closeSheet();
      await openRouteForm('walk', 30);
      await check('①c2 空态动作「延长时间」点得通', async () => {
        const before = (await sheetText()).replace(/\s+/g, ' ');
        const button = page.locator('#overlay button').filter({ hasText: /延长|放宽|加长|多给|更多时间/ }).first();
        await button.waitFor({ timeout: 3000 });
        await button.tap();
        await page.waitForTimeout(400);
        const after = (await sheetText()).replace(/\s+/g, ' ');
        assert(after !== before, '点「延长时间」之后页面应有变化');
        const cards = await readCards();
        if (cards.length) return `放宽后给出了 ${cards.length} 条路线`;
        return '页面已响应（暂未给出路线卡）';
      });
    }
    await closeSheet();

    // 1d. 步行 + 最多 60 分钟：R1(45) 与 R2(60) 都应保留，且仍不得出现车场起步的路线。
    await openRouteForm('walk', 60);
    const walk60 = await readCards();
    await check('①d 步行+60分钟：保留符合条件的路线且无车场起步路线', async () => {
      assert(walk60.length >= 1, '步行 60 分钟应当至少给出一条示范路线');
      for (const card of walk60) {
        assert(card.minutes <= 60, `选了「最多 60 分钟」却出现 ${card.minutes} 分钟的路线：${card.id}`);
        const route = routeById.get(card.id);
        assert(!parkingPointIds.has(route.points[0]), `选了「步行」却出现以车场起步的路线：${card.id}`);
      }
      assert(walk60.some(c => c.id === 'R1' || c.id === 'R2'),
        `步行 60 分钟应当保留 R1/R2，实际只给了 ${JSON.stringify(walk60.map(c => c.id))}`);
      return `命中 ${JSON.stringify(walk60.map(c => c.id))}`;
    });
    await closeSheet();

    // 1e. 自驾 + 最多 30 分钟：R3(30 分钟, 自驾) 应被保留。
    await openRouteForm('drive', 30);
    const drive30 = await readCards();
    await check('①e 自驾+30分钟：保留 30 分钟的自驾路线', async () => {
      assert(drive30.length >= 1, '自驾 30 分钟应当至少给出一条示范路线');
      for (const card of drive30) {
        assert(card.minutes !== null && card.minutes <= 30,
          `自驾选了「最多 30 分钟」却出现 ${card.minutes} 分钟的路线：${card.id}`);
      }
      assert(drive30.some(c => c.id === 'R3'),
        `自驾 30 分钟应当保留 R3，实际只给了 ${JSON.stringify(drive30.map(c => c.id))}`);
      return `命中 ${JSON.stringify(drive30.map(c => c.id))}`;
    });
    await closeSheet();

    // 1f. 换车场后不得沿用旧的总距离/总时长当作新结果；并且要真的换另一个车场再跑一遍。
    await tap('menu', 'services');
    await tap('service-tab', 'parking');
    const lotIds = await page.locator('[data-action="parking-start"]')
      .evaluateAll(nodes => nodes.map(node => node.dataset.id).filter(Boolean));
    const lotName = new Map(data.parking.map(lot => [lot.id, lot.name]));

    // 从指定车场出发排一次路线，返回结果页的文案与候选。
    async function routeFromLot(lotId) {
      await closeSheet();
      await tap('menu', 'services');
      await tap('service-tab', 'parking');
      await tap('parking-start', lotId);
      await page.locator('#sheet[data-kind="route"]').waitFor();
      await tap('duration', '60');
      await tap('generate');
      await page.locator('#sheet[data-kind="route-results"]').waitFor();
      await page.locator('.skeleton').first().waitFor({ state: 'detached' }).catch(() => {});
      return { body: await sheetText(), cards: await readCards() };
    }

    const lotA = lotIds[0];
    const lotB = lotIds.find(id => id !== lotA);
    const runA = lotA ? await routeFromLot(lotA) : null;
    const runB = lotB ? await routeFromLot(lotB) : null;

    await check('①f 换车场：结果页写明所选车场', async () => {
      assert(runA, '停车页没有可出发的车场');
      const names = data.parking.map(lot => lot.name);
      assert(names.some(name => runA.body.includes(name)),
        `选了车场后结果页必须写明「所选车场」，实际：${runA.body.trim().slice(0, 80)}`);
      return `已写明 ${lotName.get(lotA) ?? lotA}`;
    });
    await check('①g 换车场：不把旧总时长当新结果', async () => {
      const qualified = /示意|约|预计|估算|重新/.test(runA.body);
      const reusedPreset = runA.cards.some(card => {
        const route = routeById.get(card.id);
        return route && card.minutes === route.minutes;
      });
      assert(qualified || !reusedPreset,
        '换车场后若沿用预设的总时长/总距离，必须标注为「街区游览段的示意时长」，不能当新结果直接给');
      return `已标注示意=${qualified} 沿用预设=${reusedPreset}`;
    });
    await check('①h 真的换到另一个车场：起点与结果都要跟着换', async () => {
      assert(lotB, `停车页只有一个车场可选（${JSON.stringify(lotIds)}），无法验证切换车场`);
      assert(lotB !== lotA);
      const nameA = lotName.get(lotA);
      const nameB = lotName.get(lotB);
      assert(runB.body.includes(nameB), `换成 ${nameB} 后结果页应写明它，实际：${runB.body.trim().slice(0, 80)}`);
      assert(!runB.body.includes(nameA), `换成 ${nameB} 后结果页不应还写 ${nameA}，实际：${runB.body.trim().slice(0, 80)}`);
      return `${nameA} → ${nameB} 已切换`;
    });
    await closeSheet();

    // ── ② 行程状态可续可守 ────────────────────────────────────────────────
    // 2a. 选路线 → 模拟到达第一站 → 刷新后仍能从第二站继续。
    await openRouteForm('walk', 60);
    const adoptId = await action('adopt').first().getAttribute('data-id');
    const adopted = routeById.get(adoptId);
    await tap('adopt', adoptId);
    await page.locator('#navigation').waitFor();
    await check('②a 采用路线后停在第 1 站', async () => {
      assert((await navText()).includes(`第 1/${adopted.points.length}`),
        `采用路线后导航应停在第 1 站，实际：${(await navText()).trim()}`);
      return `${adoptId} · ${adopted.points.length} 站`;
    });
    await tap('arrived');
    await page.locator('.reward-card').waitFor().catch(() => {});
    await page.locator('[data-action="close-reward"]').tap().catch(() => {});
    await page.locator('#sheet[data-kind="listen"]').waitFor().catch(() => {});
    await page.waitForTimeout(400);
    await check('②b 确认模拟到达后推进到第 2 站', async () => {
      assert((await navText()).includes(`第 2/${adopted.points.length}`),
        `确认模拟到达后应推进到第 2 站，实际导航：${(await navText()).trim()}`);
      return '已推进';
    });
    await closeSheet();
    // 2c. 浏览点位听讲解不推进站点；确认到达才推进。
    const beforeBrowse = await navText();
    const browsePoint = data.points.find(p => !parkingPointIds.has(p.id) && p.guide);
    await tap('point', browsePoint.id);
    await page.locator('.point-summary').waitFor();
    await tap('listen', browsePoint.id);
    await page.locator('#sheet[data-kind="listen"]').waitFor();
    await check('②c 浏览点位听讲解不推进站点', async () => {
      assert((await navText()) === beforeBrowse, '浏览点位并听讲解不应推进站点');
      return `站点号未变（${beforeBrowse.trim()}）`;
    });
    await closeSheet();

    await check('②d 采用的路线与站号要存进本机', async () => {
      const persisted = await saved();
      assert(persisted, '本机记录被清空了');
      assert(JSON.stringify(persisted).includes(adoptId),
        `采用的路线必须存下来，实际存了：${JSON.stringify(Object.keys(persisted))}`);
      return `已存 ${adoptId}`;
    });
    await page.reload();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.map-base')).backgroundImage !== 'none');
    await check('②e 刷新后仍能从下一站继续', async () => {
      const resumed = await navText();
      assert(resumed.includes(`第 2/${adopted.points.length}`),
        `刷新后应仍能从第 2 站继续，实际导航：${resumed.trim() || '(导航为空)'}`);
      return `第 2/${adopted.points.length} 站已恢复`;
    });
    await check('②f 刷新后提供「继续游览」入口', async () => {
      const text = await page.locator('#app').innerText();
      assert(/继续游览|继续走|行程单/.test(text), '刷新后应提供「继续游览」入口');
      return '已提供';
    });

    // 2g. 途中打开另一条候选看看再返回，原行程不能丢。
    await openRouteForm('walk', 120);
    await check('②g 浏览新候选时原行程不被清空', async () => {
      const retained = await saved();
      assert.equal(retained.route.id, adoptId);
      assert.equal(retained.routeIndex, 1);
      await closeSheet();
      assert(await navVisible(), '关闭候选后原行程导航应恢复');
      assert.match(await navText(), /第 2\//);
      return '浏览与返回均保留原路线第 2 站';
    });
    await openRouteForm('walk', 120);
    const otherId = (await readCards()).find(card => card.id !== adoptId).id;
    const other = routeById.get(otherId);
    await tap('adopt', otherId);
    await check('②h 按「按这条走」才替换行程', async () => {
      assert(await navVisible(), '按新路线走之后导航应仍然可见');
      assert((await navText()).includes(`第 1/${other.points.length}`),
        `按新路线走后应从新路线的第 1 站开始，实际：${(await navText()).trim()}`);
      return `已换成 ${otherId}`;
    });

    // 2i. 「结束行程」才清进度。
    await tap('itinerary');
    await page.locator('#sheet[data-kind="itinerary"]').waitFor();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#sheet-body [data-action="end-route"]').tap();
    await page.waitForTimeout(300);
    await check('②i 结束行程才清进度', async () => {
      assert(!(await navVisible()), '结束行程后应清空进行中的行程');
      return '导航已收起';
    });

    // ── ③ 反馈入口只认后端回执 ────────────────────────────────────────────
    await tap('menu', 'services');
    await tap('service-tab', 'feedback');
    await page.locator('form[data-form="feedback"]').waitFor();
    await page.locator('[name=type]').selectOption({ index: 1 });
    await page.locator('[name=description]').fill('合成测试：水埠头石阶需维护');
    await page.locator('[name=photo]').setInputFiles({
      name: 'synthetic.png', mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/p0AAAAASUVORK5CYII=', 'base64')
    });
    await page.locator('.feedback-preview').waitFor();
    const submitButton = page.locator('form[data-form="feedback"] button[type=submit]');
    const disabled = await submitButton.isDisabled();
    if (!disabled) {
      await submitButton.tap();
      await page.waitForTimeout(600);
    }
    await check('③a 静态演示版不冒充「已受理」', async () => {
      const text = flat(await sheetText());
      assert(!text.includes('已受理'),
        `静态演示版不得显示「已受理」——它没有后端回执，实际页面：${text.slice(0, 120)}`);
      return '未出现「已受理」';
    });
    await check('③b 静态演示版禁用提交或写明「仅演示，不会生成工单」', async () => {
      const demoNotice = /仅演示|不会生成工单|不提交到后台|未接入后台|演示数据只在本机/.test(flat(await sheetText()));
      assert(disabled || demoNotice, '静态演示版要么禁用提交，要么明确写明「仅演示，不会生成工单」');
      return disabled ? '提交已禁用' : '已标注仅演示';
    });
    await check('③c 程序触发提交也不会留下工单或联系方式', async () => {
      const before = await saved();
      await page.locator('[name=contact]').fill('synthetic-contact');
      await page.locator('form[data-form="feedback"]').dispatchEvent('submit', { cancelable: true, bubbles: true });
      assert.deepEqual(await saved(), before);
    });
    await closeSheet();

    await check('④ 页面无脚本错误', async () => {
      assert.deepEqual(errors, [], '页面出现脚本错误');
      return '0 个错误';
    });

    const failed = checks.filter(c => !c.ok);
    console.log(`\n游客端三项改动验收：${checks.length - failed.length}/${checks.length} 通过`);
    if (failed.length) {
      console.error('未通过：\n- ' + failed.map(c => c.name).join('\n- '));
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    if (server) await server.close();
  }
}

main(process.argv[2] || '').catch(error => { console.error(error); process.exitCode = 1; });
