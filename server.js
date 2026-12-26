// ── توقيت الرياض (UTC+3) — يجب أن يكون قبل أي شيء آخر
process.env.TZ = 'Asia/Riyadh';

const express = require('express');
const helmet  = require('helmet');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const path = require('path');
const fs = require('fs');

// تحميل متغيرات البيئة من .env إن وُجد
try { require('dotenv').config(); } catch(e) { /* dotenv اختياري */ }

// Initialize DB — runs schema creation on first boot
require('./database/db');

const applyRouter   = require('./routes/apply');
const adminRouter   = require('./routes/admin');
const regionsRouter = require('./routes/regions');
const jobsRouter    = require('./routes/jobs');

// مسار استقبال إشعارات التوظيف من artalsys.com.
// التحميل داخل try/catch عمداً: أي خطأ فيه يُسجَّل ولا يمنع إقلاع الموقع.
let hooksRouter = null;
try {
  hooksRouter = require('./routes/hooks');
} catch (e) {
  console.error('[Hooks] تعذّر تحميل مسار الـ hooks — الموقع يعمل طبيعياً:', e.message);
}
// ميزة «استكمال ملف الموظف» — تجريبية وتعمل جانبياً.
// نفس نمط عزل الـ hooks: تُحمَّل داخل try/catch، وأي خطأ فيها يُسجَّل ولا يمنع
// إقلاع النظام. غيابها لا يغيّر شيئاً في التقديم ولا في لوحة التحكم.
let onboardingRouter = null;
try {
  onboardingRouter = require('./routes/onboarding');
} catch (e) {
  console.error('[Onboarding] تعذّر تحميل ميزة استكمال الملف — الموقع يعمل طبيعياً:', e.message);
}

// «التوصيات» — مراسلة من ليس متقدماً بعد. نفس العزل: فشل تحميلها لا يوقف شيئاً.
let leadsRouter = null;
try {
  leadsRouter = require('./routes/leads');
} catch (e) {
  console.error('[Leads] تعذّر تحميل ميزة التوصيات — الموقع يعمل طبيعياً:', e.message);
}

// وحدة «وكيل التوظيف» (modules/staffing) — كلها مطفأة افتراضياً من صفحتها.
// نفس العزل: فشل تحميلها لا يوقف شيئاً، وحذف مجلدها لا يكسر شيئاً.
let staffing = null;
try {
  staffing = require('./modules/staffing');
} catch (e) {
  console.error('[Staffing] تعذّر تحميل وحدة وكيل التوظيف — الموقع يعمل طبيعياً:', e.message);
}

const seoCities     = jobsRouter.CITIES;   // بيانات المدن مضمّنة داخل الراوتر (تُرفَع مع الكود)

const app = express();
const PORT = process.env.PORT || 3000;

// قناة واتساب «مجموعة شركات أرتال» — تظهر في صفحة التقديم وبعد الإرسال وعند توقف التوظيف
app.locals.waChannelUrl = 'https://whatsapp.com/channel/0029VaKw63t4tRrmqDbwgD1Q';

// ─── Security Headers (Helmet) ────────────────────────────────────────────────
// CSP مُعطَّل مؤقتاً لأن الصفحات تستخدم Tailwind CDN — يُفعَّل لاحقاً مع self-hosted assets
app.use(helmet({
  contentSecurityPolicy:      false,   // سيُفعَّل لاحقاً بعد نقل الأصول لـ self-hosted
  crossOriginEmbedderPolicy:  false,   // مطلوب لصور Google في صفحة التقديم
}));
// إخفاء X-Powered-By يتم تلقائياً بواسطة helmet

// Ensure upload directories exist
['uploads/cv', 'uploads/id_images', 'uploads/onboarding'].forEach(dir => {
  const full = path.join(__dirname, dir);
  if (!fs.existsSync(full)) fs.mkdirSync(full, { recursive: true });
});

// View engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// مسارات الوحدة العامة (webhooks الردود + طلبات النقص) قبل محلّل JSON العام: التحقق
// من توقيع الردود يحتاج الجسم الخام كما وصل، فلكل مسار محلّله الخاص، ولا تمر بالجلسة.
if (staffing) staffing.mountPublic(app);

// Body parsers — حد أقصى 2MB لمنع هجمات الـ payload الضخمة
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// ملاحظة: /uploads لم يعد يُخدَّم كـ static عام.
// الملفات تُخدَّم عبر /admin/files/:folder/:filename (يتطلب تسجيل دخول) — راجع routes/admin.js

// ─── ملفات عامة مسموح بها صراحةً (لا تحتاج تسجيل دخول) ─────────────────────
const UPLOADS_ROOT = process.env.UPLOADS_PATH || path.join(__dirname, 'uploads');
// قائمة بيضاء — أضف هنا أي ملف تريد إتاحته للعموم
const PUBLIC_FILES = ['hiring_request.pdf', 'hiring_req.pdf'];

