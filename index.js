const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const { MongoClient } = require('mongodb');
const { zipSync, strToU8 } = require('fflate');

const app = express();
app.disable('x-powered-by');

// ── 機密資訊：一律從環境變數讀取，不寫死在程式碼裡 ──
const CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET?.trim();
const CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim();
const MONGO_URI = process.env.MONGO_URI?.trim(); // MongoDB Atlas 連線字串僅存在 Render 環境變數
const TEST_MODE = process.env.TEST_MODE?.trim().toLowerCase() === 'true';
// 收回事件沒有 replyToken；自動通知需使用 Push，獨立於一般接單測試模式。
const UNSEND_AUTO_PUSH = process.env.UNSEND_AUTO_PUSH?.trim().toLowerCase() !== 'false';
const IS_TEST_RUNTIME = process.env.NODE_ENV === 'test';
const BUSINESS_TIME_ZONE = 'Asia/Taipei';
const BOT_VERSION = '2.4.2-fused';
const PLACARD_SERVICE_FEE = 100;
const MINIBUS_PER_THREE_HOURS = 2000;
const { inferDistrict, refreshRoadIndex, indexedDistricts } = require('./road-index');

if (!CHANNEL_SECRET || !CHANNEL_ACCESS_TOKEN) {
  throw new Error('缺少 LINE_CHANNEL_SECRET 或 LINE_CHANNEL_ACCESS_TOKEN 環境變數，請在 Render 後台設定');
}
if (!MONGO_URI) {
  console.error('⚠️ 缺少 MONGO_URI 環境變數，月結統計功能將無法使用（當日簡表功能不受影響）');
}

// ── MongoDB 連線（月結統計用，永久保存每筆訂單紀錄）──
let mongoClient = null;
let ordersCollection = null;

async function connectMongo() {
  if (!MONGO_URI) return;
  try {
    mongoClient = new MongoClient(MONGO_URI);
    await mongoClient.connect();
    const db = mongoClient.db('orderbot');
    const collection = db.collection('orders');
    await collection.createIndex({ groupId: 1, serviceYear: 1, date: 1, cancelled: 1 });
    await collection.createIndex({ groupId: 1, key: 1, cancelled: 1 });
    await collection.createIndex({ groupId: 1, lineMessageId: 1, cancelled: 1 });
    // 舊資料沒有年份；以實際寫入時間補上，避免日後跨年度月結混在一起。
    await collection.updateMany(
      { serviceYear: { $exists: false }, updatedAt: { $type: 'date' } },
      [{ $set: { serviceYear: { $year: '$updatedAt' } } }]
    );
    ordersCollection = collection;
    console.log('✅ MongoDB 連線成功');
  } catch (err) {
    console.error('❌ MongoDB 連線失敗:', err.message);
  }
}
if (!IS_TEST_RUNTIME) {
  connectMongo();
  const refresh = () => refreshRoadIndex().catch(error => console.warn('保留現有路名資料：', error.message));
  refresh();
  setInterval(refresh, 7 * 24 * 60 * 60 * 1000).unref();
}

// 寫入一筆訂單紀錄到 MongoDB（供月結統計使用）；失敗不影響當天簡表功能
function anonymizeId(value) {
  if (!value) return 'unknown';
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 10);
}

function getOrderStorageKey(order, messageId = '', index = 0) {
  if (order.orderId) return String(order.orderId).replace(/\s/g, '');
  // 沒有業務訂單編號時使用 LINE 訊息 ID：同一個 webhook 重送仍是同一筆，
  // 但兩筆時間、金額、地點完全相同的合法訂單不會互相覆蓋。
  if (messageId) return `line:${messageId}:${index}`;
  return `legacy:${order.time}|${order.price ?? '?'}|${order.loc || '?'}|${index}`;
}

// 無訂單編號時，優先用匿名顧客識別碼找出同一群組內的舊紀錄。
// 這讓客服重貼同一張訂單時更新原紀錄，而不是因 LINE 訊息 ID 不同而多算一趟。
async function resolveOrderStorageKey(groupId, date, order, messageId = '', index = 0, audit = {}) {
  const fallbackKey = getOrderStorageKey(order, messageId, index);
  if (order.orderId || !order.customerKey || !ordersCollection?.find) return fallbackKey;
  try {
    const serviceYear = extractServiceYear(order.date, audit.eventTimestamp);
    const records = await readServiceOrders(groupId, serviceYear, normalizeDate(date));
    const candidates = records.filter(record => !record.orderId && record.key);
    const exactIdentity = candidates.filter(record => record.customerKey === order.customerKey &&
      record.time === order.time && record.type === order.type && record.loc === order.loc);
    if (exactIdentity.length === 1) return exactIdentity[0].key;

    // 舊版本沒有 customerKey；只在唯一一筆且價格特徵吻合時接續原 key。
    const incomingCustomer = getCustomerCollectionTotal(order);
    const legacyMatches = candidates.filter(record => {
      if (record.customerKey) return false;
      if (record.time !== order.time || record.type !== order.type || record.loc !== order.loc) return false;
      const recordCustomer = getCustomerCollectionTotal(record);
      if (incomingCustomer > 0) return recordCustomer === incomingCustomer;
      return typeof order.price === 'number' && Number(record.price) === order.price && recordCustomer === 0;
    });
    if (legacyMatches.length === 1) return legacyMatches[0].key;
    return fallbackKey;
  } catch (err) {
    console.error('MongoDB 無編號訂單防重查詢失敗:', err.message);
    return fallbackKey;
  }
}

function dedupeOrderRecords(records) {
  const unique = new Map();
  records.forEach((record, index) => {
    const identity = record.key || record.orderId || record._id || `unkeyed:${index}`;
    const scopeKey = `${record.groupId || '?'}|${record.serviceYear || '?'}|${record.date || '?'}|${identity}`;
    const previous = unique.get(scopeKey);
    const currentTime = record.updatedAt ? new Date(record.updatedAt).getTime() : 0;
    const previousTime = previous?.updatedAt ? new Date(previous.updatedAt).getTime() : 0;
    if (!previous || currentTime >= previousTime) unique.set(scopeKey, record);
  });
  return [...unique.values()];
}

async function saveOrderToMongo(groupId, date, key, order, audit = {}) {
  if (!ordersCollection) return false;
  try {
    const canonicalDate = normalizeDate(date);
    if (!canonicalDate) throw new Error(`無效的服務日期：${date}`);
    const serviceYear = extractServiceYear(order.date, audit.eventTimestamp);
    const messageId = String(audit.messageId || order.lineMessageId || '');
    let supersededMessageIds = [];
    if (typeof ordersCollection.findOne === 'function') {
      // 無日期的班次重送時，最近服務日可能已改變；已收回的原訊息仍不能復活。
      if (order.isMinibus && messageId && await ordersCollection.findOne({
        groupId, lineMessageId: messageId, cancelled: true, preventReactivation: true,
      })) return 'suppressed';
      const existing = await ordersCollection.findOne({ groupId, key, serviceYear, date: canonicalDate });
      if (!existing && messageId && canonicalDate.startsWith('1/')) {
        const previous = await ordersCollection.findOne({
          groupId, key, serviceYear: serviceYear - 1, date: canonicalDate, lineMessageId: messageId, cancelled: true,
        });
        if (isLegacyJanuaryOrder(previous, serviceYear)) return 'suppressed';
      }
      const suppression = await ordersCollection.findOne({ groupId, key,
        ...(order.isMinibus ? { serviceYear, date: canonicalDate } : {}),
        cancelled: true, preventReactivation: true });
      supersededMessageIds = [...new Set(existing?.supersededMessageIds || [])];
      if (messageId && supersededMessageIds.includes(messageId)) return 'suppressed';
      if (audit.eventTimestamp && existing?.lastEventTimestamp && audit.eventTimestamp < existing.lastEventTimestamp) return 'suppressed';
      if (suppression) {
        const cutoff = Number(suppression.lastCancellationTimestamp) || 0;
        if (!messageId || audit.isRedelivery || suppression.lineMessageId === messageId ||
            (audit.eventTimestamp && cutoff && audit.eventTimestamp <= cutoff)) return 'suppressed';
        if (suppression.lineMessageId) supersededMessageIds.push(suppression.lineMessageId);
      }
      if (order.isSelfCustomer && messageId && existing?.lineMessageId === messageId &&
          !existing.cancelled && (existing.cashAmountEventAt || existing.settlementAmountEventAt)) return true;
      if (existing?.lineMessageId && existing.lineMessageId !== messageId) supersededMessageIds.push(existing.lineMessageId);
    }
    await ordersCollection.updateOne(
      { groupId, serviceYear, date: canonicalDate, key },
      { $set: {
        ...order,
        groupId,
        date: canonicalDate,
        serviceYear,
        explicitServiceYear: /^\d{4}[-/]/.test(String(order.date)),
        key,
        ...(audit.senderId ? { senderKey: anonymizeId(audit.senderId) } : {}),
        ...(audit.conversationType ? { conversationType: audit.conversationType } : {}),
        ...(audit.messageId ? { lineMessageId: String(audit.messageId) } : {}),
        cancelled: false,
        preventReactivation: false,
        unsendNotificationPending: false,
        supersededMessageIds: [...new Set(supersededMessageIds)],
        ...(audit.eventTimestamp ? { lastEventTimestamp: audit.eventTimestamp } : {}),
        updatedAt: new Date(),
      } },
      { upsert: true }
    );
    // 同一訂單編號若改到其他服務日，新日期先寫入成功後，
    // 再將舊日期記錄標記取消，避免月結重複計算。
    if (order.orderId && typeof ordersCollection.updateMany === 'function') {
      try {
        await ordersCollection.updateMany({
          groupId,
          key,
          cancelled: false,
          $or: [
            { serviceYear: { $ne: serviceYear } },
            { date: { $ne: canonicalDate } },
          ],
        }, { $set: { cancelled: true, updatedAt: new Date() } });
      } catch (cleanupErr) {
        console.error('MongoDB 舊日期訂單清理失敗:', cleanupErr.message);
      }
    }
    return true;
  } catch (err) {
    console.error('MongoDB 寫入失敗:', err.message);
    return false;
  }
}

// 正式訂單補進來後，移除同日、同時間、同接送方向的補單占位，避免簡表重複。
async function clearMatchingPlaceholder(groupId, date, order, serviceYear = extractServiceYear(order?.date)) {
  if (!ordersCollection || !groupId || !date || !order?.time || !order?.type) return true;
  const canonicalDate = normalizeDate(date);
  const memoryOrders = getDateOrders(groupId, canonicalDate) || {};
  try {
    const matchingKeys = new Set(Object.entries(memoryOrders)
      .filter(([, candidate]) => candidate?.serviceYear === serviceYear && placeholderMatchesOrder(candidate, order))
      .map(([key]) => key));
    if (typeof ordersCollection.find === 'function') {
      const candidates = await ordersCollection.find({
        groupId,
        date: canonicalDate,
        serviceYear,
        cancelled: false,
      }).toArray();
      candidates.filter(candidate => placeholderMatchesOrder(candidate, order) && candidate.key)
        .forEach(candidate => matchingKeys.add(candidate.key));
    }
    for (const key of matchingKeys) {
      const result = await ordersCollection.updateMany({
        groupId,
        date: canonicalDate,
        serviceYear,
        key,
        cancelled: false,
      }, { $set: {
        cancelled: true,
        cancellationReason: '正式訂單已補入',
        preventReactivation: false,
        updatedAt: new Date(),
      } });
      if (result?.acknowledged === false) return false;
      if (memoryOrders[key]) memoryOrders[key] = null;
    }
    return true;
  } catch (err) {
    console.error('正式訂單取代補單失敗:', err.message);
    return false;
  }
}

function placeholderMatchesOrder(placeholder, order) {
  if (!placeholder?.isPlaceholder || !order || placeholder.type !== order.type) return false;
  const legacyHourOnly = placeholder.hourOnly == null && /^補\d{1,2}(?:接|送)$/.test(String(placeholder.display || ''));
  if (placeholder.hourOnly || legacyHourOnly) {
    return Number(placeholder.hour) === Number(String(order.time || '').split(':')[0]);
  }
  return placeholder.time === order.time;
}

// 標記一筆訂單為已取消（月結統計時會排除）
async function markOrderCancelledInMongo(groupId, date, key, reason = '訂單已取消', eventTimestamp = null) {
  if (!ordersCollection) return false;
  try {
    const filter = { groupId, key, cancelled: false };
    const update = { $set: {
      cancelled: true,
      cancellationReason: reason,
      ...(eventTimestamp ? { lastCancellationTimestamp: eventTimestamp } : {}),
      preventReactivation: true,
      updatedAt: new Date(),
    } };
    // 舊資料可能曾因歷史版本產生相同 key 的重複紀錄，正式資料庫一次全部排除。
    if (typeof ordersCollection.updateMany === 'function') {
      const result = await ordersCollection.updateMany(filter, update);
      if (typeof result?.matchedCount === 'number' && result.matchedCount > 0) return true;
    }
    // 簡化的測試替身或舊環境沒有回傳 matchedCount 時，仍保留單筆相容路徑。
    const result = await ordersCollection.updateOne(filter, update);
    return result?.acknowledged !== false;
  } catch (err) {
    console.error('MongoDB 更新失敗:', err.message);
    return false;
  }
}

// 即使撤回指令比原訂單先送達，仍先建立封鎖紀錄；日後同群組、同訂單編號
// 再次出現時會被拒絕，不會回到簡表或月結。
async function blockOrderReactivation(groupId, key, reason, audit = {}) {
  if (!ordersCollection || !groupId || !key) return false;
  try {
    await ordersCollection.updateOne(
      { groupId, key, suppressionOnly: true },
      { $set: {
        groupId,
        key,
        orderId: key,
        suppressionOnly: true,
        cancelled: true,
        preventReactivation: true,
        cancellationReason: reason,
        ...(audit.eventTimestamp ? { lastCancellationTimestamp: audit.eventTimestamp } : {}),
        ...(audit.senderId ? { senderKey: anonymizeId(audit.senderId) } : {}),
        ...(audit.conversationType ? { conversationType: audit.conversationType } : {}),
        updatedAt: new Date(),
      } },
      { upsert: true }
    );
    return true;
  } catch (err) {
    console.error('MongoDB 撤回封鎖寫入失敗:', err.message);
    return false;
  }
}

// ── 儲存：依 LINE 群組隔離的當天訂單 ──
// 格式: { [groupId]: { [date]: { [orderId]: orderObj | null(取消) } } }
// 不可只用日期當第一層，否則不同工作群組在同一天的訂單會互相看見或誤取消。
const dailyOrders = {};

// ── 計時器：2分鐘後發簡表 ──
const pendingTimers = {}; // key=groupId+date

// ── 是否有異動（取消/改派/拉回），同樣依群組隔離 ──
const hasChanges = {}; // 格式: { [groupId]: { [date]: true/false } }

// ── 記錄每個群組最近一次訂單的日期，供無日期訊息（補單/交通車）歸類 ──
const lastActiveDate = {}; // key=groupId, value=date string

function ensureGroupState(groupId) {
  if (!dailyOrders[groupId]) dailyOrders[groupId] = {};
  if (!hasChanges[groupId]) hasChanges[groupId] = {};
}

function getDateOrders(groupId, date, create = false) {
  if (create) ensureGroupState(groupId);
  if (!dailyOrders[groupId]) return null;
  if (create && !dailyOrders[groupId][date]) dailyOrders[groupId][date] = {};
  return dailyOrders[groupId][date] || null;
}

// Render 重啟後記憶體會清空。每次產生簡表前，從 MongoDB 重新載入
// 「目前群組 + 目前服務日」的全部訂單，不可只顯示重啟後新貼的那一筆。
async function refreshDateOrdersFromMongo(groupId, date, serviceYear = getBusinessDateParts().year, strict = false) {
  const current = getDateOrders(groupId, date, true);
  if (!ordersCollection) return current;
  try {
    const records = await readServiceOrders(groupId, serviceYear, date);

    const refreshed = {};
    for (const record of records) {
      const recordKey = record.key || record.orderId ||
        `${record.time || '?'}|${record.price ?? '?'}|${record.loc || '?'}`;
      refreshed[recordKey] = record; // 若舊資料重複，保留 updatedAt 較新的一筆。
    }
    // 補單占位與交通車通知不寫 MongoDB，同步時仍需保留。
    for (const [key, order] of Object.entries(current)) {
      if ((order?.isPlaceholder && !order.persistedPlaceholder) || order?.isShuttle) refreshed[key] = order;
    }
    dailyOrders[groupId][date] = refreshed;
    return refreshed;
  } catch (err) {
    console.error('MongoDB 完整簡表同步失敗:', err.message);
    if (strict) throw err;
    return current;
  }
}

// 機場訂單與桃小巴班次共用 LINE 收回流程：依群組與原訊息 ID 精準取消，
// 不使用日期或內容猜測，避免影響其他司機群組。
async function handleLineUnsend(groupId, messageId) {
  if (!groupId || !messageId) return [];
  const affectedDates = new Set();
  if (!ordersCollection) throw new Error('收回訂單失敗：資料庫未連線');

  if (ordersCollection) {
    try {
      const records = await ordersCollection.find({
        groupId,
        lineMessageId: String(messageId),
        cancelled: false,
      }).toArray();
      records.forEach(record => {
        const date = normalizeDate(record.date);
        if (date) affectedDates.add(date);
      });
      if (records.length) {
        await ordersCollection.updateMany({
          groupId,
          lineMessageId: String(messageId),
          cancelled: false,
        }, { $set: {
          cancelled: true,
          cancellationReason: 'LINE訊息已收回',
          unsendNotificationPending: UNSEND_AUTO_PUSH,
          preventReactivation: true,
          unsentAt: new Date(),
          updatedAt: new Date(),
        } });
      }
    } catch (err) {
      console.error('LINE 收回訊息處理失敗:', err.message);
      throw err;
    }
  }

  const groupOrders = dailyOrders[groupId] || {};
  for (const [date, dateOrders] of Object.entries(groupOrders)) {
    for (const [key, order] of Object.entries(dateOrders)) {
      if (order?.lineMessageId === String(messageId)) {
        dateOrders[key] = null;
        affectedDates.add(date);
      }
    }
  }
  for (const date of affectedDates) {
    setChanged(groupId, date);
    // 收回通知由 webhook 立即送出，不等待一般接單的五分鐘排程。
  }
  return [...affectedDates];
}

// 取消與待通知狀態一同存入資料庫；即使重啟或 LINE 重送也能接續通知。
async function notifyLineUnsend(groupId, messageId) {
  if (!UNSEND_AUTO_PUSH || !messageId) return;
  if (!ordersCollection) throw new Error('收回通知失敗：資料庫未連線');
  const filter = { groupId, lineMessageId: String(messageId), cancelled: true, unsendNotificationPending: true };
  const pending = await ordersCollection.find(filter).toArray();
  const scopes = new Map();
  for (const record of pending) {
    const storedYear = record.serviceYear || getBusinessDateParts().year;
    const year = record.date?.startsWith('1/') && isLegacyJanuaryOrder(record, storedYear + 1) ? storedYear + 1 : storedYear;
    const date = normalizeDate(`${year}/${record.date}`);
    if (!date) throw new Error('收回通知的服務日期無效');
    const scope = year + '/' + date;
    if (!scopes.has(scope)) scopes.set(scope, { year, date, storedYears: new Set() });
    scopes.get(scope).storedYears.add(record.serviceYear);
  }
  for (const [scope, { year, date, storedYears }] of scopes) {
    const orders = await refreshDateOrdersFromMongo(groupId, date, year, true);
    const label = year === getBusinessDateParts().year ? date : scope;
    const summary = buildSummary(groupId, label, orders, { forceUpdated: true }) || `${label}（更新）\n目前無有效訂單\n結算價合計：0\n客收合計：0\n業績合計：0`;
    const hash = crypto.createHash('sha256').update(JSON.stringify([groupId, String(messageId), scope])).digest('hex');
    const retryKey = `${hash.slice(0,8)}-${hash.slice(8,12)}-4${hash.slice(13,16)}-8${hash.slice(17,20)}-${hash.slice(20,32)}`;
    try {
      await pushMessage(groupId, summary, retryKey);
    } catch (err) {
      // 只有 LINE 明確表示同一 retry key 已接受時，才視為先前已成功。
      if (!(err.response?.status === 409 && err.response?.headers?.['x-line-accepted-request-id'])) throw err;
    }
    for (const storedYear of storedYears) {
      await ordersCollection.updateMany({ ...filter, serviceYear: storedYear, date },
        { $set: { unsendNotificationPending: false, unsendNotifiedAt: new Date() } });
    }
    const timerKey = groupId + '|' + year + '/' + date;
    if (pendingTimers[timerKey]) { clearTimeout(pendingTimers[timerKey]); delete pendingTimers[timerKey]; }
  }
}

