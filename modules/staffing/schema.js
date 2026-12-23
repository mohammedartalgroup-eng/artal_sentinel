/**
 * schema.js — جداول وحدة «وكيل التوظيف» كلها (modules/staffing).
 *
 * الوحدة معزولة عن بقية النظام:
 *  • كل الجداول هنا جديدة وتخص الوحدة وحدها — لا تعديل على أي جدول قائم.
 *  • لا يرمي عند التحميل ولا process.exit: فشل المخطط يُسجَّل ويعطّل الوحدة
 *    وحدها، وبقية الموقع يعمل كما هو.
 *  • كل مفاتيحها مطفأة افتراضياً (settings.js) — INSERT IGNORE لا يدهس ما ضبطه المدير.
 *  • المؤقّتات (دورة الحملات والتنظيف) لا تعمل شيئاً ما دامت المفاتيح مطفأة، و unref
 *    حتى لا تمنع إيقاف الخادم.
 */

const db = require('../../database/db');
const { DEFAULTS } = require('./settings');

const state = { ok: false, error: null };

async function waitForTables(names, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      let all = true;
      for (const n of names) {
        const [rows] = await db.query('SHOW TABLES LIKE ?', [n]);
        if (!rows.length) { all = false; break; }
      }
      if (all) return true;
    } catch (e) { /* القاعدة لم تجهز بعد */ }
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

/** يضيف الأعمدة الناقصة لجدول من جداول الوحدة (ترقية بلا فقد بيانات) */
async function addColumns(conn, table, defs) {
  const [rows] = await conn.query(
    'SELECT COLUMN_NAME AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]
  );
  const have = new Set(rows.map(r => r.c));
  for (const [name, ddl] of defs) {
    if (!have.has(name)) await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${name}\` ${ddl}`);
  }
}

async function addIndex(conn, table, name, cols) {
  const [rows] = await conn.query(
    'SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1', [table, name]
  );
  if (!rows.length) await conn.query(`ALTER TABLE \`${table}\` ADD INDEX \`${name}\` (${cols})`);
}

