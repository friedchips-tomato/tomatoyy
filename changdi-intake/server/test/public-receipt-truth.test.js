// 回归测试：把「只有拿到后端回执才算提交成功」这条不变量锁死。
//
// 只加测试、不改业务逻辑。测试若暴露真实缺陷，不要在这里修，把证据写进报告。
// fixture 与断言的写法沿用 test/public-submission.test.js（同一套 FormData + 1×1 PNG +
// clientRequestId 幂等键 + 固定 now），只换测试名与 clientRequestId 前缀，避免冲突。

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createIntakeServer } from '../src/server.js';

const publicCasesPath = '/api/v1/public/cases';
const token = () => randomBytes(32).toString('base64url');

// 与服务端 intake.js 的签名校验同源：这张 1×1 PNG 是唯一能通过的测试照片。
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
  'base64',
);
const photo = { bytes: png, type: 'image/png', name: 'truth.png' };
// 服务端只接受 image/jpeg、image/png、image/webp（见 src/intake.js signatures），
// application/pdf 会在读表单阶段就被 415 拒绝，绝不可能建单。
const rejectedPhoto = { bytes: png, type: 'application/pdf', name: 'rejected.pdf' };

const basePayload = {
  occurredAt: '2026-11-27T09:00:00+08:00',
  location: '合成测试地点：长堤风貌街 A 段',
  category: '街面维护',
  description: '合成测试正文：回执真实性回归',
  suggestedDepartment: '合成建议部门',
  contact: 'synthetic-contact-truth',
};

function form(value, photos = []) {
  const data = new FormData();
  data.append('payload', JSON.stringify(value));
  for (const { bytes, type, name } of photos) data.append('photos', new Blob([bytes], { type }), name);
  return data;
}

async function stop(server) {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
  assert.equal(server.listening, false);
}

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'changdi-receipt-truth-'));
  const cleanup = [];
  t.after(async () => {
    await Promise.allSettled(cleanup.map(close => close()));
    await rm(directory, { recursive: true, force: true });
  });
  const staffToken = token();
  const integrationToken = token();
  const config = {
    dbPath: join(directory, 'truth.sqlite'),
    receiptKey: randomBytes(32),
    integrations: [{ source: 'synthetic-platform', token: integrationToken }],
    staff: [{ id: 'desk', role: 'duty', token: staffToken }],
    merchants: [],
    ...options,
  };
  let current = new Date('2026-11-27T02:00:00.000Z');
  const server = createIntakeServer({ ...config, now: () => current });
  cleanup.push(() => stop(server));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;

  async function request(method, path, { body, headers = {} } = {}) {
    const response = await fetch(origin + path, {
      method, body, headers, signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }

  async function post(body = form(), headers = {}) {
    return request('POST', publicCasesPath, { body, headers });
  }

  async function get(path, headers = {}) {
    return request('GET', path, { headers });
  }

  const staffAuth = { Authorization: 'Bearer ' + staffToken };

  return {
    config, origin, post, get,
    staffGet: path => get(path, staffAuth),
    staffAction: (caseNumber, action, expectedVersion, fields = {}) => request(
      'POST', '/api/v1/staff/cases/' + caseNumber + '/actions',
      {
        body: JSON.stringify({ action, expectedVersion, ...fields }),
        headers: { ...staffAuth, 'Content-Type': 'application/json' },
      },
    ),
    advanceClock: seconds => { current = new Date(current.valueOf() + seconds * 1000); },
    inspect(run) {
      const db = new DatabaseSync(config.dbPath);
      try {
        return run(db);
      } finally {
        db.close();
      }
    },
  };
}

// 公开申报的照片由 store.js 的 createCase 写入 attachments 表（intake.js 只负责校验与哈希），
// 而 duty 角色的 staffCase 不返回 submissionPhotos（只有 handler/supervisor 能读 submit_result 的
// 现场照片，公开申报照片没有对外读取端点），所以照片张数直接断言 attachments 表这一事实来源。
function attachmentCount(db, caseNumber) {
  return db.prepare(
    'SELECT count(*) AS n FROM attachments JOIN cases ON cases.id = attachments.case_id WHERE cases.case_number = ?',
  ).get(caseNumber).n;
}

test('回执真实：照片随工单同生，被拒提交不产单不产回执', async t => {
  const f = await fixture(t);

  // 正向：带一张照片提交 → 拿到回执 → 值班端能查到同一工单，照片张数与提交时一致。
  const created = await f.post(form({ ...basePayload, clientRequestId: 'truth-20261127-0001' }, [photo]));
  assert.equal(created.status, 201);
  assert.match(created.body.caseNumber, /^CD-[0-9A-F]{32}$/, '回执包含合法工单编号');
  const staff = await f.staffGet('/api/v1/staff/cases/' + created.body.caseNumber);
  assert.equal(staff.status, 200, '回执里的 caseNumber 能在值班端查到同一工单');
  assert.equal(staff.body.caseNumber, created.body.caseNumber, '值班端工单编号与回执一致');
  assert.equal(staff.body.sourceType, 'public', '该工单来源为公开申报');
  assert.equal(staff.body.status, 'submitted', '新建工单初始状态为 submitted');
  f.inspect(db => {
    assert.equal(attachmentCount(db, created.body.caseNumber), 1, '照片张数与提交时一致（1 张落 1 张）');
  });

  // 反向：照片类型不被接受 → 不得产生工单、不得产生回执。
  const rejected = await f.post(form({ ...basePayload, clientRequestId: 'truth-20261127-0002' }, [rejectedPhoto]));
  assert.equal(rejected.status, 415, '不支持的照片类型被 415 拒绝');
  assert.deepEqual(rejected.body, { error: 'invalid_photo_type' }, '被拒时只返回错误码，不返回回执');
  assert.equal('caseNumber' in rejected.body, false, '被拒时不产生回执字段');
  f.inspect(db => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM cases').get().n, 1, '被拒提交不产生工单（仍只有上一单）');
    assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get().n, 1, '被拒提交不产生照片行');
  });

  // 用同一个 clientRequestId 再提交合法请求 → 恰好一个工单，不重复计一条。
  const retried = await f.post(form({ ...basePayload, clientRequestId: 'truth-20261127-0002' }, [photo]));
  assert.equal(retried.status, 201, '同一幂等键换合法照片后成功建单');
  f.inspect(db => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM cases WHERE external_case_id = ?').get('truth-20261127-0002').n, 1,
      '同一 clientRequestId 只落一条工单，不重复计一条');
    assert.equal(db.prepare('SELECT count(*) AS n FROM cases').get().n, 2, '全库共两条工单（0001 与 0002 各一条）');
  });
});

