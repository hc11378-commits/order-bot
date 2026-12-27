const { readFileSync } = require('node:fs');
const { writeFile, rename, unlink } = require('node:fs/promises');
const { join } = require('node:path');

const SNAPSHOT = join(__dirname, 'roads.json');
const SOURCE = 'https://www.ris.gov.tw/rs-opendata/api/v1/datastore/ODRP049';
const clean = value => String(value || '').normalize('NFKC').replace(/臺/g, '台').replace(/\s+/g, '');
const street = value => clean(value).replace(/([一二三四五六七八九十]+)(?=段)/g, (_, n) => {
  const digits = '零一二三四五六七八九';
  const parts = n.split('十');
  return parts.length === 2 ? String((digits.indexOf(parts[0]) || 1) * 10 + digits.indexOf(parts[1]))
    : String(digits.indexOf(n));
});
// 已核實的里名提示；全國道路仍以戶政司資料為準。
const villages = new Map([['劍潭里', '台北市中山區'], ['恆安里', '台北市中山區']]);
let index = new Map();
let districtsByCity = new Map();
let loadedYear;

function install(data) {
  const next = new Map();
  const areas = new Map();
  for (const [district, roads] of Object.entries(data.districts)) {
    const area = district.match(/^(.+?[市縣])(.+[市區鄉鎮])$/);
    if (area) {
      if (!areas.has(area[1])) areas.set(area[1], []);
      areas.get(area[1]).push(area[2]);
    }
    for (const road of roads) {
      const exact = street(road);
      for (const key of new Set([exact, exact.replace(/\d+段$/, '')])) {
        if (!next.has(key)) next.set(key, new Set());
        next.get(key).add(district);
      }
    }
  }
  index = next;
  districtsByCity = areas;
  loadedYear = data.year;
}
try { install(JSON.parse(readFileSync(SNAPSHOT, 'utf8'))); } catch (error) {
  if (error.code !== 'ENOENT') console.error('路名快照無法讀取:', error.message);
}

function inferDistrict(address, candidates = []) {
  const rest = clean(address);
  const villageMatch = rest.match(/^([^路街巷弄號段]{1,8}[里村])/);
  const village = villageMatch ? villages.get(villageMatch[1]) : null;
  const lookup = suffix => {
    const namedRoad = street(suffix.match(/^(.{1,24}?[路街道](?:[一二三四五六七八九十\d]+段)?)(?=[\d一二三四五六七八九十百之巷弄號()-]|$)/)?.[1]);
    return index.get(namedRoad) || index.get(namedRoad.replace(/\d+段$/, ''));
  };
  const nationwide = village ? lookup(rest.slice(villageMatch[1].length))
    : lookup(rest) || (villageMatch && lookup(rest.slice(villageMatch[1].length)));
  const matches = nationwide ? [...nationwide].filter(name => !candidates.length || candidates.includes(name)) : [];
  if (village && (!candidates.length || candidates.includes(village))) {
    if (nationwide && !matches.includes(village)) return null;
    return village;
  }
  return matches.length === 1 ? matches[0] : null;
}

async function download(year) {
  async function page(number) {
    const response = await fetch(`${SOURCE}/${year}?page=${number}`, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const data = await response.json();
    if (data.responseCode !== 'OD-0101-S' || Number(data.page) !== number || !Array.isArray(data.responseData))
      throw new Error('官方路名資料頁面不完整');
    return data;
  }
  const first = await page(1);
  const pages = Number(first.totalPage);
  if (!Number.isInteger(pages) || pages < 2 || pages > 100) throw new Error('路名頁數不符');
  const rows = [...first.responseData];
  for (let start = 2; start <= pages; start += 4) {
    const batch = await Promise.all(Array.from({ length: Math.min(4, pages - start + 1) }, (_, i) => page(start + i)));
    for (const item of batch) rows.push(...item.responseData);
  }
  if (rows.length !== Number(first.totalDataSize)) throw new Error('路名總筆數不符');
  const districts = new Map();
  const cities = new Set();
  for (const row of rows) {
    const city = clean(row.city), area = clean(row.site_id), road = clean(row.road);
    if (!city || !area.startsWith(city) || !road) continue;
    if (!districts.has(area)) districts.set(area, new Set());
    districts.get(area).add(road);
    cities.add(city);
  }
  if (cities.size < 21 || districts.size < 300 || rows.length < 25000)
    throw new Error(`全國路名涵蓋不足：${cities.size} 縣市、${districts.size} 區、${rows.length} 筆`);
  return { year, source: SOURCE, rows: rows.length, districts: Object.fromEntries(
    [...districts].sort().map(([key, values]) => [key, [...values].sort()])) };
}

async function refreshRoadIndex(now = new Date()) {
  const year = Number(new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'Asia/Taipei' }).format(now)) - 1911;
  const latest = await download(year).catch(error => {
    if (loadedYear === year) throw error;
    console.warn('當年度路名無法更新：', error.message);
    return download(year - 1);
  });
  if (loadedYear && latest.year < loadedYear) return;
  install(latest);
  const temp = SNAPSHOT + '.' + process.pid + '.tmp';
  try { await writeFile(temp, JSON.stringify(latest) + '\n'); await rename(temp, SNAPSHOT); }
  catch (error) { await unlink(temp).catch(() => {}); if (require.main === module) throw error; }
  return latest;
}

if (require.main === module) refreshRoadIndex().then(data => {
  if (data) console.log(`已更新民國 ${data.year} 年路名：${data.rows} 筆，${Object.keys(data.districts).length} 個行政區有路名`);
}).catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { inferDistrict, refreshRoadIndex, indexedDistricts: city => districtsByCity.get(city) || [] };