function setChanged(groupId, date) {
  ensureGroupState(groupId);
  hasChanges[groupId][date] = true;
}

// ════════════════════════════════════════
// 地點解析（完整版）
// ════════════════════════════════════════
const CITY_MAP = {
  '台北市':'台北','臺北市':'台北','新北市':'新北','桃園市':'桃園',
  '台中市':'台中','臺中市':'台中','台南市':'台南','臺南市':'台南',
  '高雄市':'高雄','新竹市':'新竹','新竹縣':'新竹','基隆市':'基隆',
  '嘉義市':'嘉義','嘉義縣':'嘉義','宜蘭縣':'宜蘭','花蓮縣':'花蓮',
  '台東縣':'台東','臺東縣':'台東','苗栗縣':'苗栗','彰化縣':'彰化',
  '南投縣':'南投','雲林縣':'雲林','屏東縣':'屏東','澎湖縣':'澎湖',
  '台北':'台北','臺北':'台北','新北':'新北','桃園':'桃園',
  '台中':'台中','臺中':'台中','台南':'台南','臺南':'台南',
  '高雄':'高雄','新竹':'新竹','基隆':'基隆','嘉義':'嘉義',
  '宜蘭':'宜蘭','花蓮':'花蓮','台東':'台東','臺東':'台東',
  '苗栗':'苗栗','彰化':'彰化','南投':'南投','雲林':'雲林','屏東':'屏東',
};

const DIST_MAP = {
  '中正區':'中正','大同區':'大同','中山區':'中山','松山區':'松山','大安區':'大安',
  '萬華區':'萬華','信義區':'信義','士林區':'士林','北投區':'北投','內湖區':'內湖',
  '南港區':'南港','文山區':'文山',
  '板橋區':'板橋','三重區':'三重','中和區':'中和','永和區':'永和','新莊區':'新莊',
  '新店區':'新店','樹林區':'樹林','鶯歌區':'鶯歌','三峽區':'三峽','淡水區':'淡水',
  '汐止區':'汐止','瑞芳區':'瑞芳','土城區':'土城','蘆洲區':'蘆洲','五股區':'五股',
  '泰山區':'泰山','林口區':'林口','深坑區':'深坑','三芝區':'三芝','八里區':'八里',
  '金山區':'金山','萬里區':'萬里','烏來區':'烏來',
  '桃園區':'桃園','中壢區':'中壢','大溪區':'大溪','楊梅區':'楊梅','蘆竹區':'蘆竹',
  '大園區':'大園','龜山區':'龜山','八德區':'八德','龍潭區':'龍潭','平鎮區':'平鎮',
  '新屋區':'新屋','觀音區':'觀音','復興區':'復興',
  '西屯區':'西屯','南屯區':'南屯','北屯區':'北屯','豐原區':'豐原','東勢區':'東勢',
  '大甲區':'大甲','清水區':'清水','沙鹿區':'沙鹿','梧棲區':'梧棲','后里區':'后里',
  '神岡區':'神岡','潭子區':'潭子','大雅區':'大雅','烏日區':'烏日','大肚區':'大肚',
  '龍井區':'龍井','霧峰區':'霧峰','太平區':'太平','大里區':'大里','和平區':'和平',
  '永康區':'永康','歸仁區':'歸仁','新化區':'新化','仁德區':'仁德','安平區':'安平',
  '安南區':'安南','新營區':'新營','後壁區':'後壁','白河區':'白河','善化區':'善化',
  '新市區':'新市','麻豆區':'麻豆','佳里區':'佳里','官田區':'官田',
  '新興區':'新興','前金區':'前金','苓雅區':'苓雅','鹽埕區':'鹽埕','鼓山區':'鼓山',
  '旗津區':'旗津','前鎮區':'前鎮','三民區':'三民','楠梓區':'楠梓','小港區':'小港',
  '左營區':'左營','仁武區':'仁武','大社區':'大社','岡山區':'岡山','路竹區':'路竹',
  '燕巢區':'燕巢','橋頭區':'橋頭','鳳山區':'鳳山','大寮區':'大寮','林園區':'林園',
  '鳥松區':'鳥松','大樹區':'大樹','旗山區':'旗山','美濃區':'美濃','茄萣區':'茄萣',
  '香山區':'香山',
  '竹北市':'竹北','湖口鄉':'湖口','新豐鄉':'新豐','新埔鎮':'新埔','關西鎮':'關西',
  '竹東鎮':'竹東','橫山鄉':'橫山','北埔鄉':'北埔','峨眉鄉':'峨眉','寶山鄉':'寶山',
  '暖暖區':'暖暖','七堵區':'七堵',
  '礁溪鄉':'礁溪','羅東鎮':'羅東','頭城鎮':'頭城','蘇澳鎮':'蘇澳','冬山鄉':'冬山',
  '五結鄉':'五結','員山鄉':'員山','壯圍鄉':'壯圍','南澳鄉':'南澳',
  '花蓮市':'花蓮市','吉安鄉':'吉安','壽豐鄉':'壽豐','鳳林鎮':'鳳林','玉里鎮':'玉里',
  '台東市':'台東市','臺東市':'台東市','成功鎮':'成功','關山鎮':'關山',
  '鹿野鄉':'鹿野','池上鄉':'池上',
  '苗栗市':'苗栗市','竹南鎮':'竹南','頭份市':'頭份','苑裡鎮':'苑裡','三義鄉':'三義',
  '彰化市':'彰化市','鹿港鎮':'鹿港','和美鎮':'和美','員林市':'員林','溪湖鎮':'溪湖',
  '南投市':'南投市','草屯鎮':'草屯','埔里鎮':'埔里','竹山鎮':'竹山',
  '斗六市':'斗六','虎尾鎮':'虎尾','西螺鎮':'西螺','北港鎮':'北港',
  '朴子市':'朴子','民雄鄉':'民雄','大林鎮':'大林',
  '屏東市':'屏東市','潮州鎮':'潮州','東港鎮':'東港','恆春鎮':'恆春',
};

// 全台 22 縣市、368 個鄉鎮市區。摘要統一顯示「縣市＋行政區」，
// 例如「新北土城」「台中西屯」，避免只顯示區名或把未知區域誤判為台北。
const REGIONS_BY_CITY = {
  基隆: ['仁愛','信義','中正','中山','安樂','暖暖','七堵'],
  台北: ['松山','信義','大安','中山','中正','大同','萬華','文山','南港','內湖','士林','北投'],
  新北: ['萬里','金山','板橋','汐止','深坑','石碇','瑞芳','平溪','雙溪','貢寮','新店','坪林','烏來','永和','中和','土城','三峽','樹林','鶯歌','三重','新莊','泰山','林口','蘆洲','五股','八里','淡水','三芝','石門'],
  桃園: ['桃園','中壢','平鎮','八德','楊梅','蘆竹','大溪','龜山','龍潭','新屋','觀音','復興','大園'],
  新竹市: ['東','北','香山'],
  新竹縣: ['竹北','關西','新埔','竹東','湖口','橫山','新豐','芎林','寶山','北埔','峨眉','尖石','五峰'],
  苗栗: ['苗栗','苑裡','通霄','竹南','頭份','後龍','卓蘭','大湖','公館','銅鑼','南庄','頭屋','三義','西湖','造橋','三灣','獅潭','泰安'],
  台中: ['中','東','南','西','北','西屯','南屯','北屯','豐原','東勢','大甲','清水','沙鹿','梧棲','后里','神岡','潭子','大雅','新社','石岡','外埔','大安','烏日','大肚','龍井','霧峰','太平','大里','和平'],
  彰化: ['彰化','鹿港','和美','線西','伸港','福興','秀水','花壇','芬園','員林','溪湖','田中','大村','埔鹽','埔心','永靖','社頭','二水','北斗','二林','田尾','埤頭','芳苑','大城','竹塘','溪州'],
  南投: ['南投','埔里','草屯','竹山','集集','名間','鹿谷','中寮','魚池','國姓','水里','信義','仁愛'],
  雲林: ['斗六','斗南','虎尾','西螺','土庫','北港','古坑','大埤','莿桐','林內','二崙','崙背','麥寮','東勢','褒忠','台西','元長','四湖','口湖','水林'],
  嘉義市: ['東','西'],
  嘉義縣: ['太保','朴子','布袋','大林','民雄','溪口','新港','六腳','東石','義竹','鹿草','水上','中埔','竹崎','梅山','番路','大埔','阿里山'],
  台南: ['中西','東','南','北','安平','安南','永康','歸仁','新化','左鎮','玉井','楠西','南化','仁德','關廟','龍崎','官田','麻豆','佳里','西港','七股','將軍','學甲','北門','新營','後壁','白河','東山','六甲','下營','柳營','鹽水','善化','大內','山上','新市','安定'],
  高雄: ['鹽埕','鼓山','左營','楠梓','三民','新興','前金','苓雅','前鎮','旗津','小港','鳳山','林園','大寮','大樹','大社','仁武','鳥松','岡山','橋頭','燕巢','田寮','阿蓮','路竹','湖內','茄萣','永安','彌陀','梓官','旗山','美濃','六龜','甲仙','杉林','內門','茂林','桃源','那瑪夏'],
  屏東: ['屏東','潮州','東港','恆春','萬丹','長治','麟洛','九如','里港','鹽埔','高樹','萬巒','內埔','竹田','新埤','枋寮','新園','崁頂','林邊','南州','佳冬','琉球','車城','滿州','枋山','三地門','霧台','瑪家','泰武','來義','春日','獅子','牡丹'],
  宜蘭: ['宜蘭','羅東','蘇澳','頭城','礁溪','壯圍','員山','冬山','五結','三星','大同','南澳'],
  花蓮: ['花蓮','鳳林','玉里','新城','吉安','壽豐','光復','豐濱','瑞穗','富里','秀林','萬榮','卓溪'],
  台東: ['台東','成功','關山','卑南','鹿野','池上','東河','長濱','太麻里','大武','綠島','海端','延平','金峰','達仁','蘭嶼'],
  澎湖: ['馬公','湖西','白沙','西嶼','望安','七美'],
  金門: ['金城','金沙','金湖','金寧','烈嶼','烏坵'],
  連江: ['南竿','北竿','莒光','東引'],
};

const CITY_ALIASES = {
  '基隆市':'基隆','基隆':'基隆',
  '臺北市':'台北','台北市':'台北','臺北':'台北','台北':'台北',
  '新北市':'新北','新北':'新北','桃園市':'桃園','桃園':'桃園',
  '新竹市':'新竹市','新竹縣':'新竹縣',
  '苗栗縣':'苗栗','苗栗':'苗栗',
  '臺中市':'台中','台中市':'台中','臺中':'台中','台中':'台中',
  '彰化縣':'彰化','彰化':'彰化','南投縣':'南投','南投':'南投',
  '雲林縣':'雲林','雲林':'雲林','嘉義市':'嘉義市','嘉義縣':'嘉義縣',
  '臺南市':'台南','台南市':'台南','臺南':'台南','台南':'台南',
  '高雄市':'高雄','高雄':'高雄','屏東縣':'屏東','屏東':'屏東',
  '宜蘭縣':'宜蘭','宜蘭':'宜蘭','花蓮縣':'花蓮','花蓮':'花蓮',
  '臺東縣':'台東','台東縣':'台東','臺東':'台東','台東':'台東',
  '澎湖縣':'澎湖','澎湖':'澎湖','金門縣':'金門','金門':'金門',
  '連江縣':'連江','連江':'連江',
};

const CITY_FULL_NAMES = {
  基隆: '基隆市', 台北: '台北市', 新北: '新北市', 桃園: '桃園市',
  新竹市: '新竹市', 新竹縣: '新竹縣', 苗栗: '苗栗縣', 台中: '台中市',
  彰化: '彰化縣', 南投: '南投縣', 雲林: '雲林縣', 嘉義市: '嘉義市',
  嘉義縣: '嘉義縣', 台南: '台南市', 高雄: '高雄市', 屏東: '屏東縣',
  宜蘭: '宜蘭縣', 花蓮: '花蓮縣', 台東: '台東縣', 澎湖: '澎湖縣',
  金門: '金門縣', 連江: '連江縣',
};

const REMARK_RULES = [
  { keys: ['舉牌','举牌','sign','placard'], label: '舉牌' },
  // 增高墊需在安椅之前判斷，因「前向式安全座椅（增高）」要優先歸類為增高墊
  { keys: ['增高墊','增高垫','兒童增高墊','前向式安全座椅（增高）','前向式安全座椅(增高)','booster'], label: '增高墊' },
  { keys: ['兒童安全座椅','兒童座椅','安全座椅','嬰兒座椅','前向式安全座椅','向後式嬰兒安全座椅','向後式座椅','child seat','carseat'], label: '安椅' },
];

function getCityMatch(addr) {
  if (!addr) return null;
  const aliases = Object.keys(CITY_ALIASES).sort((a,b) => b.length - a.length);
  for (const alias of aliases) {
    if (addr.includes(alias)) return { city: CITY_ALIASES[alias], alias };
  }
  return null;
}

function getCity(addr) {
  return getCityMatch(addr)?.city || null;
}

const OFFICIAL_REGIONS = require('./regions.json').cities;
const districtNames = city => [...new Set([...(OFFICIAL_REGIONS[city] || []), ...indexedDistricts(city)])];

function findRegionInCity(addr, city) {
  const names = districtNames(CITY_FULL_NAMES[city]);
  const matches = names.filter(name => addr.includes(name))
    .sort((a, b) => addr.indexOf(a) - addr.indexOf(b) || b.length - a.length);
  const name = matches[0];
  return name ? { region: name.slice(0, -1), suffix: name.slice(-1) } : null;
}

function findRegionWithoutCity(addr) {
  const candidates = [];
  for (const city of Object.keys(CITY_FULL_NAMES)) {
    const match = findRegionInCity(addr, city);
    if (match) candidates.push({ city, ...match });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => addr.indexOf(a.region + a.suffix) - addr.indexOf(b.region + b.suffix)
    || b.region.length - a.region.length);
  const first = candidates[0];
  const sameName = candidates.filter(item => item.region === first.region && item.suffix === first.suffix);
  return sameName.length === 1 ? first : { ...first, city: null };
}

// 僅縮短顯示，資料庫保留正式名稱，避免影響歷史訂單比對與 Excel。
function compactLocation(location) {
  return String(location || '').split('→').map(part => {
    let text = part.trim().replace(/臺/g, '台');
    if (text.startsWith('縣市待確認：')) {
      const resolved = parseAddr(text.slice('縣市待確認：'.length));
      if (!resolved || resolved.startsWith('縣市待確認：')) return text;
      text = resolved;
    }
    for (const city of Object.keys(OFFICIAL_REGIONS)) {
      if (!text.startsWith(city)) continue;
      const rest = text.slice(city.length);
      if (!rest) return city.slice(0, -1);
      const name = districtNames(city).find(name => name === rest);
      if (name) return city.slice(0, -1) + name.slice(0, -1);
    }
    return text;
  }).join('→');
}

function formatOrderLocation(order) {
  if (order.isSelfCustomer && !order.type) return '自客單（地點／方向待補）';
  if (order.isSelfCustomer && !order.loc) return `${order.type}機（地點待補）`;
  const location = compactLocation(order.loc || '?');
  return order.type === 'transfer' ? `交通趟，${location}` : `${order.type === '接' ? '接' : '送'}${location}`;
}

// 指令可在編號前後、分行或含標點；欄位備註及否定句不視為撤回。
function parseDispatchAction(rawText) {
  const text = String(rawText).normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').toUpperCase();
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const relevant = lines.filter(line => !/^(?:其他備註|備註|聯絡人|電話|手機|航班|出發日期|上車地點|下車地點|結算價|乘車人數|行李|姓名|車號|車型)/.test(line));
  const actions = relevant.filter(line => /拉回\s*改派|拉回|取消|收回|改派/.test(line)
    && !/(?:不要|不用|不可|不能|不需|無需|勿|未|尚未|不)[\s，,]*(?:拉回|取消|收回|改派)|取消費|取消規則|取消政策|是否|能否|可否|嗎|[?？]/.test(line));
  if (!actions.length) return null;
  const actionText = actions.join('\n');
  const action = /拉回\s*改派/.test(actionText) ? '拉回改派'
    : /取消/.test(actionText) ? '取消' : /拉回/.test(actionText) ? '拉回'
    : /收回/.test(actionText) ? '收回' : '改派';
  // 保留「舊編號 改派 + 新訂單」既有替換流程。
  if (action === '改派' && /出發日期|用車日期|貴賓[：:]/.test(text)) return null;
  const ids = new Set();
  const protectedIds = new Set();
  for (const line of relevant) {
    if (/(?:不要|不用|不可|不能|不需|無需|勿|未|尚未|不)[\s，,]*(?:拉回|取消|收回|改派)|保留|維持原單/.test(line)) {
      for (const match of line.matchAll(/(?<![A-Z0-9])([A-Z0-9]{6,15})(?![A-Z0-9])/g)) protectedIds.add(match[1]);
      continue;
    }
    for (const match of line.matchAll(/(?<![A-Z0-9])([A-Z0-9]{6,15})(?![A-Z0-9])/g)) {
      const id = match[1];
      if (/[A-Z]/.test(id) && /\d/.test(id)) ids.add(id);
      else if (/^\d+$/.test(id) && (/訂單(?:編號|號碼|號)?\s*[:：]/.test(line) || line === id)) ids.add(id);
    }
  }
  for (const id of protectedIds) ids.delete(id);
  if (!ids.size) return { action, error: '找不到訂單編號，請提供完整編號。' };
  return ids.size === 1 ? { action, orderId: [...ids][0] } : { action, orderIds: [...ids] };
}

function parseAddr(addr) {
  if (!addr) return null;
  const normalized = addr.normalize('NFKC').replace(/臺/g, '台').replace(/\s+/g, '').replace(/^(?:台灣|中華民國)/, '');
  if (/^桃園機場|^桃機|^機場|^松山機場/.test(normalized)) return null;
  let cityMatch = Object.keys(CITY_ALIASES).sort((a,b) => b.length - a.length)
    .filter(alias => normalized.startsWith(alias))
    .find(alias => /[市縣]$/.test(alias) || findRegionInCity(normalized.slice(alias.length), CITY_ALIASES[alias])?.region
      || normalized === alias);
  cityMatch = cityMatch ? { city: CITY_ALIASES[cityMatch], alias: cityMatch } : null;
  if (!cityMatch) {
    for (const prefix of ['新竹', '嘉義']) {
      if (!normalized.startsWith(prefix)) continue;
      const rest = normalized.slice(prefix.length);
      const candidates = [prefix + '市', prefix + '縣'].filter(city => findRegionInCity(rest, city));
      if (candidates.length === 1) { cityMatch = { city: candidates[0], alias: prefix }; break; }
    }
  }
  if (cityMatch) {
    const { city, alias } = cityMatch;
    // 先移除縣市名稱再找行政區，避免「桃園市蘆竹區」把前面的桃園市
    // 誤當成「桃園區」，同理也適用苗栗縣苗栗市等同名情況。
    const regionText = normalized.slice(alias.length);
    const matched = findRegionInCity(regionText, city);
    return matched
      ? `${CITY_FULL_NAMES[city]}${matched.region}${matched.suffix}`
      : inferDistrict(regionText, districtNames(CITY_FULL_NAMES[city]).map(name => CITY_FULL_NAMES[city] + name))
        || CITY_FULL_NAMES[city];
  }

  const inferred = findRegionWithoutCity(normalized);
  if (!inferred) return inferDistrict(normalized);
  if (!inferred.city) {
    const district = inferred.region + inferred.suffix;
    const candidates = Object.keys(OFFICIAL_REGIONS).filter(city => districtNames(city).includes(district)).map(city => city + district);
    return inferDistrict(normalized.slice(normalized.indexOf(district) + district.length), candidates) || `縣市待確認：${district}`;
  }
  return `${CITY_FULL_NAMES[inferred.city]}${inferred.region}${inferred.suffix}`;
}

