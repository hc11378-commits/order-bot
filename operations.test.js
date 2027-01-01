process.env.NODE_ENV = 'test';
process.env.LINE_CHANNEL_SECRET = 'operations-test-secret';
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'operations-test-token';
process.env.MONGO_URI = 'mongodb://not-used-during-tests';
process.env.TEST_MODE = 'true';
process.env.UNSEND_AUTO_PUSH = 'false';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const axios = require('axios');
const { unzipSync, strFromU8 } = require('fflate');
const bot = require('./index');

function matchValue(actual, expected) {
  if (expected && typeof expected === 'object' && '$regex' in expected) return expected.$regex.test(actual);
  if (expected && typeof expected === 'object' && '$ne' in expected) return actual !== expected.$ne;
  if (Array.isArray(actual)) return actual.includes(expected);
  return actual === expected;
}

function matches(record, query) {
  return Object.entries(query).every(([key, expected]) => {
    if (key === '$or') return expected.some(branch => matches(record, branch));
    return matchValue(record[key], expected);
  });
}

function createCollection(initial = []) {
  const records = structuredClone(initial);
  return {
    records,
    find(query) {
      let found = records.filter(record => matches(record, query));
      return {
        sort(spec = {}) {
          const entries = Object.entries(spec);
          found.sort((a, b) => entries.reduce((result, [key, direction]) => result ||
            direction * (String(a[key] ?? '').localeCompare(String(b[key] ?? ''))), 0));
          return this;
        },
        limit(count) { found = found.slice(0, count); return this; },
        async toArray() { return structuredClone(found); },
      };
    },
    async findOne(query) { return structuredClone(records.find(record => matches(record, query)) || null); },
    async updateOne(query, update, options = {}) {
      let record = records.find(item => matches(item, query));
      if (!record && options.upsert) { record = { ...query }; records.push(record); }
      if (record) Object.assign(record, update.$set || {});
      return { acknowledged: true, matchedCount: record ? 1 : 0 };
    },
    async updateMany(query, update) {
      const found = records.filter(item => matches(item, query));
      found.forEach(record => Object.assign(record, update.$set || {}));
      return { acknowledged: true, matchedCount: found.length };
    },
  };
}

