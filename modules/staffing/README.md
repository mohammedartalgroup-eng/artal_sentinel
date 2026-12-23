# وحدة «وكيل التوظيف» — `modules/staffing`

حين يظهر نقص في موقع، تختار الوحدة المتقدمين القريبين منه بقواعد ثابتة، وتراسلهم على موجات،
وتتابعهم حتى التعيين. وحدة منفصلة: كل ملفاتها في هذا المجلد، وكلها مطفأة افتراضياً.

## لا حملة تنطلق إلا بزر

- كل حملة، يدوية أو من النظام الرئيسي، تُنشأ «مسودة»: تُبنى قائمة المرشحين فقط، ولا تُرسل رسالة واحدة.
- الإرسال الأول لا يبدأ إلا بزر «اعتماد وإرسال الموجة الأولى» في صفحة الحملة (مدير فقط، مع تأكيد).
  لا يوجد إعداد ولا مسار في الكود يطلق الموجة الأولى تلقائياً (فحص في `scripts/test-staffing.js`).
- «الموجات التلقائية» (مطفأة افتراضياً) لا تعمل إلا على حملة أطلقتَ موجتها الأولى بنفسك، وزر «إيقاف مؤقت» يوقفها.

## العزل

- بقية الموقع يعرف عنها `index.js` وحده: `mountPublic` و`mountAdmin` و`sidebarOn` و`applicantThread` و`settingsCard`.
  ولا ترمي أي منها. فشل تحميل الوحدة، أو حذف المجلد، يُبقي الموقع كما كان (مُجرَّب).
- ما تلمسه خارج المجلد إضافات صغيرة فقط:
  - `server.js`: تركيب مساراتها العامة.
  - `routes/admin.js`: تركيب صفحاتها، وبطاقة المحادثة، وسطر في الإعدادات.
  - `views/settings.ejs`: بطاقة رابط.
  - `views/applicant-detail.ejs`: بطاقة المحادثة.
  - `views/partials/sidebar.ejs`: رابط يظهر بعد التفعيل.
  - دوال جديدة في `utils/openwa.js` و`utils/chatwoot.js` و`utils/aiExtract.js` و`routes/onboarding.js`، لا يتغير فيها سطر قائم.
- جداولها كلها جديدة:
  - `wa_inbound`
  - `staffing_campaigns` و`campaign_candidates` و`campaign_events` و`campaign_outbox`
  - `geo_districts` و`neighborhood_geo` و`contact_opt_outs`
- إعداداتها كلها في صفحتها `/admin/campaigns/settings`، لا في صفحة الإعدادات العامة.
- قناة الحملات مستقلة عن «مزوّد الإرسال» للإشعارات. ويمكن تخصيص جلسة OpenWA للحملات وحدها،
  فلا ينتقل الوكيل منها إلى رقم التوظيف أبداً.

## المفاتيح (كلها `false` افتراضياً)

| المفتاح | عمله |
|---|---|
| `wa_inbound_enabled` | استقبال ردود واتساب (قراءة فقط) |
| `wa_campaigns_enabled` | الحملات: الإرسال والردود الآلية |
| `staffing_link_enabled` | الربط مع النظام الرئيسي في الاتجاهين |
| `campaign_auto_waves` | موجة تالية تلقائياً لحملة أطلقتَها أنت، وإنذار «متعثرة» |
| `campaign_reminders` | تذكير واحد ثم «لم يرد» |
| `campaign_booking` | عرض 3 مواعيد وحجز مقابلة Meet |
| `campaign_docs_on_pass` | رابط الهوية والآيبان لمن نجح، ثم إبلاغ «جاهز» |
| `campaign_replies` | ردود قصيرة معتمدة |
| `campaign_close_msg` | رسالة «اكتمل العدد» |
| `campaign_ai_enabled` | تصنيف النص الحر بالنموذج |
| `campaign_digest_enabled` | ملخص يومي لجروب الإدارة |
| `campaign_alerts_enabled` | إنذارات لجروب الإدارة |

