/**
 * geo.js — القرب من الموقع: إحداثيات الأحياء، والمسافة، وتطبيع الأسماء.
 *
 * موقع المشروع معروف بإحداثياته، وموقع المتقدم يُقدَّر من مركز حيّه:
 *   1) تطبيع اسم الحي («حي الملقا» = «ملقا» = «الملقا»).
 *   2) بيانات أحياء العنوان الوطني المفتوحة (homaily/Saudi-Arabia-Regions-Cities-and-Districts،
 *      ترخيص GPL-2.0): تُنزَّل إلى خادمنا مرة بزر في الإعدادات، ويُحسب مركز كل حي من
 *      حدوده ويُحفظ في geo_districts. لا تُنشر ولا تُحفظ في المستودع.
 *   3) ما لا يوجد فيها: Google Geocoding إن ضُبط GOOGLE_MAPS_API_KEY (مرة لكل اسم حي).
 *   4) كل نتيجة تُحفظ في neighborhood_geo، والموظف يصحح أي حي يدوياً.
 *
 * ⚠️ لا يرمي عند التحميل. والاستيراد لا يعمل إلا بزر المدير.
 */

const schema = require('./schema');
const db = schema.db;

// نسخة مثبّتة من البيانات — نفس الملف في كل استيراد، فالنتيجة قابلة للتكرار
const DATASET_COMMIT = '7e322945fa9f6d696a54ba3e9038e0e750e9692d';
const DATASET_BASE = `https://raw.githubusercontent.com/homaily/Saudi-Arabia-Regions-Cities-and-Districts/${DATASET_COMMIT}`;
const DATASET_URLS = {
  districts: `${DATASET_BASE}/geojson/districts.geojson`,
  cities: `${DATASET_BASE}/json/cities_lite.json`,
};
const SOURCE_LINK = 'https://github.com/homaily/Saudi-Arabia-Regions-Cities-and-Districts';

// مدننا (routes/regions.js) التي تسميها البيانات باسم آخر
const CITY_ALIASES = {
  'الاحساء': ['الهفوف', 'المبرز'],
};

// ─── تطبيع العربية ───────────────────────────────────────────────────────────
function normalizeAr(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')       // تشكيل وتطويل
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[^\p{L}\p{N}]+/gu, ' ')                   // ترقيم ورموز ووجوه
    .replace(/\s+/g, ' ')
    .trim();
}

/** اسم حي → مفتاح المطابقة: بلا «حي» وبلا «ال» التعريف في أوله */
function neighborhoodKey(text) {
  let t = normalizeAr(text).replace(/^(حي|حى|مخطط)\s+/, '').trim();
  t = t.replace(/^ال(?=\S{2,})/, '');
  return t;
}

const cityKey = (text) => normalizeAr(text).replace(/^مدينه\s+/, '');

/** مدينتنا → أسماء المدن المقابلة في البيانات (مطبّعة) */
function cityVariants(city) {
  const k = cityKey(city);
  return [k, ...(CITY_ALIASES[k] || []).map(cityKey)];
}

// ─── الهندسة ─────────────────────────────────────────────────────────────────
/** مركز مضلع (حلقة [lon, lat]) بمعادلة المساحة، ومتوسط الرؤوس إن انعدمت المساحة */
function ringCentroid(ring) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % n];
    const f = x1 * y2 - x2 * y1;
    a += f; cx += (x1 + x2) * f; cy += (y1 + y2) * f;
  }
  if (Math.abs(a) < 1e-12) {
    const s = ring.reduce((acc, [x, y]) => [acc[0] + x, acc[1] + y], [0, 0]);
    return { lng: s[0] / ring.length, lat: s[1] / ring.length };
  }
  return { lng: cx / (3 * a), lat: cy / (3 * a) };
}

function geometryCentroid(geom) {
  if (!geom) return null;
  const rings = geom.type === 'Polygon' ? [geom.coordinates?.[0]]
    : geom.type === 'MultiPolygon' ? geom.coordinates.map(p => p?.[0]) : [];
  const valid = rings.filter(r => Array.isArray(r) && r.length >= 3);
  if (!valid.length) return null;
  // MultiPolygon: مركز الجزء الأكبر عدداً للرؤوس — يكفي لحي
  valid.sort((x, y) => y.length - x.length);
  const c = ringCentroid(valid[0]);
  return Number.isFinite(c.lat) && Number.isFinite(c.lng) ? c : null;
}

/** المسافة بالكيلومتر (خط مستقيم) */
function haversineKm(a, b) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const inSaudi = (p) => p && p.lat >= 16 && p.lat <= 33 && p.lng >= 34 && p.lng <= 56;

/**
 * إحداثيات من نص الموظف: «24.7741, 46.6386» أو رابط خرائط Google
 * (…/@24.77,46.63,15z أو ?q=24.77,46.63 أو !3d24.77!4d46.63). الروابط المختصرة
 * (maps.app.goo.gl) لا تحمل الإحداثيات — يُطلب نسخها.
 */
