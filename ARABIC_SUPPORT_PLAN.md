# خطة ودعم النتائج العربية في AIOStreams — الحالة المحدّثة

آخر تحديث: 2026-12-25  
المشروع: `D:\opencode\AIOStreams`  
الحالة: **تم تنفيذ المراحل الأساسية (1–4) واختبارها بالكامل**

---

## ملخص

الدعم العربي في AIOStreams مبني على طبقات داخل `packages/core/src`:

- **تطبيع عربي:** `parser/arabic.ts` (`arabicNormalized`, `normalizeDigits`)
- **فرانكو-عربي وأسماء بديلة:** `francoVariants`, `variants`, `originalTitleForms`, `skeletonTokens`
- **مطابقة عناوين الريبليز:** `titleMatches`, `releaseTitleTokens`, `parseReleaseTiming`, `timingMatches`
- **فهرس elCinema محلي:** `metadata/elcinema-index.ts` + `.quantum-elcinema-index.json` (19,239 عمل، 5,815 IMDb، 2,233 TVDB، 18,091 عنوان عربي)
- **إثراء العناوين:** `metadata/arabic-search.ts` (TMDb public titles + elCinema + Franco)
- **كشف اللغة العربية:** `parser/regex.ts` + `parser/file.ts` (`عربي/بالعربية/مدبلج/دبلجة`, فصل الترجمة عن الصوت)
- **مصدر ArabP2P:** `builtins/arabp2p` + `presets/arabp2p.ts`
- **مندوب البحث العربي في Addons:** `builtins/base/debrid.ts` + `Metadata.arabicTitles`
- **فلترة اللغة:** استنتاج العربية من مطابقة alias في `streams/filterer.ts`

---

## ما تم تنفيذه

### 1) تطبيع الهمزات والعلامات العربية — `parser/arabic.ts`
- تجاهل التشكيل والعلامات القرآنية والتطويل (`stripArabicMarks`).
- توحيد كل أشكال الهمزات:
  - `أ إ آ ٱ → ا`
  - `ؤ → و`
  - `ئ → ي`
  - حذف الهمزة المستقلة `ء`
  - `ى → ي`، `ة → ه`
- فُصل التطبيع عن `francoVariants` ليبقى النطق الفرانكو صحيحًا (`ؤ→u`, `ئ→i`, `ة/ى→a`).

### 2) مطابقة الكلمات العربية بأي ترتيب — `titleMatches`
- أُضيف fallback `arabicWordCovers` بعد المطابقة المرتبة بـ skeleton:
  - كل كلمات العنوان المطلوب تتطابق بأي ترتيب مع اسم الريبليز.
  - تجاهل `ال` التعريف وكلمات البادئة (`فيلم/مسلسل/...`).
  - معالجة الكلمات العربية كـ audio qualifiers في نهاية الاسم (`عربي/مدبلج/مترجم/كامل/أونلاين...`).
  - العنوان المكوّن من كلمة واحدة يبقى صارمًا لمنع الـ false positives.
- أمثلة مغطاة بالاختبارات:
  - `الفيل الأزرق` ↔ `الأزرق.الفيل.2014.1080p`
  - `آخر من يحبك` ↔ `من.يحبك.اخر.2025.1080p`
  - `طالع نازل: الحب اللي كان` ↔ `نازل.طالع.2026.1080p`
  - `رسائل` ↔ `رسايل.2024.1080p`

### 3) استخدام فهرس elCinema المحلي في حل الـ IDs — `main/id-resolve.ts`
- `resolveLocalElcinemaId(title, type)` يحل العنوان من الفهرس المحلي قبل أي طلب Cinemeta:
  - `imdbId` → `tt...`
  - `tvdbId` للمسلسلات → `tvdb:...`
  - يحافظ على لاحقة الموسم/الحلقة والكاش (6 ساعات).
- يعمل مع العربية/اللاتينية/الفرانكو، وCinemeta يبقى fallback.

### 4) وسوم منصات البث من اسم الإصدار
- حقل جديد `platform` في `ParsedFile` (`db/schemas.ts`) + `parser/file.ts` + `parser/merge.ts`.
- كشف المنصات في `parser/regex.ts`:
  - Shahid، Yango، Watch It، OSN، STARZPLAY، TOD، Netflix، Prime Video، Disney+، Apple TV+، HBO Max، Paramount+، Hulu، Peacock.
  - تقبل الوسوم بين أقواس مثل `[Shahid] Name` أو منفصلة مثل `.YANGO.`.
- الفلاتر والتعبيرات:
  - دالة `platform("Shahid", "Yango")` في `parser/streamExpression.ts`.
  - attribute `platform` في `perGroup(...)`.
  - `stream.platform` متاح في `formatters/base.ts` و`formatters/engine/fields.ts`.

---

## الاختبارات

- `packages/core/src/metadata/arabic.test.ts`:
  - تطبيع الهمزات والعلامات.
  - المطابقة بأي ترتيب + الحالات السلبية.
  - اكتشاف المنصات من اسم الريبليز والأقواس.
- `packages/core/src/main/id-resolve.test.ts`:
  - حل فيلم عربي ومسلسل من فهرس elCinema المحلي مع IMDb/TVDB ولاحقة الحلقة.
- نتيجة التشغيل: `pnpm -F core test` → **165 اختبار ناجح / 0 فشل**، و`pnpm -F core build` ✅.

---

## أعمال اختيارية متبقية (لم تُنفّذ بعد)

1. **فلاتر منصات في واجهة المستخدم/`UserData`:** إعدادات `excluded/included/required/preferredPlatforms` وربطها بـ `filterer.ts` وواجهة الإعدادات (حاليًا متاح عبر stream expressions و`perGroup`).
2. **قراءة MediaInfo/NFO لغات الصوت والترجمة:** استخراج العربية المدبلجة/المترجمة من تقارير MediaInfo عند توفرها من المصدر (مفيد خصوصًا لمصادر Usenet/Newznab).
3. **توسيع قائمة المنصات العربية** إذا ظهرت وسوم إضافية في المصادر (مثل منصات إقليمية أخرى).
4. **تحديث `id-resolve.ts` بالكامل ليعتمد الفهرس المحلي في كل مسارات حل العناوين** (حاليًا يغطي العنوان المشتق من custom id).
