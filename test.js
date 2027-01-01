process.env.NODE_ENV = 'test';
process.env.LINE_CHANNEL_SECRET = 'automated-test-secret';
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'automated-test-token';
process.env.MONGO_URI = 'mongodb://not-used-during-tests';
process.env.TEST_MODE = 'true';
process.env.UNSEND_AUTO_PUSH = 'false';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const axios = require('axios');
const { unzipSync, strFromU8 } = require('fflate');
const bot = require('./index');

test('全台行政區資料包含 22 縣市及 368 個鄉鎮市區', () => {
  assert.equal(Object.keys(bot.REGIONS_BY_CITY).length, 22);
  assert.equal(Object.values(bot.REGIONS_BY_CITY).flat().length, 368);
});

const addressCases = [
  ['臺北市中正區忠孝西路', '台北市中正區'],
  ['新北市土城區中央路', '新北市土城區'],
  ['土城區中央路', '新北市土城區'],
  ['桃園市蘆竹區南山路', '桃園市蘆竹區'],
  ['新竹市香山區中華路', '新竹市香山區'],
  ['新竹縣竹北市光明六路', '新竹縣竹北市'],
  ['苗栗縣頭份市中央路', '苗栗縣頭份市'],
  ['臺中市西屯區台灣大道', '台中市西屯區'],
  ['彰化縣員林市中山路', '彰化縣員林市'],
  ['南投縣仁愛鄉大同村', '南投縣仁愛鄉'],
  ['雲林縣麥寮鄉中興路', '雲林縣麥寮鄉'],
  ['嘉義市東區中山路', '嘉義市東區'],
  ['嘉義縣民雄鄉建國路', '嘉義縣民雄鄉'],
  ['臺南市中西區民生路', '台南市中西區'],
  ['高雄市左營區博愛路', '高雄市左營區'],
  ['屏東縣三地門鄉中正路', '屏東縣三地門鄉'],
  ['宜蘭縣羅東鎮公正路', '宜蘭縣羅東鎮'],
  ['花蓮縣吉安鄉中央路', '花蓮縣吉安鄉'],
  ['臺東縣池上鄉中山路', '台東縣池上鄉'],
  ['澎湖縣馬公市中正路', '澎湖縣馬公市'],
  ['金門縣金城鎮民生路', '金門縣金城鎮'],
  ['連江縣南竿鄉介壽村', '連江縣南竿鄉'],
];

for (const [address, expected] of addressCases) {
  test(`地址辨識：${address}`, () => {
    assert.equal(bot.parseAddr(address), expected);
  });
}

test('同名行政區缺少縣市時不武斷猜測', () => {
  assert.equal(bot.parseAddr('中正區某路100號'), '縣市待確認：中正區');
  assert.equal(bot.parseAddr('信義區某路100號'), '縣市待確認：信義區');
});

test('機場本身不會被當成接送目的地行政區', () => {
  assert.equal(bot.parseAddr('桃園機場第一航廈'), null);
  assert.equal(bot.parseAddr('松山機場'), null);
});

test('不明交通趟地址會明確標示待確認', () => {
  assert.match(bot.parseAddrNoDefault('某某飯店大門口'), /^地址待確認：/);
});

test('一般接機訂單解析正確', () => {
  const text = [
    '五座接機',
    'ABC12345',
    '出發日期：2026/09/07 02:15',
    '上車地點：桃園機場第一航廈',
    '下車地點：新北市中和區中山路',
    '乘車人數：1',
    '其他備註：舉牌',
    '結算價：637',
  ].join('\n');
  const [order] = bot.parseOrders(text);
  assert.deepEqual(
    { orderId: order.orderId, time: order.time, type: order.type, loc: order.loc,
      pax: order.pax, price: order.price, date: order.date, remarks: order.remarks },
    { orderId: 'ABC12345', time: '02:15', type: '接', loc: '新北市中和區',
      pax: 1, price: 637, date: '2026/09/07', remarks: ['舉牌'] }
  );
});

test('一般送機訂單解析正確', () => {
  const text = [
    '五座送機',
    'XYZ98765',
    '出發日期：2026/9/7 08:30',
    '上車地點：新北市板橋區文化路',
    '下車地點：桃園機場第二航廈',
    '乘車人數：2',
    '結算價：665',
  ].join('\n');
  const [order] = bot.parseOrders(text);
  assert.equal(order.type, '送');
  assert.equal(order.loc, '新北市板橋區');
  assert.equal(order.price, 665);
});

test('實際缺單 CUG338169 含彎引號與附加司機資料仍可完整辨識', () => {
  const text = [
    '“休旅接機-J',
    'CUG338169',
    '出發日期:9/10',
    '乘車人數:2',
    '行李數量:',
    '航班編號:CI52【05:40】',
    '上車地點:桃園機場',
    '下車地點:台灣台北市中山區新福里(民權東路二段63號)',
    '其他備註:',
    '聯絡人:TEST CUSTOMER',
    '電話:0900000000',
    '結算價704.00"',
    '',
    '姓名:測試司機',
    '電話:0900000000',
    '車號:TEST-0001',
    '車型:Toyota Rav4(白色',
  ].join('\n');
  const orders = bot.parseOrders(text);
  assert.equal(orders.length, 1);
  assert.deepEqual({
    orderId: orders[0].orderId, date: bot.normalizeDate(orders[0].date),
    time: orders[0].time, type: orders[0].type, loc: orders[0].loc,
    pax: orders[0].pax, price: orders[0].price,
  }, {
    orderId: 'CUG338169', date: '9/10', time: '05:40', type: '接',
    loc: '台北市中山區', pax: 2, price: 704,
  });
});

test('實際發哥單只有客收1100、無結算價與無英數編號仍計為一趟', () => {
  const text = [
    '"經五接機', '發哥單', '出發日期：9/10', '乘車人數：1-2', '行李數量：',
    '航班編號：JX803 【19:00】', '上車地點：桃園機場',
    '下車地點：板橋區合安一路77號9樓之2', '其他備註：', '',
    '聯絡人：測試小姐', '電話：0900000000', '★客收1100"', '',
    '司機姓名：測試司機', '電話：0900000000', '車型：KIA Carnival (白色)', '車號：TEST-0002.',
  ].join('\n');
  const orders = bot.parseOrders(text);
  assert.equal(orders.length, 1);
  assert.deepEqual({
    orderId: orders[0].orderId, date: bot.normalizeDate(orders[0].date),
    time: orders[0].time, type: orders[0].type, loc: orders[0].loc,
    pax: orders[0].pax, price: orders[0].price, remarks: orders[0].remarks,
  }, {
    orderId: null, date: '9/10', time: '19:00', type: '接',
    loc: '新北市板橋區', pax: '1-2', price: null, remarks: ['客收1100'],
  });
});

test('無接送標題的自客單與「客收：900」可正確辨識為900業績', () => {
  const text = [
    '出發日期：9/11 (五) 【04:20】', '乘車人數：2', '行李數量：2',
    '航班編號：長榮航空 BR1194', '上車地點：新北市中和區測試路',
    '中間點：新莊區測試街', '下車地點：桃園機場第二航廈', '其他備註：',
    '聯絡人：測試客戶', '電話：0900000000', '', '客收：900', '',
    '姓名：測試司機', '手機：0900000000', '車號：TEST-0003', '車型：Toyota Rav4 (白色)',
  ].join('\n');
  const orders = bot.parseOrders(text);
  assert.equal(orders.length, 1);
  assert.deepEqual({
    date: bot.normalizeDate(orders[0].date), time: orders[0].time, type: orders[0].type,
    loc: orders[0].loc, pax: orders[0].pax, price: orders[0].price, remarks: orders[0].remarks,
  }, {
    date: '9/11', time: '04:20', type: '送', loc: '新北市中和區',
    pax: 2, price: null, remarks: ['客收900'],
  });
  assert.equal(orders[0].customerKey.length, 10);
  assert.doesNotMatch(orders[0].customerKey, /0900000000/);
  const [countryCodeOrder] = bot.parseOrders(text.replace(
    '電話：0900000000', '電話：+886-900-000-000'
  ));
  assert.equal(countryCodeOrder.customerKey, orders[0].customerKey);
  const summary = bot.buildSummary('self-customer-group', '9/11', { self: orders[0] });
  assert.match(summary, /結算價合計：0/);
  assert.match(summary, /客收合計：900/);
  assert.match(summary, /業績合計：900/);
  assert.doesNotMatch(summary, /待確認/);
});

test('「結單價」視同結算價並與客收分開加總業績', () => {
  const [order] = bot.parseOrders([
    '出發日期：9/11【08:30】', '乘車人數：2', '行李數量：2',
    '航班編號：TEST123', '上車地點：新北市板橋區測試路',
    '下車地點：桃園機場第二航廈', '其他備註：',
    '聯絡人：測試客戶', '電話：0900000000', '客收：200', '結單價：700',
  ].join('\n'));
  assert.equal(order.price, 700);
  assert.deepEqual(order.remarks, ['客收200']);
  const summary = bot.buildSummary('closing-price-group', '9/11', { order });
  assert.match(summary, /結算價合計：700/);
  assert.match(summary, /客收合計：200/);
  assert.match(summary, /業績合計：900/);
  assert.doesNotMatch(summary, /待確認/);
});

test('一般營運備註可保留，且不會把後續姓名電話當成備註', () => {
  const [order] = bot.parseOrders([
    '休旅接機', 'NOTE0001', '出發日期:9/10', '乘車人數:1',
    '航班編號:CI52【05:40】', '上車地點:桃園機場', '下車地點:台北市中山區',
    '其他備註:需輪椅協助', '聯絡人:王先生', '電話:0900000000', '結算價704',
  ].join('\n'));
  assert.deepEqual(order.remarks, ['需輪椅協助']);
  assert.doesNotMatch(order.remarks.join(','), /0900000000|王先生/);
});

test('同一則訊息的兩筆訂單都能拆分且不重複', () => {
  const text = [
    '五座接機', 'AAA11111', '出發日期：2026/9/8 01:00',
    '上車地點：桃園機場', '下車地點：台北市萬華區',
    '乘車人數：1', '結算價：700',
    '五座送機', 'BBB22222', '出發日期：2026/9/8 03:00',
    '上車地點：新北市新店區', '下車地點：桃園機場',
    '乘車人數：2', '結算價：800',
  ].join('\n');
  const orders = bot.parseOrders(text);
  assert.equal(orders.length, 2);
  assert.deepEqual(orders.map(order => order.orderId), ['AAA11111', 'BBB22222']);
});

test('駕駛回報格式保留服務日期', () => {
  const order = bot.parseDriverReportOrder([
    '送機_桃園機場',
    '時間：2026/09/12_05:30',
    '貴賓：王先生',
    '地址：台北市北投區中央北路',
    '人數行李：2位',
    '備註：-',
  ].join('\n'));
  assert.equal(order.date, '2026/09/12');
  assert.equal(order.time, '05:30');
  assert.equal(order.loc, '台北市北投區');
  assert.equal(order.type, '送');
});

test('交通趟顯示起訖縣市行政區', () => {
  const order = bot.parseTransferOrder([
    '用車日期：2026/9/10',
    '出發時間：07:40',
    '搭車地區：桃園市蘆竹區',
    '下車地區：台北市中山區',
    '乘車人數：3人',
    '需付車資：1,200',
  ].join('\n'));
  assert.equal(order.loc, '桃園市蘆竹區→台北市中山區');
});

test('日期一律正規化為 M/D', () => {
  assert.equal(bot.normalizeDate('2026-09-07'), '9/7');
  assert.equal(bot.normalizeDate('2026/09/07'), '9/7');
  assert.equal(bot.normalizeDate('09/07'), '9/7');
  assert.equal(bot.normalizeDate('2026/02/29'), null);
  assert.equal(bot.normalizeDate('13/40'), null);
  assert.equal(bot.normalizeDate('日期不明'), null);
  assert.equal(bot.normalizeDate(null), null);
});

test('完整日期可取出服務年份', () => {
  assert.equal(bot.extractServiceYear('2027/01/02'), 2027);
  assert.equal(bot.extractServiceYear('2025-12-31'), 2025);
});

