# DataCore

A self-hosted, Telegram MTProto-backed file mirror and media streaming web app indexed with MongoDB Atlas, featuring a dark neon purple UI.

> **Live Demo:** https://datacore-nlu2.onrender.com *(Free tier instance may take ~50s to wake up after inactivity. Remove this line if hosting private files.)*

## Features

- **Unlimited Cloud Storage Backend:** Uses a private Telegram channel via MTProto (`gramJS`) to store files up to 2 GB each.
- **Auto-Indexing:** Sending a file to the connected private Telegram channel with a folder path caption (e.g., `/Movies/Sci-Fi`) automatically indexes it into the web app.
- **In-Browser Streaming & Preview:** Supports HTTP Range (`206 Partial Content`) requests for seeking videos and audio directly in the browser, plus previews for images and PDFs.
- **Modern Dark UI:** Responsive dark theme with neon purple accents, List/Grid view toggle, breadcrumb navigation, and instant search.
- **Protected Admin Panel:** Cookie-based password authentication for creating folders, uploading, renaming, and deleting items (also deletes the corresponding Telegram message).

## Tech Stack

- **Backend:** Node.js (18+), Express
- **Database:** MongoDB Atlas (Mongoose)
- **Storage API:** Telegram MTProto (`telegram` / gramJS)
- **File Uploads:** Multer
- **Frontend:** Vanilla HTML, CSS, JavaScript

## Environment Variables

Do not hardcode credentials in the repository. Set these environment variables in your hosting platform (e.g., Render):

| Variable | Description |
| --- | --- |
| `API_ID` | Telegram API ID from `my.telegram.org` |
| `API_HASH` | Telegram API Hash from `my.telegram.org` |
| `BOT_TOKEN` | Bot token from `@BotFather` (add the bot as Admin in your channel) |
| `CHANNEL_ID` | Private Telegram channel ID (starts with `-100`) |
| `MONGODB_URI` | MongoDB Atlas connection string |
| `ADMIN_PASSWORD` | Strong password for the web admin panel |
| `SITE_NAME` | Display title (default: `DataCore`) |
| `PORT` | Optional server port (default: `10000`) |

## Run Locally

```bash
git clone [https://github.com/mushfiqrimel/DataCore.git](https://github.com/mushfiqrimel/DataCore.git)
cd DataCore
npm install
# Set the environment variables listed above (see .env.example), then run:
npm start
```

## Notes & Limitations

- Maximum file size is **2 GB** per file (Telegram Bot / standard account limit).
- For large videos, send them directly to the private Telegram channel with a path caption instead of uploading through the web form to avoid temporary disk/RAM limits on free hosting.
- Use a strong `ADMIN_PASSWORD` before sharing a deployed instance publicly.
