/**
 * inbound-db.js — مخطط «ردود واتساب الواردة» (المرحلة 1 من وكيل التوظيف).
 *
 * جدول واحد يحفظ كل رسالة تصل من webhook القناتين (OpenWA و Chatwoot) في
 * الاتجاهين، ومعها أحداث الجلسة (إنذار الحظر، الانفصال). يُربط بالمتقدم عند
 * العرض برقم الجوال، لا بمفتاح أجنبي: من يراسلنا قبل أن يقدّم يظهر في ملفه
 * حين يقدّم، ولا يمنع حذفُ متقدم شيئاً.
 *
 * نفس عزل leads-db.js و onboarding-db.js: لا يرمي عند التحميل، وفشله يعطّل
 * الميزة وحدها ويبقى الموقع يعمل. الميزة نفسها مطفأة افتراضياً
 * (wa_inbound_enabled = false) حتى يفعّلها المدير من الإعدادات.
 */

const db = require('./db');

const state = { ok: false, error: null };

async function waitForSettings(tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const [rows] = await db.query("SHOW TABLES LIKE 'settings'");
      if (rows.length) return true;
    } catch (e) { /* القاعدة لم تجهز بعد */ }
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

async function init() {
  if (!await waitForSettings()) {
    throw new Error('جدول settings غير جاهز — تُعطَّل ميزة الردود الواردة');
  }

  const conn = await db.getConnection();
  try {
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
    //  channel:   openwa | chatwoot
    //  event:     message | session.restriction | session.disconnected | session.status
    //  direction: in (من المتقدم) | out (من رقمنا) | sys (حدث جلسة)
    //  session_ref: جلسة OpenWA أو صندوق Chatwoot الذي وصلت عليه
    //  chat_id:   معرّف المحادثة الخام (9665…@c.us أو …@lid أو رقم محادثة Chatwoot)
    //  phone:     05XXXXXXXX — يُملأ لاحقاً إن وصل المرسل مخفياً بمعرّف @lid
    //  provider_msg_id: رقم الرسالة عند المزوّد — يمنع حفظ الرسالة مرتين عند إعادة الإرسال

    // مطفأة افتراضياً — INSERT IGNORE لا يدهس ما ضبطه المدير
    await conn.query("INSERT IGNORE INTO settings (`key`, value) VALUES ('wa_inbound_enabled', 'false')");

    state.ok = true;
    console.log('[DB] WhatsApp inbound schema ready ✓');
  } finally {
    conn.release();
  }
}

// لا await ولا process.exit — الفشل يُسجَّل ويُعطِّل الميزة وحدها.
// التنظيف اليومي (utils/waInbound.js) يُحمَّل كسولاً: ذاك الملف يحمّل هذا.
init()
  .then(() => {
    const cleanup = () => require('../utils/waInbound').cleanup();
    setTimeout(cleanup, 90 * 1000).unref();
    setInterval(cleanup, 24 * 3600 * 1000).unref();
  })
  .catch(e => {
    state.error = e.message;
    console.error('[DB] WhatsApp inbound schema failed — الميزة معطّلة، وبقية النظام يعمل:', e.message);
  });

module.exports = { state, db };
