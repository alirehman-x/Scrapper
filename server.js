const express = require('express');
const { chromium } = require('playwright');
const { Parser } = require('json2csv');
const cors = require('cors');
const path = require('path');
const { EventEmitter } = require('events');

const app = express();
const PORT = 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Store active scraping jobs
const jobs = new Map();
const jobEmitters = new Map();

// ─── SCRAPER CORE ─────────────────────────────────────────────────────────────

async function scrapeGoogleMaps({ keyword, location, maxResults = 20, jobId }) {
  const emitter = jobEmitters.get(jobId);
  const results = [];
  let browser = null;

  try {
    emitter.emit('status', { type: 'info', message: 'Launching browser...' });

    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });

    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 },
      locale: 'en-US',
    });

    const page = await context.newPage();

    // Block unnecessary resources for speed
    await page.route('**/*.{png,jpg,jpeg,gif,webp,svg,woff,woff2,ttf}', route => route.abort());

    const searchQuery = encodeURIComponent(`${keyword} in ${location}`);
    const url = `https://www.google.com/maps/search/${searchQuery}`;

    emitter.emit('status', { type: 'info', message: `Searching: "${keyword}" in "${location}"` });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);

    // Accept cookies if prompted
    try {
      const acceptBtn = page.locator('button:has-text("Accept all"), button:has-text("Reject all"), [aria-label="Accept all"]').first();
      if (await acceptBtn.isVisible({ timeout: 3000 })) {
        await acceptBtn.click();
        await page.waitForTimeout(1000);
      }
    } catch {}

    // Wait for results panel
    try {
      await page.waitForSelector('[role="feed"], .Nv2PK, .hfpxzc', { timeout: 15000 });
    } catch {
      emitter.emit('status', { type: 'warn', message: 'Results panel slow to load, continuing...' });
    }

    emitter.emit('status', { type: 'info', message: 'Scrolling through results...' });

    // Aggressively scroll to load all listings up to maxResults
    let lastCount = 0;
    let staleRounds = 0;
    const maxStale = 5;

    while (true) {
      const listings = await page.locator('.Nv2PK').all();
      const count = listings.length;

      emitter.emit('status', { type: 'info', message: `Loaded ${count} listings so far...` });

      if (count >= maxResults) break;

      // Check for end-of-results message
      try {
        const endMsg = await page.locator('text="You have reached the end of the list."').count();
        if (endMsg > 0) { emitter.emit('status', { type: 'info', message: 'Reached end of results.' }); break; }
      } catch {}

      if (count === lastCount) {
        staleRounds++;
        if (staleRounds >= maxStale) break;
      } else {
        staleRounds = 0;
      }
      lastCount = count;

      // Scroll the left-side results feed
      try {
        const feed = page.locator('[role="feed"]').first();
        await feed.evaluate(el => { el.scrollTop += 1500; });
      } catch {
        await page.keyboard.press('End');
      }

      await page.waitForTimeout(2000);
    }

    // Get all listing elements
    const listingElements = await page.locator('.Nv2PK').all();
    emitter.emit('status', { type: 'info', message: `Total listings found: ${listingElements.length}. Extracting data...` });
    const toProcess = listingElements.slice(0, maxResults);

    const seenNames = new Set();
    const seenPhones = new Set();

    for (let i = 0; i < toProcess.length; i++) {
      if (jobs.get(jobId)?.cancelled) {
        emitter.emit('status', { type: 'warn', message: 'Job cancelled by user.' });
        break;
      }

      try {
        const el = toProcess[i];

        // Get the listing name BEFORE clicking, so we can verify the panel updated
        const listingName = await el.evaluate(node => {
          const nameEl = node.querySelector('.fontHeadlineSmall, .qBF1Pd, [class*="fontHeadline"]');
          return nameEl ? nameEl.textContent.trim() : '';
        });

        // Click to open detail panel
        await el.click();

        // Wait for the detail panel heading to match what we clicked
        try {
          await page.waitForFunction((expected) => {
            const h = document.querySelector('h1.DUwDvf, .fontHeadlineLarge');
            return h && expected && h.textContent.trim().toLowerCase().includes(expected.toLowerCase().slice(0, 15));
          }, listingName, { timeout: 6000 });
        } catch {
          // Fallback: just wait a bit
          await page.waitForTimeout(2500);
        }

        // Extract all data
        const data = await page.evaluate(() => {
          const getText = (selectors) => {
            for (const sel of selectors) {
              const el = document.querySelector(sel);
              if (el && el.textContent.trim()) return el.textContent.trim();
            }
            return '';
          };

          const getAttr = (selector, attr) => {
            const el = document.querySelector(selector);
            return el ? (el.getAttribute(attr) || '') : '';
          };

          // Name
          const name = getText([
            'h1.DUwDvf',
            '.fontHeadlineLarge',
            '[data-attrid="title"] h1',
            'h1'
          ]);

          // Rating
          const ratingEl = document.querySelector('.F7nice span[aria-hidden="true"], .F7nice > span');
          const rating = ratingEl ? ratingEl.textContent.trim() : '';

          // Reviews count
          const reviewsEl = document.querySelector('.F7nice span[aria-label*="review"], [aria-label*="reviews"]');
          const reviews = reviewsEl
            ? reviewsEl.getAttribute('aria-label')?.replace(/[^0-9,]/g, '').replace(',', '') || ''
            : document.querySelector('.F7nice')?.textContent?.match(/\(([0-9,]+)\)/)?.[1]?.replace(',', '') || '';

          // Category
          const category = getText([
            'button.DkEaL',
            '[jsaction*="category"]',
            '.fontBodyMedium button',
          ]);

          // Address
          const addressEl = [...document.querySelectorAll('[data-item-id="address"] .Io6YTe, button[data-item-id*="address"] .Io6YTe')];
          const address = addressEl.length ? addressEl[0].textContent.trim() : '';

          // Phone
          const phoneEls = [...document.querySelectorAll('[data-item-id*="phone"] .Io6YTe, [data-tooltip="Copy phone number"] .Io6YTe')];
          const phone = phoneEls.length ? phoneEls[0].textContent.trim() : '';

          // Website
          const websiteEl = document.querySelector('a[data-item-id="authority"], a[href*="http"][aria-label*="website" i], [data-item-id="authority"] a');
          const website = websiteEl ? websiteEl.href : '';

          // Hours - open/closed status
          const hoursEl = document.querySelector('.o0Svhf span, [data-item-id="oh"] .Io6YTe');
          const hours = hoursEl ? hoursEl.textContent.trim() : '';

          // Plus code / neighborhood
          const plusCodeEl = document.querySelector('[data-item-id="oloc"] .Io6YTe');
          const plusCode = plusCodeEl ? plusCodeEl.textContent.trim() : '';

          // Google Maps URL
          const url = window.location.href;

          return { name, rating, reviews, category, address, phone, website, hours, plusCode, url };
        });

        if (data.name) {
          // Deduplicate by name+address combo and phone
          const dedupKey = (data.name + '|' + data.address).toLowerCase().trim();
          const phoneKey = data.phone.trim();

          if (seenNames.has(dedupKey) || (phoneKey && seenPhones.has(phoneKey))) {
            emitter.emit('status', { type: 'warn', message: `Skipped duplicate: ${data.name}` });
            continue;
          }
          seenNames.add(dedupKey);
          if (phoneKey) seenPhones.add(phoneKey);

          // Try to find email by visiting the business website
          let email = '';
          if (data.website) {
            try {
              emitter.emit('status', { type: 'info', message: `Checking website for email: ${data.website.slice(0, 50)}` });
              const emailPage = await context.newPage();
              await emailPage.route('**/*.{png,jpg,jpeg,gif,webp,svg,woff,woff2,ttf,mp4,mp3}', r => r.abort());

              await emailPage.goto(data.website, { waitUntil: 'domcontentloaded', timeout: 15000 });
              await emailPage.waitForTimeout(1500);

              // Extract emails from page content
              email = await emailPage.evaluate(() => {
                const text = document.body.innerText + ' ' + document.body.innerHTML;
                const emailRegex = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
                const matches = text.match(emailRegex) || [];
                // Filter out common false positives
                const filtered = matches.filter(e =>
                  !e.includes('example.com') &&
                  !e.includes('sentry.io') &&
                  !e.includes('@2x') &&
                  !e.includes('.png') &&
                  !e.includes('.jpg') &&
                  !e.includes('wix.com') &&
                  !e.endsWith('.js') &&
                  !e.endsWith('.css') &&
                  e.length < 80
                );
                // Deduplicate and return best match
                const unique = [...new Set(filtered)];
                // Prefer contact/info emails over generic ones
                const priority = unique.find(e => /contact|info|hello|support|enquir|sales/i.test(e));
                return priority || unique[0] || '';
              });

              // If no email on homepage, try /contact page
              if (!email) {
                try {
                  const base = new URL(data.website).origin;
                  const contactUrls = [base + '/contact', base + '/contact-us', base + '/about'];
                  for (const contactUrl of contactUrls) {
                    await emailPage.goto(contactUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
                    await emailPage.waitForTimeout(1000);
                    email = await emailPage.evaluate(() => {
                      const text = document.body.innerText + ' ' + document.body.innerHTML;
                      const emailRegex = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
                      const matches = text.match(emailRegex) || [];
                      const filtered = matches.filter(e =>
                        !e.includes('example.com') && !e.includes('sentry.io') &&
                        !e.includes('@2x') && !e.includes('.png') && !e.includes('.jpg') &&
                        !e.endsWith('.js') && !e.endsWith('.css') && e.length < 80
                      );
                      return [...new Set(filtered)][0] || '';
                    });
                    if (email) break;
                  }
                } catch {}
              }

              await emailPage.close();
              if (email) emitter.emit('status', { type: 'success', message: `Found email: ${email}` });
              else emitter.emit('status', { type: 'info', message: 'No email found on website.' });
            } catch (e) {
              emitter.emit('status', { type: 'warn', message: `Could not check website: ${e.message.slice(0,50)}` });
            }
          }

          const lead = {
            id: results.length + 1,
            name: data.name,
            category: data.category,
            rating: data.rating,
            reviews: data.reviews,
            address: data.address,
            phone: data.phone,
            email: email,
            website: data.website,
            hours: data.hours,
            mapsUrl: data.url,
            scrapedAt: new Date().toISOString(),
          };

          results.push(lead);
          emitter.emit('lead', lead);
          emitter.emit('progress', { current: i + 1, total: toProcess.length });
          emitter.emit('status', {
            type: 'success',
            message: `[${i + 1}/${toProcess.length}] ${data.name}${email ? ' · ' + email : ''}`
          });
        }

        // Small delay to be respectful
        await page.waitForTimeout(800 + Math.random() * 600);

      } catch (err) {
        emitter.emit('status', { type: 'warn', message: `Skipped listing ${i + 1}: ${err.message.slice(0, 60)}` });
      }
    }

  } catch (err) {
    emitter.emit('status', { type: 'error', message: `Scraper error: ${err.message}` });
    throw err;
  } finally {
    if (browser) await browser.close();
  }

  return results;
}