app.get('/uploads/:filename', (req, res) => {
  const { filename } = req.params;
  if (!PUBLIC_FILES.includes(filename)) return res.status(403).end();
  res.sendFile(path.join(UPLOADS_ROOT, filename), (err) => {
    if (err && !res.headersSent) res.status(404).send('الملف غير موجود');
  });
});

// مطلوب لأن التطبيق يعمل خلف Nginx — بدونه لا يُحفظ الـ session cookie على HTTPS
app.set('trust proxy', 1);

// Session — stored in MySQL
const sessionStore = new MySQLStore({
  host:               process.env.DB_HOST || 'localhost',
  port:               parseInt(process.env.DB_PORT) || 3306,
  user:               process.env.DB_USER,
  password:           process.env.DB_PASS,
  database:           process.env.DB_NAME,
  clearExpired:       true,
  checkExpirationInterval: 900000,   // 15 min
  expiration:         86400000,      // 24 h
  createDatabaseTable: true,
  charset:            'utf8mb4_unicode_ci',
});

app.use(session({
  store: sessionStore,
  secret: process.env.SESSION_SECRET || 'artal-sentinel-secret-key-change-in-prod',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge:   24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'strict',
    secure:   process.env.SECURE_COOKIE === 'true',    // عيّن SECURE_COOKIE=true في .env على السيرفر
  },
}));

// Routes — before static so /apply accepting_applications check fires first
app.use('/apply',  applyRouter);
app.use('/admin',  adminRouter);
app.use('/data',   regionsRouter);   // بيانات المناطق — مضمّنة في الكود لا تحتاج ملف
app.use('/jobs',   jobsRouter);      // صفحات هبوط المدن لمحركات البحث (SEO)
if (hooksRouter) app.use('/api/hooks', hooksRouter);   // إشعارات التوظيف الواردة من نظام أرتال

// استكمال ملف الموظف — رابط عام للمرشح، وواجهة إدارية خلف تسجيل الدخول.
// ⚠️ يُركَّب بعد راوتر /admin لا قبله: ذاك لا يعرف /admin/onboarding فيمرّرها،
//    وهكذا لا نعدّل routes/admin.js بحرف واحد.
if (onboardingRouter) {
  app.use('/onboarding', onboardingRouter.publicRouter);
  app.use('/admin/onboarding', require('./middleware/auth'), onboardingRouter.adminRouter);
  // تذكير واحد للموظف المؤقت (من لوحة العمليات) إن لم يكمل مستنداته بعد أيام
  if (onboardingRouter.startQuickAddReminders) onboardingRouter.startQuickAddReminders();
}
if (leadsRouter) {
  app.use('/admin/leads', require('./middleware/auth'), leadsRouter);
}

// Static fallback (for any other assets in public/)
app.use(express.static(path.join(__dirname, 'public')));

// ─── رابط الموقع على الخريطة ──────────────────────────────────────────────────
app.get('/loc', (req, res) => {
  res.redirect(301, 'https://maps.app.goo.gl/5tHjfqPyMbbcre1i6');
});

// Success page — dynamic contact info from DB
app.get('/success', async (req, res) => {
  try {
    const db = require('./database/db');
    const settings = await db.getSettings();
    res.render('success', { settings });
  } catch (err) {
    console.error('[Success]', err.message);
    res.render('success', { settings: {} });
  }
});

// ─── سياسة الخصوصية ──────────────────────────────────────────────────────────
//  صفحة عامة: يجب أن تكون قابلة للقراءة قبل التقديم لا بعده، فمربع الموافقة
//  في النموذج يشير إليها ولا معنى لموافقة على نصٍّ لا يستطيع صاحبها فتحه.
app.get('/privacy', (req, res) => {
  try {
    res.render('privacy', { updated: require('./utils/legal').PRIVACY.UPDATED_LABEL });
  } catch (err) {
    console.error('[Privacy]', err.message);
    res.status(500).send('تعذّر عرض سياسة الخصوصية');
  }
});

// ─── شروط وأحكام الاستخدام ───────────────────────────────────────────────────
app.get('/terms', (req, res) => {
  try {
    res.render('terms', { updated: require('./utils/legal').TERMS.UPDATED_LABEL });
  } catch (err) {
    console.error('[Terms]', err.message);
    res.status(500).send('تعذّر عرض شروط الاستخدام');
  }
});

// ─── SEO: robots.txt ──────────────────────────────────────────────────────────
app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(
`User-agent: *
Allow: /
Disallow: /admin
Disallow: /uploads
Disallow: /success

Sitemap: https://jobs.artalsecurity.com/sitemap.xml`
  );
});

