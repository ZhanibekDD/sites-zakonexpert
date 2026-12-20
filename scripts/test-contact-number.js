'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { load } = require('cheerio');

const ROOT = path.join(__dirname, '..');
const SEARCH_ROOTS = ['public', 'views', 'modules', 'docs'];
const TEXT_EXTENSIONS = new Set(['.css', '.ejs', '.html', '.js', '.json', '.md', '.svg', '.txt', '.xml']);
const EXPECTED_RAW = '77003097566';
const EXPECTED_DISPLAY = '+7 (700) 309-75-66';
const OFFICIAL_WHATSAPP_LINK = 'https://wa.me/77003097566';
const RETIRED_WHATSAPP_LINK = 'https://wa.me/77058762795';
const RETIRED_NUMBER = /(?:\+?7[ ()-]*)?(?:705[ ()-]*876[ ()-]*27[ ()-]*95|747[ ()-]*995[ ()-]*76[ ()-]*35|775[ ()-]*299[ ()-]*87[ ()-]*38|700[ ()-]*311[ ()-]*06[ ()-]*38|700[ ()-]*030[ ()-]*00[ ()-]*24)/g;

// The number retired on 09.10.2026 stays only where it must be recognised, never shown:
// click attribution for cached pages, suppression of our own number in registry data, and the audit log.
const KEEPS_RETIRED_NUMBER = new Set([
  'public/js/chatbot.js',
  'views/companies/item.ejs',
  'docs/WHATSAPP-CTA-AUDIT.md',
]);

function listTextFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return listTextFiles(fullPath);
    return TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) ? [fullPath] : [];
  });
}

const files = SEARCH_ROOTS.flatMap((directory) => listTextFiles(path.join(ROOT, directory)));
let rawCount = 0;
let displayCount = 0;
const staleFiles = [];

for (const file of files) {
  const source = fs.readFileSync(file, 'utf8');
  const relativeFile = path.relative(ROOT, file).split(path.sep).join('/');
  if (RETIRED_NUMBER.test(source) && !KEEPS_RETIRED_NUMBER.has(relativeFile)) staleFiles.push(relativeFile);
  RETIRED_NUMBER.lastIndex = 0;
  rawCount += source.split(EXPECTED_RAW).length - 1;
  displayCount += source.split(EXPECTED_DISPLAY).length - 1;
  if (source.includes(RETIRED_WHATSAPP_LINK)) staleFiles.push(relativeFile);
}

if (staleFiles.length) {
  throw new Error(`Old contact number remains in: ${staleFiles.join(', ')}`);
}
if (rawCount < 1 || displayCount < 1) {
  throw new Error('The current contact number is missing from public source files.');
}

const siteScript = fs.readFileSync(path.join(ROOT, 'public', 'js', 'site.js'), 'utf8');
const chatbotScript = fs.readFileSync(path.join(ROOT, 'public', 'js', 'chatbot.js'), 'utf8');
const contactRu = fs.readFileSync(path.join(ROOT, 'public', 'contact.html'), 'utf8');
const contactKk = fs.readFileSync(path.join(ROOT, 'public', 'contact_kz.html'), 'utf8');
const qrPath = path.join(ROOT, 'public', 'img', 'contact', 'whatsapp-zakonexpert-qr.svg');
if (!siteScript.includes(OFFICIAL_WHATSAPP_LINK)
  || !contactRu.includes(OFFICIAL_WHATSAPP_LINK)
  || !contactKk.includes(OFFICIAL_WHATSAPP_LINK)) {
  throw new Error('The official WhatsApp Business link is missing from the site-wide QR experience.');
}
if (!siteScript.includes("const whatsappNumber = companyWhatsAppRaw")) {
  throw new Error('The contact form must route to the AI WhatsApp number.');
}
if (!fs.existsSync(qrPath) || fs.statSync(qrPath).size < 1000) {
  throw new Error('The local WhatsApp QR asset is missing or invalid.');
}
if (!fs.readFileSync(qrPath, 'utf8').includes(OFFICIAL_WHATSAPP_LINK)) {
  throw new Error('The local WhatsApp QR asset does not identify the current direct link.');
}
if (!siteScript.includes("fetch('/api/lead'") || !siteScript.includes('consent: true')) {
  throw new Error('The contact form does not persist consented leads before offering WhatsApp.');
}
if (!siteScript.includes('ZE_getLeadAttribution') || !chatbotScript.includes('ZE_getLeadAttribution')) {
  throw new Error('Lead forms do not preserve consented first-touch attribution.');
}
for (const [locale, source] of [['ru', contactRu], ['kk', contactKk]]) {
  if (!/name="phone"[^>]*required/.test(source)) {
    throw new Error(`${locale} contact form must require a callback phone number.`);
  }
}

for (const [file, hero, label] of [
  ['index.html', '.zp-hero__alt', 'Позвонить'],
  ['index_kz.html', '.zp-hero__alt', 'Қоңырау шалу'],
  ['services.html', '.page-hero .inline-links', 'Позвонить'],
  ['services_kz.html', '.page-hero .inline-links', 'Қоңырау шалу'],
  ['snyatie-aresta-so-scheta.html', '.zg-hero-grid .zg-actions', 'Позвонить'],
  ['arest-kaspi.html', '.legal-actions', 'Позвонить'],
]) {
  const $ = load(fs.readFileSync(path.join(ROOT, 'public', file), 'utf8'));
  const call = $(hero).first().find('a.ze-direct-call');
  assert.equal(call.length, 1, `${file}: one direct call link near the main heading`);
  assert.equal(call.attr('href'), `tel:+${EXPECTED_RAW}`, `${file}: calls the official number`);
  assert.equal(call.text().trim(), `${label}: ${EXPECTED_DISPLAY}`, `${file}: visible label and number`);
  assert.equal(call.closest('form').length, 0, `${file}: calls without submitting a form`);
  if (hero === '.zp-hero__alt') {
    assert.equal($(hero).next().attr('id'), 'search-form', `${file}: contact options appear before IIN form`);
    assert($(hero).find(`a[href^="${OFFICIAL_WHATSAPP_LINK}?"]`).length, `${file}: retains direct WhatsApp`);
  }
}

console.log(`Contact number and WhatsApp QR OK: ${rawCount} links/values and ${displayCount} formatted labels.`);
