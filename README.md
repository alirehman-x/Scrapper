# 🗺 MapLeads — Google Maps Business Lead Scraper

A powerful, self-hosted Google Maps scraper with a clean web UI for collecting business leads.

---

## Features

- **Scrapes:** Business name, category, rating, review count, phone, website, address, hours, Maps URL
- **Real-time UI:** Live progress log, per-lead streaming, progress bar
- **Export:** CSV and JSON download
- **Filtering & Sorting:** Filter table in real-time, click any column to sort
- **Stats Dashboard:** Phone coverage %, website coverage %, average rating

---

## Setup (One-Time)

**Requirements:** Node.js 18+

```bash
# 1. Install dependencies
npm install

# 2. Install Playwright browser
npm run install-browsers

# 3. Start the server
npm start
```

Then open **http://localhost:3000** in your browser.

---

## Usage

1. Enter a **business type** (e.g. `dentists`, `coffee shops`, `law firms`)
2. Enter a **location** (e.g. `Austin TX`, `London UK`, `Dubai`)
3. Set **max results** (5–100)
4. Click **Start Scraping**
5. Watch leads populate in real time
6. **Export CSV** or **Export JSON** when done

---

## Scraper Notes

- Google Maps is dynamically loaded — Playwright handles JavaScript rendering
- Results are scrolled and collected before individual extraction
- A small delay is added between requests to avoid rate limiting
- If results seem incomplete, try reducing max results or try again later
- Use a VPN or proxy if you encounter blocks after heavy use

---

## Extending

### Add proxy support (`server.js`)
```js
browser = await chromium.launch({
  headless: true,
  proxy: { server: 'http://your-proxy:port', username: 'user', password: 'pass' }
});
```

### Run multiple jobs in parallel
The job system supports concurrent jobs — just submit multiple scrapes simultaneously.

### Schedule scrapes (cron)
```bash
npm install node-cron
```
Then add to `server.js`:
```js
const cron = require('node-cron');
cron.schedule('0 9 * * 1', () => {
  // trigger scrape every Monday at 9am
});
```

---

## Tech Stack

| Layer    | Tool                  |
|----------|-----------------------|
| Backend  | Node.js + Express     |
| Scraper  | Playwright (Chromium) |
| Export   | json2csv              |
| Frontend | Vanilla JS + CSS      |
| Streaming| Server-Sent Events    |