test('台灣跨日時刻不受 Render 的 UTC 時區影響', () => {
  const utc = new Date('2026-09-07T16:30:00.000Z');
  assert.deepEqual(bot.getBusinessDateParts(utc), {
    year: 2026, month: 9, day: 8, hour: 0, minute: 30,
  });
  assert.equal(bot.getTodayStr(utc), '9/8');
});

test('月份指令解析範圍正確', () => {
  assert.equal(bot.parseMonthCommand('月結 9月'), 9);
  assert.equal(bot.parseMonthCommand('月結9'), 9);
  assert.equal(bot.parseMonthCommand('月結13月'), null);
  assert.equal(bot.parseMonthCommand('查月結'), null);
});

test('跨年度月結指令可指定年份、月份與 Excel', () => {
  assert.deepEqual(bot.parseYearMonthCommand('月結 2025/12'), { year: 2025, month: 12, excel: false });
  assert.deepEqual(bot.parseYearMonthCommand('月結 2025年12月 Excel'), { year: 2025, month: 12, excel: true });
  assert.deepEqual(bot.parseYearMonthCommand('月結 2026-1 xlsx'), { year: 2026, month: 1, excel: true });
  assert.deepEqual(bot.parseYearMonthCommand('月結 2026/13'), { error: true });
  assert.equal(bot.parseYearMonthCommand('月結 12月'), null);
});

test('內建指令說明涵蓋簡表、診斷、月結 Excel 與訂單異動', () => {
  const help = bot.buildCommandHelp();
  assert.match(help, /版本 2\.4\.2-fused/);
  assert.match(help, /簡表 10\/27/);
  assert.match(help, /群組診斷/);
  assert.match(help, /月結 Excel/);
  assert.match(help, /月結 \d{4}\/10 Excel/);
  assert.match(help, /ABC12345 收回/);
  assert.match(help, /補12送/);
});

