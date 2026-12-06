# قرارداد و وضعیت استقرار Preview دبرناز

این سند باید بین «پیکربندی مشاهده‌شده» و «آمادگی عملیاتی تأییدشده» تفاوت بگذارد. وجود نام Binding یا Worker به‌تنهایی اثبات نمی‌کند که مسیر آنلاین آمادهٔ استفادهٔ مالی است.

## وضعیت مشاهده‌شده در ۶ دسامبر ۲۰۲۶

- Cloudflare Pages Project با نام \`dabernaz\` و شاخهٔ Production \`main\` تنظیم شده است.
- تنظیم Preview شامل D1 با Binding \`DB\` به نام \`dabernaz-preview\` و Service Binding با نام \`ROOM_COORDINATOR\` به سرویس \`dabernaz-room-coordinator-preview\` است.
- فهرست مجاز شاخه‌های Preview هنوز شامل \`test/mission-7c-financial-recovery\` نیست؛ استقرار این شاخه با \`branch_config\` رد می‌شود.
- اسکریپت Worker مربوط به Preview در حساب دیده شده و کلاس \`RoomCoordinator\` را اعلام می‌کند؛ با این حال سلامت end-to-end در محیط Preview با این مشاهده ثابت نشده است.
- پیکربندی Pages Production فاقد Service Binding با نام \`ROOM_COORDINATOR\` است. آمادگی Worker/DO تولیدی تأیید نشده و مسیر اتاق‌های پولی Production باید با HTTP 503 بسته بماند.

## قرارداد آمادگی آیندهٔ Preview

پس از فعال‌سازی مجاز شاخه و فقط در یک تغییر عملیاتی جداگانه، Preview زمانی برای اتاق‌ها آماده محسوب می‌شود که \`GET /api/health\` در همان Preview HTTP 200 با این شروط برگرداند:

- \`readiness: "ready"\`
- \`schema: "v4" or later\`
- \`roomCoordinator.available: true\`
- \`roomCoordinator.ready: true\`
- \`roomCoordinator.durableObject.ready: true\`
- \`roomCoordinator.transactionRoundLink: true\`
- \`walletRequests.idempotency: true\`
- \`tournamentEntries.idempotency: true\`

سپس GET فقط‌خواندنی \`/api/rooms/room5000\` باید اتصال Pages-to-Worker را بدون ساخت حساب، عضویت، کسر موجودی یا تغییر وضعیت دور بررسی کند.

## مرزهای D1 و Migration

- CI از پایگاه‌دادهٔ محلی \`dabernaz-local-ci\` استفاده می‌کند و Migrationهای 0000 تا 0005 را تا Schema v5 اعمال می‌کند.
- در همان D1 محلی CI، \`integrity_check=ok\` و صفر خطای Foreign Key ثبت شده است.
- این نتیجه هیچ ادعایی دربارهٔ نسخهٔ فعلی Preview یا Production ایجاد نمی‌کند؛ هیچ D1 ابری در مأموریت ۷-C مهاجرت داده نشده است.
- Pages Functions در حالت عادی Schema موردنیاز را بررسی می‌کند و اگر Migration کافی نباشد با خطای 503 fail-closed می‌شود؛ ساخت/مهاجرت خودکار Schema در محیط واقعی انجام نمی‌دهد.
- مسیر Migration ابری، Backup/Restore و تمرین بازگشت باید طی مجوز/گیت عملیاتی جداگانه و پیش از هر انتشار مالی انجام شوند.

## قواعد اتاق عادی دبرنا

- ظرفیت کل بازیکنان و کارت‌های اتاق نامحدود است؛ محدودیت قدیمی ۲۰ نفر حذف شده است.
- هر حساب حداکثر ۵ کارت در هر دور می‌خرد.
- اولین خرید موفق، مهلت ثابت ۱۵۰ ثانیه‌ای را آغاز می‌کند. خریدهای بعدی آن را تمدید نمی‌کنند.
- پس از پایان پنجره، خرید جدید به دور منقضی‌شده وارد نمی‌شود.
- با حداقل ۲ حساب یکتای خریدار، دور خودکار شروع می‌شود؛ اگر یک دور فعال وجود داشته باشد، دور جدید در صف می‌ماند.
- اگر تنها یک حساب خرید کرده باشد، دور لغو می‌شود و تمام خریدهای همان دور به‌صورت کامل و دقیقاً یک‌بار بازپرداخت می‌شوند. دور خالی نیز بدون بازپرداخت بسته می‌شود.
- این قواعد برای اتاق عادی دبرنا هستند و از قوانین ورود تورنمنت جدا هستند.

## ایمنی Production

- \`main\` همچنان شاخهٔ Production است.
- هیچ Worker، Pages Binding، Durable Object Namespace یا Migration ابری از این workflowها منتشر/تغییر داده نمی‌شود.
- حساب، موجودی، خرید یا پرداخت واقعی در آزمون‌ها استفاده نمی‌شود.
- تا زمان ایجاد/اتصال و تأیید مستقل Service Binding تولیدی و اجرای چک‌های سلامت Production، خرید پولی و اعلام آمادگی Production ممنوع است.