async function init() {
  if (!await waitForTables(['applicants', 'settings'])) {
    throw new Error('جدولا applicants و settings غير جاهزين — تُعطَّل وحدة وكيل التوظيف');
  }

  const conn = await db.getConnection();
  try {
    // ─── الردود الواردة (المرحلة 1) ────────────────────────────────────────
    await conn.query(`
      CREATE TABLE IF NOT EXISTS wa_inbound (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        channel         VARCHAR(10)  NOT NULL,
        event           VARCHAR(30)  NOT NULL,
        direction       VARCHAR(3)   NOT NULL,
        session_ref     VARCHAR(64)  DEFAULT NULL,
        chat_id         VARCHAR(120) DEFAULT NULL,
        phone           VARCHAR(10)  DEFAULT NULL,
        msg_type        VARCHAR(20)  DEFAULT NULL,
        body            TEXT         DEFAULT NULL,
        provider_msg_id VARCHAR(191) NOT NULL,
        sent_at         DATETIME     DEFAULT NULL,
        created_at      DATETIME     DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_provider_msg (channel, provider_msg_id),
        INDEX idx_phone   (phone, id),
        INDEX idx_created (created_at),
        INDEX idx_event   (event, created_at)
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    //  channel: openwa | chatwoot · direction: in (من المتقدم) | out (من رقمنا) | sys (حدث جلسة)
    //  session_ref: جلسة OpenWA أو صندوق Chatwoot · phone: 05XXXXXXXX (يُملأ لاحقاً لمعرّف @lid)

    // ─── الحملات ────────────────────────────────────────────────────────────
    await conn.query(`
      CREATE TABLE IF NOT EXISTS staffing_campaigns (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        need_id       INT          DEFAULT NULL,
        title         VARCHAR(160) NOT NULL,
        city          VARCHAR(60)  NOT NULL DEFAULT '',
        job_title     VARCHAR(100) DEFAULT NULL,
        gender        VARCHAR(6)   NOT NULL DEFAULT 'any',
        site_lat      DECIMAL(9,6) NOT NULL,
        site_lng      DECIMAL(9,6) NOT NULL,
        radius_km     SMALLINT     NOT NULL DEFAULT 15,
        count_needed  SMALLINT     NOT NULL,
        count_hired   SMALLINT     NOT NULL DEFAULT 0,
        deadline      DATE         DEFAULT NULL,
        site_card     TEXT         DEFAULT NULL,
        status        VARCHAR(12)  NOT NULL DEFAULT 'draft',
        wave_no       SMALLINT     NOT NULL DEFAULT 0,
        pool_summary  TEXT         DEFAULT NULL,
        created_by    VARCHAR(100) DEFAULT NULL,
        approved_by   VARCHAR(100) DEFAULT NULL,
        approved_at   DATETIME     DEFAULT NULL,
        closed_at     DATETIME     DEFAULT NULL,
        created_at    DATETIME     DEFAULT CURRENT_TIMESTAMP,
        updated_at    DATETIME     DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_need (need_id),
        INDEX idx_status (status)
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    await addColumns(conn, 'staffing_campaigns', [
      ['source',        "VARCHAR(10)  NOT NULL DEFAULT 'manual'"],   // manual | artalsys
      ['city_source',   'VARCHAR(10)  DEFAULT NULL'],                // payload | inferred | manual
      ['shift_id',      'INT          DEFAULT NULL'],
      ['zone_id',       'INT          DEFAULT NULL'],
      ['zone_name',     'VARCHAR(160) DEFAULT NULL'],
      ['project_name',  'VARCHAR(160) DEFAULT NULL'],
      ['area_name',     'VARCHAR(120) DEFAULT NULL'],
      ['shift_label',   'VARCHAR(60)  DEFAULT NULL'],
      ['requested_by',  'VARCHAR(100) DEFAULT NULL'],
      ['interviewers',  'VARCHAR(500) DEFAULT NULL'],                // بريد المقابلين، مفصولاً بفواصل
      ['next_wave_at',  'DATETIME     DEFAULT NULL'],
      ['stalled_at',    'DATETIME     DEFAULT NULL'],
      ['filled_at',     'DATETIME     DEFAULT NULL'],
      ['close_reason',  'VARCHAR(255) DEFAULT NULL'],
    ]);
    //  status: draft (تُراجع قائمتها) | active (ترسل) | paused | closed

    await conn.query(`
      CREATE TABLE IF NOT EXISTS campaign_candidates (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        campaign_id   INT          NOT NULL,
        applicant_id  INT          NOT NULL,
        phone         VARCHAR(10)  NOT NULL,
        score         SMALLINT     NOT NULL DEFAULT 0,
        score_reasons TEXT         DEFAULT NULL,
        distance_km   DECIMAL(6,2) DEFAULT NULL,
        geo_source    VARCHAR(10)  DEFAULT NULL,
        state         VARCHAR(16)  NOT NULL DEFAULT 'pool',
        wave_no       SMALLINT     DEFAULT NULL,
        claim         VARCHAR(36)  DEFAULT NULL,
        next_action_at DATETIME    DEFAULT NULL,
        contacted_at  DATETIME     DEFAULT NULL,
        replied_at    DATETIME     DEFAULT NULL,
        last_reply    VARCHAR(500) DEFAULT NULL,
        send_error    VARCHAR(255) DEFAULT NULL,
        created_at    DATETIME     DEFAULT CURRENT_TIMESTAMP,
        updated_at    DATETIME     DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_campaign_applicant (campaign_id, applicant_id),
        INDEX idx_queue (state, next_action_at),
        INDEX idx_phone (phone, state),
        INDEX idx_claim (claim),
        FOREIGN KEY (campaign_id)  REFERENCES staffing_campaigns(id) ON DELETE CASCADE,
        FOREIGN KEY (applicant_id) REFERENCES applicants(id) ON DELETE CASCADE
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    await addColumns(conn, 'campaign_candidates', [
      ['channel',        'VARCHAR(10)  DEFAULT NULL'],   // القناة التي ردّ منها — المحادثة تلتصق بها
      ['session_ref',    'VARCHAR(64)  DEFAULT NULL'],   // جلسة OpenWA أو صندوق Chatwoot الذي ردّ عليه
      ['last_inbound_at','DATETIME     DEFAULT NULL'],   // نافذة الـ 24 ساعة في Chatwoot
      ['reminders',      'TINYINT      NOT NULL DEFAULT 0'],
      ['reminded_at',    'DATETIME     DEFAULT NULL'],
      ['slots',          'TEXT         DEFAULT NULL'],   // JSON: المواعيد المعروضة [{key,label}]
      ['slot_rounds',    'TINYINT      NOT NULL DEFAULT 0'],
      ['interview_id',   'INT          DEFAULT NULL'],
      ['onboarding_session_id', 'INT   DEFAULT NULL'],
      ['handoff_reason', 'VARCHAR(255) DEFAULT NULL'],
      ['handoff_auto',   'TINYINT      NOT NULL DEFAULT 0'],   // 1 = حوّله الوكيل لرد غير واضح (يعود يقرأ ردوده)
      ['pending_msg',    'VARCHAR(16)  DEFAULT NULL'],         // رسالة جماعية تنتظر دورها: reminder | closed
      ['questions',      'TINYINT      NOT NULL DEFAULT 0'],   // كم سؤالاً أجاب عنه الوكيل
      ['ready_at',       'DATETIME     DEFAULT NULL'],
      ['hired_at',       'DATETIME     DEFAULT NULL'],
      ['checked_at',     'DATETIME     DEFAULT NULL'],   // آخر فحص لاكتمال المرفقات أو التعيين
    ]);
    //  state: انظر STATE_LABELS في engine.js

    await conn.query(`
      CREATE TABLE IF NOT EXISTS campaign_events (
        id           INT AUTO_INCREMENT PRIMARY KEY,
        campaign_id  INT          NOT NULL,
        candidate_id INT          DEFAULT NULL,
        type         VARCHAR(30)  NOT NULL,
        data         TEXT         DEFAULT NULL,
        actor        VARCHAR(100) DEFAULT NULL,
        created_at   DATETIME     DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_campaign (campaign_id, id),
        FOREIGN KEY (campaign_id) REFERENCES staffing_campaigns(id) ON DELETE CASCADE
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    await addIndex(conn, 'campaign_candidates', 'idx_pending', 'pending_msg');
    await addIndex(conn, 'campaign_events', 'idx_type_time', 'type, created_at');
    await addIndex(conn, 'campaign_events', 'idx_candidate', 'candidate_id, id');

    // أحداث تُبلَّغ للنظام الرئيسي — طابور يُعاد منه عند تعطّل الطرف الآخر
    await conn.query(`
      CREATE TABLE IF NOT EXISTS campaign_outbox (
        id           INT AUTO_INCREMENT PRIMARY KEY,
        campaign_id  INT          NOT NULL,
        need_id      INT          NOT NULL,
        type         VARCHAR(30)  NOT NULL,
        payload      TEXT         DEFAULT NULL,
        status       VARCHAR(8)   NOT NULL DEFAULT 'pending',
        attempts     TINYINT      NOT NULL DEFAULT 0,
        last_error   VARCHAR(255) DEFAULT NULL,
        next_try_at  DATETIME     DEFAULT CURRENT_TIMESTAMP,
        sent_at      DATETIME     DEFAULT NULL,
        created_at   DATETIME     DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_due (status, next_try_at),
        INDEX idx_campaign (campaign_id, id),
        FOREIGN KEY (campaign_id) REFERENCES staffing_campaigns(id) ON DELETE CASCADE
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    //  status: pending | sent | failed (استنفد المحاولات)

    // مراكز أحياء العنوان الوطني — تُعبّأ بزر «استيراد بيانات الأحياء» (geo.js)
    await conn.query(`
      CREATE TABLE IF NOT EXISTS geo_districts (
        district_id  BIGINT       NOT NULL PRIMARY KEY,
        city_id      INT          DEFAULT NULL,
        region_id    INT          DEFAULT NULL,
        name_ar      VARCHAR(120) NOT NULL,
        name_norm    VARCHAR(120) NOT NULL,
        city_name_ar VARCHAR(80)  DEFAULT NULL,
        city_norm    VARCHAR(80)  DEFAULT NULL,
        lat          DECIMAL(9,6) NOT NULL,
        lng          DECIMAL(9,6) NOT NULL,
        INDEX idx_city_name (city_norm, name_norm)
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    await addIndex(conn, 'geo_districts', 'idx_latlng', 'lat, lng');

    // نتيجة البحث لكل (مدينة، اسم حي) — مرة واحدة لكل اسم، والموظف يصحح
    await conn.query(`
      CREATE TABLE IF NOT EXISTS neighborhood_geo (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        city_norm   VARCHAR(80)  NOT NULL,
        name_norm   VARCHAR(120) NOT NULL,
        lat         DECIMAL(9,6) DEFAULT NULL,
        lng         DECIMAL(9,6) DEFAULT NULL,
        source      VARCHAR(10)  NOT NULL,
        district_id BIGINT       DEFAULT NULL,
        updated_at  DATETIME     DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_city_name (city_norm, name_norm)
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    //  source: dataset | google | manual | none (لم يُعرف)

    // من طلب إيقاف المراسلة — بالجوال، فيشمل كل تقديماته
    await conn.query(`
      CREATE TABLE IF NOT EXISTS contact_opt_outs (
        phone      VARCHAR(10)  NOT NULL PRIMARY KEY,
        source     VARCHAR(40)  DEFAULT NULL,
        created_at DATETIME     DEFAULT CURRENT_TIMESTAMP
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);

    for (const [k, v] of Object.entries(DEFAULTS)) {
      await conn.query('INSERT IGNORE INTO settings (`key`, value) VALUES (?, ?)', [k, v]);
    }

    state.ok = true;
    console.log('[DB] Staffing agent schema ready ✓');
  } finally {
    conn.release();
  }
}

// يُستدعى مرة من index.js — المؤقتات تبدأ بعد نجاح المخطط فقط
let started = null;
function start() {
  if (started) return started;
  started = init()
    .then(() => {
      // دورة الوكيل: كل نسخة تحاول رسالة جماعية واحدة على الأكثر كل دورة، وقفل المباعدة يمنع تقاربها
      const tick = () => require('./engine').tick().catch(e => console.error('[Staffing] tick:', e.message));
      const every = 25000 + Math.floor(Math.random() * 10000);
      setTimeout(tick, 45 * 1000).unref();
      setInterval(tick, every).unref();
      // تنظيف يومي للرسائل الواردة التي لا تخص متقدماً
      const cleanup = () => require('./inbound').cleanup();
      setTimeout(cleanup, 90 * 1000).unref();
      setInterval(cleanup, 24 * 3600 * 1000).unref();
    })
    .catch(e => {
      state.error = e.message;
      console.error('[DB] Staffing agent schema failed — الوحدة معطّلة، وبقية النظام يعمل:', e.message);
    });
  return started;
}

module.exports = { state, db, start };