`campaign_handoff_detect` مفعّل افتراضياً: حين يكتب موظف للمرشح بيده يتوقف الوكيل عن مراسلته.
هذا المفتاح لا يرسل شيئاً بنفسه، والحملات كلها مطفأة أصلاً.

## متغيرات البيئة

| المتغير | لماذا |
|---|---|
| `STAFFING_HOOK_SECRET` (أو `HOOK_API_SECRET` / `EXT_API_SECRET`) | سرّ طلبات النظام الرئيسي إلينا. لا سرّ افتراضي في الكود: بدونه تُرفض كل الطلبات |
| `ARTALSYS_URL` و`ARTALSYS_PUSH_SECRET` | إرسال أحداث التقدم إلى النظام الرئيسي (نفس إعداد المزامنة القائم) |
| `OPENWA_WEBHOOK_SECRET` (اختياري) | سرّ webhook OpenWA. إن غاب يولّده زر التسجيل ويحفظه |
| `AI_API_KEY` / `GEMINI_API_KEY` | النموذج، وهو نفس مفتاح قراءة المستندات |
| `GOOGLE_MAPS_API_KEY` (اختياري) | الأحياء غير الموجودة في البيانات المفتوحة |

## عقد الـ API مع النظام الرئيسي

**منه إلينا** (ترويسة `X-Secret`):

- `POST /api/hooks/staffing-need`
  - الجسم: `{ need_id, lat, lng, count, radius_km?, gender?, deadline?, zone_name?, shift?, job_title?, site_card{salary,hours,days_off,location,notes}?, requested_by?, city? }`
  - الرد: `201` عند الإنشاء، أو `200` عند تعديل حملة قائمة بنفس `need_id`، ومعه `{ campaign_id, status, candidates_found, city, needs_city, url }`.
- `POST /api/hooks/staffing-need/cancel` بجسم `{ need_id, reason? }`، والرد `{ stopped_candidates }`.
- `GET /api/hooks/staffing-need/:need_id` يرد ملخص الحملة، ومعه قائمة «جاهز للتعيين».

**منّا إليه** يمر عبر طابور يعيد المحاولة: `POST {ARTALSYS_URL}/api/hooks/staffing/need/:need_id/event`.

- الجسم: `{ type, campaign_id, at, count_needed, count_hired, status, by_state, ... }`.
- قيم `type`: `opened` · `wave_sent` · `interview_booked` · `candidate_ready` (معه `national_id` و`name` و`mobile`) · `hired` · `filled` · `stalled` · `closed`.

المدينة لا تُرسل، بل تُستنتج من الإحداثيات بأقرب الأحياء.
فإن لم تُستنتج تصل الحملة «تحتاج مدينة» ويختارها المدير.

## التفعيل (بالترتيب، بإشراف المدير)

1. ادمج الفرع (الوحدة تُنشأ مطفأة).
2. من `/admin/campaigns/settings`:
   1. «تسجيل الـ webhook» لـ OpenWA وChatwoot، ثم شغّل «استقبال ردود واتساب».
   2. «استيراد بيانات الأحياء».
   3. «قناة الحملات»، والأفضل جلسة OpenWA مخصصة أو صندوق Chatwoot رسمي.
   4. شغّل «حملات التوظيف».
3. جرّب حملة يدوية، ثم فعّل الأتمتة خطوة خطوة.
4. لطلبات «بدء البحث»: اضبط `STAFFING_HOOK_SECRET` هنا وفي النظام الرئيسي، ثم شغّل «الربط مع النظام الرئيسي»
   هنا ومفتاح الوحدة هناك.

## الفحص

`scripts/test-staffing.js` (محلي، فمجلد `scripts/` مستثنى من git) يجري 96 فحصاً على MySQL مؤقتة،
بلا أي إرسال حقيقي.
