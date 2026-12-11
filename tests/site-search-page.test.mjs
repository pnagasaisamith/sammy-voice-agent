// tests/site-search-page.test.mjs — "open the Nth result" on a SITE's own search page must not reuse an older web search.
// Found live: on youtube.com/results?search_query=lofi, browser_open_result #1 reopened a Google help page from a previous search.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SAMMY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-sitesearch-'));
const { isSiteSearchUrl } = await import('../agent/v3/browser.js');

test('site search pages on many sites are recognised (URL shape only, no site list)', () => {
  for (const u of [
    'https://www.youtube.com/results?search_query=lofi',
    'https://www.amazon.in/s?k=usb+hub',
    'https://www.flipkart.com/search?q=shoes',
    'https://en.wikipedia.org/w/index.php?search=moon',
    'https://github.com/search?q=agent',
    'https://shop.example.org/catalog/search/',
    'https://news.example.com/?s=budget',
  ]) assert.equal(isSiteSearchUrl(u), true, u);
});

test('web-engine result pages and ordinary pages are not site search pages', () => {
  for (const u of [
    'https://duckduckgo.com/?q=lofi',
    'https://www.google.com/search?q=lofi',
    'https://www.bing.com/search?q=lofi',
    'https://www.youtube.com/watch?v=abc',
    'https://www.bbc.com/news/articles/xyz',
    'https://en.wikipedia.org/wiki/Moon',
    '',
    'about:blank',
  ]) assert.equal(isSiteSearchUrl(u), false, u);
});