function parseLatLng(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const pick = (lat, lng) => {
    const p = { lat: Number(lat), lng: Number(lng) };
    return inSaudi(p) ? p : null;
  };
  let m = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/.exec(s);
  if (m) return pick(m[1], m[2]);
  m = /@(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/.exec(s);
  if (m) return pick(m[1], m[2]);
  m = /[?&](?:q|query|ll|destination)=(-?\d+(?:\.\d+)?)(?:,|%2C)\s*(-?\d+(?:\.\d+)?)/i.exec(s);
  if (m) return pick(m[1], m[2]);
  m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,،\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(s);
  if (m) return pick(m[1], m[2]);
  return null;
}

// ─── الاستيراد (زر المدير) ───────────────────────────────────────────────────
async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'artal-sentinel' } });
  if (!res.ok) throw new Error(`تعذّر تنزيل البيانات — HTTP ${res.status}`);
  return res.json();
}

/**
 * يحسب مراكز الأحياء من مصدر البيانات ويحفظها. sources للاختبار المحلي:
 * { districts: <كائن GeoJSON>, cities: <مصفوفة> } بدل التنزيل.
 */
async function importDistricts({ sources = null } = {}) {
  if (!schema.state.ok) throw new Error('مخطط الحملات غير جاهز');
  const t0 = Date.now();
  const districts = sources?.districts || await fetchJson(DATASET_URLS.districts, 120000);
  const cities = sources?.cities || await fetchJson(DATASET_URLS.cities, 30000);
  const cityName = new Map((Array.isArray(cities) ? cities : []).map(c => [Number(c.city_id), String(c.name_ar || '')]));

  const rows = [];
  for (const f of districts?.features || []) {
    const p = f?.properties || {};
    const c = geometryCentroid(f?.geometry);
    const name = String(p.name_ar || '').trim();
    if (!c || !name || !p.district_id) continue;
    const city = cityName.get(Number(p.city_id)) || '';
    rows.push([
      Number(p.district_id), Number(p.city_id) || null, Number(p.region_id) || null,
      name.slice(0, 120), neighborhoodKey(name).slice(0, 120), city.slice(0, 80), cityKey(city).slice(0, 80),
      Number(c.lat.toFixed(6)), Number(c.lng.toFixed(6)),
    ]);
  }
  if (rows.length < 100) throw new Error(`بيانات ناقصة — ${rows.length} حياً فقط`);

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('DELETE FROM geo_districts');
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      await conn.query(
        `INSERT INTO geo_districts (district_id, city_id, region_id, name_ar, name_norm, city_name_ar, city_norm, lat, lng)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
        chunk.flat()
      );
    }
    // نتائج البيانات المحفوظة سابقاً تُعاد حسابها؛ تصحيحات الموظف وGoogle تبقى
    await conn.query("DELETE FROM neighborhood_geo WHERE source IN ('dataset', 'none')");
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  await db.setSettings({ geo_districts_imported_at: new Date().toISOString(), geo_districts_count: String(rows.length) });
  return { count: rows.length, cities: new Set(rows.map(r => r[1])).size, ms: Date.now() - t0 };
}

async function status() {
  if (!schema.state.ok) return { ready: false, count: 0 };
  const r = await db.get('SELECT COUNT(*) AS c, COUNT(DISTINCT city_id) AS cities FROM geo_districts');
  const s = await db.getSettings();
  return {
    ready: true, count: Number(r?.c) || 0, cities: Number(r?.cities) || 0,
    importedAt: s.geo_districts_imported_at || '', googleKey: Boolean(process.env.GOOGLE_MAPS_API_KEY),
    source: SOURCE_LINK, commit: DATASET_COMMIT.slice(0, 7),
  };
}

// ─── البحث عن حي ─────────────────────────────────────────────────────────────
async function googleGeocode(name, city) {
  const key = String(process.env.GOOGLE_MAPS_API_KEY || '').trim();
  if (!key) return null;
  const q = encodeURIComponent(`حي ${name}، ${city}، السعودية`);
  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${q}&language=ar&region=sa&components=country:SA&key=${encodeURIComponent(key)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const d = await res.json();
    const r = d?.results?.[0];
    const loc = r?.geometry?.location;
    if (d?.status !== 'OK' || !loc) return null;
    // نتيجة على مستوى الدولة أو المنطقة لا تفيد — نريد حياً أو مكاناً داخل مدينة
    const types = r.types || [];
    if (types.includes('country') || types.includes('administrative_area_level_1')) return null;
    return { lat: Number(loc.lat), lng: Number(loc.lng) };
  } catch (e) {
    console.warn('[Geo] google geocode:', e.message);
    return null;
  }
}

/**
 * يبني دالة بحث لمدينة واحدة: تحمّل أحياءها وما حُفظ من نتائج مرة، ثم تجيب لكل
 * اسم حي بإحداثياته ومصدرها. site: موقع الحملة — نتيجة Google أبعد من 80 كم عنه
 * تُرفض (غالباً حي بالاسم نفسه في مدينة أخرى).
 */
async function cityResolver(city, { site = null, googleBudget = 100 } = {}) {
  const variants = cityVariants(city);
  const primary = variants[0];
  const ph = variants.map(() => '?').join(', ');
  const [dist, cached] = await Promise.all([
    db.all(`SELECT district_id, name_norm, lat, lng FROM geo_districts WHERE city_norm IN (${ph})`, variants),
    db.all('SELECT name_norm, lat, lng, source, district_id, updated_at FROM neighborhood_geo WHERE city_norm = ?', [primary]),
  ]);
  const byName = new Map();
  for (const d of dist) if (!byName.has(d.name_norm)) byName.set(d.name_norm, d);
  const cache = new Map(cached.map(c => [c.name_norm, c]));
  let googleLeft = googleBudget;

  async function save(name, value) {
    await db.run(
      `INSERT INTO neighborhood_geo (city_norm, name_norm, lat, lng, source, district_id)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE lat = VALUES(lat), lng = VALUES(lng), source = VALUES(source),
                               district_id = VALUES(district_id), updated_at = CURRENT_TIMESTAMP`,
      [primary, name, value.lat ?? null, value.lng ?? null, value.source, value.district_id ?? null]
    ).catch(e => console.error('[Geo] cache:', e.message));
    cache.set(name, { name_norm: name, ...value, updated_at: new Date() });
  }

  return async function resolve(neighborhood) {
    const key = neighborhoodKey(neighborhood);
    if (!key) return null;
    const c = cache.get(key);
    // «none» يُعاد تجربته بعد 30 يوماً (قد تُضاف بيانات أو مفتاح Google)
    const stale = c && c.source === 'none' && Date.now() - new Date(c.updated_at).getTime() > 30 * 864e5;
    if (c && !stale) return c.source === 'none' ? null : { lat: Number(c.lat), lng: Number(c.lng), source: c.source };

    const d = byName.get(key);
    if (d) {
      await save(key, { lat: Number(d.lat), lng: Number(d.lng), source: 'dataset', district_id: d.district_id });
      return { lat: Number(d.lat), lng: Number(d.lng), source: 'dataset' };
    }
    if (googleLeft > 0 && process.env.GOOGLE_MAPS_API_KEY) {
      googleLeft--;
      const g = await googleGeocode(String(neighborhood).trim(), city);
      if (g && inSaudi(g) && (!site || haversineKm(site, g) <= 80)) {
        await save(key, { ...g, source: 'google' });
        return { ...g, source: 'google' };
      }
    }
    await save(key, { lat: null, lng: null, source: 'none' });
    return null;
  };
}

/** تصحيح يدوي لحي: إحداثيات من الموظف تُقدَّم على كل مصدر */
/**
 * مدينة موقعٍ من إحداثياته: أقرب مراكز الأحياء إليه (ضمن 25 كم)، ومدينتها بالأغلبية،
 * ثم مطابقتها لقائمة مدننا (routes/regions.js). النظام الرئيسي لا يرسل المدينة.
 * @returns {Promise<{city:string, km:number}|null>}
 */
async function inferCity(point, cities = []) {
  if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return null;
  const d = 0.25;   // ~25 كم — مربع بحث يستعمل الفهرس، ثم المسافة الحقيقية
  const rows = await db.all(
    `SELECT city_name_ar, city_norm, lat, lng FROM geo_districts
      WHERE lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`,
    [point.lat - d, point.lat + d, point.lng - d, point.lng + d]
  );
  if (!rows.length) return null;
  const near = rows.map(r => ({ ...r, km: haversineKm(point, { lat: Number(r.lat), lng: Number(r.lng) }) }))
    .filter(r => r.km <= 25).sort((a, b) => a.km - b.km).slice(0, 7);
  if (!near.length) return null;
  const votes = new Map();
  for (const r of near) votes.set(r.city_norm, (votes.get(r.city_norm) || 0) + 1 / (1 + r.km));
  const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
  // مدينة البيانات → مدينتنا: الاسم نفسه، أو مدينة تضمّها في CITY_ALIASES (الهفوف → الأحساء)
  const ours = cities.find(c => cityVariants(c).includes(best));
  if (!ours) return null;
  return { city: ours, km: Number(near[0].km.toFixed(2)) };
}

async function setManual(city, neighborhood, point) {
  const key = neighborhoodKey(neighborhood);
  if (!key || !inSaudi(point)) throw new Error('حي أو إحداثيات غير صالحة');
  await db.run(
    `INSERT INTO neighborhood_geo (city_norm, name_norm, lat, lng, source, district_id)
     VALUES (?, ?, ?, ?, 'manual', NULL)
     ON DUPLICATE KEY UPDATE lat = VALUES(lat), lng = VALUES(lng), source = 'manual', district_id = NULL, updated_at = CURRENT_TIMESTAMP`,
    [cityKey(city), key, point.lat, point.lng]
  );
}

module.exports = {
  inferCity,
  normalizeAr, neighborhoodKey, cityKey, cityVariants, haversineKm, parseLatLng, inSaudi, geometryCentroid,
  importDistricts, status, cityResolver, setManual, DATASET_URLS, SOURCE_LINK,
};