// ─── ROUTES ──────────────────────────────────────────────────────────────────

// Start a scraping job
app.post('/api/scrape', async (req, res) => {
  const { keyword, location, maxResults } = req.body;

  if (!keyword || !location) {
    return res.status(400).json({ error: 'keyword and location are required' });
  }

  const jobId = `job_${Date.now()}`;
  const emitter = new EventEmitter();
  emitter.setMaxListeners(50);

  jobs.set(jobId, { status: 'running', results: [], cancelled: false });
  jobEmitters.set(jobId, emitter);

  // Start scraping in background
  scrapeGoogleMaps({ keyword, location, maxResults: parseInt(maxResults) || 20, jobId })
    .then(results => {
      const job = jobs.get(jobId);
      if (job) {
        job.status = 'done';
        job.results = results;
      }
      emitter.emit('done', { total: results.length });
    })
    .catch(err => {
      const job = jobs.get(jobId);
      if (job) job.status = 'error';
      emitter.emit('error', { message: err.message });
    });

  res.json({ jobId });
});

// SSE stream for job updates
app.get('/api/jobs/:jobId/stream', (req, res) => {
  const { jobId } = req.params;
  const emitter = jobEmitters.get(jobId);

  if (!emitter) return res.status(404).json({ error: 'Job not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  emitter.on('status', d => send('status', d));
  emitter.on('lead', d => send('lead', d));
  emitter.on('progress', d => send('progress', d));
  emitter.on('done', d => { send('done', d); res.end(); });
  emitter.on('error', d => { send('error', d); res.end(); });

  req.on('close', () => {
    emitter.removeAllListeners();
  });
});

// Cancel a job
app.post('/api/jobs/:jobId/cancel', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (job) { job.cancelled = true; job.status = 'cancelled'; }
  res.json({ ok: true });
});

// Get job results
app.get('/api/jobs/:jobId/results', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({ status: job.status, results: job.results });
});

// Export to CSV
app.get('/api/jobs/:jobId/export', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || !job.results.length) return res.status(404).json({ error: 'No results' });

  const fields = ['id', 'name', 'category', 'rating', 'reviews', 'address', 'phone', 'email', 'website', 'hours', 'mapsUrl', 'scrapedAt'];
  const parser = new Parser({ fields });
  const csv = parser.parse(job.results);

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="leads_${Date.now()}.csv"`);
  res.send(csv);
});

// Export to JSON
app.get('/api/jobs/:jobId/export-json', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || !job.results.length) return res.status(404).json({ error: 'No results' });

  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="leads_${Date.now()}.json"`);
  res.json(job.results);
});

app.listen(PORT, () => {
  console.log(`\n🗺  Google Maps Lead Scraper`);
  console.log(`   Running at → http://localhost:${PORT}\n`);
});