test('幂等：同一 clientRequestId 重复提交返回同一回执且只落一单', async t => {
  const f = await fixture(t);
  const id = 'truth-20261127-0010';
  const created = await f.post(form({ ...basePayload, clientRequestId: id }, [photo]));
  assert.equal(created.status, 201);
  const replay = await f.post(form({ ...basePayload, clientRequestId: id }, [photo]));
  assert.equal(replay.status, 200);
  assert.equal(replay.body.caseNumber, created.body.caseNumber, 'caseNumber 幂等一致');
  assert.equal(replay.body.publicLookupCode, created.body.publicLookupCode, 'publicLookupCode 幂等一致');
  assert.equal(replay.body.privateLookupToken, created.body.privateLookupToken, 'privateLookupToken 幂等一致');

  // 用值班端工单列表断言数据库里只有一条工单，别只信返回值。
  const list = await f.staffGet('/api/v1/staff/cases');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1, '值班端列表只看到一条工单');
  assert.equal(list.body.items[0].caseNumber, created.body.caseNumber, '列表中唯一工单即回执工单');
  f.inspect(db => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM cases').get().n, 1, 'cases 表仅一行');
    assert.equal(db.prepare('SELECT count(*) AS n FROM attachments').get().n, 1, 'attachments 表仅一行');
    assert.equal(db.prepare('SELECT count(*) AS n FROM case_events').get().n, 1, 'case_events 表仅一行');
  });
});

test('「已受理」不提前：受理前公开状态恒为 submitted，accept 后才变 accepted', async t => {
  const f = await fixture(t);
  const created = await f.post(form({ ...basePayload, clientRequestId: 'truth-20261127-0020' }, [photo]));
  assert.equal(created.status, 201);

  const before = await f.get('/api/v1/public/cases/' + created.body.publicLookupCode);
  assert.equal(before.status, 200);
  assert.equal(before.body.status, 'submitted', '受理前对外状态必须是 submitted');
  assert.notEqual(before.body.status, 'accepted', '「已受理」语义不得提前出现');
  assert.equal(before.body.milestones[0].status, 'submitted', '受理前首条里程碑只能是 submitted');
  assert.ok(before.body.milestones.every(m => m.status !== 'accepted'), '受理前不得出现 accepted 里程碑');

  const accepted = await f.staffAction(created.body.caseNumber, 'accept', 1);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, 'accepted', '值班端 accept 后工单进入 accepted');

  const after = await f.get('/api/v1/public/cases/' + created.body.publicLookupCode);
  assert.equal(after.status, 200);
  assert.equal(after.body.status, 'accepted', 'accept 后对外状态才变为 accepted');
  assert.equal(after.body.milestones[0].status, 'submitted', '受理后的里程碑仍从 submitted 开始');
  assert.equal(after.body.milestones[1].status, 'accepted', '受理后的第二条里程碑为 accepted');
});

test('回执与工单号一致：回执 === 公开状态 === 值班端', async t => {
  const f = await fixture(t);
  const created = await f.post(form({ ...basePayload, clientRequestId: 'truth-20261127-0030' }, [photo]));
  assert.equal(created.status, 201);

  const viewed = await f.get('/api/v1/public/cases/' + created.body.publicLookupCode);
  assert.equal(viewed.status, 200);
  const staff = await f.staffGet('/api/v1/staff/cases/' + created.body.caseNumber);
  assert.equal(staff.status, 200);

  assert.equal(viewed.body.caseNumber, created.body.caseNumber, '公开状态查询与回执工单号一致');
  assert.equal(staff.body.caseNumber, created.body.caseNumber, '值班端与回执工单号一致');
  assert.equal(staff.body.caseNumber, viewed.body.caseNumber, '值班端与公开状态查询工单号一致');
});
