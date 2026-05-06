# XMLA Schema Explorer 🗂

ממשק ויזואלי לניתוח קבצי XMLA מ-SSAS / Power BI Premium.
תומך ב-DSV, Cube, ו-Tabular JSON.

## תכונות
- 📊 **תצוגת טבלאות** — עמודות, סוגים, PKs
- 🔗 **תצוגת קשרים** — 1:1 / 1:N / N:M עם PK→FK
- 🗺 **ERD אינטראקטיבי** — גרור, זום, לחץ על קו לפרטים
- ⚡ **SQL Generator** — כתוב בעברית, קבל SQL
- 📝 **הקשר עסקי** — תאר בעברית מה כל עמודה מייצגת
- 🔑 **Anthropic + OpenRouter** — בחר מודל AI

## התקנה והרצה

```bash
# 1. התקן dependencies
npm install

# 2. הרץ
npm start

# 3. פתח בדפדפן
http://localhost:3000
```

## פורמטים נתמכים
| פורמט | דוגמה | זיהוי |
|---|---|---|
| DSV XML | `dsv_moked_child_develop.xmla` | `<xs:element name="dbo_...">` |
| Cube XML | `Candidats.xmla` | `<Alter><Cube>` |
| Tabular JSON | `doctorrrr.xmla` | `{"create":{"database":...}}` |

## פרסום (Publish)

### Render (חינמי)
1. העלה ל-GitHub
2. צור חשבון ב-render.com
3. "New Web Service" → חבר repo
4. Build: `npm install`, Start: `npm start`

### Railway
```bash
npm install -g @railway/cli
railway login
railway init
railway up
```

### Vercel (Serverless)
```bash
npm install -g vercel
vercel
```

> **הערה:** API keys נשמרים ב-localStorage של הדפדפן בלבד — לא עוברים לשרת.