// 交通趟也必須清楚顯示縣市；無法判斷時直接標示待確認，不隱藏問題。
function parseAddrNoDefault(addr) {
  if (!addr) return null;
  return parseAddr(addr) || `地址待確認：${addr.trim().substring(0, 12)}`;
}

function splitBlocks(text) {
  const lines = text.split('\n');
  const n = lines.length;

  // 第一步：找出所有「新訂單起始點」的行號
  // 起始點可能是：(a) 車型標題行 (b) 訂單編號行（但緊接在車型標題後的編號行不算獨立起點，屬於同一筆）
  const startIndices = [];
  let skipNext = false;
  for (let i = 0; i < n; i++) {
    if (skipNext) { skipNext = false; continue; }
    const t = lines[i].trim().replace(/^["'“”「」『』]+/, '');
    const isVehicleHeader = t.match(/^([一二三四五六七八九十\d]+座|經五|經七|休五|休旅|高五|高七|高九|假七|七座|阿法|Alphard|保母車|商務|轎車|廂型)\s*(送機|接機)/i);
    const isOrderIdLine = t.match(/^[A-Z0-9]{6,15}$/);

    if (isVehicleHeader) {
      startIndices.push(i);
      // 檢查下一行是否為訂單編號行，若是，視為同一筆訂單的一部分，跳過不再判斷
      const nextT = (i + 1 < n) ? lines[i + 1].trim().replace(/^["'“”「」『』]+/, '') : '';
      if (nextT.match(/^[A-Z0-9]{6,15}$/)) {
        skipNext = true;
      }
      continue;
    }
    if (isOrderIdLine) {
      startIndices.push(i);
    }
  }

  // 第二步：依起始點切割成區塊
  const blocks = [];
  for (let k = 0; k < startIndices.length; k++) {
    const start = startIndices[k];
    const end = (k + 1 < startIndices.length) ? startIndices[k + 1] : n;
    blocks.push(lines.slice(start, end).join('\n'));
  }
  // 若完全沒有起始點被偵測到（例如整段只有一筆且無明顯標頭），把全文當一筆
  if (!blocks.length && text.trim()) {
    blocks.push(text);
  }

  return blocks.filter(b =>
    b.match(/結(?:算|單)價|客收[：:]?\s*\d+/) ||
    (b.match(/出發日期/) && b.match(/上車地點|下車地點/))
  );
}

function extractOrderId(block) {
  // 抓訂單編號（英數字組合，通常在第二行）
  const lines = block.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  for (const l of lines) {
    const m = l.match(/^([A-Z]{2,3}\d{6,9}|[A-Z0-9]{6,15})$/);
    if (m) return m[1];
  }
  return null;
}

function extractTime(block) {
  let m = block.normalize('NFKC').match(/出發日期[ \t]*:[ \t]*[\d/-]+[ \t]+(\d{1,2}:\d{2})(?!\d)/);
  if (m) return m[1];
  m = block.match(/【(\d{1,2}:\d{2})】/);
  if (m) return m[1];
  m = block.match(/\((\d{1,2}:\d{2})\)/);
  if (m) return m[1];
  return null;
}

function extractDate(block) {
  const m = block.normalize('NFKC').match(/出發日期[ \t]*:[ \t]*(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\/\d{1,2})(?![\d/-])/);
  return m ? m[1] : null;
}

function extractAmount(text, label) {
  const match = String(text).normalize('NFKC').match(new RegExp(label + '[ \\t:]*[(]?[ \\t]*(?:NT[ \\t]*\\$|\\$)?[ \\t]*(\\d+(?:,\\d{3})*(?:\\.\\d+)?)(?![\\d,.])', 'i'));
  if (!match) return null;
  const amount = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(amount) ? amount : null;
}

function extractPrice(block) {
  return extractAmount(block, '結(?:算|單)價');
}

function extractType(block) {
  const lines = block.split('\n').map(l=>l.trim()).filter(l=>l.length>0);
  // 先從第一行找車型
  const first = lines[0] || '';
  if (first.includes('接機')) return '接';
  if (first.includes('送機')) return '送';
  // 從任何一行找接機/送機關鍵字
  for (const l of lines) {
    if (l.includes('接機')) return '接';
    if (l.includes('送機')) return '送';
  }
  // 從下車地點判斷
  const toM = block.match(/下車地點[：:]\s*(.+)/);
  if (toM && toM[1].match(/機場|桃機|松山機場/)) return '送';
  const fromM = block.match(/上車地點[：:]\s*(.+)/);
  if (fromM && fromM[1].match(/機場|桃機|松山機場/)) return '接';
  return '接';
}

function extractLocation(block, type) {
  const main = type === '接' ? '下車地點' : '上車地點';
  const alt  = type === '接' ? '上車地點' : '下車地點';
  const m1 = block.match(new RegExp(main + '[：:]\\s*(.+)'));
  let addr = m1 ? m1[1].trim() : '';
  if (!addr || addr.match(/桃園機場|桃機|機場t|松山機場|松山機/i)) {
    const m2 = block.match(new RegExp(alt + '[：:]\\s*(.+)'));
    addr = m2 ? m2[1].trim() : '';
  }
  return parseAddr(addr) || '';
}

function detectRemarks(block) {
  const found = [];
  const cash = extractAmount(block, '客收');
  if (cash !== null) found.push('客收' + cash);
  // 只讀取「其他備註」同一行；空白備註不可跨行把聯絡人或電話讀進來。
  const rLine = block.match(/其他備註[：:][ \t]*([^\r\n]*)/);
  if (rLine) {
    const note = rLine[1].trim().toLowerCase();
    if (note && note !== '-' && note !== '無') {
      // 先扣掉「前向式安全座椅（增高）/(增高)」這個重疊片語，避免它被安椅規則的
      // 「前向式安全座椅」子字串誤判為安椅；扣除後再逐一比對兩個規則
      const noteForSeatCheck = note
        .replace(/前向式安全座椅（增高）/g, '')
        .replace(/前向式安全座椅\(增高\)/g, '');

      const matchedLabels = new Set();
      for (const rule of REMARK_RULES) {
        const target = (rule.label === '安椅') ? noteForSeatCheck : note;
        if (rule.keys.some(k => target.includes(k.toLowerCase()))) {
          matchedLabels.add(rule.label);
          found.push(rule.label);
        }
      }

      // 保留其他營運上有用的備註；已轉成標準標籤的內容不重複顯示。
      // 只取同一行並限制長度，避免把後續電話、姓名等個資誤當備註。
      if (!matchedLabels.size) {
        const safeNote = rLine[1].trim().replace(/["'“”]+$/g, '').slice(0, 40);
        if (safeNote) found.push(safeNote);
      }
    }
  }
  return found;
}

// 僅保存不可逆雜湊，不保存顧客電話。日期＋接送方向＋聯絡電話可在時間或備註
// 被修改後仍辨認為同一張無編號訂單，同時降低合法相似行程互相覆蓋的風險。
function extractCustomerKey(block, date, type) {
  const contactIndex = block.search(/聯絡人[：:]/);
  if (contactIndex < 0) return null;
  const contactSection = block.slice(contactIndex);
  const phoneMatch = contactSection.match(/(?:^|\n)\s*(?:電話|手機)[：:]\s*([^\r\n]+)/);
  if (!phoneMatch) return null;
  let digits = phoneMatch[1].replace(/\D/g, '');
  // 台灣手機可能寫成 09xx、8869xx 或 886-09xx，統一後才不會因格式不同失去防重效果。
  if (digits.startsWith('8860')) digits = digits.slice(3);
  else if (digits.startsWith('886')) digits = `0${digits.slice(3)}`;
  if (digits.length < 8) return null;
  const canonicalDate = normalizeDate(date);
  if (!canonicalDate) return null;
  return anonymizeId(`${canonicalDate}|${type}|${digits}`);
}

// ════════════════════════════════════════
// 外車格式二：S99交通趟（非機場，兩地之間）
// ════════════════════════════════════════
function parseTransferOrder(text) {
  if (!text.match(/用車日期/) || !text.match(/搭車地區/)) return null;
  const dateM = text.match(/用車日期[：:]\s*([\d/]+)/);
  const timeM = text.match(/出發時間[：:]\s*(\d{1,2}:\d{2})/);
  const fromM = text.match(/搭車地區[：:]\s*(.+)/);
  const toM   = text.match(/下車地區[：:]\s*(.+)/);
  const paxM  = text.match(/乘車人數[：:]\s*(.+)/);
  const priceM = text.match(/需付車資[：:]\s*([\d,]+\.?\d*)/);
  if (!timeM) return null;

  const fromLoc = fromM ? parseAddrNoDefault(fromM[1].trim()) : null;
  const toLoc   = toM ? parseAddrNoDefault(toM[1].trim()) : null;
  const pax = paxM ? paxM[1].trim().replace(/\s/g,'') : '1人';
  const price = priceM ? parseFloat(priceM[1].replace(/,/g, '')) : null;

  return {
    orderId: null,
    time: timeM[1],
    pax: pax,
    price: price,
    loc: `${fromLoc||'?'}→${toLoc||'?'}`,
    type: 'transfer',
    remarks: [],
    date: dateM ? dateM[1] : null,
  };
}

// ════════════════════════════════════════
// 外車格式三：送機_桃園機場（駕駛回報格式）
// ════════════════════════════════════════
function parseDriverReportOrder(text) {
  if (!text.match(/時間[：:]/) || !text.match(/貴賓[：:]/)) return null;
  const timeM = text.match(/時間[：:]\s*[\d\/]+_(\d{1,2}:\d{2})/) || text.match(/時間[：:].*?(\d{1,2}:\d{2})/);
  const dateM = text.match(/時間[：:]\s*(\d{4}[\/-]\d{1,2}[\/-]\d{1,2}|\d{1,2}\/\d{1,2})/);
  const addrM = text.match(/地址[：:]\s*(.+)/);
  const paxM  = text.match(/人數行李[：:]\s*(\d+)\s*位/);
  const isReturn = text.match(/送機/);

  if (!timeM) return null;
  const loc = addrM ? parseAddr(addrM[1].trim()) : null;
  const pax = paxM ? parseInt(paxM[1]) : 1;

  // 備注：優先抓括號內容（若不會太長），否則抓整段
  const remarkM = text.match(/備註[：:]\s*(.+)/);
  const remarks = [];
  if (remarkM && remarkM[1].trim() && remarkM[1].trim() !== '-') {
    const raw = remarkM[1].trim();
    const bracketM = raw.match(/\(([^)]+)\)/);
    if (bracketM && bracketM[1].length <= 12) {
      remarks.push(bracketM[1]);
    } else {
      // 取括號前的文字，或整段（若無括號）
      const beforeBracket = raw.split('(')[0].trim();
      remarks.push(beforeBracket || raw);
    }
  }

  return {
    orderId: null,
    time: timeM[1],
    pax: pax,
    price: null, // 待確認金額
    loc: loc || '',
    type: isReturn ? '送' : '接',
    remarks,
    date: dateM ? dateM[1] : null,
  };
}

// ════════════════════════════════════════
// 外車格式四/五：Tab分隔表格（平安鑫）
// ════════════════════════════════════════
function parseTableOrder(text) {
  if (!text.includes('\t')) return null;
  let cols = text.split('\t').map(c => c.trim());
  if (cols.length < 14) return null;

  // 若第一欄是空的（信用卡趟格式多一個空白欄），往後位移
  // 用「TRUE」欄位當錨點定位，因為它固定存在且獨特
  const trueIdx = cols.findIndex(c => c === 'TRUE');
  if (trueIdx === -1) return null;

  // 錨點前：找金額（往前找第一個含數字的非空欄位）
  let price = null;
  for (let i = trueIdx - 1; i >= 0; i--) {
    const c = cols[i];
    if (c && c.match(/\d/)) {
      const num = c.replace(/[^\d.]/g, '');
      if (num) { price = parseFloat(num); break; }
    }
  }
  // 錨點後：日期, 訂單編號, 送機/接機, 時間, 車型, 縣, 區, 地址, 目的地, 客戶姓名, 人數...
  const dateStr   = cols[trueIdx + 1];
  const orderId   = cols[trueIdx + 2];
  const typeRaw   = cols[trueIdx + 3];
  const time      = cols[trueIdx + 4];
  const county    = cols[trueIdx + 6];
  const district  = cols[trueIdx + 7];
  const address   = cols[trueIdx + 8];
  const paxRaw    = cols[trueIdx + 11];

  if (!time || !time.match(/\d{1,2}:\d{2}/)) return null;

  const pax = parseInt(paxRaw) || 1;
  const type = typeRaw.includes('接') ? '接' : '送';
  const addrFull = (county||'') + (district||'') + (address||'');
  const loc = parseAddr(addrFull) || ((county||'') + (district||'')).replace(/[市縣]/g,'').replace(/區$/,'');

  // 備注：找表格尾端括號內容，排除固定安全宣導語
  const remarks = [];
  const tailText = cols.slice(trueIdx + 12).join(' ');
  const noteM = tailText.match(/\(([^)]+)\)/);
  if (noteM) remarks.push(noteM[1]);

  return {
    orderId,
    time,
    pax,
    price,
    loc,
    type,
    remarks,
    date: dateStr,
  };
}

// ════════════════════════════════════════
// 外車格式一：xxx接機/送機（欄位與一般訂單相同，日期格式不同）
// 共用 extractType / extractLocation / extractPrice / detectRemarks
// 差異：日期可能是 2026/07/23 格式，時間需從航班編號抓
// ════════════════════════════════════════
function extractTimeV2(block) {
  // 先試原本邏輯
  const t1 = extractTime(block);
  if (t1) return parseClockValue(t1)?.time || null;
  // 【CX565】18:15 這種格式：時間在】後面
  const m = block.match(/【[^】]+】\s*(\d{1,2}:\d{2})/);
  if (m) return parseClockValue(m[1])?.time || null;
  const flightLine = block.match(/^\s*航班(?:編號|號碼)?\s*[：:][ \t]*([^\r\n]*)/m)?.[1] || '';
  const plain = flightLine.normalize('NFKC').match(/\b[A-Z]{1,3}\s*\d{1,5}[A-Z]?[ \t]+(\d{1,2}:\d{2})(?!\d)/i);
  if (plain) return parseClockValue(plain[1])?.time || null;
  return null;
}

function extractPriceV2(block) {
  return extractPrice(block);
}

function normalizeOrderText(text) {
  return String(text).replace(/\r\n/g, '\n')
    .replace(/[ \t]+(?=(?:出發日期|乘車人數|行李數量|航班編號|上車地點|中間點|下車地點|其他備註|聯絡人|電話|手機|結算價|結單價|司機資料)[：:])/g, '\n')
    .replace(/((?:接機|送機)(?:-[A-Z])?)[ \t]+([A-Z0-9]{6,15})(?=[ \t]*\n|[ \t]+出發日期)/g, '$1\n$2');
}

function parseOrders(text) {
  text = normalizeOrderText(text);
  // 先偵測特殊格式
  const transferOrder = parseTransferOrder(text);
  if (transferOrder) return [applyDerivedOrderFlags(transferOrder, text)];

  const driverReportOrder = parseDriverReportOrder(text);
  if (driverReportOrder) return [applyDerivedOrderFlags(driverReportOrder, text)];

  const tableOrder = parseTableOrder(text);
  if (tableOrder) return [applyDerivedOrderFlags(tableOrder, text)];

  // 一般訂單 / 外車格式一（共用邏輯）
  const blocks = splitBlocks(text);
  const results = [];
  const seen = new Set();
  blocks.forEach((b, blockIndex) => {
    const time  = extractTimeV2(b);
    const price = extractPriceV2(b);
    const orderId = extractOrderId(b);
    if (!time) return;
    const key = orderId || `${time}|${price}|${blockIndex}`;
    if (seen.has(key)) return;
    seen.add(key);
    const paxLine = b.match(/乘車人數[：:][ \t]*([^\r\n]*)/)?.[1]?.normalize('NFKC') || '';
    const mixedPax = paxLine.match(/^\s*(\d+)\s*大(?:人)?\s*[+、,]?\s*(\d+)\s*小(?:孩|人)?/);
    const paxM = paxLine.match(/^\s*(\d+(?:\s*[-~～〜]\s*\d+)?)/);
    const paxRaw = paxM ? paxM[1].replace(/[~～〜]/g, '-').replace(/\s/g, '') : '1';
    const pax = mixedPax ? Number(mixedPax[1]) + Number(mixedPax[2]) : paxRaw.includes('-') ? paxRaw : parseInt(paxRaw);
    const type = extractType(b);
    const loc  = extractLocation(b, type);
    const remarks = detectRemarks(b);
    const date = extractDate(b);
    const customerKey = extractCustomerKey(b, date, type);
    results.push(applyDerivedOrderFlags({ orderId, time, pax, price, loc, type, remarks, date, customerKey,
      ...(/自客單/.test(b) ? { isSelfCustomer: true } : {}),
      ...(/發哥單/.test(b) ? { isFageOrder: true } : {}) }, b));
  });
  return results;
}

function isSelfCustomerMessage(text) {
  return /^[\s"'“”「」【】]*自客單(?=$|[\s:：，,（）()「」【】"'“”\d]|客收|結算價|結單價|接機|送機)/.test(text);
}

function parseSelfCustomer(text, now = new Date()) {
  text = normalizeOrderText(text).normalize('NFKC');
  if (!isSelfCustomerMessage(text)) return null;
  const tail = text.replace(/^[^自]*自客單[ \t:：]*/, '');
  const date = tail.match(/出發日期[ \t]*:[ \t]*(\d{1,4}[-/]\d{1,2}(?:[-/]\d{1,2})?)/)?.[1] ||
    tail.match(/^\s*(\d{1,4}[-/]\d{1,2}(?:[-/]\d{1,2})?)(?=\s|$)/)?.[1];
  if ((/出發日期[ \t]*:/.test(tail) && !date) || (date && !normalizeDate(date))) return { error: true };
  const rawTime = extractTimeV2(text) || tail.match(/(?:^|\s)(\d{1,2}:\d{2})(?=\s|$)/)?.[1];
  const parsed = rawTime ? parseClockValue(rawTime) : null;
  if (rawTime && !parsed) return { error: true };
  const local = getBusinessDateParts(now);
  const type = /接機|送機|(?:上車地點|下車地點)\s*:[^\n]*(?:機場|桃機)/.test(tail) ? extractType(tail) : '';
  const effectiveDate = date || `${local.year}/${local.month}/${local.day}`;
  return applyDerivedOrderFlags({
    isSelfCustomer: true,
    orderId: extractOrderId(tail),
    date: effectiveDate,
    time: parsed?.time || `${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')}`,
    timeIsMessageTime: !parsed,
    pax: tail.match(/乘車人數\s*:\s*(\d+)/)?.[1] || null,
    price: extractPrice(tail),
    remarks: detectRemarks(tail),
    type,
    loc: type ? extractLocation(tail, type) : '',
    customerKey: type ? extractCustomerKey(tail, effectiveDate, type) : null,
  }, tail);
}

// 訂單文字同時包含「舉牌」與「自接」時，直接視為司機自接。
// 這項旗標會跟著訂單保存，簡表、月結、診斷與 Excel 都使用同一結果。
function applyDerivedOrderFlags(order, sourceText) {
  if (hasPlacardService(order) && /自\s*接/.test(String(sourceText).normalize('NFKC'))) {
    order.placardSelfPickup = true;
    order.placardSelfPickupType = '司機自接';
  }
  return order;
}

function parseClockValue(raw) {
  const value = String(raw || '').replace(':', '').padStart(4, '0');
  if (!/^\d{4}$/.test(value)) return null;
  const hour = Number(value.slice(0, 2));
  const minute = Number(value.slice(2));
  if (hour > 23 || minute > 59) return null;
  return { hour, minute, time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
}

function parseMinibusShift(text) {
  const normalized = String(text).normalize('NFKC').trim()
    .replace(/^(\d{1,2}\/\d{1,2})[ \t]*:\s*(?=\d|桃小巴)/, '$1 ')
    .replace(/^(\d{1,2}\/\d{1,2})[ \t]*\r?\n[ \t]*/, '$1 ')
    .replace(/[ \t]+/g, ' ');
  if (!normalized.includes('桃小巴')) return null;
  const hoursOnly = normalized.match(/^[ (]*(?:(\d{1,2}\/\d{1,2})\s+)?桃小巴\s*(\d{1,2}(?:\.\d{1,3})?)\s*小時[ )]*$/);
  if (hoursOnly) {
    const date = hoursOnly[1] ? normalizeDate(hoursOnly[1]) : null;
    const durationMinutes = Number(hoursOnly[2]) * 60;
    if ((hoursOnly[1] && !date) || durationMinutes <= 0 || durationMinutes > 1440)
      return { error: '桃小巴日期或工時無效，沒有儲存任何資料。' };
    return { isMinibus: true, date, time: '', durationMinutes,
      minibusHours: billableMinibusHours(durationMinutes),
      minibusPerformance: minibusPay(durationMinutes),
      minibusLabel: '桃小巴', key: `minibus|hours|${durationMinutes}` };
  }
  if (/出發日期|上車地點|下車地點/.test(normalized)) return null;
  const match = normalized.match(/^(?:(\d{1,2}\/\d{1,2})\s*)?(\d{1,2}:?\d{2})\s*[-~～—–至]\s*(\d{1,2}:?\d{2})\s*(桃小巴.*)$/);
  if (!match) return { error: '桃小巴格式無法辨識，請使用例如「1320-1520 桃小巴」或「11/8 0610-1410 桃小巴桃園區 一車」。' };
  const date = match[1] ? normalizeDate(match[1]) : null;
  const start = parseClockValue(match[2]);
  const end = parseClockValue(match[3]);
  if ((match[1] && !date) || !start || !end) return { error: '桃小巴日期或時間無效，沒有儲存任何資料。' };
  let durationMinutes = end.hour * 60 + end.minute - (start.hour * 60 + start.minute);
  if (durationMinutes < 0) durationMinutes += 24 * 60;
  if (durationMinutes <= 0 || durationMinutes > 24 * 60) return { error: '桃小巴工時必須大於0且不可超過24小時。' };
  const performance = minibusPay(durationMinutes);
  return {
    isMinibus: true,
    date,
    time: start.time,
    endTime: end.time,
    durationMinutes,
    minibusHours: billableMinibusHours(durationMinutes),
    minibusPerformance: performance,
    minibusLabel: match[4].trim(),
    key: `minibus|${start.time}`,
  };
}

function parsePlaceholder(text) {
  const normalized = String(text).normalize('NFKC').trim();
  const m = normalized.match(/^(取消)?\s*(?:(\d{1,2}\/\d{1,2})\s+)?(?:補\s*(\d{1,4}(?::\d{2})?)|(\d{1,4}(?::\d{2})?)\s*補)\s*(?:的)?\s*(送|接)?(?:機)?$/);
  if (!m) return null;
  const raw = m[3] || m[4];
  let hour, minute;
  if (raw.includes(':')) [hour, minute] = raw.split(':').map(Number);
  else if (raw.length > 2) { hour = Number(raw.slice(0,-2)); minute = Number(raw.slice(-2)); }
  else { hour = Number(raw); minute = 0; }
  if (hour > 23 || minute > 59 || (m[2] && !normalizeDate(m[2]))) return { error: '補單日期或時間無效' };
  const type = m[5] || '送';
  const time = `${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}`;
  const hourOnly = !raw.includes(':') && raw.length <= 2;
  return { remove: Boolean(m[1]), date: m[2] ? normalizeDate(m[2]) : null, hour, hourOnly, type, time,
    key: `placeholder|${time}|${type}`, display: `補${minute ? time : String(hour).padStart(2, '0')}${type}` };
}

function toMin(t) { if (!t) return 1440; const [h,m]=t.split(':').map(Number); return h*60+m; }
function fmtP(p) { return String(Number(p.toFixed(2))); }

function getCustomerCollectionTotal(order) {
  return (order?.remarks || []).reduce((sum, remark) => {
    const match = String(remark).match(/^客收\s*([\d,]+(?:\.\d+)?)/);
    return sum + (match ? Number(match[1].replace(/,/g, '')) : 0);
  }, 0);
}

function hasPlacardService(order) {
  return (order?.remarks || []).some(remark => String(remark) === '舉牌');
}

function isPlacardSelfPickup(order) {
  return hasPlacardService(order) && order?.placardSelfPickup === true;
}

function getPlacardDeduction(order) {
  return hasPlacardService(order) && !isPlacardSelfPickup(order) ? PLACARD_SERVICE_FEE : 0;
}

function getMinibusPerformance(order) {
  return order?.isMinibus ? minibusPay(Number(order.durationMinutes) || 0) : 0;
}

function billableMinibusHours(minutes) {
  return Math.ceil((Number(minutes) || 0) / 60);
}

function minibusPay(minutes) {
  return Math.round(billableMinibusHours(minutes) * MINIBUS_PER_THREE_HOURS / 3 * 100) / 100;
}

const billableMinibusMinutes = order => billableMinibusHours(order.durationMinutes) * 60;

function formatHoursFromMinutes(minutes) {
  return `${billableMinibusHours(minutes)}小時`;
}

const minibusTime = order => order.time ? `${order.time}–${order.endTime}` : '未指定時段';

// 簡表與會計報表只顯示會影響現場作業或金額的標準欄位。
// 禁煙提醒、LINE ID、姓名、電話及其他自由文字不放進簡表，避免畫面雜亂與個資外露。
function getOperationalRemarks(order) {
  const allowed = new Set(['舉牌', '安椅', '增高墊']);
  return [...new Set((order?.remarks || []).filter(remark => allowed.has(String(remark))))];
}

function getSummaryLineRemarks(order) {
  const customerRemarks = (order?.remarks || []).filter(remark => /^客收\s*[\d,]+(?:\.\d+)?$/.test(String(remark)));
  const operational = getOperationalRemarks(order).map(remark =>
    remark === '舉牌' && isPlacardSelfPickup(order) ? '舉牌*' : remark);
  return [...new Set([...operational, ...(order?.isFageOrder ? ['發哥單'] : []), ...customerRemarks])];
}

function buildSummary(groupId, date, orders, options = {}) {
  const stored = Object.values(orders).filter(o => o !== null);
  const formalOrders = stored.filter(order => !order.isPlaceholder && !order.isShuttle && !order.isMinibus);
  // 舊版若已同時留下補單與正式單，查詢簡表時也立即隱藏已被正式單取代的補單。
  const active = stored.filter(order => !order.isPlaceholder ||
    !formalOrders.some(formalOrder => placeholderMatchesOrder(order, formalOrder)));
  if (!active.length) return null;
  active.sort((a,b) => toMin(a.time) - toMin(b.time));

  let customerCollectionTotal = 0;
  let placardDeductionTotal = 0;
  let placardDeductionCount = 0;
  let placardSelfPickupCount = 0;
  let minibusMinutesTotal = 0;
  let minibusPerformanceTotal = 0;
  const otherCount = {};
  active.forEach(o => {
    if (o.isMinibus) {
      minibusMinutesTotal += billableMinibusMinutes(o);
      minibusPerformanceTotal += getMinibusPerformance(o);
      return;
    }
    if (o.isPlaceholder || o.isShuttle) return;
    getOperationalRemarks(o).forEach(r => {
      otherCount[r] = (otherCount[r]||0) + 1;
    });
    customerCollectionTotal += getCustomerCollectionTotal(o);
    const deduction = getPlacardDeduction(o);
    placardDeductionTotal += deduction;
    if (deduction > 0) placardDeductionCount++;
    if (isPlacardSelfPickup(o)) placardSelfPickupCount++;
  });

  let total = 0;
  let hasUnconfirmed = false;
  const lines = [date + (options.forceUpdated || hasChanges[groupId]?.[date] ? '（更新）' : '')];
  active.forEach((o, i) => {
    // 補單佔位
    if (o.isPlaceholder) {
      lines.push(`${i+1}。${o.display}`);
      return;
    }
    // 交通車
    if (o.isShuttle) {
      lines.push(`${i+1}。${o.time}，${o.display}`);
      return;
    }
    if (o.isMinibus) {
      lines.push(`${i+1}。${minibusTime(o)}，${o.minibusLabel || '桃小巴'}，${formatHoursFromMinutes(o.durationMinutes)}，業績${fmtP(getMinibusPerformance(o))}`);
      return;
    }

    const orderCustomerCollection = getCustomerCollectionTotal(o);
    const hasSettlementPrice = typeof o.price === 'number';
    const priceStr = hasSettlementPrice
      ? fmtP(o.price)
      : (orderCustomerCollection > 0 ? '客收計價' : '待確認金額');
    if (!hasSettlementPrice && orderCustomerCollection <= 0) hasUnconfirmed = true;
    else if (hasSettlementPrice) total += o.price;

    const visibleRemarks = getSummaryLineRemarks(o);
    const rStr = visibleRemarks.length ? visibleRemarks.join('、')+'，' : '';

    const locStr = formatOrderLocation(o);
    if (o.isSelfCustomer) {
      lines.push(`${i+1}。${o.time}${o.timeIsMessageTime ? '（登記時間）' : ''}，${o.type ? '自客單，' : ''}${locStr}，${rStr}${o.pax ?? '人數待補'}${o.pax ? '人' : ''}，${priceStr}`);
      return;
    }

    lines.push(`${i+1}。${o.time}，${locStr}，${rStr}${o.pax}${typeof o.pax === 'string' && o.pax.includes('人') ? '' : '人'}，${priceStr}`);
  });
  const airportPerformanceTotal = total + customerCollectionTotal - placardDeductionTotal;
  const performanceTotal = airportPerformanceTotal + minibusPerformanceTotal;
  const pendingSuffix = hasUnconfirmed ? '+待確認' : '';
  lines.push(`結算價合計：${fmtP(total)}${pendingSuffix}`);
  lines.push(`客收合計：${fmtP(customerCollectionTotal)}`);
  if (placardDeductionTotal > 0) {
    lines.push(`舉牌服務扣款：${fmtP(placardDeductionTotal)}（${placardDeductionCount}筆）`);
  }
  if (active.some(order => order.isMinibus)) {
    lines.push(`機場接送業績合計：${fmtP(airportPerformanceTotal)}${pendingSuffix}`);
    lines.push(`桃小巴時數合計：${formatHoursFromMinutes(minibusMinutesTotal)}`);
    lines.push(`桃小巴業績合計：${fmtP(minibusPerformanceTotal)}`);
  }
  lines.push(`業績合計：${fmtP(performanceTotal)}${pendingSuffix}`);
  if (placardSelfPickupCount > 0) lines.push('*：客上自接／司機自接，本筆不扣舉牌服務費');
  const otherParts = [];
  Object.entries(otherCount).forEach(([k,v]) => otherParts.push(k+'*'+v));
  if (otherParts.length) lines.push(`其他備註統計：${otherParts.join('、')}`);
  return lines.join('\n');
}

// ════════════════════════════════════════
// LINE API
// ════════════════════════════════════════
function toLineMessages(text) {
  const maxLength = 4900; // LINE 單則文字上限 5000，預留安全空間
  const chunks = [];
  let current = '';
  for (const line of String(text).split('\n')) {
    const next = current ? `${current}\n${line}` : line;
    if (next.length <= maxLength) {
      current = next;
      continue;
    }
    if (current) chunks.push(current);
    current = line;
    while (current.length > maxLength) {
      chunks.push(current.slice(0, maxLength));
      current = current.slice(maxLength);
    }
  }
  if (current) chunks.push(current);
  if (chunks.length <= 5) return chunks.map(chunk => ({ type: 'text', text: chunk }));
  return [
    ...chunks.slice(0, 4).map(chunk => ({ type: 'text', text: chunk })),
    { type: 'text', text: `${chunks[4].slice(0, 4800)}\n（內容過長，後續資料已省略，請分日期查詢）` },
  ];
}

async function pushMessage(groupId, text, retryKey = null) {
  await axios.post('https://api.line.me/v2/bot/message/push', {
    to: groupId,
    messages: toLineMessages(text)
  }, {
    headers: { 'Authorization': `Bearer ${CHANNEL_ACCESS_TOKEN}`, ...(retryKey ? { 'X-Line-Retry-Key': retryKey } : {}) },
    timeout: 8000,
  });
}

async function replyMessage(replyToken, text) {
  await axios.post('https://api.line.me/v2/bot/message/reply', {
    replyToken,
    messages: toLineMessages(text)
  }, {
    headers: { 'Authorization': `Bearer ${CHANNEL_ACCESS_TOKEN}` },
    timeout: 8000,
  });
}

// 尋找訂單所在日期：先精準比對key，找不到再用「去除所有空白後比對」寬鬆比對，
// 避免因為訂單編號夾帶不可見字元或空白差異導致完全比對失敗
async function findOrderDate(groupId, orderId) {
  const normalizedTarget = orderId.replace(/\s/g, '');
  const groupOrders = dailyOrders[groupId] || {};
  for (const date of Object.keys(groupOrders)) {
    if (groupOrders[date][orderId] !== undefined && groupOrders[date][orderId] !== null) {
      return { date, key: orderId };
    }
  }
  // 寬鬆比對：去除空白後比較
  for (const date of Object.keys(groupOrders)) {
    for (const key of Object.keys(groupOrders[date])) {
      if (groupOrders[date][key] === null) continue;
      if (key.replace(/\s/g, '') === normalizedTarget) {
        return { date, key };
      }
    }
  }

  // Render 重新部署後記憶體會清空，改從 MongoDB 找回同群組的訂單。
  if (ordersCollection) {
    try {
      const record = await ordersCollection.findOne({
        groupId,
        cancelled: false,
        $or: [{ key: orderId }, { orderId }],
      }, { sort: { updatedAt: -1 } });
      if (record) {
        const date = normalizeDate(record.date);
        if (!date) return null;
        const orders = getDateOrders(groupId, date, true);
        orders[record.key] = record;
        return { date, key: record.key };
      }
    } catch (err) {
      console.error('MongoDB 訂單查找失敗:', err.message);
      throw err;
    }
  }
  return null;
}

// 5分鐘後發簡表
function scheduleFlush(groupId, date, serviceYear = getBusinessDateParts().year) {
  const key = groupId + '|' + serviceYear + '/' + date;
  if (pendingTimers[key]) clearTimeout(pendingTimers[key]);
  pendingTimers[key] = setTimeout(async () => {
    delete pendingTimers[key];
    const orders = await refreshDateOrdersFromMongo(groupId, date, serviceYear, true).catch(() => null);
    if (!orders) return;
    const summary = buildSummary(groupId, date, orders) || `${date}（更新）\n目前無有效訂單\n結算價合計：0\n客收合計：0\n業績合計：0`;
    try {
      await pushMessage(groupId, summary);
    } catch (err) {
      console.error('LINE 定時簡表推送失敗:', err.response?.data || err.message);
    }
  }, 5 * 60 * 1000); // 5分鐘
}

// 測試模式使用 replyToken 即時回覆，不消耗 LINE 每月 Push 訊息額度。
// 正式模式則維持原本的 5 分鐘彙整後 Push。
async function sendOrScheduleSummary(replyToken, groupId, date, serviceYear = getBusinessDateParts().year) {
  if (!TEST_MODE) {
    scheduleFlush(groupId, date, serviceYear);
    return;
  }

  const orders = await refreshDateOrdersFromMongo(groupId, date, serviceYear, true).catch(() => null);
  if (!orders) return replyMessage(replyToken, '訂單已儲存，但完整簡表暫時無法讀取，請稍後重新查詢簡表。');
  const summary = buildSummary(groupId, date, orders) || `${date}（更新）\n目前無有效訂單\n結算價合計：0\n客收合計：0\n業績合計：0`;
  await replyMessage(replyToken, summary);
}

function buildCommandHelp() {
  const currentYear = getBusinessDateParts().year;
  return [
    `機場接送 Bot 指令（版本 ${BOT_VERSION}）`, '',
    '【查詢】', '測試：確認 Bot 與版本', '指令／說明：顯示本說明',
    '簡表：最近服務日簡表', '簡表 10/27：指定日期簡表',
    `簡表 ${currentYear}/10/27：指定年份與日期簡表`,
    '群組診斷 10/27：只讀診斷，不修改資料',
    `群組診斷 ${currentYear}/10/27：指定年份診斷`, '',
    '【月結】', '月結：當月報表', '月結 10月：今年指定月份',
    `月結 ${currentYear}/10：指定年份與月份`, '月結 Excel：當月 Excel',
    '月結 10月 Excel：今年指定月份 Excel',
    `月結 ${currentYear}/10 Excel：指定年份與月份 Excel`, '',
    '【訂單異動；ABC12345 請換成實際編號】',
    'ABC12345 取消', 'ABC12345 收回', 'ABC12345 拉回', 'ABC12345 改派', 'ABC12345 拉回改派',
    '多筆編號可逐行輸入，最後一行輸入「以上取消」等動作', '',
    '【舉牌自接】', '舉牌訂單文字含「自接」，或回覆原始舉牌訂單輸入含「自接」的文字',
    '簡表會顯示舉牌*，本筆不扣100元', '',
    '【補單】', '補04接／補12送／補0430送／0430補接', '11/7 22補：指定日期補單',
    '正式訂單補入同一時間與方向後，補單會自動被取代', '',
    '【桃小巴】', '1320-1520桃小巴', '11/8 0610-1410 桃小巴桃園區 一車',
    '桃小巴2.8小時：也可直接登記時數。每班時數無條件進位；每3小時業績2000元',
    '在 LINE 收回原派班訊息，該班次及業績會一併取消', '',
    '【自客單】', '自客單／自客單 客收1000／自客單 結算價1000',
    '分開補金額時，請回覆原自客單，再輸入「客收1000」或「結算價1000」', '',
    '直接貼完整訂單不需要另外輸入指令。所有查詢與異動只作用於目前群組。',
  ].join('\n');
}

// ════════════════════════════════════════
// Webhook
// ════════════════════════════════════════
app.use(express.json({
  limit: '512kb',
  inflate: false,
  verify: (req, res, buf) => { req.rawBody = buf; }
}));

function verifySignature(req) {
  const sig = req.headers['x-line-signature'];
  if (!sig || !req.rawBody) return false;

  const expected = crypto
    .createHmac('sha256', CHANNEL_SECRET)
    .update(req.rawBody)
    .digest();
  const received = Buffer.from(sig, 'base64');

  return received.length === expected.length &&
    crypto.timingSafeEqual(received, expected);
}

// 每分鐘檢查是否到23:50；記錄當天是否已執行，避免同一分鐘重複推送
let lastScheduledDate = '';
async function runDailyScheduler(now = new Date()) {
  if (TEST_MODE) return; // 測試模式全面停用 Push，避免消耗每月額度
  const businessNow = getBusinessDateParts(now);
  const dateStr = `${businessNow.month}/${businessNow.day}`;
  if (businessNow.hour === 23 && businessNow.minute === 50 && lastScheduledDate !== dateStr) {
    lastScheduledDate = dateStr;
    // 發當天有異動的簡表
    for (const groupId of Object.keys(groupIds)) {
      if (hasChanges[groupId]?.[dateStr] && dailyOrders[groupId]?.[dateStr]) {
        const summary = buildSummary(groupId, dateStr, dailyOrders[groupId][dateStr]);
        if (summary) {
          try {
            await pushMessage(groupId, summary);
          } catch (err) {
            console.error('LINE 每日更新推送失敗:', err.response?.data || err.message);
          }
        }
      }
    }
  }
}

if (!IS_TEST_RUNTIME) {
  setInterval(() => runDailyScheduler().catch(err => {
    console.error('每日排程執行失敗:', err.message);
  }), 60 * 1000);
}

// 記錄群組ID
const groupIds = {};
const sourceQueues = new Map();

async function acquireSourceQueue(sourceId) {
  const previous = (sourceQueues.get(sourceId) || Promise.resolve()).catch(() => {});
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const tail = previous.then(() => gate);
  sourceQueues.set(sourceId, tail);
  await previous;
  return () => {
    releaseGate();
    if (sourceQueues.get(sourceId) === tail) sourceQueues.delete(sourceId);
  };
}

app.post('/webhook', async (req, res) => {
  if (!verifySignature(req)) return res.status(403).send('Forbidden');
  try {
    const events = req.body.events || [];
    for (const event of events) {
    const sourceId = event.source?.groupId || event.source?.roomId || event.source?.userId;
    if (!sourceId) continue;

    // 客服在 LINE 收回原訂單訊息時，立即依原訊息 ID 將該訂單標記取消。
    if (event.type === 'unsend') {
      const releaseSourceQueue = await acquireSourceQueue(sourceId);
      try {
        groupIds[sourceId] = true;
        await handleLineUnsend(sourceId, event.unsend?.messageId);
        await notifyLineUnsend(sourceId, event.unsend?.messageId);
      } finally {
        releaseSourceQueue();
      }
      continue;
    }

    if (event.type !== 'message' || event.message.type !== 'text') continue;

    const rawText = event.message.text.trim();
    // 移除零寬字元、BOM等不可見字元，避免破壞正則比對（常見於手機輸入法/轉發訊息）
    const text = rawText.replace(/[\u200B-\u200D\uFEFF\u00A0]/g, (ch) => ch === '\u00A0' ? ' ' : '');
    const auditContext = {
      senderId: event.source.userId,
      conversationType: event.source.type || (event.source.groupId ? 'group' : event.source.roomId ? 'room' : 'user'),
      messageId: event.message.id,
      isRedelivery: event.deliveryContext?.isRedelivery === true,
      eventTimestamp: Number(event.timestamp) || null,
    };
    const releaseSourceQueue = await acquireSourceQueue(sourceId);
    try {
      groupIds[sourceId] = true;

    // ── 測試指令：使用 Reply API，不計入每月 Push 訊息額度 ──
    if (text === '測試') {
      await replyMessage(event.replyToken, `BOT 測試成功 ✅\n版本：${BOT_VERSION}`);
      continue;
    }

    if (/^(?:指令|說明|help)$/i.test(text)) {
      await replyMessage(event.replyToken, buildCommandHelp());
      continue;
    }

    // 司機必須「回覆原始訂單訊息」再輸入以下文字，quotedMessageId 才能精準對應訂單。
    const containsSelfPickup = /自\s*接/.test(text.normalize('NFKC'));
    const selfPickupCommandOnly = /^(?:(?:客上|司機)\s*)?自\s*接(?:\s*(?:這筆|此單|此筆))?$/.test(text.normalize('NFKC'));
    const containsOrderFields = /出發日期|上車地點|下車地點|結(?:算|單)價|客收/.test(text);
    if ((event.message.quotedMessageId && containsSelfPickup && !containsOrderFields) || selfPickupCommandOnly) {
      const selfPickupType = /客上\s*自\s*接/.test(text.normalize('NFKC')) ? '客上自接' : '司機自接';
      const quotedMessageId = event.message.quotedMessageId;
      if (!quotedMessageId) {
        await replyMessage(event.replyToken, '標記失敗：請使用 LINE「回覆」原始舉牌訂單，再輸入「客上自接」或「司機自接」。');
        continue;
      }
      if (!ordersCollection) {
        await replyMessage(event.replyToken, '標記失敗：資料庫目前未連線，沒有修改任何資料。');
        continue;
      }
      const quotedRecords = dedupeOrderRecords(await ordersCollection.find({
        groupId: sourceId,
        lineMessageId: String(quotedMessageId),
        cancelled: false,
      }).toArray());
      const placardRecords = quotedRecords.filter(hasPlacardService);
      if (!placardRecords.length) {
        await replyMessage(event.replyToken, '標記停止：找不到這則回覆所對應的有效舉牌訂單，沒有修改任何資料。請確認回覆的是原始訂單。');
        continue;
      }
      const markedAt = new Date();
      const result = await ordersCollection.updateMany({
        groupId: sourceId,
        lineMessageId: String(quotedMessageId),
        remarks: '舉牌',
        cancelled: false,
      }, { $set: {
        placardSelfPickup: true,
        placardSelfPickupType: selfPickupType,
        placardSelfPickupBy: anonymizeId(event.source.userId),
        placardSelfPickupMessageId: String(event.message.id),
        placardSelfPickupAt: markedAt,
        updatedAt: markedAt,
      } });
      if (result?.acknowledged === false) {
        await replyMessage(event.replyToken, '標記失敗：資料庫未確認寫入，本次沒有回覆成功簡表。');
        continue;
      }
      const affectedDates = new Set(placardRecords.map(record => normalizeDate(record.date)).filter(Boolean));
      for (const [date, dateOrders] of Object.entries(dailyOrders[sourceId] || {})) {
        let changed = false;
        for (const order of Object.values(dateOrders)) {
          if (order?.lineMessageId === String(quotedMessageId) && hasPlacardService(order)) {
            order.placardSelfPickup = true;
            order.placardSelfPickupType = selfPickupType;
            changed = true;
          }
        }
        if (changed) affectedDates.add(date);
      }
      const reports = [`已標記「${selfPickupType}」：舉牌保留為「舉牌*」，本筆不扣100元。`];
      for (const record of placardRecords) {
        const date = normalizeDate(record.date);
        if (date) setChanged(sourceId, date);
      }
      for (const date of affectedDates) {
        const serviceYear = Number(placardRecords.find(record => normalizeDate(record.date) === date)?.serviceYear)
          || getBusinessDateParts().year;
        const orders = await refreshDateOrdersFromMongo(sourceId, date, serviceYear);
        reports.push(buildSummary(sourceId, date, orders || {}, { forceUpdated: true }) || `${date}（更新）\n目前無有效訂單\n結算價合計：0\n客收合計：0\n業績合計：0`);
      }
      await replyMessage(event.replyToken, reports.join('\n\n'));
      continue;
    }

    // 只讀診斷：可指定服務日，例如「群組診斷 9/10」。
    // 不新增、不取消、不修改任何訂單。
    const diagnosticMatch = text.match(/^群組診斷(?:\s*(\d{4}[\/-]\d{1,2}[\/-]\d{1,2}|\d{1,2}\/\d{1,2}))?$/);
    if (diagnosticMatch) {
      const report = await buildGroupDiagnostic(sourceId, auditContext, new Date(), diagnosticMatch[1] || null);
      await replyMessage(event.replyToken, report);
      continue;
    }

    // 手動簡表：只讀取目前群組，可指定服務日，例如「簡表 9/10」。
    const summaryMatch = text.match(/^簡表(?:\s*(\d{4}[\/-]\d{1,2}[\/-]\d{1,2}|\d{1,2}\/\d{1,2}))?$/);
    if (summaryMatch) {
      const report = await buildRequestedSummary(sourceId, summaryMatch[1] || null, new Date());
      await replyMessage(event.replyToken, report);
      continue;
    }

    if (/^修復\s*已確認舊資料$/.test(text)) {
      await replyMessage(event.replyToken, '此一次性修復指令已完成並退役，沒有修改任何資料。請改用「群組診斷 日期」檢查目前資料。');
      continue;
    }

    // 僅處理已核對過的 9/11 舊資料；完整結果會在同一則回覆中再次驗證。
    if (/^修復\s*9\/11\s*自客單$/.test(text)) {
      await replyMessage(event.replyToken, '此一次性修復指令已完成並退役，沒有修改任何資料。請改用「群組診斷 日期」檢查目前資料。');
      continue;
    }

    // 舊式日期修正指令全面停用。修正前必須先執行當下台灣日期的只讀診斷，
    // 再由管理者確認實際正確訂單，避免把其他群組或合法訂單誤取消。
    if (/^修正\s*\d{1,2}\/\d{1,2}$/.test(text)) {
      await replyMessage(event.replyToken,
        `安全保護：舊式「${text}」指令已停用，沒有修改任何資料。\n請先輸入「群組診斷」。`
      );
      continue;
    }

    const yearMonthCmd = parseYearMonthCommand(text);
    if (yearMonthCmd) {
      if (yearMonthCmd.error) {
        await replyMessage(event.replyToken, `年月無效，請使用例如「月結 ${getBusinessDateParts().year}/10」或「月結 ${getBusinessDateParts().year}/10 Excel」。`);
        continue;
      }
      const report = await buildMonthlyReport(sourceId, yearMonthCmd.month, yearMonthCmd.year);
      if (!yearMonthCmd.excel || /尚無有效訂單|無法使用|發生錯誤/.test(report)) {
        await replyMessage(event.replyToken, report);
        continue;
      }
      const url = createMonthlyExcelDownloadUrl(sourceId, yearMonthCmd.year, yearMonthCmd.month);
      await replyMessage(event.replyToken, `${report}\n\nExcel下載（24小時有效）：\n${url}`);
      continue;
    }

    // 月結 Excel：回覆一個限時下載連結，點開時才即時產生該群組報表。
    const excelMonthCmd = parseMonthlyExcelCommand(text);
    if (excelMonthCmd !== null) {
      if (excelMonthCmd === -1) {
        await replyMessage(event.replyToken, '月份無效，請使用例如「月結 9月 Excel」。');
        continue;
      }
      const year = getBusinessDateParts().year;
      const report = await buildMonthlyReport(sourceId, excelMonthCmd, year);
      if (/尚無有效訂單|無法使用|發生錯誤/.test(report)) {
        await replyMessage(event.replyToken, report);
        continue;
      }
      const url = createMonthlyExcelDownloadUrl(sourceId, year, excelMonthCmd);
      await replyMessage(event.replyToken, `${report}\n\nExcel下載（24小時有效）：\n${url}`);
      continue;
    }

    // ── 0. 月結查詢：「月結」或「月結 8月」──
    const monthCmd = parseMonthCommand(text);
    if (monthCmd !== null) {
      const report = await buildMonthlyReport(sourceId, monthCmd);
      await replyMessage(event.replyToken, report);
      continue;
    }

    // 桃小巴班次：支援「1320-1520桃小巴」及「11/8 0610-1410 桃小巴桃園區 一車」。
    const minibus = parseMinibusShift(text);
    if (minibus) {
      if (minibus.error) { await replyMessage(event.replyToken, minibus.error); continue; }
      let date = minibus.date || lastActiveDate[sourceId];
      if (!date && ordersCollection) {
        const latest = await ordersCollection.find({ groupId: sourceId, cancelled: false }).sort({ updatedAt: -1 }).limit(1).toArray();
        date = latest[0]?.date;
      }
      date = normalizeDate(date) || getTodayStr();
      const order = {
        ...minibus,
        date,
        lineMessageId: String(event.message.id),
      };
      const saved = await saveOrderToMongo(sourceId, date, minibus.key, order, auditContext);
      if (saved !== true) {
        await replyMessage(event.replyToken, '桃小巴班次儲存失敗，沒有回覆成功簡表；請稍後安全重貼。');
        continue;
      }
      getDateOrders(sourceId, date, true)[minibus.key] = order;
      lastActiveDate[sourceId] = date;
      setChanged(sourceId, date);
      await sendOrScheduleSummary(event.replyToken, sourceId, date, extractServiceYear(order.date, auditContext.eventTimestamp));
      continue;
    }

    const placeholder = parsePlaceholder(text);
    if (placeholder) {
      if (placeholder.error) { await replyMessage(event.replyToken, placeholder.error); continue; }
      let date = placeholder.date || lastActiveDate[sourceId];
      if (!date && ordersCollection) {
        const latest = await ordersCollection.find({ groupId: sourceId, cancelled: false }).sort({ updatedAt: -1 }).limit(1).toArray();
        date = latest[0]?.date;
      }
      date = normalizeDate(date) || getTodayStr();
      if (!placeholder.remove) {
        const currentOrders = await refreshDateOrdersFromMongo(sourceId, date);
        const placeholderCandidate = { isPlaceholder: true, ...placeholder };
        const alreadyFilled = Object.values(currentOrders || {}).some(order => order && !order.isPlaceholder &&
          !order.isShuttle && !order.isMinibus && placeholderMatchesOrder(placeholderCandidate, order));
        if (alreadyFilled) {
          const summary = buildSummary(sourceId, date, currentOrders || {}, { forceUpdated: true });
          await replyMessage(event.replyToken, `該時段已有正式訂單，未新增重複補單。\n\n${summary}`);
          continue;
        }
      }
      const order = { isPlaceholder: true, persistedPlaceholder: true, date, hour: placeholder.hour,
        hourOnly: placeholder.hourOnly, type: placeholder.type, time: placeholder.time,
        display: placeholder.display, lineMessageId: String(event.message.id) };
      const saved = placeholder.remove
        ? await markOrderCancelledInMongo(sourceId, date, placeholder.key, '取消補單')
        : await saveOrderToMongo(sourceId, date, placeholder.key, order, auditContext);
      if (saved !== true) { await replyMessage(event.replyToken, '補單儲存失敗，請稍後重試。'); continue; }
      getDateOrders(sourceId, date, true)[placeholder.key] = placeholder.remove ? null : order;
      lastActiveDate[sourceId] = date;
      setChanged(sourceId, date);
      await sendOrScheduleSummary(event.replyToken, sourceId, date);
      continue;
    }

    const withdrawal = parseDispatchAction(text);
    if (withdrawal) {
      if (withdrawal.error) {
        await replyMessage(event.replyToken, `處理停止：${withdrawal.error} 沒有變更任何資料。`);
        continue;
      }
      const { action } = withdrawal;
      const orderIds = withdrawal.orderIds || [withdrawal.orderId];
      const completed = [];
      const failed = [];
      const affectedDates = new Set();
      for (const orderId of orderIds) {
        try {
          const found = await findOrderDate(sourceId, orderId);
          const dates = new Set(found ? [found.date] : []);
          // 也收集重啟前或舊版留下的其他日期，讓每個受影響簡表都能更新。
          if (ordersCollection?.find) {
            const records = await ordersCollection.find({ groupId: sourceId, key: orderId, cancelled: false }).toArray();
            for (const record of records) {
              const date = normalizeDate(record.date);
              if (date) dates.add(date);
            }
          }
          const reason = `客服${action}`;
          const cancelled = (!found && !dates.size) || await markOrderCancelledInMongo(sourceId, found?.date, found?.key || orderId, reason, auditContext.eventTimestamp);
          const blocked = cancelled && await blockOrderReactivation(sourceId, orderId, reason, auditContext);
          if (!blocked) { failed.push(orderId); continue; }
          for (const [date, orders] of Object.entries(dailyOrders[sourceId] || {})) {
            for (const [key, order] of Object.entries(orders)) {
              if (key.toUpperCase() === orderId || String(order?.orderId || '').toUpperCase() === orderId) {
                orders[key] = null;
                dates.add(date);
              }
            }
          }
          for (const date of dates) { setChanged(sourceId, date); affectedDates.add(date); }
          completed.push(orderId);
        } catch (err) {
          console.error('批次撤回處理失敗:', orderId, err.message);
          failed.push(orderId);
        }
      }
      // 單筆與批次均只使用一次 replyToken；各日期簡表合併回覆。
      const reports = [];
      if (orderIds.length > 1) reports.push(`批次${action}：完成 ${completed.length} 筆，失敗 ${failed.length} 筆。`);
      if (completed.length && (orderIds.length > 1 || !affectedDates.size)) {
        reports.push(`${completed.join('、')} 已標記為${action}，舊訊息重送不會恢復；需要重新派單時請重新傳送完整訂單。`);
      }
      if (failed.length) reports.push(`處理失敗／尚未確認完成：${failed.join('、')}。請查詢簡表確認後重試。`);
      for (const date of affectedDates) {
        if (!TEST_MODE) { scheduleFlush(sourceId, date); continue; }
        const orders = await refreshDateOrdersFromMongo(sourceId, date);
        reports.push(buildSummary(sourceId, date, orders || {}) || `${date}（更新）\n目前無有效訂單\n結算價合計：0\n客收合計：0\n業績合計：0`);
      }
      if (reports.length) await replyMessage(event.replyToken, reports.join('\n\n'));
      continue;
    }

    // ── 3. 改派：「XXX 改派」+ 新訂單內容 ──
    const reassignM = text.match(/^([A-Z0-9]{6,15})[ \t]*改派[ \t]*(?:\r?\n|$)/i);
    if (reassignM) {
      const oldId = reassignM[1];
      const newOrders = parseOrders(text);
      // 必須先確認新訂單完整可辨識，才取消舊訂單，避免改派訊息格式錯誤造成原單遺失。
      if (!newOrders.length || newOrders.some(order => !normalizeDate(order.date))) {
        await replyMessage(event.replyToken, `改派停止：無法辨識新訂單內容，舊訂單 ${oldId} 未變更。`);
        continue;
      }
      const found = await findOrderDate(sourceId, oldId);
      if (!found) {
        await replyMessage(event.replyToken, `改派停止：找不到舊訂單 ${oldId}，沒有變更任何資料。`);
        continue;
      }
      const stagedOrders = [];
      let writeFailed = false;
      const suppressedOrders = [];
      for (const [orderIndex, o] of newOrders.entries()) {
        const date = normalizeDate(o.date);
        o.lineMessageId = String(event.message.id);
        const key = await resolveOrderStorageKey(sourceId, date, o, event.message.id, orderIndex, auditContext);
        const saved = await saveOrderToMongo(sourceId, date, key, o, auditContext);
        if (saved === 'suppressed') suppressedOrders.push(key);
        else if (!saved) writeFailed = true;
        else stagedOrders.push({ o, date, key });
      }
      if (suppressedOrders.length) {
        await replyMessage(event.replyToken,
          `改派停止：新訂單 ${suppressedOrders.join('、')} 已被標記為拉回、改派或收回，不會重新加入簡表。`);
        continue;
      }
      if (writeFailed) {
        await replyMessage(event.replyToken,
          `改派停止：新訂單無法完整寫入資料庫，舊訂單 ${oldId} 保留。\n請勿重複操作，先聯繫管理員查看 Render Logs。`);
        continue;
      }
      for (const { o, date, key } of stagedOrders) {
        getDateOrders(sourceId, date, true)[key] = o;
        await clearMatchingPlaceholder(sourceId, date, o, extractServiceYear(o.date, auditContext.eventTimestamp));
        setChanged(sourceId, date);
      }
      const replacementKeys = new Set(stagedOrders.map(item => `${item.date}|${item.key}`));
      if (!replacementKeys.has(`${found.date}|${found.key}`)) {
        getDateOrders(sourceId, found.date, true)[found.key] = null;
        setChanged(sourceId, found.date);
        await markOrderCancelledInMongo(sourceId, found.date, found.key, '改派原單');
        await blockOrderReactivation(sourceId, found.key, '改派原單', auditContext);
      }
      const date = normalizeDate(newOrders[0]?.date);
      await sendOrScheduleSummary(event.replyToken, sourceId, date, extractServiceYear(newOrders[0]?.date, auditContext.eventTimestamp));
      continue;
    }

    // ── 5. 航班通知（忽略，不影響簡表）──
    if (text.match(/([A-Z0-9]{6,15})\s*航班/) || text.match(/航班預計|航班延誤|航班取消/)) {
      continue;
    }

    // ── 5.6 交通車通知：「0740 蘆竹交通車」→ 顯示時間+地點，無金額無人數（除非有標註人數）──
    const shuttleM = text.match(/^(\d{3,4})\s*(.+?交通車)\s*(\d+人)?$/);
    if (shuttleM) {
      const timeRaw = shuttleM[1].padStart(4, '0');
      const time = `${timeRaw.slice(0,2)}:${timeRaw.slice(2)}`;
      const label = shuttleM[2];
      const paxNote = shuttleM[3] || '';
      const date = lastActiveDate[sourceId] || getTodayStr();
      const orders = getDateOrders(sourceId, date, true);
      const key = `shuttle|${time}|${label}`;
      orders[key] = {
        isShuttle: true,
        time,
        display: paxNote ? `${label}，${paxNote}` : label,
      };
      setChanged(sourceId, date);
      await sendOrScheduleSummary(event.replyToken, sourceId, date);
      continue;
    }

    // ── 6. 新訂單（一般訂單、外車格式一二三四五）──
    const coreOrderFieldCount = [
      /出發日期/, /乘車人數/, /行李數量/, /航班編號/,
      /上車地點/, /中間點/, /下車地點/, /其他備註/,
      /聯絡人/, /(?:^|\n)\s*(?:電話|手機)[：:]/,
      /客收\s*[：:]?\s*[\d,]+/, /結(?:算|單)價\s*[：:]?\s*[\d,]+/,
    ].filter(pattern => pattern.test(text)).length;
    const amountText = text.normalize('NFKC');
    const amountOnly = /^(?:客收|結(?:算|單)價)[ \t:]*[(]?[ \t]*(?:(?:NT)?\$[ \t]*)?\d+(?:,\d{3})*(?:\.\d+)?[ \t]*(?:元|\$)?[)]?[ \t]*$/i.test(amountText);
    if (amountOnly) {
      if (!event.message.quotedMessageId || !ordersCollection) {
        await replyMessage(event.replyToken, '請回覆原自客單補金額，或輸入「自客單 客收1000」登記新單。');
        continue;
      }
      const filter = { groupId: sourceId, lineMessageId: String(event.message.quotedMessageId), isSelfCustomer: true, cancelled: false };
      const matches = dedupeOrderRecords(await ordersCollection.find(filter).toArray());
      if (matches.length !== 1) {
        await replyMessage(event.replyToken, '找不到唯一一筆有效的原自客單，未更新金額。');
        continue;
      }
      const original = matches[0];
      const cash = extractAmount(amountText, '客收');
      const settlement = extractPrice(amountText);
      const field = cash === null ? 'settlementAmountEventAt' : 'cashAmountEventAt';
      if (auditContext.eventTimestamp && original[field] > auditContext.eventTimestamp) continue;
      const changes = cash === null ? { price: settlement } : {
        remarks: [...(original.remarks || []).filter(remark => !/^客收\s*\d/.test(remark)), '客收' + cash],
      };
      const update = await ordersCollection.updateOne({ ...filter, key: original.key,
        date: original.date, serviceYear: original.serviceYear }, { $set: {
        ...changes, [field]: auditContext.eventTimestamp || Date.now(), updatedAt: new Date(),
      } });
      if (update?.acknowledged === false || update?.matchedCount === 0) {
        await replyMessage(event.replyToken, '自客單金額更新未成功，請確認原單仍有效。');
        continue;
      }
      setChanged(sourceId, original.date);
      await replyMessage(event.replyToken, await buildRequestedSummary(sourceId, `${original.serviceYear}/${original.date}`));
      continue;
    }

    const selfCustomer = isSelfCustomerMessage(text)
      ? parseSelfCustomer(text, auditContext.eventTimestamp ? new Date(auditContext.eventTimestamp) : new Date()) : null;
    const looksLikeOrder = selfCustomer ||
      (/發哥單/.test(text) && /出發日期/.test(text) && /上車地點|下車地點/.test(text)) ||
      (coreOrderFieldCount >= 4 && /出發日期|上車地點|下車地點/.test(text)) || // 一般訂單、無標題自客單、格式不完整的疑似訂單
      (text.match(/用車日期/) && text.match(/搭車地區/)) ||  // 外車格式二
      (text.match(/時間[：:]/) && text.match(/貴賓[：:]/)) || // 外車格式三
      (text.includes('\t') && text.split('\t').length >= 15); // 外車格式四五

    if (looksLikeOrder) {
      const newOrders = selfCustomer ? [selfCustomer] : parseOrders(text);
      if (!newOrders.length || newOrders.some(order => order.error || !normalizeDate(order.date))) {
        await replyMessage(event.replyToken, '訂單格式無法完整辨識，沒有儲存任何資料。請檢查日期、時間及上下車地點；只有客收也可以儲存。');
        continue;
      }
      const stagedOrders = [];
      let writeFailed = false;
      const suppressedOrders = [];
      for (const [orderIndex, o] of newOrders.entries()) {
        const date = normalizeDate(o.date);
        lastActiveDate[sourceId] = date; // 記錄最近使用的日期
        o.lineMessageId = String(event.message.id);
        const key = await resolveOrderStorageKey(sourceId, date, o, event.message.id, orderIndex, auditContext);
        const saved = await saveOrderToMongo(sourceId, date, key, o, auditContext);
        if (saved === 'suppressed') suppressedOrders.push(key);
        else if (!saved) writeFailed = true;
        else stagedOrders.push({ o, date, key });
      }
      if (writeFailed) {
        await replyMessage(event.replyToken,
          '訂單儲存失敗：資料庫未連線或寫入失敗，本次不回覆成功簡表。\n可稍後安全重貼原訂單，同一訂單編號不會重複計算。'
        );
        continue;
      }
      if (!stagedOrders.length && suppressedOrders.length) {
        await replyMessage(event.replyToken,
          `已忽略訂單 ${suppressedOrders.join('、')}：此為已撤回或較舊訊息的重送，不會重新加入簡表或月結。需要恢復派單時請重新傳送完整訂單。`);
        continue;
      }
      for (const { o, date, key } of stagedOrders) {
        const orders = getDateOrders(sourceId, date, true);
        orders[key] = o;
        await clearMatchingPlaceholder(sourceId, date, o, extractServiceYear(o.date, auditContext.eventTimestamp));
      }
      const first = stagedOrders[0];
      if (first) {
        const year = extractServiceYear(first.o.date, auditContext.eventTimestamp);
        setChanged(sourceId, first.date);
        await sendOrScheduleSummary(event.replyToken, sourceId, first.date, year);
      }
    }
    } finally {
      releaseSourceQueue();
    }
    }
    return res.sendStatus(200);
  } catch (err) {
    console.error('Webhook 處理失敗:', err.response?.data || err.message);
    // 回傳 500 讓 LINE 可以重送；MongoDB 寫入採 upsert，重送不會重複累加。
    return res.status(500).send('Webhook processing failed');
  }
});

function getBusinessDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIME_ZONE,
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
  };
}

function getTodayStr(date = new Date()) {
  const now = getBusinessDateParts(date);
  return `${now.month}/${now.day}`;
}

function extractServiceYear(dateStr, eventTimestamp) {
  if (dateStr) {
    const fullDate = String(dateStr).match(/(\d{4})[-\/]\d{1,2}[-\/]\d{1,2}/);
    if (fullDate) return Number(fullDate[1]);
  }
  const now = getBusinessDateParts(eventTimestamp ? new Date(eventTimestamp) : new Date());
  const shortDate = String(dateStr || '').match(/^(\d{1,2})\/(\d{1,2})$/);
  // 十二月預派一月服務時，沿用原始 LINE 事件的台灣時間，重送也不會改年份。
  if (now.month === 12 && Number(shortDate?.[1]) === 1) return now.year + 1;
  return now.year;
}

function isLegacyJanuaryOrder(record, year) {
  if (!record || record.explicitServiceYear != null || record.serviceYear !== year - 1) return false;
  const stamp = record.lastEventTimestamp || record.createdAt;
  const time = stamp && new Date(stamp);
  if (!time || !Number.isFinite(time.getTime())) return false;
  const dispatch = getBusinessDateParts(time);
  return dispatch.year === year - 1 && dispatch.month === 12;
}

// 舊版曾以發訊當年儲存次年一月單。只納入有前一年十二月派單時間證據的紀錄，
// 不改正式資料；同 key 已有正確年份的紀錄（即使已取消）時，以正式紀錄為準。
async function readServiceOrders(groupId, year, date) {
  const filter = { groupId, date, serviceYear: year };
  const records = (await ordersCollection.find({ ...filter, cancelled: false }).toArray())
    .filter(record => !(String(record.date).startsWith('1/') && isLegacyJanuaryOrder(record, year + 1)));
  const isJanuary = typeof date === 'string' ? date.startsWith('1/') : date.$regex.test('1/1');
  if (!isJanuary) return dedupeOrderRecords(records);
  const older = await ordersCollection.find({ ...filter, serviceYear: year - 1, cancelled: false }).toArray();
  const legacy = older.filter(record => isLegacyJanuaryOrder(record, year));
  if (!legacy.length) return dedupeOrderRecords(records);
  const current = await ordersCollection.find(filter).toArray();
  const identity = order => order.key || order.orderId || order.lineMessageId;
  const occupied = new Set(current.filter(identity).map(order => order.date + '|' + identity(order)));
  return dedupeOrderRecords([...records, ...legacy
    .filter(order => !identity(order) || !occupied.has(order.date + '|' + identity(order)))
    .map(order => ({ ...order, serviceYear: year }))]);
}

// 統一日期格式為 M/D（處理 2026-06-27、2026/07/23、7/21 等格式）
function normalizeDate(dateStr) {
  // 訂單缺少服務日時不可偷偷改成今天，否則預派單會被存到錯誤日期。
  if (!dateStr) return null;
  const m = String(dateStr).match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    return isValidCalendarDate(year, month, day) ? `${month}/${day}` : null;
  }
  const m2 = String(dateStr).match(/^(\d{1,2})\/(\d{1,2})$/);
  if (m2) {
    const { year } = getBusinessDateParts();
    const month = Number(m2[1]);
    const day = Number(m2[2]);
    return isValidCalendarDate(year, month, day) ? `${month}/${day}` : null;
  }
  return null;
}

function isValidCalendarDate(year, month, day) {
  if (![year, month, day].every(Number.isInteger)) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

// ════════════════════════════════════════
// 月結統計
// ════════════════════════════════════════

// 中文數字/阿拉伯數字月份解析：「月結」「月結 8月」「月結8」
function parseMonthCommand(text) {
  const m = text.match(/^月結\s*(\d{1,2})\s*月?$/);
  if (m) {
    const month = parseInt(m[1]);
    return month >= 1 && month <= 12 ? month : null;
  }
  if (text.trim() === '月結') {
    return getBusinessDateParts().month; // 台灣時間的當月
  }
  return null;
}

function parseMonthlyExcelCommand(text) {
  const match = String(text).trim().match(/^月結\s*(?:(\d{1,2})\s*月?)?\s*(?:excel|xlsx)$/i);
  if (!match) return null;
  if (!match[1]) return getBusinessDateParts().month;
  const month = Number(match[1]);
  return month >= 1 && month <= 12 ? month : -1;
}

function parseYearMonthCommand(text) {
  const match = String(text).trim().match(/^月結\s*(\d{4})\s*(?:年|[\/-])\s*(\d{1,2})\s*月?\s*(?:(excel|xlsx))?$/i);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 2020 || year > 2100 || month < 1 || month > 12) return { error: true };
  return { year, month, excel: Boolean(match[3]) };
}

async function resolveGroupServiceDate(groupId, requestedDate = null, now = new Date()) {
  const businessNow = getBusinessDateParts(now);
  const explicitYear = requestedDate && /^\d{4}[\/-]/.test(String(requestedDate))
    ? extractServiceYear(requestedDate) : null;
  let date = requestedDate ? normalizeDate(requestedDate) : normalizeDate(lastActiveDate[groupId]);
  let serviceYear = explicitYear || extractServiceYear(date, now.getTime());
  if (requestedDate && !date) return null;

  if (ordersCollection) {
    try {
      const filter = { groupId, cancelled: false };
      if (date) filter.date = date;
      if (explicitYear) filter.serviceYear = explicitYear;
      const latest = await ordersCollection.find(filter).sort({ serviceYear: -1, updatedAt: -1 }).limit(1).toArray();
      if (latest[0]) {
        date = normalizeDate(latest[0].date) || date;
        if (!explicitYear && !requestedDate) {
          const storedYear = Number(latest[0].serviceYear) || serviceYear;
          serviceYear = date?.startsWith('1/') && isLegacyJanuaryOrder(latest[0], storedYear + 1) ? storedYear + 1 : storedYear;
        }
      }
    } catch (err) {
      console.error('簡表服務日查詢失敗:', err.message);
    }
  }

  return { date: date || `${businessNow.month}/${businessNow.day}`, serviceYear };
}

async function buildRequestedSummary(groupId, requestedDate = null, now = new Date()) {
  const resolved = await resolveGroupServiceDate(groupId, requestedDate, now);
  if (!resolved) {
    return `簡表停止：「${requestedDate}」不是有效日期。\n請使用例如「簡表 9/10」。`;
  }
  const orders = await refreshDateOrdersFromMongo(groupId, resolved.date, resolved.serviceYear, true).catch(() => null);
  if (!orders) return '完整簡表暫時無法讀取，請稍後再查詢。';
  return buildSummary(groupId, resolved.date, orders || {}, { forceUpdated: true }) ||
    `${resolved.date}（更新）\n目前無有效訂單\n結算價合計：0\n客收合計：0\n業績合計：0`;
}

// 群組隔離診斷：只讀取執行指令的群組。
// 訂單通常會提前調派，因此「執行時間」與「檢查服務日」必須分開顯示。
async function buildGroupDiagnostic(groupId, auditContext = {}, now = new Date(), requestedDate = null) {
  const businessNow = getBusinessDateParts(now);
  const executionDate = `${businessNow.month}/${businessNow.day}`;
  let date = requestedDate
    ? normalizeDate(requestedDate)
    : (lastActiveDate[groupId] ? normalizeDate(lastActiveDate[groupId]) : null);
  let serviceYear = extractServiceYear(requestedDate || date, now.getTime());
  const groupCode = anonymizeId(groupId);
  const senderCode = anonymizeId(auditContext.senderId);

  if (requestedDate && !date) {
    return `群組診斷停止：「${requestedDate}」不是有效日期，沒有修改任何資料。\n請使用例如「群組診斷 9/10」。`;
  }

  // 沒指定日期且本機沒有該群組的最近日期時，從 MongoDB 只找該群組最近更新的有效訂單。
  if (!requestedDate && !date && ordersCollection) {
    try {
      const latest = await ordersCollection.find({ groupId, cancelled: false })
        .sort({ updatedAt: -1 }).limit(1).toArray();
      if (latest[0]) {
        date = normalizeDate(latest[0].date);
        const storedYear = Number(latest[0].serviceYear) || businessNow.year;
        serviceYear = date?.startsWith('1/') && isLegacyJanuaryOrder(latest[0], storedYear + 1) ? storedYear + 1 : storedYear;
      }
    } catch (err) {
      console.error('群組最近服務日查詢失敗:', err.message);
    }
  }

  if (!date) date = executionDate;
  const memoryOrders = Object.values(getDateOrders(groupId, date) || {})
    .filter(order => order && !order.isPlaceholder && !order.isShuttle);

  if (!ordersCollection) {
    return [
      '群組診斷（只讀）',
      `Bot版本：${BOT_VERSION}`,
      `執行時間：${executionDate} ${String(businessNow.hour).padStart(2, '0')}:${String(businessNow.minute).padStart(2, '0')}`,
      `檢查服務日：${date}`,
      `群組代碼：${groupCode}`,
      `發送者代碼：${senderCode}`,
      `群組類型：${auditContext.conversationType || 'unknown'}`,
      `記憶體有效訂單：${memoryOrders.length} 筆`,
      'MongoDB：未連線（沒有修改任何資料）',
    ].join('\n');
  }

  try {
    const records = await readServiceOrders(groupId, serviceYear, date);
    const reportableOrders = records.filter(record => !record.isPlaceholder && !record.isShuttle);
    const minibusOrders = reportableOrders.filter(record => record.isMinibus);
    const activeOrders = reportableOrders.filter(record => !record.isMinibus);
    const validOrders = activeOrders.filter(record => typeof record.price === 'number');
    const pendingPriceCount = activeOrders.filter(record =>
      typeof record.price !== 'number' && getCustomerCollectionTotal(record) <= 0
    ).length;
    const settlementTotal = validOrders.reduce((sum, record) => sum + record.price, 0);
    const customerCollectionTotal = activeOrders.reduce(
      (sum, record) => sum + getCustomerCollectionTotal(record), 0
    );
    const placardDeductionTotal = activeOrders.reduce((sum, record) => sum + getPlacardDeduction(record), 0);
    const airportPerformanceTotal = settlementTotal + customerCollectionTotal - placardDeductionTotal;
    const minibusMinutesTotal = minibusOrders.reduce((sum, record) => sum + billableMinibusMinutes(record), 0);
    const minibusPerformanceTotal = minibusOrders.reduce((sum, record) => sum + getMinibusPerformance(record), 0);
    const performanceTotal = airportPerformanceTotal + minibusPerformanceTotal;
    const senderKeys = new Set(records.map(record => record.senderKey || '舊資料').filter(Boolean));
    const displayOrders = [...reportableOrders].sort((a, b) => toMin(a.time || '00:00') - toMin(b.time || '00:00'));
    const orderLines = displayOrders.slice(0, 25).map((record, index) => {
      if (record.isMinibus) {
        return `${index + 1}。${minibusTime(record)}，${record.minibusLabel || '桃小巴'}，${formatHoursFromMinutes(record.durationMinutes)}，業績${fmtP(getMinibusPerformance(record))}`;
      }
      const location = formatOrderLocation(record);
      const price = typeof record.price === 'number'
        ? fmtP(record.price)
        : (getCustomerCollectionTotal(record) > 0 ? '客收計價' : '待確認金額');
      const visibleRemarks = getSummaryLineRemarks(record);
      const remarks = visibleRemarks.length ? `，${visibleRemarks.join('、')}` : '';
      return `${index + 1}。${record.time || '時間待確認'}，${location}，${price}${remarks}`;
    });
    if (displayOrders.length > 25) orderLines.push(`其餘 ${displayOrders.length - 25} 筆省略`);

    return [
      '群組診斷（只讀，未修改資料）',
      `Bot版本：${BOT_VERSION}`,
      `執行時間：${executionDate} ${String(businessNow.hour).padStart(2, '0')}:${String(businessNow.minute).padStart(2, '0')}`,
      `檢查服務日：${date}`,
      `群組代碼：${groupCode}`,
      `發送者代碼：${senderCode}`,
      `群組類型：${auditContext.conversationType || 'unknown'}`,
      `記憶體有效訂單：${memoryOrders.length} 筆`,
      `MongoDB有效訂單：${activeOrders.length} 筆`,
      ...(minibusOrders.length ? [`桃小巴班次：${minibusOrders.length} 筆`] : []),
      `結算價總額：${fmtP(settlementTotal)}`,
      `客收總額：${fmtP(customerCollectionTotal)}`,
      `舉牌服務扣款：${fmtP(placardDeductionTotal)}`,
      ...(minibusOrders.length ? [
        `機場接送業績：${fmtP(airportPerformanceTotal)}${pendingPriceCount ? '+待確認' : ''}`,
        `桃小巴時數：${formatHoursFromMinutes(minibusMinutesTotal)}`,
        `桃小巴業績：${fmtP(minibusPerformanceTotal)}`,
      ] : []),
      `業績總額：${fmtP(performanceTotal)}${pendingPriceCount ? '+待確認' : ''}`,
      ...(pendingPriceCount ? [`待確認金額：${pendingPriceCount} 筆`] : []),
      `資料內發單者：${senderKeys.size} 種（舊資料可能沒有發送者代碼）`,
      '服務日訂單：',
      ...(orderLines.length ? orderLines : ['無']),
    ].join('\n');
  } catch (err) {
    console.error('群組診斷失敗:', err.message);
    return `群組診斷失敗：${date} 的資料無法讀取，沒有修改任何資料。`;
  }
}

// 一次性修復：使用 9/9 19:46 的只讀診斷作為執行前快照。
// 僅允許指定群組，且筆數與金額完全吻合時才以交易方式交換兩筆資料：
// 排除 9/11 04:50 中和送 978，補入 04:20 中和送、客收 900。
async function repairLegacySeptember11(groupId, auditContext = {}) {
  if (!TEST_MODE) {
    return '安全保護：只有 TEST_MODE=true 時才能執行「修復9/11自客單」。';
  }
  if (!ordersCollection) {
    return '修復停止：資料庫目前未連線，沒有變更任何資料。';
  }
  const allowedGroupCode = process.env.LEGACY_REPAIR_GROUP_CODE?.trim() || '443fcf867b';
  if (anonymizeId(groupId) !== allowedGroupCode) {
    return '修復停止：這個指令只適用於已核對的指定群組，沒有變更任何資料。';
  }

  const serviceYear = 2026;
  const date = '9/11';
  const repairKey = 'manual-repair:2026-09-11:04-20:self-customer';
  const isWithdrawnTarget = record =>
    record.time === '04:50' && record.type === '送' &&
    record.loc === '新北市中和區' && Number(record.price) === 978;

  try {
    const before = dedupeOrderRecords(await ordersCollection.find({
      groupId, serviceYear, date, cancelled: false,
    }).sort({ time: 1, updatedAt: 1 }).toArray());
    const existingRepair = before.filter(record => record.key === repairKey);
    const activeTargets = before.filter(isWithdrawnTarget);
    const beforeSettlement = before.reduce(
      (sum, record) => sum + (typeof record.price === 'number' ? record.price : 0), 0
    );
    const beforeCustomer = before.reduce(
      (sum, record) => sum + getCustomerCollectionTotal(record), 0
    );

    // 可安全重複輸入：完成後只回報結果，不再寫入第二次。
    if (existingRepair.length === 1 && activeTargets.length === 0) {
      const report = await buildGroupDiagnostic(groupId, auditContext, new Date(), serviceYear + '/' + date);
      return `9/11 舊資料已修復，沒有重複修改。\n\n${report}`;
    }

    const snapshotMatches = before.length === 7 && beforeSettlement === 5451 &&
      beforeCustomer === 0 && existingRepair.length === 0 && activeTargets.length === 1;
    if (!snapshotMatches) {
      return [
        '修復停止：目前資料已和 9/9 19:46 的核對快照不同，因此沒有變更任何資料。',
        `目前有效訂單：${before.length} 筆`,
        `目前結算價：${fmtP(beforeSettlement)}`,
        `目前客收：${fmtP(beforeCustomer)}`,
        `符合「04:50、中和送、978」：${activeTargets.length} 筆`,
        `既有自客補單：${existingRepair.length} 筆`,
      ].join('\n');
    }

    const repairedAt = new Date();
    const target = activeTargets[0];
    const operations = [
      {
        updateOne: {
          filter: { _id: target._id, groupId, cancelled: false },
          update: { $set: {
            cancelled: true,
            preventReactivation: true,
            cancellationReason: '9/11舊資料修復：LINE舊訊息已收回',
            repairedAt,
            updatedAt: repairedAt,
          } },
        },
      },
      {
        updateOne: {
          filter: { groupId, serviceYear, date, key: repairKey },
          update: { $set: {
            groupId,
            serviceYear,
            date,
            key: repairKey,
            orderId: null,
            time: '04:20',
            type: '送',
            loc: '新北市中和區',
            pax: 2,
            price: null,
            remarks: ['客收900'],
            cancelled: false,
            manualRepair: true,
            correctionReason: '補入部署前漏接的9/11自客單',
            ...(auditContext.senderId ? { senderKey: anonymizeId(auditContext.senderId) } : {}),
            ...(auditContext.conversationType ? { conversationType: auditContext.conversationType } : {}),
            repairedAt,
            updatedAt: repairedAt,
          } },
          upsert: true,
        },
      },
    ];

    const session = mongoClient?.startSession ? mongoClient.startSession() : null;
    if (session) {
      try {
        await session.withTransaction(async () => {
          await ordersCollection.bulkWrite(operations, { ordered: true, session });
        });
      } finally {
        await session.endSession();
      }
    } else {
      await ordersCollection.bulkWrite(operations, { ordered: true });
    }

    const after = dedupeOrderRecords(await ordersCollection.find({
      groupId, serviceYear, date, cancelled: false,
    }).sort({ time: 1, updatedAt: 1 }).toArray());
    const afterSettlement = after.reduce(
      (sum, record) => sum + (typeof record.price === 'number' ? record.price : 0), 0
    );
    const afterCustomer = after.reduce(
      (sum, record) => sum + getCustomerCollectionTotal(record), 0
    );
    const verified = after.length === 7 && afterSettlement === 4473 && afterCustomer === 900 &&
      after.filter(record => record.key === repairKey).length === 1 &&
      after.filter(isWithdrawnTarget).length === 0;
    if (!verified) {
      console.error('9/11 舊資料修復後驗證未通過');
      return '修復後驗證未通過：請勿繼續操作，請查看 Render Logs。';
    }

    // 清除本機舊快取，確保接著產生的診斷一定重新反映 MongoDB。
    if (dailyOrders[groupId]) delete dailyOrders[groupId][date];
    const report = await buildGroupDiagnostic(groupId, auditContext, new Date(), serviceYear + '/' + date);
    return `9/11 舊資料修復完成 ✅\n已排除：04:50，新北市中和區送，978\n已補入：04:20，新北市中和區送，客收900\n\n${report}`;
  } catch (err) {
    console.error('9/11 舊資料修復失敗:', err.message);
    return '修復失敗：資料庫操作發生錯誤，沒有確認完成；請查看 Render Logs。';
  }
}

// 將已由使用者逐筆核對的 9/9 與 9/11 舊資料一次完成修復。
// 兩天都必須符合「修復前」或「已修復」狀態；任何一日出現第三種狀態便整批停止。
async function repairConfirmedLegacyData(groupId, auditContext = {}) {
  if (!TEST_MODE) {
    return '安全保護：只有 TEST_MODE=true 時才能執行「修復已確認舊資料」。';
  }
  if (!ordersCollection) {
    return '修復停止：資料庫目前未連線，沒有變更任何資料。';
  }
  const allowedGroupCode = process.env.LEGACY_REPAIR_GROUP_CODE?.trim() || '443fcf867b';
  if (anonymizeId(groupId) !== allowedGroupCode) {
    return '修復停止：這個指令只適用於已核對的指定群組，沒有變更任何資料。';
  }

  const repairKey = 'manual-repair:2026-09-11:04-20:self-customer';
  const loadDay = async date => dedupeOrderRecords(await ordersCollection.find({
    groupId, serviceYear: 2026, date, cancelled: false,
  }).sort({ time: 1, updatedAt: 1 }).toArray());
  const totals = records => ({
    count: records.length,
    settlement: records.reduce(
      (sum, record) => sum + (typeof record.price === 'number' ? record.price : 0), 0
    ),
    customer: records.reduce((sum, record) => sum + getCustomerCollectionTotal(record), 0),
  });
  const isSeptember9OldDuplicate = record =>
    record.time === '05:00' && record.type === '送' && record.loc === '新北市新店區' &&
    typeof record.price !== 'number' && getCustomerCollectionTotal(record) === 1100;
  const isSeptember9KeptOrder = record =>
    record.time === '05:00' && record.type === '送' && record.loc === '新北市新店區' &&
    Number(record.price) === 1100 && getCustomerCollectionTotal(record) === 1100;
  const isSeptember11Withdrawn = record =>
    record.time === '04:50' && record.type === '送' &&
    record.loc === '新北市中和區' && Number(record.price) === 978;

  try {
    const [day9, day11] = await Promise.all([loadDay('9/9'), loadDay('9/11')]);
    const total9 = totals(day9);
    const total11 = totals(day11);
    const old9 = day9.filter(isSeptember9OldDuplicate);
    const kept9 = day9.filter(isSeptember9KeptOrder);
    const withdrawn11 = day11.filter(isSeptember11Withdrawn);
    const repaired11 = day11.filter(record => record.key === repairKey);

    const day9Before = total9.count === 9 && total9.settlement === 5933 && total9.customer === 2200 &&
      old9.length === 1 && kept9.length === 1;
    const day9After = total9.count === 8 && total9.settlement === 5933 && total9.customer === 1100 &&
      old9.length === 0 && kept9.length === 1;
    const day11Before = total11.count === 7 && total11.settlement === 5451 && total11.customer === 0 &&
      withdrawn11.length === 1 && repaired11.length === 0;
    const day11After = total11.count === 7 && total11.settlement === 4473 && total11.customer === 900 &&
      withdrawn11.length === 0 && repaired11.length === 1;

    if ((!day9Before && !day9After) || (!day11Before && !day11After)) {
      return [
        '修復停止：目前資料與兩份已確認診斷不一致，沒有變更任何資料。',
        `9/9：${total9.count}筆，結算價${fmtP(total9.settlement)}，客收${fmtP(total9.customer)}`,
        `9/11：${total11.count}筆，結算價${fmtP(total11.settlement)}，客收${fmtP(total11.customer)}`,
      ].join('\n');
    }

    const repairedAt = new Date();
    const operations = [];
    if (day9Before) {
      operations.push({ updateOne: {
        filter: { _id: old9[0]._id, groupId, cancelled: false },
        update: { $set: {
          cancelled: true,
          preventReactivation: true,
          cancellationReason: '9/9舊資料修復：排除收回後重貼造成的重複單',
          repairedAt,
          updatedAt: repairedAt,
        } },
      } });
    }
    if (day11Before) {
      operations.push(
        { updateOne: {
          filter: { _id: withdrawn11[0]._id, groupId, cancelled: false },
          update: { $set: {
            cancelled: true,
            preventReactivation: true,
            cancellationReason: '9/11舊資料修復：LINE舊訊息已收回',
            repairedAt,
            updatedAt: repairedAt,
          } },
        } },
        { updateOne: {
          filter: { groupId, serviceYear: 2026, date: '9/11', key: repairKey },
          update: { $set: {
            groupId,
            serviceYear: 2026,
            date: '9/11',
            key: repairKey,
            orderId: null,
            time: '04:20',
            type: '送',
            loc: '新北市中和區',
            pax: 2,
            price: null,
            remarks: ['客收900'],
            cancelled: false,
            manualRepair: true,
            correctionReason: '補入部署前漏接的9/11自客單',
            ...(auditContext.senderId ? { senderKey: anonymizeId(auditContext.senderId) } : {}),
            ...(auditContext.conversationType ? { conversationType: auditContext.conversationType } : {}),
            repairedAt,
            updatedAt: repairedAt,
          } },
          upsert: true,
        } }
      );
    }

    if (operations.length) {
      const session = mongoClient?.startSession ? mongoClient.startSession() : null;
      if (session) {
        try {
          await session.withTransaction(async () => {
            await ordersCollection.bulkWrite(operations, { ordered: true, session });
          });
        } finally {
          await session.endSession();
        }
      } else {
        await ordersCollection.bulkWrite(operations, { ordered: true });
      }
    }

    const [verified9, verified11] = await Promise.all([loadDay('9/9'), loadDay('9/11')]);
    const verifiedTotal9 = totals(verified9);
    const verifiedTotal11 = totals(verified11);
    const verified = verifiedTotal9.count === 8 && verifiedTotal9.settlement === 5933 &&
      verifiedTotal9.customer === 1100 && verified9.filter(isSeptember9OldDuplicate).length === 0 &&
      verified9.filter(isSeptember9KeptOrder).length === 1 &&
      verifiedTotal11.count === 7 && verifiedTotal11.settlement === 4473 &&
      verifiedTotal11.customer === 900 && verified11.filter(isSeptember11Withdrawn).length === 0 &&
      verified11.filter(record => record.key === repairKey).length === 1;
    if (!verified) {
      console.error('已確認舊資料修復後驗證未通過');
      return '修復後驗證未通過：請勿繼續操作，請查看 Render Logs。';
    }

    if (dailyOrders[groupId]) {
      delete dailyOrders[groupId]['9/9'];
      delete dailyOrders[groupId]['9/11'];
    }
    const [report9, report11] = await Promise.all([
      buildGroupDiagnostic(groupId, auditContext, new Date(), '2026/9/9'),
      buildGroupDiagnostic(groupId, auditContext, new Date(), '2026/9/11'),
    ]);
    const status = operations.length ? '已確認舊資料修復完成 ✅' : '已確認舊資料先前已修復，沒有重複修改。';
    return [status, '', '【9/9 驗證】', report9, '', '【9/11 驗證】', report11].join('\n');
  } catch (err) {
    console.error('已確認舊資料修復失敗:', err.message);
    return '修復失敗：資料庫操作發生錯誤，沒有確認完成；請查看 Render Logs。';
  }
}

// 一次性修正 9/7 資料：
// 1. 限測試模式使用。
// 2. 必須完整找到以下 8 趟，任何一趟不吻合便整批停止。
// 3. 多餘紀錄只標記為取消，不永久刪除，保留回復可能。
async function repairSeptember7(groupId) {
  if (!TEST_MODE) {
    return '安全保護：只有 TEST_MODE=true 時才能執行「修正9/7」。';
  }
  if (!ordersCollection) {
    return '修正停止：資料庫目前未連線，沒有變更任何資料。';
  }

  const expectedOrders = [
    { time: '00:10', type: '接', loc: ['台北土城','新北土城','新北市土城區'], pax: 2, price: 866 },
    { time: '02:15', type: '接', loc: ['新北中和','新北市中和區'], pax: 1, price: 637 },
    { time: '05:00', type: '送', loc: ['新北新店','新北市新店區'], pax: 1, price: 983 },
    { time: '08:30', type: '送', loc: ['新北板橋','新北市板橋區'], pax: 1, price: 665 },
    { time: '10:30', type: '送', loc: ['台北萬華','台北市萬華區'], pax: 4, price: 650 },
    { time: '11:00', type: '接', loc: ['台北中正','台北市中正區'], pax: 1, price: 637 },
    { time: '14:00', type: '送', loc: ['台北中正','台北市中正區'], pax: 1, price: 530 },
    { time: '15:20', type: '接', loc: ['台北北投','台北市北投區'], pax: 1, price: 750 },
  ];

  try {
    const records = await ordersCollection.find({
      groupId,
      serviceYear: 2026,
      cancelled: false,
      date: { $regex: /^0?9\/0?7$/ },
    }).sort({ updatedAt: -1 }).toArray();

    const usedIds = new Set();
    const keptRecords = [];
    const missing = [];

    for (const expected of expectedOrders) {
      const matched = records.find(record => {
        const recordId = String(record._id);
        if (usedIds.has(recordId)) return false;
        return String(record.time || '').trim() === expected.time &&
          record.type === expected.type &&
          expected.loc.includes(String(record.loc || '').trim()) &&
          parseInt(String(record.pax), 10) === expected.pax &&
          Number(record.price) === expected.price;
      });

      if (!matched) {
        missing.push(`${expected.time} ${expected.type}${expected.loc[expected.loc.length - 1]} ${expected.pax}人 ${fmtP(expected.price)}`);
        continue;
      }

      usedIds.add(String(matched._id));
      keptRecords.push(matched);
    }

    if (missing.length) {
      return [
        '修正停止：資料庫中的資料無法完整對上正確的 8 趟，因此沒有變更任何資料。',
        '未找到：',
        ...missing.map(item => `・${item}`),
      ].join('\n');
    }

    const extraRecords = records.filter(record => !usedIds.has(String(record._id)));
    const correctedAt = new Date();
    const operations = [
      ...keptRecords.map(record => ({
        updateOne: {
          filter: { _id: record._id },
          update: {
            $set: {
              date: '9/7',
              serviceYear: 2026,
              cancelled: false,
              verifiedByCorrection: true,
              correctedAt,
            },
          },
        },
      })),
      ...extraRecords.map(record => ({
        updateOne: {
          filter: { _id: record._id },
          update: {
            $set: {
              cancelled: true,
              correctionReason: '9/7人工核對：不在正確8趟名單內',
              correctedAt,
            },
          },
        },
      })),
    ];

    if (operations.length) {
      // MongoDB Atlas 支援交易：正式環境整批成功或整批回復，避免只修到一半。
      const session = mongoClient?.startSession ? mongoClient.startSession() : null;
      if (session) {
        try {
          await session.withTransaction(async () => {
            await ordersCollection.bulkWrite(operations, { ordered: true, session });
          });
        } finally {
          await session.endSession();
        }
      } else {
        // 自動化測試使用的假資料庫沒有 session。
        await ordersCollection.bulkWrite(operations, { ordered: true });
      }
    }

    const report = await buildMonthlyReport(groupId, 9, 2026);
    return [
      '9/7 修正完成 ✅',
      `保留：${keptRecords.length} 趟`,
      `排除多餘紀錄：${extraRecords.length} 筆（僅標記取消，未永久刪除）`,
      '',
      report,
    ].join('\n');
  } catch (err) {
    console.error('9/7 資料修正失敗:', err.message);
    return '修正失敗：資料庫操作發生錯誤，請查看 Render Logs；請勿重複輸入，先聯繫管理員確認。';
  }
}

// 從 MongoDB 撈出指定月份「未取消」的訂單，計算統計數據
async function buildMonthlyReport(groupId, month, year = getBusinessDateParts().year) {
  if (!ordersCollection) {
    return '月結功能目前無法使用（資料庫未連線），請聯繫管理員確認設定。';
  }

  // date 欄位格式為 M/D（無年份），用正則篩選「月份/」開頭的資料
  const datePattern = new RegExp(`^${month}/\\d{1,2}$`);

  let records;
  try {
    records = await readServiceOrders(groupId, year, { $regex: datePattern });
  } catch (err) {
    console.error('月結查詢失敗:', err.message);
    return '月結查詢時發生錯誤，請稍後再試。';
  }

  const reportableOrders = records.filter(r => !r.isPlaceholder && !r.isShuttle);
  const minibusOrders = reportableOrders.filter(r => r.isMinibus);
  const activeOrders = reportableOrders.filter(r => !r.isMinibus);
  if (!reportableOrders.length) {
    return `${year}年${month}月尚無有效訂單紀錄，無法產生月結報表。`;
  }

  let settlementTotal = 0;
  let customerCollectionTotal = 0;
  let placardDeductionTotal = 0;
  let placardDeductionCount = 0;
  let placardSelfPickupCount = 0;
  let minibusMinutesTotal = 0;
  let minibusPerformanceTotal = 0;
  let pendingPriceCount = 0;
  const kesuCount = { count: 0 };
  const remarkCount = { 舉牌: 0, 安椅: 0, 增高墊: 0 };
  const dailyStats = {};

  activeOrders.forEach(o => {
    if (!dailyStats[o.date]) {
      dailyStats[o.date] = { count: 0, settlement: 0, customerCollection: 0, placardDeduction: 0, minibusMinutes: 0, minibusPerformance: 0, pending: 0 };
    }
    const stats = dailyStats[o.date];
    stats.count++;
    if (typeof o.price === 'number') {
      settlementTotal += o.price;
      stats.settlement += o.price;
    } else if (getCustomerCollectionTotal(o) <= 0) {
      pendingPriceCount++;
      stats.pending++;
    }
    const orderCustomerCollection = getCustomerCollectionTotal(o);
    customerCollectionTotal += orderCustomerCollection;
    stats.customerCollection += orderCustomerCollection;
    const placardDeduction = getPlacardDeduction(o);
    placardDeductionTotal += placardDeduction;
    stats.placardDeduction += placardDeduction;
    if (placardDeduction > 0) placardDeductionCount++;
    if (isPlacardSelfPickup(o)) placardSelfPickupCount++;
    (o.remarks || []).forEach(r => {
      if (r.startsWith('客收')) {
        kesuCount.count++;
      } else if (remarkCount[r] !== undefined) {
        remarkCount[r]++;
      }
    });
  });

  minibusOrders.forEach(o => {
    if (!dailyStats[o.date]) {
      dailyStats[o.date] = { count: 0, settlement: 0, customerCollection: 0, placardDeduction: 0, minibusMinutes: 0, minibusPerformance: 0, pending: 0 };
    }
    const minutes = billableMinibusMinutes(o);
    const performance = getMinibusPerformance(o);
    minibusMinutesTotal += minutes;
    minibusPerformanceTotal += performance;
    dailyStats[o.date].minibusMinutes += minutes;
    dailyStats[o.date].minibusPerformance += performance;
  });

  const tripCount = activeOrders.length;
  const airportPerformanceTotal = settlementTotal + customerCollectionTotal - placardDeductionTotal;
  const performanceTotal = airportPerformanceTotal + minibusPerformanceTotal;
  const avgPerTrip = tripCount ? airportPerformanceTotal / tripCount : 0;
  const pendingSuffix = pendingPriceCount ? '+待確認' : '';
  const sortedDates = Object.keys(dailyStats).sort((a, b) => {
    const [aMonth, aDay] = a.split('/').map(Number);
    const [bMonth, bDay] = b.split('/').map(Number);
    return (aMonth * 100 + aDay) - (bMonth * 100 + bDay);
  });
  const firstDate = sortedDates[0];
  const lastDate = sortedDates[sortedDates.length - 1];

  const lines = [];
  lines.push(`${year}年${month}月結算報表`);
  lines.push(`資料涵蓋：${firstDate}${firstDate === lastDate ? '' : `～${lastDate}`}`);
  lines.push(minibusOrders.length
    ? '統計口徑：未取消；總業績＝機場接送業績＋桃小巴業績'
    : '統計口徑：未取消；業績＝結算價＋客收－舉牌服務扣款');
  lines.push(`總趟數：${tripCount} 趟`);
  lines.push(`結算價總額：${fmtP(settlementTotal)}${pendingSuffix}`);
  lines.push(`客收總額：${fmtP(customerCollectionTotal)}（共${kesuCount.count}筆）`);
  lines.push(`舉牌服務扣款：${fmtP(placardDeductionTotal)}（${placardDeductionCount}筆）`);
  if (minibusOrders.length) {
    lines.push(`機場接送業績：${fmtP(airportPerformanceTotal)}${pendingSuffix}`);
    lines.push(`桃小巴班次：${minibusOrders.length} 筆`);
    lines.push(`桃小巴時數：${formatHoursFromMinutes(minibusMinutesTotal)}`);
    lines.push(`桃小巴業績：${fmtP(minibusPerformanceTotal)}`);
  }
  lines.push(`業績總額：${fmtP(performanceTotal)}${pendingSuffix}`);
  if (pendingPriceCount) {
    lines.push(`待確認結算價：${pendingPriceCount} 筆（已知客收仍納入業績）`);
  }
  if (tripCount) lines.push(`${minibusOrders.length ? '平均每趟機場接送業績' : '平均每趟業績'}：${fmtP(Math.round(avgPerTrip * 10) / 10)}${pendingSuffix}`);
  if (remarkCount.舉牌 > 0) lines.push(`舉牌次數：${remarkCount.舉牌}`);
  if (placardSelfPickupCount > 0) lines.push(`舉牌自接：${placardSelfPickupCount}筆（以舉牌*表示，不扣款）`);
  if (remarkCount.安椅 > 0) lines.push(`安椅次數：${remarkCount.安椅}`);
  if (remarkCount.增高墊 > 0) lines.push(`增高墊次數：${remarkCount.增高墊}`);
  lines.push('每日明細：');
  sortedDates.forEach(date => {
    const stats = dailyStats[date];
    const dailyAirportPerformance = stats.settlement + stats.customerCollection - stats.placardDeduction;
    const dailyPerformance = dailyAirportPerformance + stats.minibusPerformance;
    const dailyPendingSuffix = stats.pending ? '+待確認' : '';
    const minibusPart = stats.minibusMinutes > 0
      ? `，桃小巴${formatHoursFromMinutes(stats.minibusMinutes)}／${fmtP(stats.minibusPerformance)}` : '';
    lines.push(`${date}：${stats.count} 趟，結算價${fmtP(stats.settlement)}${dailyPendingSuffix}，客收${fmtP(stats.customerCollection)}，舉牌扣款${fmtP(stats.placardDeduction)}${minibusPart}，業績${fmtP(dailyPerformance)}${dailyPendingSuffix}`);
  });

  return lines.join('\n');
}

function compareServiceDate(a, b) {
  const [am, ad] = String(a.date || '').split('/').map(Number);
  const [bm, bd] = String(b.date || '').split('/').map(Number);
  return (am * 100 + ad) - (bm * 100 + bd) || toMin(a.time || '00:00') - toMin(b.time || '00:00');
}

async function loadMonthlyActiveOrders(groupId, month, year) {
  if (!ordersCollection) return null;
  const datePattern = new RegExp(`^${month}/\\d{1,2}$`);
  const records = await readServiceOrders(groupId, year, { $regex: datePattern });
  return records.filter(record => !record.isPlaceholder && !record.isShuttle).sort(compareServiceDate);
}

function reportTokenKey() {
  return crypto.createHash('sha256').update(`monthly-excel|${CHANNEL_SECRET}`).digest();
}

function createMonthlyExcelToken(groupId, year, month, nowMs = Date.now()) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', reportTokenKey(), iv);
  const payload = Buffer.from(JSON.stringify({ v: 1, groupId, year, month, exp: nowMs + 24 * 60 * 60 * 1000 }));
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

function verifyMonthlyExcelToken(token, nowMs = Date.now()) {
  try {
    if (typeof token !== 'string' || token.length < 40 || token.length > 2048) return null;
    const packed = Buffer.from(token, 'base64url');
    if (packed.length < 29) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', reportTokenKey(), packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    const decoded = JSON.parse(Buffer.concat([
      decipher.update(packed.subarray(28)), decipher.final(),
    ]).toString('utf8'));
    if (decoded.v !== 1 || !decoded.groupId || !Number.isInteger(decoded.year) ||
        decoded.year < 2020 || decoded.year > 2100 || !Number.isInteger(decoded.month) ||
        decoded.month < 1 || decoded.month > 12 || !Number.isFinite(decoded.exp) || decoded.exp < nowMs) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function createMonthlyExcelDownloadUrl(groupId, year, month) {
  const baseUrl = (process.env.RENDER_EXTERNAL_URL || 'https://order-bot-45x0.onrender.com').replace(/\/$/, '');
  return `${baseUrl}/reports/monthly.xlsx?token=${encodeURIComponent(createMonthlyExcelToken(groupId, year, month))}`;
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function excelColumnName(index) {
  let result = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    result = String.fromCharCode(65 + ((n - 1) % 26)) + result;
  }
  return result;
}

function worksheetXml(rows, widths, autoFilterRef = '') {
  const rowXml = rows.map((row, rowIndex) => {
    const cells = row.map((cell, columnIndex) => {
      const model = cell && typeof cell === 'object' && !Array.isArray(cell) && Object.hasOwn(cell, 'value')
        ? cell : { value: cell };
      const ref = `${excelColumnName(columnIndex)}${rowIndex + 1}`;
      const style = model.style ? ` s="${model.style}"` : '';
      if (typeof model.value === 'number' && Number.isFinite(model.value)) {
        return `<c r="${ref}"${style}><v>${model.value}</v></c>`;
      }
      return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xmlEscape(model.value)}</t></is></c>`;
    }).join('');
    return `<row r="${rowIndex + 1}">${cells}</row>`;
  }).join('');
  const cols = widths.map((width, index) =>
    `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('');
  const filter = autoFilterRef ? `<autoFilter ref="${autoFilterRef}"/>` : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols>${cols}</cols><sheetData>${rowXml}</sheetData>${filter}</worksheet>`;
}

function styledRow(values, style) {
  return values.map(value => ({ value, style }));
}

async function buildMonthlyWorkbook(groupId, month, year = getBusinessDateParts().year) {
  const orders = await loadMonthlyActiveOrders(groupId, month, year);
  if (!orders?.length) return null;

  const airportOrders = orders.filter(order => !order.isMinibus);
  const minibusOrders = orders.filter(order => order.isMinibus);
  let settlementTotal = 0;
  let customerTotal = 0;
  let placardDeductionTotal = 0;
  let minibusMinutesTotal = 0;
  let minibusPerformanceTotal = 0;
  let pendingCount = 0;
  const daily = new Map();
  for (const order of orders) {
    const stats = daily.get(order.date) || {
      trips: 0, settlement: 0, customer: 0, placardDeduction: 0,
      minibusMinutes: 0, minibusPerformance: 0, pending: 0,
    };
    if (order.isMinibus) {
      const minutes = billableMinibusMinutes(order);
      const minibusPerformance = getMinibusPerformance(order);
      minibusMinutesTotal += minutes;
      minibusPerformanceTotal += minibusPerformance;
      stats.minibusMinutes += minutes;
      stats.minibusPerformance += minibusPerformance;
      daily.set(order.date, stats);
      continue;
    }
    const settlement = typeof order.price === 'number' ? order.price : 0;
    const customer = getCustomerCollectionTotal(order);
    const placardDeduction = getPlacardDeduction(order);
    settlementTotal += settlement;
    customerTotal += customer;
    placardDeductionTotal += placardDeduction;
    if (typeof order.price !== 'number' && customer <= 0) pendingCount++;
    stats.trips++;
    stats.settlement += settlement;
    stats.customer += customer;
    stats.placardDeduction += placardDeduction;
    if (typeof order.price !== 'number' && customer <= 0) stats.pending++;
    daily.set(order.date, stats);
  }

  const dates = [...daily.keys()].sort((a, b) => compareServiceDate({ date: a }, { date: b }));
  const airportPerformanceTotal = settlementTotal + customerTotal - placardDeductionTotal;
  const performanceTotal = airportPerformanceTotal + minibusPerformanceTotal;
  const summaryRows = [
    styledRow([`${year}年${month}月結算報表`, ''], 2),
    ['群組代碼', anonymizeId(groupId)],
    ['資料涵蓋', `${dates[0]}${dates.length > 1 ? `～${dates.at(-1)}` : ''}`],
    ['機場接送總趟數', airportOrders.length],
    ['結算價總額', settlementTotal],
    ['客收總額', customerTotal],
    ['舉牌服務扣款', placardDeductionTotal],
    ['機場接送業績', airportPerformanceTotal],
    ...(minibusOrders.length ? [
      ['桃小巴班次', minibusOrders.length],
      ['桃小巴時數', minibusMinutesTotal / 60],
      ['桃小巴業績', minibusPerformanceTotal],
    ] : []),
    ['業績總額', performanceTotal],
    ['平均每趟機場接送業績', airportOrders.length ? Math.round((airportPerformanceTotal / airportOrders.length) * 10) / 10 : 0],
    ['待確認金額筆數', pendingCount],
    [],
    styledRow(['日期', '機場趟數', '結算價', '客收', '舉牌扣款', '桃小巴時數', '桃小巴業績', '業績', '待確認筆數'], 1),
    ...dates.map(date => {
      const stats = daily.get(date);
      return [date, stats.trips, stats.settlement, stats.customer, stats.placardDeduction,
        stats.minibusMinutes / 60, stats.minibusPerformance,
        stats.settlement + stats.customer - stats.placardDeduction + stats.minibusPerformance, stats.pending];
    }),
  ];
  const detailRows = [
    styledRow(['日期', '開始時間', '結束時間', '業務類型', '接送', '縣市區域／班次', '人數', '訂單編號', '結算價', '客收', '舉牌扣款', '桃小巴時數', '業績', '必要備註'], 1),
    ...orders.map(order => {
      if (order.isMinibus) {
        return [
          order.date || '', order.time || '', order.endTime || '', '桃小巴', '', order.minibusLabel || '桃小巴', '', '', '', '', '',
          billableMinibusMinutes(order) / 60, getMinibusPerformance(order), '',
        ];
      }
      const settlement = typeof order.price === 'number' ? order.price : 0;
      const customer = getCustomerCollectionTotal(order);
      const placardDeduction = getPlacardDeduction(order);
      return [
        order.date || '', order.time || '', '', '機場接送', order.type || '', order.loc || '', order.pax ?? '',
        order.orderId || '', typeof order.price === 'number' ? order.price : '', customer,
        placardDeduction, '', settlement + customer - placardDeduction, getSummaryLineRemarks(order).join('、'),
      ];
    }),
  ];

  const summaryHeaderRow = summaryRows.findIndex(row => row?.[0]?.value === '日期') + 1;

  const created = new Date().toISOString();
  const files = {
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="月結總表" sheetId="1" r:id="rId1"/><sheet name="訂單明細" sheetId="2" r:id="rId2"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'),
    'xl/styles.xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="3"><font><sz val="11"/><name val="Arial"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Arial"/></font><font><b/><sz val="14"/><name val="Arial"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F4E78"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border/><border><left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>'),
    'xl/worksheets/sheet1.xml': strToU8(worksheetXml(summaryRows, [22, 18, 16, 16, 16, 16, 16, 16, 16], `A${summaryHeaderRow}:I${summaryRows.length}`)),
    'xl/worksheets/sheet2.xml': strToU8(worksheetXml(detailRows, [12, 12, 12, 14, 10, 24, 10, 18, 14, 14, 14, 14, 14, 18], `A1:N${detailRows.length}`)),
    'docProps/core.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${year}年${month}月機場接送月結</dc:title><dc:creator>Airport Transfer Bot</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${created}</dcterms:created></cp:coreProperties>`),
    'docProps/app.xml': strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Airport Transfer Bot</Application></Properties>'),
  };
  return Buffer.from(zipSync(files, { level: 6 }));
}

app.get('/', (req, res) => res.send('訂單簡表 Bot 運行中 ✅'));
app.get('/health', (req, res) => {
  const databaseReady = Boolean(ordersCollection);
  const status = databaseReady ? 200 : 503;
  res.status(status).json({
    status: databaseReady ? 'ok' : 'degraded',
    version: BOT_VERSION,
    lineConfigured: Boolean(CHANNEL_SECRET && CHANNEL_ACCESS_TOKEN),
    databaseReady,
    testMode: TEST_MODE,
    unsendAutoPush: UNSEND_AUTO_PUSH,
    timeZone: BUSINESS_TIME_ZONE,
  });
});

app.get('/reports/monthly.xlsx', async (req, res) => {
  const payload = verifyMonthlyExcelToken(req.query.token);
  if (!payload) return res.status(403).type('text/plain').send('下載連結無效或已過期，請回到原 LINE 群組重新輸入月結 Excel 指令。');
  try {
    const workbook = await buildMonthlyWorkbook(payload.groupId, payload.month, payload.year);
    if (!workbook) return res.status(404).type('text/plain').send('這個月份目前沒有可匯出的有效訂單。');
    const filename = `airport-transfer-${payload.year}-${String(payload.month).padStart(2, '0')}.xlsx`;
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(workbook.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.send(workbook);
  } catch (err) {
    console.error('月結 Excel 產生失敗:', err.message);
    return res.status(500).type('text/plain').send('Excel 產生失敗，請稍後回到 LINE 群組重新操作。');
  }
});

// 每天檢查是否為月底最後一天 23:50，自動發送當月月結
let lastMonthlyReportSent = ''; // 記錄格式 'YYYY-MM'，避免同月重複發送
async function getKnownGroupIds() {
  const ids = new Set(Object.keys(groupIds));
  if (ordersCollection) {
    try {
      const persistedIds = await ordersCollection.distinct('groupId');
      persistedIds.filter(Boolean).forEach(id => ids.add(id));
    } catch (err) {
      console.error('MongoDB 群組清單查詢失敗:', err.message);
    }
  }
  return [...ids];
}

async function runMonthlyScheduler(now = new Date()) {
  if (TEST_MODE) return; // 月結仍可手動輸入「月結」以 Reply API 查詢
  const businessNow = getBusinessDateParts(now);
  if (businessNow.hour !== 23 || businessNow.minute !== 50) return;

  const lastDay = new Date(Date.UTC(businessNow.year, businessNow.month, 0)).getUTCDate();
  if (businessNow.day !== lastDay) return;

  const monthKey = `${businessNow.year}-${businessNow.month}`;
  if (lastMonthlyReportSent === monthKey) return;
  lastMonthlyReportSent = monthKey;

  for (const groupId of await getKnownGroupIds()) {
    const report = await buildMonthlyReport(groupId, businessNow.month, businessNow.year);
    try {
      await pushMessage(groupId, report);
    } catch (err) {
      console.error('LINE 月結推送失敗:', err.response?.data || err.message);
    }
  }
}

if (!IS_TEST_RUNTIME) {
  setInterval(() => runMonthlyScheduler().catch(err => {
    console.error('月結排程執行失敗:', err.message);
  }), 60 * 1000);
}

// ── 防止 Render 免費方案休眠：每 13 分鐘自我 ping 一次 ──
const SELF_URL = process.env.RENDER_EXTERNAL_URL || 'https://order-bot-45x0.onrender.com';
if (!IS_TEST_RUNTIME) {
  setInterval(() => {
    axios.get(SELF_URL).catch(() => {}); // 失敗也沒關係，純粹是為了保持喚醒
  }, 13 * 60 * 1000);
}

app.use((err, req, res, next) => {
  if (!err) return next();
  if (err.type === 'entity.too.large') return res.status(413).type('text/plain').send('Request too large');
  if (err.type === 'encoding.unsupported') return res.status(415).type('text/plain').send('Compressed requests are not supported');
  if (err instanceof SyntaxError) return res.status(400).type('text/plain').send('Invalid JSON');
  console.error('HTTP 請求處理失敗:', err.message);
  return res.status(400).type('text/plain').send('Bad request');
});

const PORT = process.env.PORT || 3000;
if (!IS_TEST_RUNTIME) {
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
}

// 只供自動化測試使用；正式執行時不影響 Bot 行為。
module.exports = {
  app,
  REGIONS_BY_CITY,
  OFFICIAL_REGIONS,
  compactLocation,
  parseDispatchAction,
  parseAddr,
  parseAddrNoDefault,
  parseOrders,
  parseSelfCustomer,
  parsePlaceholder,
  parseMinibusShift,
  parseTransferOrder,
  parseDriverReportOrder,
  parseTableOrder,
  toLineMessages,
  buildSummary,
  buildRequestedSummary,
  buildCommandHelp,
  getOperationalRemarks,
  getSummaryLineRemarks,
  hasPlacardService,
  isPlacardSelfPickup,
  getPlacardDeduction,
  getMinibusPerformance,
  formatHoursFromMinutes,
  clearMatchingPlaceholder,
  placeholderMatchesOrder,
  normalizeDate,
  extractServiceYear,
  getBusinessDateParts,
  getTodayStr,
  parseMonthCommand,
  parseMonthlyExcelCommand,
  parseYearMonthCommand,
  verifySignature,
  getDateOrders,
  setChanged,
  findOrderDate,
  runDailyScheduler,
  runMonthlyScheduler,
  acquireSourceQueue,
  saveOrderToMongo,
  markOrderCancelledInMongo,
  blockOrderReactivation,
  handleLineUnsend,
  buildMonthlyReport,
  buildMonthlyWorkbook,
  createMonthlyExcelToken,
  verifyMonthlyExcelToken,
  createMonthlyExcelDownloadUrl,
  buildGroupDiagnostic,
  anonymizeId,
  getOrderStorageKey,
  resolveOrderStorageKey,
  extractCustomerKey,
  dedupeOrderRecords,
  repairConfirmedLegacyData,
  repairLegacySeptember11,
  repairSeptember7,
  __setOrdersCollectionForTests(collection) {
    if (!IS_TEST_RUNTIME) throw new Error('僅限測試環境');
    ordersCollection = collection;
  },
  __state: { dailyOrders, hasChanges, lastActiveDate, groupIds },
};
