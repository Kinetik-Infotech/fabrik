import puppeteer from 'puppeteer-core';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const FONTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);
export async function confine(page, dir) {
  const own = pathToFileURL(dir).href + '/';
  await page.setRequestInterception(true);
  page.on('request', req => {
    const url = req.url();
    let ok = url.startsWith('data:') || url.startsWith('blob:') || (url.startsWith(own) && !url.slice(own.length).split(/[?#]/)[0].split('/').includes('..'));
    if (!ok) try { const u = new URL(url); ok = u.protocol === 'https:' && FONTS.has(u.hostname) && req.method() === 'GET'; } catch {}
    ok ? req.continue() : req.abort('accessdenied');
  });
}

export const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const WIDTH = 1600, HEIGHT = 900;

export async function openRecord(file, { style = 'line', units = 'metric' } = {}) {
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--hide-scrollbars'] });
  const page = await browser.newPage();
  await confine(page, path.dirname(path.resolve(file)));
  await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });
  await page.goto(`${pathToFileURL(file).href}?record&style=${style}&units=${units}`, { waitUntil: 'networkidle0' });
  await page.evaluate(() => window.READY || document.fonts.ready);
  return { browser, page };
}

export const scenes = page => page.evaluate(() => window.TUTORIAL.scenes.map(s => ({ id: s.id, start: s.start, dur: s.dur })));

export const renderAt = (page, t) => page.evaluate(t => window.renderAt(t), t);