async function withWebhook(collection, fn) {
  bot.__setOrdersCollectionForTests(collection);
  const originalPost = axios.post;
  const replies = [];
  axios.post = async (_url, payload) => { replies.push(payload.messages.map(message => message.text).join('\n')); };
  const server = bot.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  let sequence = 0;
  async function post(text, { groupId = 'operations-group', quotedMessageId, timestamp } = {}) {
    sequence++;
    const body = JSON.stringify({ events: [{
      type: 'message', replyToken: `reply-${sequence}`, timestamp: timestamp ?? Date.now() + sequence,
      source: { type: 'group', groupId, userId: 'driver-one' },
      message: { type: 'text', id: `message-${sequence}`, text, ...(quotedMessageId ? { quotedMessageId } : {}) },
    }] });
    const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET).update(body).digest('base64');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/webhook`, {
      method: 'POST', body, headers: { 'content-type': 'application/json', 'x-line-signature': signature },
    });
    assert.equal(response.status, 200);
    return replies.at(-1) || '';
  }
  try { await fn({ post, records: collection.records, replies }); }
  finally {
    axios.post = originalPost;
    bot.__setOrdersCollectionForTests(null);
    await new Promise(resolve => server.close(resolve));
  }
}

const fageOrder = [
  '"5座接機(公司司機優先)', 'LINE：測試車隊-發哥單', '出發日期：1/3',
  '乘車人數：2大2小', '行李數量：2大1中1小', '航班編號：JX821 14:35',
  '上車地點：桃園機場 T1', '下車地點：新莊區公園路53號', '其他備註：',
  '聯絡人：測試乘客', '電話：0900000000', '★客收 1100"',
].join('\n');

test('發哥單夾在 LINE 欄位時可辨識，成人與小孩合計，客收不重複入帳', async () => {
  const order = bot.parseOrders(fageOrder)[0];
  assert.equal(order.isFageOrder, true);
  assert.equal(order.pax, 4);
  assert.equal(order.time, '14:35');
  assert.equal(order.price, null);
  const stamp = Date.parse('2027-01-01T18:34:00+08:00');
  await withWebhook(createCollection(), async ({ post, records }) => {
    const summary = await post(fageOrder, { timestamp: stamp });
    assert.match(summary, /14:35，接新北新莊，發哥單、客收1100，4人/);
    assert.match(summary, /客收合計：1100\n業績合計：1100/);
    assert.equal(records.length, 1);
    assert.equal(records[0].serviceYear, 2027);
  });
  assert.equal(bot.parseOrders(fageOrder.replace('★客收 1100', '結算價：1100'))[0].price, 1100);
  assert.equal(bot.parseOrders(fageOrder.replace('★客收 1100', ''))[0].price, null);
});

test('跨年加單合併舊版誤存的同日預派單，排除去年舊單、收回單和其他群組', async () => {
  const dec = Date.parse('2026-12-31T23:58:00+08:00');
  const jan = Date.parse('2027-01-01T00:01:00+08:00');
  assert.equal(bot.extractServiceYear('1/2', dec), 2027);
  assert.equal(bot.extractServiceYear('1/2', jan), 2027);
  assert.equal(bot.extractServiceYear('2026/1/2', dec), 2026);
  const base = { groupId: 'cross-year', serviceYear: 2026, date: '1/2',
    lastEventTimestamp: dec, price: 700, time: '08:00', type: '接', loc: '台北市中山區', pax: 1, remarks: [], cancelled: false };
  const collection = createCollection([
    { ...base, key: 'legacy-live', lineMessageId: 'original' },
    { ...base, key: 'previous-year', price: 9000, lastEventTimestamp: Date.parse('2026-01-01') },
    { ...base, key: 'explicit-year', price: 8000, explicitServiceYear: true },
    { ...base, key: 'withdrawn', cancelled: true },
    { ...base, key: 'collision' },
    { ...base, key: 'collision', serviceYear: 2027, cancelled: true },
    { ...base, key: 'another-group', groupId: 'separate', price: 6000 },
  ]);
  await withWebhook(collection, async ({ post, records }) => {
    const text = ['經七接機-ni', '26KK221754179', '出發日期：1/2', '乘車人數：2',
      '航班編號：CX472【17:35】', '上車地點：桃園機場 T1', '下車地點：台中市南屯區永春北路',
      '結算價：1785'].join('\n');
    const reply = await post(text, { groupId: 'cross-year', timestamp: jan });
    assert.match(reply, /1\/2（更新）/);
    assert.match(reply, /1。08:00.*700/);
    assert.match(reply, /2。17:35，接台中南屯，2人，1785/);
    assert.match(reply, /業績合計：2485/);
    assert.doesNotMatch(reply, /3。/);
    assert.equal(records.find(record => record.key === 'legacy-live').serviceYear, 2026);
    assert.match(await bot.buildMonthlyReport('cross-year', 1, 2027), /業績總額：2485/);
    assert.match(await bot.buildMonthlyReport('cross-year', 1, 2026), /業績總額：17000/);
    await bot.handleLineUnsend('cross-year', 'original');
    assert.match(await bot.buildRequestedSummary('cross-year', '2027/1/2'), /業績合計：1785/);
  });
});

const formalOrder = [
  '送機', 'OPS123456', '出發日期:11/8', '乘車人數:2', '行李數量:2',
  '航班編號:BR123【09:00】', '上車地點:台北市中山區南京東路1號',
  '下車地點:桃園機場', '其他備註:', '聯絡人:測試', '電話:0912345678', '結算價1000',
].join('\n');

test('00至23整點補單一律保留兩位數字', () => {
  for (let hour = 0; hour <= 23; hour++) {
    const raw = String(hour).padStart(2, '0');
    const placeholder = bot.parsePlaceholder(`補${raw}接`);
    assert.equal(placeholder.time, `${raw}:00`);
    assert.equal(placeholder.display, `補${raw}接`);
  }
  assert.equal(bot.placeholderMatchesOrder(
    { isPlaceholder: true, hour: 4, time: '04:00', type: '接', display: '補4接' },
    { time: '04:50', type: '接' },
  ), true);
  const legacySummary = bot.buildSummary('legacy-placeholder', '11/8', {
    placeholder: { isPlaceholder: true, hour: 4, time: '04:00', type: '接', display: '補4接' },
    formal: { time: '04:50', type: '接', loc: '台北市中山區', pax: 1, price: 800, remarks: [] },
  });
  assert.doesNotMatch(legacySummary, /補4接/);
  assert.match(legacySummary, /04:50/);
});

test('桃小巴兩種格式、時數及每3小時2000元換算正確', () => {
  const short = bot.parseMinibusShift('1320-1520桃小巴');
  assert.equal(short.time, '13:20');
  assert.equal(short.endTime, '15:20');
  assert.equal(short.durationMinutes, 120);
  assert.equal(short.minibusPerformance, 1333.33);
  assert.equal(bot.parseMinibusShift('1320-1620桃小巴').minibusPerformance, 2000);
  const dated = bot.parseMinibusShift('11/8 0610-1410 桃小巴桃園區 一車');
  assert.equal(dated.date, '11/8');
  assert.equal(dated.durationMinutes, 480);
  assert.equal(dated.minibusPerformance, 5333.33);
  assert.equal(dated.minibusLabel, '桃小巴桃園區 一車');
});

test('桃小巴依開始時間併入簡表並分開顯示時數與業績', () => {
  const minibus = bot.parseMinibusShift('11/8 1320-1520 桃小巴');
  const summary = bot.buildSummary('mix-group', '11/8', {
    airport: { time: '09:00', type: '送', loc: '台北市中山區', pax: 2, price: 1000, remarks: [] },
    minibus,
  });
  assert.ok(summary.indexOf('09:00') < summary.indexOf('13:20–15:20'));
  assert.match(summary, /桃小巴時數合計：2小時/);
  assert.match(summary, /桃小巴業績合計：1333\.33/);
  assert.match(summary, /機場接送業績合計：1000/);
  assert.match(summary, /業績合計：2333\.33/);
});

test('沒有桃小巴班次的群組不顯示桃小巴欄位', () => {
  const summary = bot.buildSummary('airport-only', '11/8', {
    airport: { time: '09:00', type: '送', loc: '台北市中山區', pax: 2, price: 1000, remarks: [] },
  });
  assert.doesNotMatch(summary, /桃小巴/);
  assert.match(summary, /業績合計：1000/);
});

test('舉牌訂單文字只要包含自接即自動標記且不扣100元', () => {
  const text = formalOrder.replace('其他備註:', '其他備註:舉牌，這筆自接');
  const [order] = bot.parseOrders(text);
  assert.equal(order.placardSelfPickup, true);
  assert.equal(bot.getPlacardDeduction(order), 0);
  assert.match(bot.buildSummary('self-pick', '11/8', { one: order }), /舉牌\*/);
});

test('含舉牌與自接的完整訂單可直接經Webhook保存，不需另外回覆', async () => {
  const collection = createCollection();
  await withWebhook(collection, async ({ post, records }) => {
    const text = formalOrder.replace('其他備註:', '其他備註:舉牌，司機自接');
    const summary = await post(text);
    const saved = records.find(record => record.orderId === 'OPS123456' && !record.cancelled);
    assert.equal(saved.placardSelfPickup, true);
    assert.match(summary, /舉牌\*/);
    assert.doesNotMatch(summary, /舉牌服務扣款：100/);
  });
});

test('回覆舉牌原訊息只要含自接兩字即可標記', async () => {
  const collection = createCollection([{
    groupId: 'operations-group', serviceYear: 2026, date: '11/8', key: 'SIGN001', orderId: 'SIGN001',
    lineMessageId: 'placard-original', time: '09:00', type: '送', loc: '台北市中山區', pax: 2,
    price: 1000, remarks: ['舉牌'], cancelled: false,
  }]);
  await withWebhook(collection, async ({ post, records }) => {
    const reply = await post('這筆我來自接，謝謝', { quotedMessageId: 'placard-original' });
    assert.equal(records[0].placardSelfPickup, true);
    assert.match(reply, /舉牌\*/);
    assert.match(reply, /業績合計：1000/);
  });
});

test('正式訂單補入後自動取代同時間同方向補單', async () => {
  const collection = createCollection();
  await withWebhook(collection, async ({ post, records }) => {
    assert.match(await post('11/8 補09送'), /補09送/);
    const summary = await post(formalOrder);
    assert.doesNotMatch(summary, /補09送/);
    assert.match(summary, /09:00/);
    assert.equal(records.filter(record => record.isPlaceholder && !record.cancelled).length, 0);
  });
});

test('整點補單會被同一小時內的正式訂單取代', async () => {
  const collection = createCollection();
  await withWebhook(collection, async ({ post, records }) => {
    assert.match(await post('11/8 補04送'), /補04送/);
    const orderAt0430 = formalOrder.replace('【09:00】', '【04:30】');
    const summary = await post(orderAt0430);
    assert.doesNotMatch(summary, /補04送/);
    assert.match(summary, /04:30/);
    assert.equal(records.filter(record => record.isPlaceholder && !record.cancelled).length, 0);
  });
});

test('已有正式訂單時不再新增同時間同方向補單', async () => {
  const collection = createCollection();
  await withWebhook(collection, async ({ post, records }) => {
    await post(formalOrder);
    const reply = await post('11/8 補09送');
    assert.match(reply, /已有正式訂單，未新增重複補單/);
    assert.equal(records.filter(record => record.isPlaceholder && !record.cancelled).length, 0);
  });
});

test('桃小巴只寫入收到班次的群組，月結與Excel分開計算', async () => {
  const collection = createCollection();
  await withWebhook(collection, async ({ post, records }) => {
    const summary = await post('11/8 0610-1410 桃小巴桃園區 一車', { timestamp: Date.parse('2026-11-07T10:00:00+08:00') });
    assert.match(summary, /06:10–14:10/);
    assert.match(summary, /桃小巴時數合計：8小時/);
    assert.match(summary, /桃小巴業績合計：5333\.3/);
    assert.equal(records.filter(record => record.groupId === 'operations-group' && record.isMinibus).length, 1);
    assert.equal(records.filter(record => record.groupId === 'other-group' && record.isMinibus).length, 0);
    assert.doesNotMatch(await bot.buildRequestedSummary('other-group', '11/8'), /桃小巴/);
    const diagnostic = await bot.buildGroupDiagnostic('operations-group', { senderId: 'driver-one', conversationType: 'group' }, new Date('2026-11-08T04:00:00Z'), '11/8');
    assert.match(diagnostic, /桃小巴班次：1 筆/);
    assert.match(diagnostic, /桃小巴時數：8小時/);
    assert.match(diagnostic, /桃小巴業績：5333\.3/);
    const report = await bot.buildMonthlyReport('operations-group', 11, 2026);
    assert.match(report, /桃小巴時數：8小時/);
    assert.match(report, /桃小巴業績：5333\.3/);
    const workbook = await bot.buildMonthlyWorkbook('operations-group', 11, 2026);
    const files = unzipSync(new Uint8Array(workbook));
    const sheet1 = strFromU8(files['xl/worksheets/sheet1.xml']);
    const sheet2 = strFromU8(files['xl/worksheets/sheet2.xml']);
    assert.match(sheet1, /桃小巴時數/);
    assert.match(sheet1, /5333\.33/);
    assert.match(sheet2, /桃小巴桃園區 一車/);
  });
});

test('同日起始時間的桃小巴班次重貼修正時數不會重複', async () => {
  const collection = createCollection();
  await withWebhook(collection, async ({ post, records }) => {
    await post('11/8 0610-1410 桃小巴桃園區 一車');
    const summary = await post('11/8 0610-1510 桃小巴桃園區 一車');
    assert.equal(records.filter(record => record.isMinibus && !record.cancelled).length, 1);
    assert.match(summary, /06:10–15:10/);
    assert.match(summary, /桃小巴時數合計：9小時/);
    assert.match(summary, /桃小巴業績合計：6000/);
  });
});

test('桃小巴每班無條件進位，舊金額不覆蓋新費率，月結及 Excel 金額一致', async () => {
  const a = bot.parseMinibusShift('12/29 桃小巴2.8小時');
  const b = bot.parseMinibusShift('（桃小巴8.7小時）');
  assert.equal(a.minibusHours, 3);
  assert.equal(b.minibusHours, 9);
  assert.equal(bot.parseMinibusShift('桃小巴2.4小時').minibusHours, 3);
  assert.equal(bot.parseMinibusShift('桃小巴3.001小時').minibusHours, 4);
  assert.equal(bot.parseMinibusShift('0600-2000桃小巴').minibusHours, 14);
  assert.ok(bot.parseMinibusShift('0900-0900桃小巴').error);
  const summary = bot.buildSummary('rounding', '12/29', { a, b });
  assert.match(summary, /桃小巴時數合計：12小時/);
  assert.match(summary, /桃小巴業績合計：8000/);
  const records = [a, b].map(order => ({ ...order, groupId: 'rounding', date: '12/29',
    serviceYear: 2026, cancelled: false, minibusPerformance: 1 }));
  await withWebhook(createCollection(records), async () => {
    const report = await bot.buildMonthlyReport('rounding', 12, 2026);
    assert.match(report, /桃小巴時數：12小時/);
    assert.match(report, /桃小巴業績：8000/);
    const files = unzipSync(new Uint8Array(await bot.buildMonthlyWorkbook('rounding', 12, 2026)));
    assert.match(strFromU8(files['xl/worksheets/sheet1.xml']), />8000</);
    assert.match(strFromU8(files['xl/worksheets/sheet2.xml']), />6000</);
  });
});

test('12/28 桃小巴蘆竹二車 06:00–20:15 顯示 15 小時、業績 10000', async () => {
  await withWebhook(createCollection(), async ({ post, records }) => {
    const summary = await post('12/28\n0600-2015 桃小巴蘆竹區 二車。');
    assert.match(summary, /12\/28（更新）/);
    assert.match(summary, /06:00–20:15，桃小巴蘆竹區 二車。，15小時，業績10000/);
    assert.match(summary, /桃小巴時數合計：15小時/);
    assert.match(summary, /桃小巴業績合計：10000/);
    assert.equal(records[0].durationMinutes, 855);
    const first = records[0];
    await bot.handleLineUnsend(first.groupId, first.lineMessageId);
    assert.equal(await bot.saveOrderToMongo(first.groupId, '12/29', first.key,
      { ...first, date: '12/29' }, { messageId: first.lineMessageId }), 'suppressed');
    const next = await post('12/29 0600-2015 桃小巴蘆竹區 二車');
    assert.match(next, /桃小巴時數合計：15小時/);
    assert.equal(records.filter(record => !record.cancelled).length, 1);
  });
});

test('自客單按台灣日期登記，支援客收、結算價與全形括號', () => {
  const now = new Date('2026-12-27T17:23:00Z');
  const draft = bot.parseSelfCustomer('自客單', now);
  assert.equal(draft.date, '2026/12/28');
  assert.equal(draft.time, '01:23');
  assert.equal(draft.price, null);
  assert.equal(bot.parseSelfCustomer('自客單 結算價1000', now).price, 1000);
  assert.deepEqual(bot.parseSelfCustomer('自客單 客收（１，０００）', now).remarks, ['客收1000']);
  assert.equal(bot.parseSelfCustomer('自客單 12/29 09:00 客收1000', now).time, '09:00');
  assert.ok(bot.parseSelfCustomer('自客單 13/99 09:00', now).error);
});

test('回覆原自客單可補金額，不新增趟數也不跨群組更新', async () => {
  await withWebhook(createCollection(), async ({ post, records }) => {
    assert.match(await post('自客單'), /自客單.*待確認金額/);
    await post('客收1000', { groupId: 'other-group', quotedMessageId: 'message-1' });
    assert.equal(records.length, 1);
    assert.deepEqual(records[0].remarks, []);
    assert.match(await post('客收（1000）', { quotedMessageId: 'message-1' }), /業績合計：1000/);
    assert.match(await post('客收1200', { quotedMessageId: 'message-1' }), /業績合計：1200/);
    assert.equal(records.length, 1);
    assert.deepEqual(records[0].remarks, ['客收1200']);
  });
});

test('三筆實際地址在接送訂單中辨識正確，缺少證據仍不猜縣市', () => {
  const examples = [
    ['接', '中山區劍潭里中山北路四段1號', '台北市中山區'],
    ['接', '臺中市北區三民路三段125號', '台中市北區'],
    ['送', '中山區恆安里雙城街1號', '台北市中山區'],
  ];
  for (const [type, address, expected] of examples) {
    const [order] = bot.parseOrders([`九座${type}機`, 'ZZZ123456', '出發日期：12/29 14:00', '乘車人數：4',
      `上車地點：${type === '送' ? address : '桃園機場'}`,
      `下車地點：${type === '接' ? address : '桃園機場'}`, '結算價：1279.0'].join('\n'));
    assert.equal(order.loc, expected);
  }
  assert.equal(bot.parseAddr('中山區雙城街1號'), '台北市中山區');
  assert.equal(bot.parseAddr('中山區'), '縣市待確認：中山區');
});
