# הבלוג של starter.ai-lab.co.il — הוראות תפעול

הבלוג חי בכתובת `https://starter.ai-lab.co.il/blog/`. אין בו שרת ואין חבילות להתקנה: קבצי Markdown נהפכים לעמודי HTML סטטיים, ו-GitHub Pages מגיש אותם.

## איך זה עובד, בקצרה

| מה | איפה |
|---|---|
| המאמרים (מקור) | `blog/src/<slug>.md` |
| התור: מה באוויר ומה מחכה | `blog/queue.json` |
| בנייה (Markdown ← HTML, אינדקס, RSS, סייטמאפ) | `tools/blog-build.mjs` |
| פרסום המאמר הבא + הודעה למנועי חיפוש | `tools/blog-publish-next.mjs` |
| הפעלה אוטומטית כל יום ב-06:00 UTC | `.github/workflows/blog-publish.yml` |
| עיצוב (אותו עיצוב של `/learn/`) | `blog/blog.css` |

הקבצים שהבנייה מייצרת (לא עורכים אותם ידנית, הם נדרסים): `blog/index.html`, `blog/<slug>/index.html`, `blog/feed.xml`, החלק של `/blog/` בתוך `sitemap.xml`, ורשימת המאמרים תחת הכותרת `## מאמרים בבלוג` בתוך `llms.txt` (שאר `llms.txt` נערך ידנית ולא נדרס).

`_config.yml` בשורש הריפו מוציא את `blog/src`, את הקובץ הזה ואת `tools` מהאתר הציבורי, כדי שטיוטות לא יופיעו כעמודים כפולים.

## קצב הפרסום

הסקריפט רץ כל יום, ומחליט לבד:

1. **השקה:** כל טיוטה עם `order` בין 1 ל-12 עולה מיד, כולן יחד, בריצה הראשונה.
2. **אחרי ההשקה:** מאמר אחד בכל פעם, זה עם ה-`order` הנמוך ביותר, ורק אם עברו **5 ימים לפחות** מהפרסום האחרון. אם עברו פחות, לא קורה כלום והוא מנסה שוב מחר.
3. מאמר עם שגיאה (בלי כותרת, בלי תיאור, בלי `order`, או slug לא תקין) מדלגים עליו, והתור ממשיך למאמר הבא.

שים לב: מאמר עם `order` של 12 ומטה שנוסף אחרי ההשקה עולה מיד, בלי לחכות 5 ימים. מאמר רגיל לתור מקבל `order` של 13 ומעלה.

## איך מוסיפים מאמר

1. יוצרים קובץ `blog/src/<slug>.md` (slug באנגלית, באותיות קטנות עם מקפים, למשל `claude-projects-guide`).
2. בראש הקובץ:

```
---
title: "כותרת בעברית (עד 60 תווים)"
description: "תיאור למנועי חיפוש, 120 עד 155 תווים"
slug: claude-projects-guide
keywords: ["מילת מפתח", "עוד אחת"]
audience: "שכירים"
order: 13
reading_minutes: 6
cta: learn
faq:
  - q: "שאלה"
    a: "תשובה קצרה"
---
```

`cta` קובע את הבלוק בסוף המאמר:
- `learn` — הקורס המוקלט (`/learn/`)
- `private` — שיעור פרטי, כפתור לוואטסאפ
- `pro` — Starter Pro: Claude Code לעבודה (`/learn/#c2`)
- `live` — הקורס החי בזום (דף הבית)

אפשר להוסיף `updated: 2027-01-15` כשמעדכנים מאמר שכבר באוויר. התאריך יופיע ב"עודכן ב-" ובסייטמאפ.

3. בגוף המאמר: Markdown רגיל. כותרות `##` ו-`###` (הכותרת הראשית נלקחת מ-`title`), מודגש, נטוי, קישורים, רשימות, ציטוטים וטבלאות. בלי תמונות.
4. מריצים בנייה, כדי שהמאמר ייכנס לתור כטיוטה:

```
node tools/blog-build.mjs
```

5. עושים commit ו-push. המאמר יעלה לבד כשיגיע תורו.

## הרצה ידנית

בדיקה מה יקרה, בלי לשנות כלום:
```
node tools/blog-publish-next.mjs --dry-run
```

בנייה מחדש בלבד (אחרי תיקון במאמר שכבר באוויר):
```
node tools/blog-build.mjs
```

בדיקה בלבד, בלי לכתוב קבצים (מדפיס אזהרות כמו תיאור ארוך מדי או קישור חיצוני):
```
node tools/blog-build.mjs --check
```

מ-GitHub, בלי מחשב: Actions ← `blog-publish` ← Run workflow, ובוחרים:
- `publish` — לפי הכללים (כמו הריצה היומית)
- `force-next` — מעלה את המאמר הבא עכשיו, בלי לחכות 5 ימים
- `inspect` — טבלה של מצב האינדוקס בגוגל לכל המאמרים (בתוך ה-Summary של הריצה)

או מהטרמינל:
```
gh workflow run blog-publish -R mlb-code/ai-lab-starter-site -f mode=force-next
```

## איך עוצרים

- **עצירה של הפרסום האוטומטי:** ב-GitHub, Settings ← Secrets and variables ← Actions ← לשונית Variables ← משתנה חדש `BLOG_PUBLISH_PAUSED` עם הערך `true`. כדי לחזור, מוחקים אותו או משנים ל-`false`.
- **הורדת מאמר מהאוויר:** ב-`blog/queue.json` משנים את ה-`status` שלו ל-`"draft"`, מריצים `node tools/blog-build.mjs`, ועושים commit. העמוד שלו נמחק, והוא יוצא מהאינדקס, מה-RSS ומהסייטמאפ.

## מנועי חיפוש

אחרי כל פרסום, ה-workflow מחכה שהעמוד יעלה לאוויר, ואז:
- **IndexNow** (Bing, ודרכו גם החיפוש של ChatGPT): בלי הגדרות. המפתח נמצא ב-`blog/indexnow-key.txt` ובקובץ `ad3d706e93e497569a4ece149099f7a5.txt` בשורש. אסור למחוק אותם.
- **Google:** שולח מחדש את הסייטמאפ ל-Search Console, ומודיע על הכתובות החדשות דרך Indexing API. זה עובד רק אם יש secret בשם `GSC_SERVICE_ACCOUNT_JSON` בריפו. בלי ה-secret השלב הזה מדלג בשקט, והשאר ממשיך לעבוד.

### Secrets ומשתנים

| שם | סוג | חובה? | מה זה |
|---|---|---|---|
| `GSC_SERVICE_ACCOUNT_JSON` | Secret | לא (בלעדיו אין הודעה לגוגל) | קובץ ה-JSON של חשבון השירות `visibility-agent@ailab-agents.iam.gserviceaccount.com` |
| `GSC_SITE` | Variable/env | לא | נכס Search Console אחר. ברירת המחדל היא `sc-domain:ai-lab.co.il`, שמכסה גם את starter |
| `BLOG_PUBLISH_PAUSED` | Variable | לא | `true` עוצר את הפרסום האוטומטי |
