<div dir="rtl">

# IB Games

פורטל המשחקים של ישראל בורוכוב: כל המשחקים שבניתי, בעברית ובחינם, בעמוד אחד. לכל משחק יש תמונה, תיאור קצר, הפלטפורמות שלו וכפתור "שחק" (בדפדפן) או "הורד" (אנדרואיד / ווינדוס / לינוקס).

- **לאתר:** https://israelb014.github.io/ibgames/
- **קישור קצר:** https://ib-fix.com/games (פעיל אחרי שהסודות של FTP מוגדרים, ראו למטה)

## איך משחק חדש נכנס לאתר

1. במאגר של המשחק ב-GitHub מוסיפים את ה-topic ‏`ibgames` (בעמוד המאגר: גלגל השיניים ליד About ← Topics).
2. זהו. פעם ביום (03:00 UTC), וגם בכל דחיפה למאגר הזה, ה-workflow מחפש את כל המאגרים עם ה-topic, ומשחק שהקישור שלו עובד נכנס לאתר עם צילום מסך.

המשחק נכנס רק אם יש לו קישור שעובד: אתר GitHub Pages שמחזיר 200, או גרסה (Release) עם קבצים להורדה. מאגר פרטי, ריק או בלי קישור מדולג.

אפשר גם לשפר את הנתונים של משחק ב-`games.config.json` תחת `overrides`: שם, תיאור, קטגוריה, קישור משחק (`play`), דף הורדה (`download`), תמונה (`art`), ולחיצות שצריך לעשות לפני צילום המסך (`shot.clicks`). מאגרים שנמצאים ב-`seed` נבדקים גם בלי ה-topic.

## איך זה בנוי

| קובץ | מה הוא עושה |
| --- | --- |
| `index.html` | העמוד עצמו: HTML/CSS/JS בלי ספריות, חיפוש, קטגוריות ומיון "חדשים" |
| `games.json` | רשימת המשחקים (נוצרת אוטומטית) |
| `images/` | תמונה לכל משחק (1280×720 WebP) ו-`og.jpg` לשיתוף בוואטסאפ |
| `scripts/build.mjs` | מוצא את המשחקים, בודק קישורים, מצלם מסך עם Playwright או מכין תמונה מהאמנות של המשחק |
| `scripts/verify.mjs` | בדיקה ב-390px וב-1440px: בלי חפיפות, כל התמונות נטענות, כל הקישורים מחזירים 200 |
| `.github/workflows/pages.yml` | בנייה, commit של השינויים ופריסה ל-GitHub Pages |
| `ibfix-games/` + `.github/workflows/ibfix.yml` | הקישור הקצר ib-fix.com/games, באותה שיטה של ib-fix.com/wiki ‏(FTPS) |

הרצה מקומית:

```bash
npm ci
npx playwright install chromium
node scripts/build.mjs          # --force לצלם הכל מחדש, --only <repo> למשחק אחד
node scripts/verify.mjs
```

## הקישור הקצר

ה-workflow ‏`ibfix.yml` מעלה את התיקייה `ibfix-games/games/` ל-`public_html/games/` באתר ib-fix.com, ולא נוגע בשום דבר אחר. הוא צריך את הסודות `IBFIX_FTP_USERNAME` ו-`IBFIX_FTP_PASSWORD` (אותו חשבון FTP של ib-fix.com/wiki). בלעדיהם הוא רק בודק את הקוד ומדלג על ההעלאה.

</div>
