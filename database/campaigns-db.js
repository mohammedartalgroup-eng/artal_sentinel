/**
 * campaigns-db.js — مخطط «حملات التوظيف» (المرحلة 2: حملة يدوية تجريبية).
 *
 * الحملة: موقع فيه نقص، وعدد مطلوب، ونصف قطر حول إحداثياته. نظام التوظيف
 * يختار المتقدمين المناسبين بقواعد ثابتة ويرتبهم بنقاط، والمدير يعتمد فتُرسل
 * لهم رسالة «التحقق من الجاهزية» على موجات، وتُقرأ أزرار الرد تلقائياً.
 *
 * نفس عزل leads-db.js و inbound-db.js: لا يرمي عند التحميل، وفشله يعطّل
 * الميزة وحدها. والميزة مطفأة افتراضياً (wa_campaigns_enabled = false).
 * الجداول كلها جديدة — لا تعديل على أي جدول قائم.
 */

const db = require('./db');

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

async function init() {
  if (!await waitForTables(['applicants', 'settings'])) {
    throw new Error('جدولا applicants و settings غير جاهزين — تُعطَّل ميزة الحملات');
  }

  const conn = await db.getConnection();
  try {
    await conn.query(`
      CREATE TABLE IF NOT EXISTS staffing_campaigns (
        id            INT AUTO_INCREMENT PRIMARY KEY,
        need_id       INT          DEFAULT NULL,
        title         VARCHAR(160) NOT NULL,
        city          VARCHAR(60)  NOT NULL,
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
    //  status: draft (تُراجع قائمتها) | active (ترسل) | paused | closed
    //  need_id: رقم طلب «بدء البحث» من النظام الرئيسي (المرحلة 3) — فارغ للحملة اليدوية
    //  pool_summary: JSON — كم مطابقاً، وكم استُبعد ولماذا (يُعرض للمدير)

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
    //  state: pool → queued → sending → contacted → interested | declined | needs_review
    //         → interviewed → passed → hired      | not_suitable | opted_out | send_failed
    //         | removed (أزاله المدير) | released (أُغلقت الحملة قبله)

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

    // مراكز أحياء العنوان الوطني — تُعبّأ بزر «استيراد بيانات الأحياء» (utils/geo.js)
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

    // كلها مطفأة أو محافظة افتراضياً — INSERT IGNORE لا يدهس ما ضبطه المدير
    const defaults = [
      ['wa_campaigns_enabled', 'false'],
      ['wa_campaign_provider', ''],        // فارغ = نفس «مزوّد الإرسال» للإشعارات
      ['wa_campaign_inbox_id', ''],
      ['campaign_daily_cap', '150'],
      ['campaign_send_from', '09:00'],
      ['campaign_send_to', '21:00'],
      ['campaign_last_send_ms', '0'],      // قفل المباعدة بين الرسائل (يتقاسمه أكثر من نسخة)
    ];
    for (const [k, v] of defaults) {
      await conn.query('INSERT IGNORE INTO settings (`key`, value) VALUES (?, ?)', [k, v]);
    }

    state.ok = true;
    console.log('[DB] Staffing campaigns schema ready ✓');
  } finally {
    conn.release();
  }
}

// لا await ولا process.exit — الفشل يُسجَّل ويُعطِّل الميزة وحدها.
// دورة الإرسال (utils/campaigns.js) تُحمَّل كسولاً: ذاك الملف يحمّل هذا.
init()
  .then(() => {
    const tick = () => require('../utils/campaigns').tick().catch(e => console.error('[Campaigns] tick:', e.message));
    // كل نسخة تحاول رسالة واحدة على الأكثر كل دورة، وقفل المباعدة يمنع تقاربها
    const every = 25000 + Math.floor(Math.random() * 10000);
    setTimeout(tick, 45 * 1000).unref();
    setInterval(tick, every).unref();
  })
  .catch(e => {
    state.error = e.message;
    console.error('[DB] Staffing campaigns schema failed — الميزة معطّلة، وبقية النظام يعمل:', e.message);
  });

module.exports = { state, db };