test('LINE 群組輸入「指令」會即時收到完整說明', async () => {
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'help-reply',
    source: { type: 'group', groupId: 'help-group', userId: 'driver' },
    message: { type: 'text', id: 'help-message', text: '指令' },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
    assert.equal(response.status, 200);
    assert.match(replyText, /機場接送 Bot 指令/);
    assert.match(replyText, /簡表/);
    assert.match(replyText, /月結 Excel/);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('不同 LINE 群組的同日訂單完全隔離', () => {
  const groupA = bot.getDateOrders('group-A', '9/7', true);
  const groupB = bot.getDateOrders('group-B', '9/7', true);
  groupA.A = { time: '01:00', type: '接', loc: '台北市中正區', pax: 1, price: 700, remarks: [] };
  groupB.B = { time: '02:00', type: '送', loc: '新北市板橋區', pax: 2, price: 800, remarks: [] };
  const summaryA = bot.buildSummary('group-A', '9/7', groupA);
  const summaryB = bot.buildSummary('group-B', '9/7', groupB);
  assert.match(summaryA, /700/);
  assert.doesNotMatch(summaryA, /800/);
  assert.match(summaryB, /800/);
  assert.doesNotMatch(summaryB, /700/);
});

test('沒有訂單編號的相同趟次使用 LINE 訊息 ID 區分，webhook 重送仍保持同一筆', () => {
  const order = { orderId: null, time: '08:00', price: 700, loc: '台北市中山區' };
  assert.notEqual(
    bot.getOrderStorageKey(order, 'message-1', 0),
    bot.getOrderStorageKey(order, 'message-2', 0)
  );
  assert.equal(
    bot.getOrderStorageKey(order, 'message-1', 0),
    bot.getOrderStorageKey(order, 'message-1', 0)
  );
});

test('舊資料若有相同群組日期及 key 的重複紀錄，只保留最新一筆', () => {
  const records = bot.dedupeOrderRecords([
    { groupId: 'g', serviceYear: 2026, date: '9/10', key: 'DUP0001', price: 700, updatedAt: new Date('2026-09-08T01:00:00Z') },
    { groupId: 'g', serviceYear: 2026, date: '9/10', key: 'DUP0001', price: 750, updatedAt: new Date('2026-09-08T02:00:00Z') },
  ]);
  assert.equal(records.length, 1);
  assert.equal(records[0].price, 750);
});

test('同群組事件依序處理、不同群組可同時處理', async () => {
  const releaseFirst = await bot.acquireSourceQueue('queue-A');
  let secondAcquired = false;
  const second = bot.acquireSourceQueue('queue-A').then(release => {
    secondAcquired = true;
    return release;
  });
  const releaseOtherGroup = await bot.acquireSourceQueue('queue-B');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(secondAcquired, false);
  releaseOtherGroup();
  releaseFirst();
  const releaseSecond = await second;
  assert.equal(secondAcquired, true);
  releaseSecond();
});

test('模擬 35 個司機群組的資料不會互相混入摘要', () => {
  for (let index = 1; index <= 35; index++) {
    const groupId = `driver-group-${index}`;
    const orders = bot.getDateOrders(groupId, '9/20', true);
    orders[`ORDER-${index}`] = {
      time: '10:00', type: '接', loc: '新北市板橋區', pax: 1,
      price: 1000 + index, remarks: [],
    };
  }
  for (let index = 1; index <= 35; index++) {
    const groupId = `driver-group-${index}`;
    const summary = bot.buildSummary(groupId, '9/20', bot.getDateOrders(groupId, '9/20'));
    assert.match(summary, new RegExp(`結算價合計：${1000 + index}`));
    assert.match(summary, new RegExp(`客收合計：0`));
    assert.match(summary, new RegExp(`業績合計：${1000 + index}$`));
  }
});

test('摘要依時間排序並正確計算小數金額及備註', () => {
  const orders = {
    late: { time: '15:20', type: '接', loc: '台北市北投區', pax: 1, price: 750.5, remarks: ['客收200'] },
    early: { time: '00:10', type: '接', loc: '新北市土城區', pax: 2, price: 866, remarks: ['安椅'] },
  };
  const summary = bot.buildSummary('summary-group', '9/7', orders);
  assert.ok(summary.indexOf('00:10') < summary.indexOf('15:20'));
  assert.match(summary, /結算價合計：1616\.5/);
  assert.match(summary, /客收合計：200/);
  assert.match(summary, /業績合計：1816\.5/);
  assert.match(summary, /其他備註統計：安椅\*1/);
});

test('LINE webhook 簽章使用原始內容驗證', () => {
  const rawBody = Buffer.from(JSON.stringify({ events: [] }));
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(rawBody).digest('base64');
  assert.equal(bot.verifySignature({ rawBody, headers: { 'x-line-signature': signature } }), true);
  assert.equal(bot.verifySignature({ rawBody, headers: { 'x-line-signature': 'invalid' } }), false);
});

test('超長 LINE 摘要會安全分段且每段不超過限制', () => {
  const text = Array.from({ length: 300 }, (_, index) => `${index + 1}。這是一筆很長的測試訂單內容`).join('\n');
  const messages = bot.toLineMessages(text);
  assert.ok(messages.length > 1 && messages.length <= 5);
  assert.ok(messages.every(message => message.type === 'text' && message.text.length <= 4900));
});

test('MongoDB 寫入使用正規化日期且不會被原始日期覆蓋', async () => {
  let captured;
  bot.__setOrdersCollectionForTests({
    async updateOne(filter, update, options) { captured = { filter, update, options }; },
  });
  await bot.saveOrderToMongo('group-save', '09/07', 'ORDER001', {
    orderId: 'ORDER001', date: '2026/09/07', time: '08:00', price: 700,
  });
  assert.deepEqual(captured.filter, {
    groupId: 'group-save', serviceYear: 2026, date: '9/7', key: 'ORDER001',
  });
  assert.equal(captured.update.$set.date, '9/7');
  assert.equal(captured.update.$set.serviceYear, 2026);
  assert.equal(captured.update.$set.cancelled, false);
  assert.equal(captured.options.upsert, true);
});

test('同訂單編號改日期時先寫入新單，再排除舊日期避免月結重複', async () => {
  const calls = [];
  bot.__setOrdersCollectionForTests({
    async updateOne(filter) { calls.push({ method: 'updateOne', filter }); },
    async updateMany(filter) { calls.push({ method: 'updateMany', filter }); },
  });
  const saved = await bot.saveOrderToMongo('date-change-group', '9/11', 'MOVE0001', {
    orderId: 'MOVE0001', date: '2026/9/11', time: '08:00', price: 700,
  });
  assert.equal(saved, true);
  assert.equal(calls[0].method, 'updateOne');
  assert.deepEqual(calls[0].filter, {
    groupId: 'date-change-group', serviceYear: 2026, date: '9/11', key: 'MOVE0001',
  });
  assert.equal(calls[1].method, 'updateMany');
  assert.equal(calls[1].filter.groupId, 'date-change-group');
  assert.equal(calls[1].filter.key, 'MOVE0001');
  assert.equal(calls[1].filter.cancelled, false);
});

test('同訂單編號重貼改單與新備註時只更新原紀錄，不增加趟數', async () => {
  const records = [];
  bot.__setOrdersCollectionForTests({
    async updateOne(filter, update) {
      const index = records.findIndex(record => record.groupId === filter.groupId &&
        record.serviceYear === filter.serviceYear && record.date === filter.date && record.key === filter.key);
      if (index >= 0) records[index] = { ...records[index], ...update.$set };
      else records.push({ ...update.$set });
    },
    async updateMany() {},
  });
  await bot.saveOrderToMongo('update-group', '9/10', 'UPD00001', {
    orderId: 'UPD00001', date: '2026/9/10', time: '08:00', price: 700, remarks: [],
  });
  await bot.saveOrderToMongo('update-group', '9/10', 'UPD00001', {
    orderId: 'UPD00001', date: '2026/9/10', time: '08:30', price: 750, remarks: ['需輪椅協助'],
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].time, '08:30');
  assert.equal(records[0].price, 750);
  assert.deepEqual(records[0].remarks, ['需輪椅協助']);
});

test('同編號修改版先重貼、舊訊息稍後才收回時，不會誤取消新版', async () => {
  const records = [];
  bot.__setOrdersCollectionForTests({
    async updateOne(filter, update) {
      const index = records.findIndex(record => record.groupId === filter.groupId &&
        record.serviceYear === filter.serviceYear && record.date === filter.date && record.key === filter.key);
      if (index >= 0) records[index] = { ...records[index], ...update.$set };
      else records.push({ ...update.$set });
    },
    async updateMany(filter, update) {
      if (!filter.lineMessageId) return;
      records.filter(record => record.groupId === filter.groupId &&
        record.lineMessageId === filter.lineMessageId && record.cancelled === filter.cancelled)
        .forEach(record => Object.assign(record, update.$set));
    },
    find(query) {
      const matched = records.filter(record => record.groupId === query.groupId &&
        record.lineMessageId === query.lineMessageId && record.cancelled === query.cancelled);
      return { async toArray() { return matched; } };
    },
  });
  await bot.saveOrderToMongo('late-unsend-group', '9/11', 'BOOK0001', {
    orderId: 'BOOK0001', date: '2026/9/11', time: '04:20', price: 700, remarks: [],
  }, { messageId: 'old-line-message' });
  await bot.saveOrderToMongo('late-unsend-group', '9/11', 'BOOK0001', {
    orderId: 'BOOK0001', date: '2026/9/11', time: '04:30', price: 750, remarks: ['已修改'],
  }, { messageId: 'new-line-message' });
  await bot.handleLineUnsend('late-unsend-group', 'old-line-message');
  assert.equal(records.length, 1);
  assert.equal(records[0].cancelled, false);
  assert.equal(records[0].lineMessageId, 'new-line-message');
  assert.equal(records[0].time, '04:30');
  assert.equal(records[0].price, 750);
});

test('部署重啟後仍可從 MongoDB 找回同群組訂單', async () => {
  bot.__setOrdersCollectionForTests({
    async findOne(query) {
      assert.equal(query.groupId, 'restart-group');
      return {
        _id: 'mongo-1', groupId: 'restart-group', key: 'RESTART01',
        orderId: 'RESTART01', date: '09/07', time: '08:00', price: 700,
        cancelled: false,
      };
    },
  });
  const found = await bot.findOrderDate('restart-group', 'RESTART01');
  assert.deepEqual(found, { date: '9/7', key: 'RESTART01' });
  assert.ok(bot.getDateOrders('restart-group', '9/7').RESTART01);
});

test('月結只查指定群組年月，並分開結算價、客收與業績', async () => {
  let capturedQuery;
  const records = [
    { date: '9/6', price: 6114, remarks: [] },
    { date: '9/7', price: 5718, remarks: ['客收200'] },
    { date: '9/7', price: null, remarks: [] },
  ];
  bot.__setOrdersCollectionForTests({
    find(query) {
      capturedQuery = query;
      return { async toArray() { return records; } };
    },
  });
  const report = await bot.buildMonthlyReport('monthly-group', 9, 2026);
  assert.equal(capturedQuery.groupId, 'monthly-group');
  assert.equal(capturedQuery.serviceYear, 2026);
  assert.equal(capturedQuery.cancelled, false);
  assert.match(report, /2026年9月結算報表/);
  assert.match(report, /總趟數：3 趟/);
  assert.match(report, /結算價總額：11832\+待確認/);
  assert.match(report, /客收總額：200（共1筆）/);
  assert.match(report, /業績總額：12032\+待確認/);
  assert.match(report, /平均每趟業績：4010\.7\+待確認/);
});

test('月結將只有客收的自客單計入趟數與業績，不標示待確認', async () => {
  bot.__setOrdersCollectionForTests({
    find() {
      return { async toArray() { return [
        { key: 'KNOWN001', serviceYear: 2026, date: '9/10', price: 500, remarks: [] },
        { key: 'PENDING1', serviceYear: 2026, date: '9/10', price: null, remarks: ['客收1100'] },
      ]; } };
    },
  });
  const report = await bot.buildMonthlyReport('pending-month-group', 9, 2026);
  assert.match(report, /總趟數：2 趟/);
  assert.match(report, /結算價總額：500/);
  assert.match(report, /客收總額：1100（共1筆）/);
  assert.match(report, /業績總額：1600/);
  assert.doesNotMatch(report, /待確認/);
});

test('三個實際群組會產生不同匿名代碼且診斷只查自己的 groupId', async () => {
  const queriedGroups = [];
  bot.__setOrdersCollectionForTests({
    find(query) {
      queriedGroups.push(query.groupId);
      const suffix = query.groupId.slice(-1);
      return {
        sort() { return this; },
        async toArray() {
          return [{ time: `0${suffix}:00`, type: '接', loc: '新北市板橋區', price: 700 + Number(suffix), senderKey: `sender-${suffix}` }];
        },
      };
    },
  });
  const now = new Date('2026-09-10T04:00:00.000Z');
  const reports = [];
  for (const groupId of ['actual-group-1', 'actual-group-2', 'actual-group-3']) {
    reports.push(await bot.buildGroupDiagnostic(groupId, {
      senderId: `user-${groupId}`, conversationType: 'group',
    }, now, '9/10'));
  }
  assert.deepEqual(queriedGroups, ['actual-group-1', 'actual-group-2', 'actual-group-3']);
  const codes = reports.map(report => report.match(/群組代碼：(\w+)/)[1]);
  assert.equal(new Set(codes).size, 3);
  assert.match(reports[0], /執行時間：9\/10 12:00/);
  assert.match(reports[0], /檢查服務日：9\/10/);
  assert.match(reports[0], /結算價總額：701/);
  assert.match(reports[0], /業績總額：701/);
  assert.doesNotMatch(reports[0], /703/);
});

test('執行日9/8可明確診斷9/10預派單，且查詢不會離開當前群組', async () => {
  let capturedQuery;
  bot.__setOrdersCollectionForTests({
    find(query) {
      capturedQuery = query;
      return {
        sort() { return this; },
        async toArray() {
          return [{ time: '08:30', type: '送', loc: '新北市板橋區', price: 665, senderKey: 'sender-a' }];
        },
      };
    },
  });
  const report = await bot.buildGroupDiagnostic(
    'future-service-group',
    { senderId: 'future-user', conversationType: 'group' },
    new Date('2026-09-08T10:00:00.000Z'),
    '9/10'
  );
  assert.deepEqual(capturedQuery, {
    groupId: 'future-service-group', serviceYear: 2026, date: '9/10', cancelled: false,
  });
  assert.match(report, /執行時間：9\/8 18:00/);
  assert.match(report, /檢查服務日：9\/10/);
  assert.match(report, /服務日訂單：/);
  assert.match(report, /送新北板橋/);
});

test('群組診斷將結算價與客收分開，只有客收時業績不標示待確認', async () => {
  bot.__setOrdersCollectionForTests({
    find() {
      return {
        sort() { return this; },
        async toArray() { return [
          { key: 'PERF0001', groupId: 'performance-group', serviceYear: 2026, date: '9/10', time: '08:00', type: '接', loc: '台北市中山區', price: 700, remarks: ['客收200'] },
          { key: 'PERF0002', groupId: 'performance-group', serviceYear: 2026, date: '9/10', time: '09:00', type: '送', loc: '新北市板橋區', price: null, remarks: ['客收1100'] },
        ]; },
      };
    },
  });
  const report = await bot.buildGroupDiagnostic(
    'performance-group', { senderId: 'user', conversationType: 'group' },
    new Date('2026-09-08T10:00:00.000Z'), '9/10'
  );
  assert.match(report, /MongoDB有效訂單：2 筆/);
  assert.match(report, /結算價總額：700/);
  assert.match(report, /客收總額：1300/);
  assert.match(report, /業績總額：2000/);
  assert.doesNotMatch(report, /待確認/);
});

test('群組診斷未指定日期時，只從該群組自動找最近服務日', async () => {
  const queries = [];
  bot.__setOrdersCollectionForTests({
    find(query) {
      queries.push(query);
      if (queries.length === 1) {
        return {
          sort() { return this; }, limit() { return this; },
          async toArray() { return [{ date: '9/10', serviceYear: 2026, updatedAt: new Date() }]; },
        };
      }
      return {
        sort() { return this; },
        async toArray() { return [{ time: '02:15', type: '接', loc: '新北市中和區', price: 637 }]; },
      };
    },
  });
  const report = await bot.buildGroupDiagnostic(
    'auto-latest-group',
    { senderId: 'auto-user', conversationType: 'group' },
    new Date('2026-09-08T10:00:00.000Z')
  );
  assert.deepEqual(queries[0], { groupId: 'auto-latest-group', cancelled: false });
  assert.deepEqual(queries[1], {
    groupId: 'auto-latest-group', serviceYear: 2026, date: '9/10', cancelled: false,
  });
  assert.match(report, /執行時間：9\/8 18:00/);
  assert.match(report, /檢查服務日：9\/10/);
});

test('群組診斷的無效服務日會安全停止且不查詢資料庫', async () => {
  let databaseCalled = false;
  bot.__setOrdersCollectionForTests({
    find() { databaseCalled = true; throw new Error('不應執行'); },
  });
  const report = await bot.buildGroupDiagnostic(
    'invalid-date-group',
    { senderId: 'invalid-user', conversationType: 'group' },
    new Date('2026-09-08T10:00:00.000Z'),
    '13/40'
  );
  assert.match(report, /不是有效日期/);
  assert.match(report, /沒有修改任何資料/);
  assert.equal(databaseCalled, false);
});

test('webhook 可接收「群組診斷 9/10」並只回覆該群組的服務日資料', async () => {
  let capturedQuery;
  bot.__setOrdersCollectionForTests({
    find(query) {
      capturedQuery = query;
      return {
        sort() { return this; },
        async toArray() {
          return [{ time: '15:20', type: '接', loc: '台北市北投區', price: 750 }];
        },
      };
    },
  });
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'diagnostic-reply',
    source: { type: 'group', groupId: 'diagnostic-command-group', userId: 'diagnostic-user' },
    message: { type: 'text', id: 'diagnostic-message', text: '群組診斷 9/10' },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-line-signature': signature },
      body,
    });
    assert.equal(response.status, 200);
    assert.equal(capturedQuery.groupId, 'diagnostic-command-group');
    assert.equal(capturedQuery.date, '9/10');
    assert.match(replyText, /檢查服務日：9\/10/);
    assert.match(replyText, /接台北北投/);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('匿名識別碼固定且不同群組不會相同', () => {
  assert.equal(bot.anonymizeId('group-A'), bot.anonymizeId('group-A'));
  assert.notEqual(bot.anonymizeId('group-A'), bot.anonymizeId('group-B'));
  assert.equal(bot.anonymizeId('group-A').length, 10);
});

test('已完成的一次性舊資料修復指令已退役且不再修改資料', async () => {
  const groupId = 'combined-legacy-repair-group';
  const makeRecord = (date, row) => ({
    _id: date.replace('/', '-') + '-' + row[0],
    groupId, serviceYear: 2026, date, key: date + '-' + row[0], orderId: row[0],
    time: row[1], type: row[2], loc: row[3], pax: 1,
    price: row[4], remarks: row[5] || [], cancelled: false,
    updatedAt: new Date('2026-09-09T10:00:00.000Z'),
  });
  const records = [
    ['a1','00:00','接','台北松山',758,[]],
    ['a2','02:00','接','台北中正',858,[]],
    ['a3','05:00','送','新北市新店區',null,['客收1100']],
    ['a4','05:00','送','新北市新店區',1100,['客收1100']],
    ['a5','05:45','接','台北松山',630,[]],
    ['a6','10:00','接','台北中正',648,[]],
    ['a7','13:00','送','台北信義',638,[]],
    ['a8','13:25','接','新北中和',691,[]],
    ['a9','16:30','送','台北萬華',610,[]],
  ].map(row => makeRecord('9/9', row));
  records.push(...[
    ['b1','00:10','接','台北市中正區',1013,[]],
    ['b2','03:00','送','新北市永和區',690,[]],
    ['b3','04:50','送','新北市中和區',978,[]],
    ['b4','05:45','接','新北市三重區',685,[]],
    ['b5','09:00','送','台北市士林區',700,[]],
    ['b6','09:00','接','台北市萬華區',740,[]],
    ['b7','11:45','送','台北市中正區',645,[]],
  ].map(row => makeRecord('9/11', row)));

  bot.__setOrdersCollectionForTests({
    find(query) {
      const matched = records.filter(record =>
        (!('groupId' in query) || record.groupId === query.groupId) &&
        (!('serviceYear' in query) || record.serviceYear === query.serviceYear) &&
        (!('date' in query) || (query.date?.$regex instanceof RegExp
          ? query.date.$regex.test(record.date)
          : record.date === query.date)) &&
        (!('cancelled' in query) || record.cancelled === query.cancelled));
      return { sort() { return this; }, async toArray() { return matched; } };
    },
    async bulkWrite(operations) {
      for (const operation of operations) {
        const { filter, update, upsert } = operation.updateOne;
        const index = records.findIndex(record =>
          (!('_id' in filter) || record._id === filter._id) &&
          (!('groupId' in filter) || record.groupId === filter.groupId) &&
          (!('serviceYear' in filter) || record.serviceYear === filter.serviceYear) &&
          (!('date' in filter) || record.date === filter.date) &&
          (!('key' in filter) || record.key === filter.key) &&
          (!('cancelled' in filter) || record.cancelled === filter.cancelled));
        if (index >= 0) records[index] = { ...records[index], ...update.$set };
        else if (upsert) records.push({ ...filter, ...update.$set, _id: 'combined-repair-added' });
      }
    },
  });
  const previousAllowedCode = process.env.LEGACY_REPAIR_GROUP_CODE;
  process.env.LEGACY_REPAIR_GROUP_CODE = bot.anonymizeId(groupId);
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const sendCommand = async messageId => {
    const body = JSON.stringify({ events: [{
      type: 'message', replyToken: 'combined-repair-reply-' + messageId,
      source: { type: 'group', groupId, userId: 'verified-user' },
      message: { type: 'text', id: messageId, text: '修復已確認舊資料' },
    }] });
    const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
      .update(Buffer.from(body)).digest('base64');
    return fetch('http://127.0.0.1:' + port + '/webhook', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
  };
  try {
    let response = await sendCommand('combined-repair-first');
    assert.equal(response.status, 200);
    assert.match(replyText, /已完成並退役/);
    assert.match(replyText, /沒有修改任何資料/);
    assert.equal(records.filter(record => record.date === '9/9' && !record.cancelled).length, 9);
    assert.equal(records.filter(record => record.date === '9/11' && !record.cancelled).length, 7);

    response = await sendCommand('combined-repair-second');
    assert.equal(response.status, 200);
    assert.match(replyText, /已完成並退役/);
    assert.equal(records.filter(record => record.date === '9/9' && !record.cancelled).length, 9);
    assert.equal(records.filter(record => record.date === '9/11' && !record.cancelled).length, 7);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    if (previousAllowedCode === undefined) delete process.env.LEGACY_REPAIR_GROUP_CODE;
    else process.env.LEGACY_REPAIR_GROUP_CODE = previousAllowedCode;
  }
});

test('9/11 舊資料修復精準交換收回單與自客單，重跑不重複且結果符合核對值', async () => {
  const groupId = 'verified-legacy-repair-group';
  const records = [
    ['r1','00:10','接','台北市中正區',1013,[]],
    ['r2','03:00','送','新北市永和區',690,['LINE: test1']],
    ['r3','04:50','送','新北市中和區',978,[]],
    ['r4','05:45','接','新北市三重區',685,['LINE: test2']],
    ['r5','09:00','送','台北市士林區',700,[]],
    ['r6','09:00','接','台北市萬華區',740,['舉牌']],
    ['r7','11:45','送','台北市中正區',645,[]],
  ].map(row => ({
    _id: row[0], groupId, serviceYear: 2026, date: '9/11',
    key: row[0], orderId: row[0], time: row[1], type: row[2], loc: row[3],
    pax: 1, price: row[4], remarks: row[5], cancelled: false,
    updatedAt: new Date('2026-09-09T10:00:00.000Z'),
  }));
  bot.__setOrdersCollectionForTests({
    find(query) {
      const matched = records.filter(record =>
        (!('groupId' in query) || record.groupId === query.groupId) &&
        (!('serviceYear' in query) || record.serviceYear === query.serviceYear) &&
        (!('date' in query) || (query.date instanceof RegExp
          ? query.date.test(record.date)
          : query.date?.$regex instanceof RegExp
            ? query.date.$regex.test(record.date)
            : record.date === query.date)) &&
        (!('cancelled' in query) || record.cancelled === query.cancelled));
      return { sort() { return this; }, async toArray() { return matched; } };
    },
    async bulkWrite(operations) {
      for (const operation of operations) {
        const { filter, update, upsert } = operation.updateOne;
        let index = records.findIndex(record =>
          (!('_id' in filter) || record._id === filter._id) &&
          (!('groupId' in filter) || record.groupId === filter.groupId) &&
          (!('serviceYear' in filter) || record.serviceYear === filter.serviceYear) &&
          (!('date' in filter) || record.date === filter.date) &&
          (!('key' in filter) || record.key === filter.key) &&
          (!('cancelled' in filter) || record.cancelled === filter.cancelled));
        if (index >= 0) records[index] = { ...records[index], ...update.$set };
        else if (upsert) records.push({ ...filter, ...update.$set, _id: 'repair-added' });
      }
    },
  });

  const previousAllowedCode = process.env.LEGACY_REPAIR_GROUP_CODE;
  process.env.LEGACY_REPAIR_GROUP_CODE = bot.anonymizeId(groupId);
  try {
    const first = await bot.repairLegacySeptember11(
      groupId, { senderId: 'verified-user', conversationType: 'group' }
    );
    assert.match(first, /9\/11 舊資料修復完成/);
    assert.match(first, /MongoDB有效訂單：7 筆/);
    assert.match(first, /結算價總額：4473/);
    assert.match(first, /客收總額：900/);
    assert.match(first, /舉牌服務扣款：100/);
    assert.match(first, /業績總額：5273/);
    assert.match(first, /04:20，送新北中和，客收計價，客收900/);
    assert.doesNotMatch(first, /\d+。04:50，送新北中和，978/);

    const active = records.filter(record => record.groupId === groupId && !record.cancelled);
    assert.equal(active.length, 7);
    assert.equal(active.filter(record => record.time === '04:20').length, 1);
    assert.equal(active.filter(record => record.time === '04:50' && record.price === 978).length, 0);
    const monthly = await bot.buildMonthlyReport(groupId, 9, 2026);
    assert.match(monthly, /總趟數：7 趟/);
    assert.match(monthly, /結算價總額：4473/);
    assert.match(monthly, /客收總額：900（共1筆）/);
    assert.match(monthly, /舉牌服務扣款：100（1筆）/);
    assert.match(monthly, /業績總額：5273/);

    const originalPost = axios.post;
    let replyText = '';
    axios.post = async (_url, payload) => {
      replyText = payload.messages.map(message => message.text).join('\n');
      return { status: 200 };
    };
    const server = bot.app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();
    const body = JSON.stringify({ events: [{
      type: 'message', replyToken: 'legacy-repair-reply',
      source: { type: 'group', groupId, userId: 'verified-user' },
      message: { type: 'text', id: 'legacy-repair-command', text: '修復 9/11 自客單' },
    }] });
    const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
      .update(Buffer.from(body)).digest('base64');
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-line-signature': signature },
        body,
      });
      assert.equal(response.status, 200);
      assert.match(replyText, /已完成並退役/);
      assert.match(replyText, /沒有修改任何資料/);
    } finally {
      axios.post = originalPost;
      await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
    assert.equal(records.filter(record => record.groupId === groupId && !record.cancelled).length, 7);
    assert.equal(records.filter(record => record.key ===
      'manual-repair:2026-09-11:04-20:self-customer').length, 1);
  } finally {
    if (previousAllowedCode === undefined) delete process.env.LEGACY_REPAIR_GROUP_CODE;
    else process.env.LEGACY_REPAIR_GROUP_CODE = previousAllowedCode;
  }
});

test('9/11 舊資料修復遇到非指定群組或快照不同時完全停止', async () => {
  let databaseCalled = false;
  bot.__setOrdersCollectionForTests({
    find() { databaseCalled = true; throw new Error('不應查詢'); },
  });
  const previousAllowedCode = process.env.LEGACY_REPAIR_GROUP_CODE;
  process.env.LEGACY_REPAIR_GROUP_CODE = bot.anonymizeId('only-allowed-group');
  try {
    const result = await bot.repairLegacySeptember11('different-group');
    assert.match(result, /只適用於已核對的指定群組/);
    assert.match(result, /沒有變更任何資料/);
    assert.equal(databaseCalled, false);

    let bulkWriteCalled = false;
    bot.__setOrdersCollectionForTests({
      find() {
        return {
          sort() { return this; },
          async toArray() { return [{
            groupId: 'only-allowed-group', serviceYear: 2026, date: '9/11',
            key: 'different-snapshot', time: '12:00', type: '送',
            loc: '新北市板橋區', price: 700, remarks: [], cancelled: false,
          }]; },
        };
      },
      async bulkWrite() { bulkWriteCalled = true; },
    });
    const mismatch = await bot.repairLegacySeptember11('only-allowed-group');
    assert.match(mismatch, /核對快照不同/);
    assert.match(mismatch, /沒有變更任何資料/);
    assert.equal(bulkWriteCalled, false);
  } finally {
    if (previousAllowedCode === undefined) delete process.env.LEGACY_REPAIR_GROUP_CODE;
    else process.env.LEGACY_REPAIR_GROUP_CODE = previousAllowedCode;
  }
});

test('9/7 修正資料不完整時整批停止且不寫入', async () => {
  let bulkWriteCalled = false;
  bot.__setOrdersCollectionForTests({
    find() {
      return {
        sort() { return this; },
        async toArray() { return []; },
      };
    },
    async bulkWrite() { bulkWriteCalled = true; },
  });
  const result = await bot.repairSeptember7('repair-group');
  assert.match(result, /修正停止/);
  assert.equal(bulkWriteCalled, false);
});

test('9/7 修正完整吻合時只標記額外資料取消', async () => {
  const correct = [
    ['00:10','接','台北土城',2,866], ['02:15','接','新北中和',1,637],
    ['05:00','送','新北新店',1,983], ['08:30','送','新北板橋',1,665],
    ['10:30','送','台北萬華',4,650], ['11:00','接','台北中正',1,637],
    ['14:00','送','台北中正',1,530], ['15:20','接','台北北投',1,750],
  ].map((row, index) => ({
    _id: `keep-${index}`, date: '9/7', serviceYear: 2026, cancelled: false,
    time: row[0], type: row[1], loc: row[2], pax: row[3], price: row[4], remarks: [],
  }));
  const extra = {
    _id: 'extra-1', date: '9/7', serviceYear: 2026, cancelled: false,
    time: '18:00', type: '接', loc: '台北中山', pax: 1, price: 999, remarks: [],
  };
  let operations;
  let findCount = 0;
  bot.__setOrdersCollectionForTests({
    find() {
      findCount++;
      if (findCount === 1) {
        return { sort() { return this; }, async toArray() { return [...correct, extra]; } };
      }
      return { async toArray() { return correct; } };
    },
    async bulkWrite(value) { operations = value; },
  });
  const result = await bot.repairSeptember7('repair-group');
  assert.match(result, /9\/7 修正完成/);
  assert.match(result, /排除多餘紀錄：1 筆/);
  assert.match(result, /總趟數：8 趟/);
  assert.match(result, /結算價總額：5718/);
  assert.match(result, /業績總額：5718/);
  const extraOperation = operations.find(operation => operation.updateOne.filter._id === 'extra-1');
  assert.equal(extraOperation.updateOne.update.$set.cancelled, true);
  assert.equal(operations.filter(operation => operation.updateOne.update.$set.cancelled === true).length, 1);
});

test('HTTP 健康檢查與 webhook 簽章防護正常', async () => {
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-powered-by'), null);
    assert.equal((await health.json()).databaseReady, true);

    const invalid = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"events":[]}',
    });
    assert.equal(invalid.status, 403);

    const body = '{"events":[]}';
    const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
      .update(Buffer.from(body)).digest('base64');
    const valid = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-line-signature': signature },
      body,
    });
    assert.equal(valid.status, 200);

    const invalidJson = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad json',
    });
    assert.equal(invalidJson.status, 400);
    assert.equal(await invalidJson.text(), 'Invalid JSON');

    const compressedBody = zlib.gzipSync(Buffer.from('{"events":[]}'));
    const compressed = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: compressedBody,
    });
    assert.equal(compressed.status, 415);

    const largeBody = JSON.stringify({ events: [], padding: 'x'.repeat(513 * 1024) });
    const oversized = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: largeBody,
    });
    assert.equal(oversized.status, 413);
  } finally {
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('完整 webhook 流程可接單、寫入 MongoDB 並用 Reply API 回覆', async () => {
  let mongoWrite;
  bot.__setOrdersCollectionForTests({
    async updateOne(filter, update, options) { mongoWrite = { filter, update, options }; },
    find() {
      return {
        sort() { return this; },
        async toArray() { return mongoWrite ? [mongoWrite.update.$set] : []; },
      };
    },
  });
  const originalPost = axios.post;
  let lineReply;
  axios.post = async (url, payload) => { lineReply = { url, payload }; return { status: 200 }; };

  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const orderText = [
    '五座接機', 'LIVE1234', '出發日期：2026/09/21 06:30',
    '上車地點：桃園機場第一航廈', '下車地點：新北市土城區中央路',
    '乘車人數：2', '結算價：866',
  ].join('\n');
  const body = JSON.stringify({ events: [{
    type: 'message', webhookEventId: 'event-test-1', replyToken: 'reply-test-1',
    source: { type: 'group', groupId: 'live-group', userId: 'live-user-1' },
    message: { type: 'text', id: 'message-test-1', text: orderText },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');

  try {
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-line-signature': signature },
      body,
    });
    assert.equal(response.status, 200);
    assert.equal(mongoWrite.filter.groupId, 'live-group');
    assert.equal(mongoWrite.filter.date, '9/21');
    assert.equal(mongoWrite.update.$set.loc, '新北市土城區');
    assert.equal(mongoWrite.update.$set.conversationType, 'group');
    assert.equal(mongoWrite.update.$set.senderKey.length, 10);
    assert.match(lineReply.url, /message\/reply$/);
    assert.match(lineReply.payload.messages[0].text, /接新北土城/);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('重啟後只補貼 CUG338169 一次，Bot 即從 MongoDB 同步完整九筆與總額6253', async () => {
  const groupId = 'missing-order-group';
  const records = [
    ['A0000001','00:10','接','新北市永和區',803],
    ['A0000002','02:00','接','台北市萬華區',813],
    ['A0000003','05:00','送','台北市中正區',850],
    ['A0000004','09:00','送','台北市松山區',650],
    ['A0000005','10:25','接','台北市信義區',684],
    ['A0000006','12:30','送','台北市大安區',530],
    ['A0000007','13:20','接','台北市中正區',684],
    ['A0000008','16:00','送','台北市內湖區',535],
  ].map(([key,time,type,loc,price], index) => ({
    groupId, serviceYear: 2026, date: '9/10', key, orderId: key,
    time, type, loc, price, pax: 1, remarks: [], cancelled: false,
    updatedAt: new Date(`2026-09-08T0${index}:00:00.000Z`),
  }));

  bot.__setOrdersCollectionForTests({
    async updateOne(filter, update) {
      const index = records.findIndex(record => record.groupId === filter.groupId &&
        record.serviceYear === filter.serviceYear && record.date === filter.date && record.key === filter.key);
      if (index >= 0) records[index] = { ...records[index], ...update.$set };
      else records.push({ ...update.$set });
    },
    async updateMany() {},
    find(query) {
      const matched = records.filter(record => record.groupId === query.groupId &&
        record.serviceYear === query.serviceYear && record.date === query.date &&
        record.cancelled === query.cancelled);
      return {
        sort() { return this; },
        async toArray() { return matched; },
      };
    },
  });

  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const orderText = [
    '“休旅接機-J', 'CUG338169', '出發日期:9/10', '乘車人數:2', '行李數量:',
    '航班編號:CI52【05:40】', '上車地點:桃園機場',
    '下車地點:台灣台北市中山區新福里(民權東路二段63號)',
    '其他備註:', '聯絡人:測試', '電話:0900000000', '結算價704.00"',
    '', '姓名:測試司機', '電話:0900000000', '車號:TEST-0001', '車型:Toyota Rav4(白色',
  ].join('\n');
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'missing-order-reply', timestamp: Date.parse('2026-09-08T12:00:00+08:00'),
    source: { type: 'group', groupId, userId: 'dispatcher-user' },
    message: { type: 'text', id: 'missing-order-message', text: orderText },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-line-signature': signature },
      body,
    });
    assert.equal(response.status, 200);
    assert.equal(records.filter(record => !record.cancelled).length, 9);
    assert.match(replyText, /1。00:10/);
    assert.match(replyText, /3。05:00/);
    assert.match(replyText, /4。05:40，接台北中山/);
    assert.match(replyText, /9。16:00/);
    assert.match(replyText, /結算價合計：6253/);
    assert.match(replyText, /客收合計：0/);
    assert.match(replyText, /業績合計：6253$/m);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('重啟後只補貼發哥單一次，Bot 即回覆完整八趟、已確認5206及客收1100', async () => {
  const groupId = 'customer-collection-group';
  const records = [
    ['B0000001','08:30','送','台北市士林區',670],
    ['B0000002','09:00','接','台北市萬華區',995],
    ['B0000003','12:00','送','台北市萬華區',633],
    ['B0000004','12:35','接','台北市士林區',885],
    ['B0000005','15:10','送','台北市士林區',535],
    ['B0000006','15:45','接','新北市蘆洲區',895],
    ['B0000007','18:30','送','台北市中正區',593],
  ].map(([key,time,type,loc,price], index) => ({
    groupId, serviceYear: 2026, date: '9/10', key, orderId: key,
    time, type, loc, price, pax: 1, remarks: [], cancelled: false,
    updatedAt: new Date(`2026-09-08T0${index}:00:00.000Z`),
  }));
  bot.__setOrdersCollectionForTests({
    async updateOne(filter, update) {
      const index = records.findIndex(record => record.groupId === filter.groupId &&
        record.serviceYear === filter.serviceYear && record.date === filter.date && record.key === filter.key);
      if (index >= 0) records[index] = { ...records[index], ...update.$set };
      else records.push({ ...update.$set });
    },
    async updateMany() {},
    find(query) {
      const matched = records.filter(record => record.groupId === query.groupId &&
        record.serviceYear === query.serviceYear && record.date === query.date &&
        record.cancelled === query.cancelled);
      return { sort() { return this; }, async toArray() { return matched; } };
    },
  });
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const orderText = [
    '"經五接機', '發哥單', '出發日期：9/10', '乘車人數：1-2', '行李數量：',
    '航班編號：JX803 【19:00】', '上車地點：桃園機場',
    '下車地點：板橋區合安一路77號9樓之2', '其他備註：', '',
    '聯絡人：測試', '電話：0900000000', '★客收1100"', '',
    '司機姓名：測試司機', '電話：0900000000', '車型：KIA Carnival (白色)', '車號：TEST-0002.',
  ].join('\n');
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'collection-reply', timestamp: Date.parse('2026-09-08T12:00:00+08:00'),
    source: { type: 'group', groupId, userId: 'dispatcher-user' },
    message: { type: 'text', id: 'customer-collection-message', text: orderText },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
    assert.equal(response.status, 200);
    assert.equal(records.filter(record => !record.cancelled).length, 8);
    assert.match(replyText, /8。19:00，接新北板橋/);
    assert.match(replyText, /客收計價/);
    assert.match(replyText, /結算價合計：5206/);
    assert.match(replyText, /客收合計：1100/);
    assert.match(replyText, /業績合計：6306$/m);
    assert.doesNotMatch(replyText, /待確認/);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('無標題自客單可經完整 webhook 寫入，客收直接列為業績且保留 LINE 訊息 ID', async () => {
  const groupId = 'self-customer-webhook-group';
  const records = [];
  bot.__setOrdersCollectionForTests({
    async updateOne(filter, update) {
      const index = records.findIndex(record => record.groupId === filter.groupId &&
        record.serviceYear === filter.serviceYear && record.date === filter.date && record.key === filter.key);
      if (index >= 0) records[index] = { ...records[index], ...update.$set };
      else records.push({ ...update.$set });
    },
    async updateMany() {},
    find(query) {
      const matched = records.filter(record => record.groupId === query.groupId &&
        record.serviceYear === query.serviceYear && record.date === query.date &&
        record.cancelled === query.cancelled);
      return { sort() { return this; }, async toArray() { return matched; } };
    },
  });
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const orderText = [
    '出發日期：9/11 (五) 【04:20】', '乘車人數：2', '行李數量：2',
    '航班編號：航空 BR1194', '上車地點：新北市中和區測試路',
    '中間點：新北市新莊區測試街', '下車地點：桃園機場第二航廈',
    '其他備註：', '聯絡人：測試客戶', '電話：0900000000', '',
    '客收：900', '', '姓名：測試司機', '手機：0900000001',
    '車號：TEST-0003', '車型：Toyota Rav4 (白色)',
  ].join('\n');
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'self-customer-reply',
    source: { type: 'group', groupId, userId: 'dispatcher-user' },
    message: { type: 'text', id: 'self-customer-message-1', text: orderText },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/webhook', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
    assert.equal(response.status, 200);
    assert.equal(records.filter(record => !record.cancelled).length, 1);
    assert.equal(records[0].lineMessageId, 'self-customer-message-1');
    assert.equal(records[0].date, '9/11');
    assert.equal(records[0].time, '04:20');
    assert.equal(records[0].type, '送');
    assert.equal(records[0].loc, '新北市中和區');
    assert.equal(records[0].price, null);
    assert.deepEqual(records[0].remarks, ['客收900']);
    assert.match(replyText, /1。04:20，送新北中和/);
    assert.match(replyText, /客收計價/);
    assert.match(replyText, /結算價合計：0/);
    assert.match(replyText, /客收合計：900/);
    assert.match(replyText, /業績合計：900$/m);
    assert.doesNotMatch(replyText, /待確認/);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('無編號訂單未收到收回事件又被重貼時，依匿名顧客識別更新原單而不增加趟數', async () => {
  const groupId = 'no-unsend-dedupe-group';
  const records = [];
  bot.__setOrdersCollectionForTests({
    async findOne(query) {
      return records.find(record => record.groupId === query.groupId && record.key === query.key &&
        record.cancelled === query.cancelled &&
        record.preventReactivation === query.preventReactivation) || null;
    },
    async updateOne(filter, update) {
      const index = records.findIndex(record => record.groupId === filter.groupId &&
        record.serviceYear === filter.serviceYear && record.date === filter.date && record.key === filter.key);
      if (index >= 0) records[index] = { ...records[index], ...update.$set };
      else records.push({ ...update.$set });
    },
    async updateMany() {},
    find(query) {
      const matched = records.filter(record => record.groupId === query.groupId &&
        (!('serviceYear' in query) || record.serviceYear === query.serviceYear) &&
        (!('date' in query) || record.date === query.date) &&
        (!('cancelled' in query) || record.cancelled === query.cancelled));
      return { sort() { return this; }, async toArray() { return matched; } };
    },
  });
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const sendOrder = async (messageId, includeSettlement, phone = '0900000000') => {
    const lines = [
      '出發日期：9/12【05:00】', '乘車人數：2', '行李數量：2',
      '航班編號：TEST123', '上車地點：新北市新店區測試路',
      '下車地點：桃園機場第二航廈', '其他備註：',
      '聯絡人：測試客戶', '電話：' + phone, '客收：1100',
    ];
    if (includeSettlement) lines.push('結算價：1100');
    const body = JSON.stringify({ events: [{
      type: 'message', replyToken: 'dedupe-reply-' + messageId,
      source: { type: 'group', groupId, userId: 'dispatcher-user' },
      message: { type: 'text', id: messageId, text: lines.join('\n') },
    }] });
    const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
      .update(Buffer.from(body)).digest('base64');
    return fetch('http://127.0.0.1:' + port + '/webhook', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
  };
  try {
    let response = await sendOrder('dedupe-old-message', false);
    assert.equal(response.status, 200);
    response = await sendOrder('dedupe-new-message', true);
    assert.equal(response.status, 200);
    const active = records.filter(record => !record.cancelled);
    assert.equal(active.length, 1);
    assert.equal(active[0].key, 'line:dedupe-old-message:0');
    assert.equal(active[0].lineMessageId, 'dedupe-new-message');
    assert.equal(active[0].price, 1100);
    assert.deepEqual(active[0].remarks, ['客收1100']);
    assert.equal(active[0].customerKey.length, 10);
    assert.match(replyText, /結算價合計：1100/);
    assert.match(replyText, /客收合計：1100/);
    assert.match(replyText, /業績合計：2200$/m);
    assert.doesNotMatch(replyText, /2。/);

    response = await sendOrder('dedupe-different-customer', true, '0911111111');
    assert.equal(response.status, 200);
    const twoCustomers = records.filter(record => !record.cancelled);
    assert.equal(twoCustomers.length, 2);
    assert.equal(new Set(twoCustomers.map(record => record.customerKey)).size, 2);
    assert.match(replyText, /2。/);
    assert.match(replyText, /結算價合計：2200/);
    assert.match(replyText, /客收合計：2200/);
    assert.match(replyText, /業績合計：4400$/m);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('LINE 收回只取消原群組與原訊息的訂單，不影響其他司機群組', async () => {
  const records = [
    { groupId: 'unsend-group-A', serviceYear: 2026, date: '9/11', key: 'msg|same|0',
      lineMessageId: 'same-line-message', cancelled: false },
    { groupId: 'unsend-group-B', serviceYear: 2026, date: '9/11', key: 'msg|same|0',
      lineMessageId: 'same-line-message', cancelled: false },
  ];
  bot.__setOrdersCollectionForTests({
    find(query) {
      const matched = records.filter(record => record.groupId === query.groupId &&
        record.lineMessageId === query.lineMessageId && record.cancelled === query.cancelled);
      return { async toArray() { return matched; } };
    },
    async updateMany(filter, update) {
      records.filter(record => record.groupId === filter.groupId &&
        record.lineMessageId === filter.lineMessageId && record.cancelled === filter.cancelled)
        .forEach(record => Object.assign(record, update.$set));
    },
  });
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const body = JSON.stringify({ events: [{
    type: 'unsend',
    source: { type: 'group', groupId: 'unsend-group-A', userId: 'dispatcher-user' },
    unsend: { messageId: 'same-line-message' },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/webhook', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
    assert.equal(response.status, 200);
    assert.equal(records[0].cancelled, true);
    assert.equal(records[0].cancellationReason, 'LINE訊息已收回');
    assert.equal(records[1].cancelled, false);
  } finally {
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('無編號自客單收回後重貼修改版只保留一筆有效訂單', async () => {
  const groupId = 'self-customer-lifecycle-group';
  const records = [];
  bot.__setOrdersCollectionForTests({
    async updateOne(filter, update) {
      const index = records.findIndex(record => record.groupId === filter.groupId &&
        record.serviceYear === filter.serviceYear && record.date === filter.date && record.key === filter.key);
      if (index >= 0) records[index] = { ...records[index], ...update.$set };
      else records.push({ ...update.$set });
    },
    async updateMany(filter, update) {
      records.filter(record => record.groupId === filter.groupId &&
        record.lineMessageId === filter.lineMessageId && record.cancelled === filter.cancelled)
        .forEach(record => Object.assign(record, update.$set));
    },
    find(query) {
      let matched = records.filter(record => record.groupId === query.groupId);
      if ('lineMessageId' in query) matched = matched.filter(record => record.lineMessageId === query.lineMessageId);
      if ('serviceYear' in query) matched = matched.filter(record => record.serviceYear === query.serviceYear);
      if ('date' in query) matched = matched.filter(record => record.date === query.date);
      if ('cancelled' in query) matched = matched.filter(record => record.cancelled === query.cancelled);
      return { sort() { return this; }, async toArray() { return matched; } };
    },
  });
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const makeText = amount => [
    '出發日期：9/11 (五) 【04:20】', '乘車人數：2', '行李數量：2',
    '航班編號：航空 BR1194', '上車地點：新北市中和區測試路',
    '中間點：新北市新莊區測試街', '下車地點：桃園機場第二航廈',
    '其他備註：已修改', '聯絡人：測試客戶', '電話：0900000000',
    '客收：' + amount,
  ].join('\n');
  const postWebhook = async events => {
    const body = JSON.stringify({ events });
    const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
      .update(Buffer.from(body)).digest('base64');
    return fetch('http://127.0.0.1:' + port + '/webhook', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
  };
  try {
    let response = await postWebhook([{
      type: 'message', replyToken: 'lifecycle-old-reply',
      source: { type: 'group', groupId, userId: 'dispatcher-user' },
      message: { type: 'text', id: 'lifecycle-old-message', text: makeText(900) },
    }]);
    assert.equal(response.status, 200);
    response = await postWebhook([{
      type: 'unsend', source: { type: 'group', groupId, userId: 'dispatcher-user' },
      unsend: { messageId: 'lifecycle-old-message' },
    }]);
    assert.equal(response.status, 200);
    response = await postWebhook([{
      type: 'message', replyToken: 'lifecycle-new-reply',
      source: { type: 'group', groupId, userId: 'dispatcher-user' },
      message: { type: 'text', id: 'lifecycle-new-message', text: makeText(950) },
    }]);
    assert.equal(response.status, 200);
    const active = records.filter(record => !record.cancelled);
    assert.equal(active.length, 1);
    assert.equal(active[0].lineMessageId, 'lifecycle-new-message');
    assert.deepEqual([...active[0].remarks].sort(), ['客收950', '已修改'].sort());
    assert.match(replyText, /客收合計：950/);
    assert.match(replyText, /業績合計：950$/m);
    assert.doesNotMatch(replyText, /客收合計：1850/);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('編號撤回後，LINE舊事件重送不回到簡表與月結', async () => {
  const commands = [
    ['withdraw-lock-group-1', 'LOCK0001', 'LOCK0001 拉回改派'],
    ['withdraw-lock-group-2', 'LOCK0002', 'LOCK0002 改派'],
    ['withdraw-lock-group-3', 'LOCK0003', 'LOCK0003 收回'],
    ['withdraw-lock-group-4', 'LOCK0004', '拉回改派 LOCK0004'],
  ];
  const records = commands.map(([groupId, orderId], index) => ({
    groupId, serviceYear: 2026, date: '9/11', key: orderId, orderId,
    time: '0' + (index + 5) + ':00', type: '送', loc: '新北市板橋區',
    pax: 1, price: 700 + index, remarks: [], cancelled: false,
    updatedAt: new Date('2026-09-09T0' + index + ':00:00.000Z'),
  }));
  records.push({ ...records[0], date: '9/12', price: 999, updatedAt: new Date('2026-09-09T05:00:00.000Z') });
  bot.__setOrdersCollectionForTests({
    async findOne(query) {
      if (query.$or) {
        return records.find(record => record.groupId === query.groupId &&
          record.cancelled === query.cancelled &&
          query.$or.some(condition => condition.key === record.key || condition.orderId === record.orderId)) || null;
      }
      return records.find(record => record.groupId === query.groupId &&
        record.key === query.key && record.cancelled === query.cancelled &&
        record.preventReactivation === query.preventReactivation) || null;
    },
    async updateOne(filter, update, options = {}) {
      let index;
      if (filter.suppressionOnly) {
        index = records.findIndex(record => record.groupId === filter.groupId &&
          record.key === filter.key && record.suppressionOnly === true);
      } else if ('serviceYear' in filter && 'date' in filter) {
        index = records.findIndex(record => record.groupId === filter.groupId &&
          record.serviceYear === filter.serviceYear && record.date === filter.date && record.key === filter.key);
      } else {
        index = records.findIndex(record => record.groupId === filter.groupId &&
          record.key === filter.key && record.cancelled === filter.cancelled);
      }
      if (index >= 0) records[index] = { ...records[index], ...update.$set };
      else if (options.upsert) records.push({ ...filter, ...update.$set });
    },
    async updateMany(filter, update) {
      const matched = records.filter(record => record.groupId === filter.groupId &&
        (!('key' in filter) || record.key === filter.key) &&
        (!('cancelled' in filter) || record.cancelled === filter.cancelled));
      matched.forEach(record => Object.assign(record, update.$set));
      return { matchedCount: matched.length };
    },
    find(query) {
      const matched = records.filter(record => record.groupId === query.groupId &&
        (!('serviceYear' in query) || record.serviceYear === query.serviceYear) &&
        (!('date' in query) || record.date === query.date) &&
        (!('cancelled' in query) || record.cancelled === query.cancelled));
      return { sort() { return this; }, async toArray() { return matched; } };
    },
  });
  const originalPost = axios.post;
  const replies = [];
  axios.post = async (_url, payload) => {
    replies.push(payload.messages.map(message => message.text).join('\n'));
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const postWebhook = async events => {
    const body = JSON.stringify({ events });
    const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
      .update(Buffer.from(body)).digest('base64');
    return fetch('http://127.0.0.1:' + port + '/webhook', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
  };
  try {
    for (const [groupId, orderId, command] of commands) {
      let response = await postWebhook([{
        type: 'message', replyToken: 'withdraw-reply-' + orderId,
        source: { type: 'group', groupId, userId: 'dispatcher-user' },
        message: { type: 'text', id: 'withdraw-command-' + orderId, text: command },
      }]);
      assert.equal(response.status, 200);
      assert.match(replies.at(-1), /目前無有效訂單/);
      assert.match(replies.at(-1), /業績合計：0/);

      const repostText = [
        '五座送機', orderId, '出發日期：2026/9/11 08:30',
        '乘車人數：1', '行李數量：1', '航班編號：TEST123',
        '上車地點：新北市板橋區測試路', '下車地點：桃園機場第二航廈',
        '其他備註：', '聯絡人：測試客戶', '電話：0900000000', '結算價：700',
      ].join('\n');
      response = await postWebhook([{
        type: 'message', replyToken: 'repost-reply-' + orderId, deliveryContext: { isRedelivery: true },
        source: { type: 'group', groupId, userId: 'dispatcher-user' },
        message: { type: 'text', id: 'repost-message-' + orderId, text: repostText },
      }]);
      assert.equal(response.status, 200);
      assert.match(replies.at(-1), /已忽略訂單/);
      assert.match(replies.at(-1), /不會重新加入簡表或月結/);
      assert.equal(records.filter(record => record.groupId === groupId && !record.cancelled).length, 0);

      const monthly = await bot.buildMonthlyReport(groupId, 9, 2026);
      assert.match(monthly, /尚無有效訂單紀錄/);
      assert.doesNotMatch(monthly, /700/);
    }
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('MongoDB 寫入失敗時不回覆虛假成功簡表', async () => {
  bot.__setOrdersCollectionForTests({
    async updateOne() { throw new Error('simulated database failure'); },
  });
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const orderText = [
    '五座接機', 'FAIL0001', '出發日期：2026/09/10 06:30',
    '上車地點：桃園機場', '下車地點：新北市土城區', '乘車人數：2', '結算價：866',
  ].join('\n');
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'failure-reply', source: { type: 'group', groupId: 'failure-group', userId: 'user' },
    message: { type: 'text', id: 'failure-message', text: orderText },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
    assert.equal(response.status, 200);
    assert.match(replyText, /訂單儲存失敗/);
    assert.doesNotMatch(replyText, /業績合計：866/);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('缺少服務日的預派單不會被誤存成執行當天', async () => {
  let databaseWriteCalled = false;
  bot.__setOrdersCollectionForTests({
    async updateOne() { databaseWriteCalled = true; },
  });
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const orderText = [
    '五座接機', 'NODATE01', '乘車人數：2', '航班編號：CI52【05:40】',
    '上車地點：桃園機場', '下車地點：新北市板橋區', '結算價：704',
  ].join('\n');
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'no-date-reply', source: { type: 'group', groupId: 'no-date-group', userId: 'user' },
    message: { type: 'text', id: 'no-date-message', text: orderText },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
    assert.equal(response.status, 200);
    assert.equal(databaseWriteCalled, false);
    assert.match(replyText, /訂單格式無法完整辨識/);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('最後一筆訂單取消後仍明確回覆零筆，不會無反應', async () => {
  const record = {
    groupId: 'cancel-last-group', serviceYear: 2026, date: '9/10', key: 'CANCEL01', orderId: 'CANCEL01',
    time: '08:00', type: '接', loc: '台北市中山區', price: 700, pax: 1, remarks: [], cancelled: false,
  };
  bot.__setOrdersCollectionForTests({
    async findOne() { return record.cancelled ? null : record; },
    async updateOne(filter, update) {
      if (filter.groupId === record.groupId && filter.key === record.key) Object.assign(record, update.$set);
    },
    find(query) {
      const matched = !record.cancelled && query.groupId === record.groupId ? [record] : [];
      return { sort() { return this; }, async toArray() { return matched; } };
    },
  });
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'cancel-last-reply', source: { type: 'group', groupId: record.groupId, userId: 'user' },
    message: { type: 'text', id: 'cancel-last-message', text: 'CANCEL01 取消' },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
    assert.equal(response.status, 200);
    assert.equal(record.cancelled, true);
    assert.match(replyText, /目前無有效訂單/);
    assert.match(replyText, /結算價合計：0/);
    assert.match(replyText, /客收合計：0/);
    assert.match(replyText, /業績合計：0/);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('任意日期的舊式修正指令均會停止且不修改資料', async () => {
  let databaseWriteCalled = false;
  bot.__setOrdersCollectionForTests({
    async updateOne() { databaseWriteCalled = true; },
    async bulkWrite() { databaseWriteCalled = true; },
  });
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'repair-reply',
    source: { type: 'group', groupId: 'safe-group', userId: 'safe-user' },
    message: { type: 'text', id: 'repair-message', text: '修正9/10' },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-line-signature': signature },
      body,
    });
    assert.equal(response.status, 200);
    assert.match(replyText, /指令已停用/);
    assert.match(replyText, /沒有修改任何資料/);
    assert.equal(databaseWriteCalled, false);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('簡表只顯示必要備註並保留客收金額，隱藏禁煙與 LINE ID', () => {
  const summary = bot.buildSummary('remark-filter-group', '9/10', {
    one: {
      time: '14:15', type: '接', loc: '台北市中山區', pax: 3, price: 763,
      remarks: ['舉牌', '禁煙', 'LINE: private-id', '安椅', '增高墊', '客收200'],
    },
  }, { forceUpdated: true });
  assert.match(summary, /^9\/10（更新）/);
  assert.match(summary, /舉牌、安椅、增高墊、客收200/);
  assert.doesNotMatch(summary, /禁煙|private-id|LINE/);
  assert.match(summary, /其他備註統計：舉牌\*1、安椅\*1、增高墊\*1/);
  assert.match(summary, /結算價合計：763/);
  assert.match(summary, /客收合計：200/);
  assert.match(summary, /舉牌服務扣款：100（1筆）/);
  assert.match(summary, /業績合計：863/);
});

test('月結 Excel 指令支援當月與指定月份並拒絕無效月份', () => {
  assert.equal(bot.parseMonthlyExcelCommand('月結 Excel') > 0, true);
  assert.equal(bot.parseMonthlyExcelCommand('月結Excel') > 0, true);
  assert.equal(bot.parseMonthlyExcelCommand('月結 9月 Excel'), 9);
  assert.equal(bot.parseMonthlyExcelCommand('月結9xlsx'), 9);
  assert.equal(bot.parseMonthlyExcelCommand('月結 13月 Excel'), -1);
  assert.equal(bot.parseMonthlyExcelCommand('月結 9月'), null);
});

test('月結 Excel 下載憑證會加密群組、限制期限並拒絕竄改', () => {
  const issuedAt = Date.UTC(2026, 8, 9, 12, 0, 0);
  const token = bot.createMonthlyExcelToken('private-driver-group', 2026, 9, issuedAt);
  assert.doesNotMatch(token, /private-driver-group/);
  assert.deepEqual(bot.verifyMonthlyExcelToken(token, issuedAt + 1000), {
    v: 1, groupId: 'private-driver-group', year: 2026, month: 9,
    exp: issuedAt + 24 * 60 * 60 * 1000,
  });
  const tamperIndex = Math.floor(token.length / 2);
  const changed = `${token.slice(0, tamperIndex)}${token[tamperIndex] === 'A' ? 'B' : 'A'}${token.slice(tamperIndex + 1)}`;
  assert.equal(bot.verifyMonthlyExcelToken(changed, issuedAt + 1000), null);
  assert.equal(bot.verifyMonthlyExcelToken(token, issuedAt + 24 * 60 * 60 * 1000 + 1), null);
});

test('月結 Excel 只匯出目前群組，總表與明細金額一致且不含非必要備註', async () => {
  const records = [
    { groupId: 'excel-group', serviceYear: 2026, date: '9/9', key: 'A1', orderId: 'A1', time: '03:00', type: '送', loc: '新北市三重區', pax: 1, price: 645, remarks: ['禁煙', 'LINE: hidden'], cancelled: false },
    { groupId: 'excel-group', serviceYear: 2026, date: '9/10', key: 'A2', orderId: 'A2', time: '14:15', type: '接', loc: '台北市中山區', pax: 3, price: 763, remarks: ['舉牌', '客收200'], cancelled: false },
    { groupId: 'other-group', serviceYear: 2026, date: '9/10', key: 'B1', orderId: 'B1', time: '01:00', type: '接', loc: '台北市萬華區', pax: 1, price: 9999, remarks: [], cancelled: false },
    { groupId: 'excel-group', serviceYear: 2026, date: '9/10', key: 'A3', orderId: 'A3', time: '18:00', type: '送', loc: '新北市板橋區', pax: 1, price: 500, remarks: [], cancelled: true },
  ];
  bot.__setOrdersCollectionForTests({
    find(query) {
      const matched = records.filter(record => record.groupId === query.groupId &&
        record.serviceYear === query.serviceYear && record.cancelled === query.cancelled &&
        query.date.$regex.test(record.date));
      return { async toArray() { return matched; } };
    },
  });
  const workbook = await bot.buildMonthlyWorkbook('excel-group', 9, 2026);
  assert.ok(Buffer.isBuffer(workbook));
  assert.ok(workbook.length > 1000);
  const files = unzipSync(new Uint8Array(workbook));
  const summaryXml = strFromU8(files['xl/worksheets/sheet1.xml']);
  const detailXml = strFromU8(files['xl/worksheets/sheet2.xml']);
  assert.match(summaryXml, /總趟數/);
  assert.match(summaryXml, /業績總額/);
  assert.match(detailXml, /新北市三重區/);
  assert.match(detailXml, /台北市中山區/);
  assert.match(detailXml, /舉牌/);
  assert.doesNotMatch(detailXml, /9999|禁煙|hidden|LINE/);
  assert.match(detailXml, /<v>645<\/v>/);
  assert.match(detailXml, /<v>763<\/v>/);
  assert.match(detailXml, /<v>200<\/v>/);
});

test('「簡表 日期」會從 MongoDB 讀取該群組並立即回覆指定格式', async () => {
  const records = [
    { groupId: 'manual-summary-group', serviceYear: 2026, date: '9/10', key: 'S1', time: '03:00', type: '送', loc: '新北市三重區', pax: 1, price: 645, remarks: ['禁煙'], cancelled: false },
  ];
  const captured = [];
  bot.__setOrdersCollectionForTests({
    find(query) {
      captured.push(query);
      const matched = records.filter(record => record.groupId === query.groupId &&
        record.date === (query.date || record.date) && record.cancelled === false);
      return {
        sort() { return this; }, limit() { return this; }, async toArray() { return matched; },
      };
    },
  });
  const originalPost = axios.post;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'summary-reply',
    source: { type: 'group', groupId: 'manual-summary-group', userId: 'driver' },
    message: { type: 'text', id: 'summary-message', text: '簡表 9/10' },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
    assert.equal(response.status, 200);
    assert.ok(captured.every(query => query.groupId === 'manual-summary-group'));
    assert.match(replyText, /^9\/10（更新）/);
    assert.match(replyText, /1。03:00，送新北三重，1人，645/);
    assert.doesNotMatch(replyText, /禁煙/);
    assert.match(replyText, /結算價合計：645/);
  } finally {
    axios.post = originalPost;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test('簡表與群組診斷可指定完整年份，不會混入其他年度同月同日訂單', async () => {
  const records = [
    { groupId: 'history-group', serviceYear: 2025, date: '12/31', key: 'OLD', time: '08:00', type: '送', loc: '台北市中正區', pax: 1, price: 700, remarks: [], cancelled: false, updatedAt: new Date('2025-12-31T01:00:00Z') },
    { groupId: 'history-group', serviceYear: 2026, date: '12/31', key: 'NEW', time: '09:00', type: '接', loc: '新北市板橋區', pax: 2, price: 900, remarks: [], cancelled: false, updatedAt: new Date('2026-12-31T01:00:00Z') },
  ];
  const queries = [];
  bot.__setOrdersCollectionForTests({
    find(query) {
      queries.push(query);
      const matched = records.filter(record => record.groupId === query.groupId &&
        record.cancelled === query.cancelled && (!query.date || record.date === query.date) &&
        (!query.serviceYear || record.serviceYear === query.serviceYear));
      return { sort() { return this; }, limit() { return this; }, async toArray() { return matched; } };
    },
  });
  const summary = await bot.buildRequestedSummary('history-group', '2025/12/31', new Date('2026-10-27T04:00:00Z'));
  const diagnostic = await bot.buildGroupDiagnostic(
    'history-group', { senderId: 'driver', conversationType: 'group' },
    new Date('2026-10-27T04:00:00Z'), '2025/12/31'
  );
  assert.match(summary, /送台北中正/);
  assert.match(summary, /結算價合計：700/);
  assert.doesNotMatch(summary, /新北市板橋區|900/);
  assert.match(diagnostic, /送台北中正/);
  assert.match(diagnostic, /結算價總額：700/);
  assert.ok(queries.every(query => !query.serviceYear || query.serviceYear === 2025));
});

test('LINE 月結 Excel 指令產生可點擊下載連結，端點回傳有效且僅限該群組的 xlsx', async () => {
  const records = [
    { groupId: 'download-group', serviceYear: 2026, date: '9/10', key: 'D1', orderId: 'D1', time: '08:00', type: '接', loc: '台北市中山區', pax: 2, price: 700, remarks: ['舉牌'], cancelled: false },
    { groupId: 'other-download-group', serviceYear: 2026, date: '9/10', key: 'D2', orderId: 'D2', time: '09:00', type: '送', loc: '新北市板橋區', pax: 1, price: 9000, remarks: [], cancelled: false },
  ];
  bot.__setOrdersCollectionForTests({
    find(query) {
      const matched = records.filter(record => record.groupId === query.groupId &&
        record.serviceYear === query.serviceYear && record.cancelled === query.cancelled &&
        query.date.$regex.test(record.date));
      return { async toArray() { return matched; } };
    },
  });
  const originalPost = axios.post;
  const originalUrl = process.env.RENDER_EXTERNAL_URL;
  let replyText = '';
  axios.post = async (_url, payload) => {
    replyText = payload.messages.map(message => message.text).join('\n');
    return { status: 200 };
  };
  const server = bot.app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  process.env.RENDER_EXTERNAL_URL = `http://127.0.0.1:${port}`;
  const body = JSON.stringify({ events: [{
    type: 'message', replyToken: 'excel-reply',
    source: { type: 'group', groupId: 'download-group', userId: 'accountant' },
    message: { type: 'text', id: 'excel-message', text: '月結 2026/9 Excel' },
  }] });
  const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(Buffer.from(body)).digest('base64');
  try {
    const webhookResponse = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signature }, body,
    });
    assert.equal(webhookResponse.status, 200);
    const url = replyText.match(/https?:\/\/[^\s]+\/reports\/monthly\.xlsx\?token=[^\s]+/)?.[0];
    assert.ok(url);
    assert.match(replyText, /Excel下載（24小時有效）/);
    const token = new URL(url).searchParams.get('token');
    assert.equal(bot.verifyMonthlyExcelToken(token).groupId, 'download-group');

    const downloadResponse = await fetch(url);
    assert.equal(downloadResponse.status, 200);
    assert.match(downloadResponse.headers.get('content-type'), /spreadsheetml/);
    assert.match(downloadResponse.headers.get('content-disposition'), /airport-transfer-2026-09\.xlsx/);
    const workbook = new Uint8Array(await downloadResponse.arrayBuffer());
    const files = unzipSync(workbook);
    const detailXml = strFromU8(files['xl/worksheets/sheet2.xml']);
    assert.match(detailXml, /台北市中山區/);
    assert.doesNotMatch(detailXml, /9000|新北市板橋區/);

    const denied = await fetch(`http://127.0.0.1:${port}/reports/monthly.xlsx?token=invalid`);
    assert.equal(denied.status, 403);
  } finally {
    axios.post = originalPost;
    if (originalUrl === undefined) delete process.env.RENDER_EXTERNAL_URL;
    else process.env.RENDER_EXTERNAL_URL = originalUrl;
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

// ── 全台行政區與彈性單筆異動測試 ──
for (const [city, districts] of Object.entries(bot.OFFICIAL_REGIONS)) {
  test(`${city} 所有行政區均可解析且使用短格式`, () => {
    for (const district of districts) {
      const full = city + district;
      assert.equal(bot.parseAddr(full + '測試路1號'), full);
      assert.equal(bot.compactLocation(full), city.slice(0, -1) + district.slice(0, -1));
      for (const type of ['接', '送']) {
        const summary = bot.buildSummary('all-regions', '10/29', { one: { time:'09:00',type,loc:full,pax:2,price:691,remarks:[] } });
        assert.ok(summary.includes(`${type}${city.slice(0,-1)}${district.slice(0,-1)}`));
      }
    }
  });
}

test('官方離線清單與原行政區資料涵蓋相同的368區', () => {
  assert.equal(Object.keys(bot.OFFICIAL_REGIONS).length, 22);
  assert.equal(Object.values(bot.OFFICIAL_REGIONS).flat().length,368);
  for (const [city, districts] of Object.entries(bot.OFFICIAL_REGIONS)) {
    const key = ['新竹市','新竹縣','嘉義市','嘉義縣'].includes(city) ? city : city.slice(0,-1);
    assert.deepEqual(districts.map(d=>d.slice(0,-1)).sort(), [...bot.REGIONS_BY_CITY[key]].sort());
  }
});

test('大同區與大同鄉不再混淆，真正同名的信義區仍待確認', () => {
  assert.equal(bot.parseAddr('大同區承德路'),'台北市大同區');
  assert.equal(bot.parseAddr('大同鄉復興村'),'宜蘭縣大同鄉');
  assert.equal(bot.parseAddr('信義區松仁路'),'台北市信義區');
  assert.equal(bot.compactLocation('縣市待確認：大同區'),'台北大同');
  assert.equal(bot.compactLocation('縣市待確認：信義區'),'縣市待確認：信義區');
  assert.equal(bot.compactLocation('新北市板橋區→台南市新市區'),'新北板橋→台南新市');
});

const commands = [
 ['取消 ABC12345','取消'], ['ABC12345 訂單取消','取消'], ['訂單編號：ABC12345\n取消','取消'],
 ['請幫我取消訂單 ABC12345，謝謝','取消'], ['拉回 ABC12345','拉回'],
 ['ABC12345\n這筆先拉回，謝謝','拉回'], ['ABC12345 + 拉回改派','拉回改派'],
 ['拉回改派：ABC12345','拉回改派'], ['ＡＢＣ１２３４５＋取消','取消'],
 ['abc12345，取消','取消'], ['【ABC12345】\n拉回 改派','拉回改派'],
 ['ABC12345 改派','改派'], ['收回 ABC12345','收回'],
];
for (const [text,action] of commands) {
  test(`指令辨識 ${JSON.stringify(text)}`,()=>assert.deepEqual(bot.parseDispatchAction(text),{orderId:'ABC12345',action}));
}
for (const text of ['ABC12345 不要取消','ABC12345 尚未取消','ABC12345 是否取消？','航班取消 ABC12345','其他備註：ABC12345 取消費200','其他備註：拉回 ABC12345']) {
  test(`不執行非指令 ${JSON.stringify(text)}`,()=>assert.equal(bot.parseDispatchAction(text),null));
}
for (const text of ['取消','取消 XABC1234567890123456']) {
  test(`缺少或不明編號不猜測 ${text}`,()=>assert.ok(bot.parseDispatchAction(text).error));
}

test('用戶10/29範例短格式及金額保持正確',()=>{
  const rows=[['09:00','接','台北市南港區',2,691,[]],['12:10','送','台北市內湖區',2,530,[]],['12:25','接','縣市待確認：大同區',3,791,['舉牌']],['15:20','接','縣市待確認：信義區',3,791,['舉牌']],['18:30','送','台北市萬華區',2,600,[]],['19:00','接','新北市板橋區',1,819,[]]];
  const orders=Object.fromEntries(rows.map(([time,type,loc,pax,price,remarks],i)=>[i,{time,type,loc,pax,price,remarks}]));
  orders.p15={isPlaceholder:true,time:'15:00',display:'補15送'};
  orders.p22={isPlaceholder:true,time:'22:00',display:'補22送'};
  const summary=bot.buildSummary('example','10/29',orders,{forceUpdated:true});
  assert.match(summary,/1。09:00，接台北南港/);
  assert.match(summary,/2。12:10，送台北內湖/);
  assert.match(summary,/3。12:25，接台北大同/);
  assert.match(summary,/7。19:00，接新北板橋/);
  assert.match(summary,/結算價合計：4222/);
  assert.match(summary,/舉牌\*2/);
});

async function exercise(text, fail=false, shouldCancel=true) {
  const groupId='new-dispatch-'+text;
  const record={groupId,key:'ABC12345',orderId:'ABC12345',serviceYear:2026,date:'10/29',time:'09:00',type:'接',loc:'新北市板橋區',pax:1,price:819,remarks:[],cancelled:false};
  const other={...record,groupId:'other-group'};
  let blocked=false;
  bot.getDateOrders(groupId,'10/29',true).ABC12345=record;
  bot.__setOrdersCollectionForTests({
    async findOne(query){return query.groupId===groupId && !record.cancelled ? record : null;},
    async updateMany(query,update){if(fail)throw Error('simulated failure');assert.equal(query.groupId,groupId);Object.assign(record,update.$set);return {matchedCount:1};},
    async updateOne(query,update){if(fail)throw Error('simulated failure');assert.equal(query.groupId,groupId);if(query.suppressionOnly)blocked=true;else Object.assign(record,update.$set);},
    find(query){return {sort(){return this;},async toArray(){return query.groupId===groupId && !record.cancelled ? [record] : [];}};},
  });
  const original=axios.post;let reply='';
  axios.post=async(_url,payload)=>{reply=payload.messages.map(m=>m.text).join('\n');};
  const server=bot.app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  try{
    const body=JSON.stringify({events:[{type:'message',replyToken:'test-reply',source:{type:'group',groupId,userId:'dispatcher'},message:{type:'text',id:'command-message',text}}]});
    const signature=crypto.createHmac('sha256',process.env.LINE_CHANNEL_SECRET).update(body).digest('base64');
    const response=await fetch(`http://127.0.0.1:${server.address().port}/webhook`,{method:'POST',body,headers:{'content-type':'application/json','x-line-signature':signature}});
    assert.equal(response.status,200);
    assert.equal(other.cancelled,false);
    if(!shouldCancel){assert.equal(record.cancelled,false);assert.equal(blocked,false);assert.ok(bot.getDateOrders(groupId,'10/29').ABC12345);}
    else if(fail){assert.match(reply,/失敗/);assert.equal(record.cancelled,false);assert.ok(bot.getDateOrders(groupId,'10/29').ABC12345);}
    else {assert.equal(record.cancelled,true);assert.equal(blocked,true);assert.match(reply,/目前無有效訂單/);assert.equal(bot.getDateOrders(groupId,'10/29').ABC12345,undefined);}
  }finally{axios.post=original;bot.__setOrdersCollectionForTests(null);await new Promise(resolve=>server.close(resolve));}
}
for(const [text] of commands)test(`Webhook 實際取消且不影響其他群組 ${JSON.stringify(text)}`,()=>exercise(text));
test('取消寫入失敗不清除快取也不回覆成功',()=>exercise('取消 ABC12345',true));

for(const text of ['ABC12345 不要取消','取消','其他備註：ABC12345 拉回']) test(`Webhook 不誤刪 ${text}`,()=>exercise(text,false,false));

// ── 批次拉回／取消／改派測試 ──
const ids=['XJQ798147','ZUF777274','SCC907815'];
for(const action of ['拉回','取消','改派','拉回改派','收回']){
  for(const text of [ids.join('\n')+'\n\n以上'+action,action+'：'+ids.join('、')]){
    test(`批次解析 ${JSON.stringify(text)}`,()=>assert.deepEqual(bot.parseDispatchAction(text),{action,orderIds:ids}));
  }
}
test('大小寫、全形與重複編號去重',()=>assert.deepEqual(bot.parseDispatchAction('xjq798147\nＺＵＦ７７７２７４\nXJQ798147\n以上取消'),{action:'取消',orderIds:ids.slice(0,2)}));
test('同則訊息明確保留的編號不套用批次動作',()=>assert.deepEqual(bot.parseDispatchAction(ids.join('\n')+'\nXJQ798147 不要取消\n以上取消'),{action:'取消',orderIds:ids.slice(1)}));
test('一百筆編號沒有固定筆數截斷',()=>assert.equal(bot.parseDispatchAction(Array.from({length:100},(_,i)=>`TEST${String(i).padStart(6,'0')}`).join('\n')+'\n以上拉回').orderIds.length,100));

function matches(record,query){return Object.entries(query).every(([key,value])=>key==='$or'?value.some(item=>matches(record,item)):record[key]===value);}
async function checkBatch(action,{failure=false,unknown=false,count=3}={}){
 const groupId=`batch-${action}-${failure}-${unknown}-${count}`;
 const orderIds=count===3?ids:Array.from({length:count},(_,i)=>`TEST${String(i).padStart(6,'0')}`);
 const records=orderIds.map((id,i)=>({groupId,key:id,orderId:id,date:i%2?'10/30':'10/29',serviceYear:2026,cancelled:false,time:'09:00',type:'接',loc:'新北市板橋區',pax:1,price:700,remarks:[]}));
 const other={...records[0],groupId:'other-group'};records.push(other);
 // 保留未列在指令中的單，不可一併取消。
 const untouched={...records[0],key:'KEEP99999',orderId:'KEEP99999'};records.push(untouched);
 bot.__setOrdersCollectionForTests({
  async findOne(query){return records.find(r=>matches(r,query))||null;},
  find(query){const found=records.filter(r=>matches(r,query));return {sort(){return this;},async toArray(){return found.map(r=>({...r}));}};},
  async updateMany(query,update){if(failure&&query.key===ids[1])throw Error('simulated batch failure');const found=records.filter(r=>matches(r,query));found.forEach(r=>Object.assign(r,update.$set));return {matchedCount:found.length};},
  async updateOne(query,update,options={}){if(failure&&query.key===ids[1])throw Error('simulated batch failure');let record=records.find(r=>matches(r,query));if(!record&&options.upsert){record={};records.push(record);}if(record)Object.assign(record,update.$set);return {acknowledged:true};},
 });
 const original=axios.post;const replies=[];
 axios.post=async(url,payload)=>{assert.match(url,/\/reply$/);replies.push(payload.messages.map(m=>m.text).join('\n'));};
 const server=bot.app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const post=async()=>{
  const requested=unknown?[...orderIds,'UNKNOWN01']:orderIds;
  const text=requested.join('\n')+'\n\n以上'+action;
  const body=JSON.stringify({events:[{type:'message',replyToken:'batch-reply',source:{type:'group',groupId,userId:'test-user'},message:{type:'text',id:'batch-message',text}}]});
  const signature=crypto.createHmac('sha256',process.env.LINE_CHANNEL_SECRET).update(body).digest('base64');
  const response=await fetch(`http://127.0.0.1:${server.address().port}/webhook`,{method:'POST',body,headers:{'content-type':'application/json','x-line-signature':signature}});assert.equal(response.status,200);
 };
 try{
  await post();assert.equal(replies.length,1);assert.equal(other.cancelled,false);assert.equal(untouched.cancelled,false);
  for(const id of orderIds){const record=records.find(r=>r.groupId===groupId&&r.key===id&&!r.suppressionOnly);assert.equal(record.cancelled,!(failure&&id===ids[1]));}
  const expected=count+(unknown?1:0)-(failure?1:0);
  assert.ok(replies[0].includes(`完成 ${expected} 筆，失敗 ${failure?1:0} 筆`));
  assert.match(replies[0],/10\/29（更新）/);
  if(!failure)assert.match(replies[0],/10\/30（更新）/);
  if(failure){assert.match(replies[0],/尚未確認完成：ZUF777274/);assert.equal(records.filter(r=>r.groupId===groupId&&r.key===ids[1]&&r.suppressionOnly).length,0);}
  if(unknown)assert.ok(records.some(r=>r.groupId===groupId&&r.key==='UNKNOWN01'&&r.suppressionOnly&&r.preventReactivation));
  for(const id of orderIds){
   if(failure&&id===ids[1])continue;
   assert.equal(await bot.saveOrderToMongo(groupId,'10/29',id,{orderId:id,date:'2026/10/29',time:'09:00',type:'接',loc:'新北市板橋區',price:700,pax:1,remarks:[]}), 'suppressed');
  }
  // 重送同則批次：不新增重複的封鎖紀錄。
  const size=records.length;await post();assert.equal(records.length,size);assert.equal(replies.length,2);
 }finally{axios.post=original;bot.__setOrdersCollectionForTests(null);await new Promise(resolve=>server.close(resolve));}
}
for(const action of ['拉回','取消','改派','拉回改派'])test(`Webhook 批次${action}跨日期、群組隔離及重送`,()=>checkBatch(action));
test('部分訂單失敗仍處理其他訂單，明確列出失敗編號',()=>checkBatch('取消',{failure:true}));
test('尚未貼入的訂單先建立封鎖，防止稍後復活',()=>checkBatch('拉回',{unknown:true}));
test('一次100筆均取消，不只處理第一筆',()=>checkBatch('取消',{count:100}));