// ─── SEO: sitemap.xml ─────────────────────────────────────────────────────────
app.get('/sitemap.xml', (req, res) => {
  // ── lastmod صادق: تاريخ آخر تغيّر فعلي في الصفحة، لا تاريخ اليوم ────────────
  //  جوجل توثّق أنها قد تتجاهل lastmod للموقع بأكمله إن وجدته غير دقيق، ووسم
  //  98 رابطاً بتاريخ اليوم يومياً هو بالضبط النمط الذي يُفقد الحقل مصداقيته.
  //    • صفحات الوظائف: تتغيّر فعلياً مرّتين شهرياً مع تدوير datePosted (1 و16)
  //      — نفس منطق views/city-jobs.ejs، فيبقى الحقلان متّسقين.
  //    • الخصوصية والشروط: تاريخ إصدار الوثيقة نفسه من utils/legal.js.
  const _now = new Date();
  const jobsLastmod = `${_now.getUTCFullYear()}-${String(_now.getUTCMonth() + 1).padStart(2, '0')}-${_now.getUTCDate() >= 16 ? '16' : '01'}`;
  const legal = require('./utils/legal');
  const cityUrls = seoCities.map(c =>
`  <url>
    <loc>https://jobs.artalsecurity.com/jobs/${c.slug}</loc>
    <lastmod>${jobsLastmod}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>`).join('\n');
  // صفحات مشرف/مدير أمن — في المدن الكبرى فقط
  const roleUrls = (jobsRouter.ROLE_PAGES || []).map(p =>
`  <url>
    <loc>https://jobs.artalsecurity.com${p.url}</loc>
    <lastmod>${jobsLastmod}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.7</priority>
  </url>`).join('\n');
  res.type('application/xml').send(
`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://jobs.artalsecurity.com/</loc>
    <lastmod>${jobsLastmod}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>https://jobs.artalsecurity.com/privacy</loc>
    <lastmod>${legal.PRIVACY.VERSION}</lastmod>
    <changefreq>yearly</changefreq>
    <priority>0.3</priority>
  </url>
  <url>
    <loc>https://jobs.artalsecurity.com/terms</loc>
    <lastmod>${legal.TERMS.VERSION}</lastmod>
    <changefreq>yearly</changefreq>
    <priority>0.3</priority>
  </url>
${cityUrls}
${roleUrls}
</urlset>`
  );
});

// Root — serve apply page directly (no redirect, URL stays clean)
app.get('/', async (req, res) => {
  try {
    const db = require('./database/db');
    const setting = await db.get("SELECT value FROM settings WHERE `key` = 'accepting_applications'");
    if (setting && setting.value === 'false') {
      return res.status(503).send(`
        <!DOCTYPE html>
        <html dir="rtl" lang="ar">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>أرتال للحراسة الأمنية</title>
          <link rel="icon" type="image/png" href="/images/icon.png">
          <script src="https://cdn.tailwindcss.com"></script>
        </head>
        <body class="min-h-screen flex items-center justify-center" style="background:#001736">
          <div class="text-center text-white p-8 max-w-md">
            <div class="text-6xl mb-6">🔒</div>
            <h1 class="text-2xl font-bold mb-4">التوظيف متوقف مؤقتاً</h1>
            <p class="text-slate-300">شكراً لاهتمامك بالانضمام إلى فريقنا.<br>نحن لا نستقبل طلبات حالياً — يرجى المراجعة لاحقاً.</p>
          </div>
        </body>
        </html>
      `);
    }
  } catch (err) {
    console.error('[Root GET]', err.message);
  }
  res.render('apply', { cities: seoCities });
});

// 404
app.use((req, res) => {
  res.status(404).send(`
    <html dir="rtl"><body style="font-family:sans-serif;text-align:center;padding:4rem;background:#f8f9fb">
      <h2 style="color:#001736">404 — الصفحة غير موجودة</h2>
      <a href="/" style="color:#405f91">العودة للرئيسية</a>
    </body></html>
  `);
});

// Global error handler — يلتقط أي خطأ يصل عبر next(err) ويمنع انهيار العملية
app.use((err, req, res, next) => {
  console.error('[Express Error]', err.stack || err.message);
  if (res.headersSent) return next(err);
  res.status(500).send(`
    <html dir="rtl"><body style="font-family:sans-serif;text-align:center;padding:4rem;background:#fff5f5">
      <h2 style="color:#ba1a1a">حدث خطأ غير متوقع</h2>
      <p>يرجى المحاولة مرة أخرى.</p>
      <a href="/">العودة</a>
    </body></html>
  `);
});

// حماية العملية من الانهيار الكامل — يسجّل الخطأ بدلاً من الإيقاف
process.on('uncaughtException', (err) => {
  console.error('[FATAL] uncaughtException:', err.stack || err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] unhandledRejection:', reason?.stack || reason);
});

app.listen(PORT, () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════╗');
  console.log('  ║       Artal Sentinel — Running       ║');
  console.log('  ╠══════════════════════════════════════╣');
  console.log(`  ║  App:    http://localhost:${PORT}/         ║`);
  console.log(`  ║  Admin:  http://localhost:${PORT}/admin   ║`);
  console.log('  ║  Login:  /admin/login                ║');
  console.log('  ╚══════════════════════════════════════╝');
  console.log('');
});
