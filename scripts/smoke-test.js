'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const release = require('../modules/release-config');
const siteScriptAsset = release.assets.find(asset => asset.startsWith('/js/site.js?'));

const port = 3199;
const origin = `http://127.0.0.1:${port}`;
const clicksDbPath = path.join(os.tmpdir(), `zakonexpert-smoke-clicks-${process.pid}.db`);
const server = spawn(process.execPath, ['server.js'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    PORT: String(port),
    NODE_ENV: 'test',
    DISABLE_BACKGROUND_JOBS: 'true',
    EGOV_API_KEY: '',
    KGD_API_TOKEN: '',
    GOSZAKUP_API_TOKEN: '',
    ADMIN_KEY: '',
    ADMIN_PW: '',
    TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_CHAT_ID: '',
    CLICKS_DB_PATH: clicksDbPath,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let logs = '';
server.stdout.on('data', chunk => { logs += chunk; });
server.stderr.on('data', chunk => { logs += chunk; });

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitForServer() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${origin}/health`, {
        headers: { 'user-agent': 'ZakonExpert-Smoke-Test' },
      });
      if (response.ok) return;
    } catch (_) {
      // The process may still be binding the port.
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Server did not become ready.\n${logs}`);
}

async function waitForStoredFunnel() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const rows = fs.readFileSync(clicksDbPath, 'utf8')
        .split('\n').filter(Boolean).map(line => JSON.parse(line));
      const stored = rows.find(row => row.funnel_version === 'v2');
      if (stored) return stored;
    } catch (_) {
      // NeDB may still be creating or atomically replacing the data file.
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  return null;
}

async function expectGet(path) {
  const response = await fetch(`${origin}${path}`, {
    headers: { 'user-agent': 'ZakonExpert-Smoke-Test' },
  });
  assert(response.status === 200, `${path}: expected 200, received ${response.status}`);
  const body = await response.arrayBuffer();
  assert(body.byteLength > 0, `${path}: empty response`);
}

async function expectLeanCatalog(path) {
  const response = await fetch(`${origin}${path}`, {
    headers: { 'user-agent': 'ZakonExpert-Smoke-Test' },
  });
  const body = await response.text();
  assert(response.status === 200, `${path}: expected 200, received ${response.status}`);
  assert(body.length < 200000, `${path}: HTML is still too heavy (${body.length} chars)`);
  assert(body.includes('cat-pagination'), `${path}: server pagination is missing`);
  console.log(`Catalog ${path}: ${(body.length / 1024).toFixed(1)} KB after pagination`);

  const pageTwo = await fetch(`${origin}${path}?page=2`, {
    headers: { 'user-agent': 'ZakonExpert-Smoke-Test' },
  });
  const pageTwoBody = await pageTwo.text();
  assert(pageTwo.status === 200, `${path} page 2 returned ${pageTwo.status}`);
  assert(pageTwoBody.includes(`rel="canonical" href="https://zakonexpert.kz${path}?page=2"`),
    `${path} page 2 has an incorrect canonical URL`);
  assert(pageTwoBody.includes('aria-current="page">2</span>'),
    `${path} page 2 is not marked as current`);

  const search = await fetch(`${origin}${path}?q=астана`, {
    headers: { 'user-agent': 'ZakonExpert-Smoke-Test' },
  });
  const searchBody = await search.text();
  assert(search.status === 200, `${path} search returned ${search.status}`);
  assert(searchBody.includes('name="robots" content="noindex,follow"'),
    `${path} search results must be noindex,follow`);
}

async function expectCheck(payload, expectedStatus) {
  const response = await fetch(`${origin}/check`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'ZakonExpert-Smoke-Test',
    },
    body: JSON.stringify(payload),
  });
  assert(response.status === expectedStatus,
    `/check ${JSON.stringify(payload)}: expected ${expectedStatus}, received ${response.status}`);
}

async function expectRetiredLawyerRoutes() {
  for (const retiredPath of ['/lawyers', '/lawyer-search', '/lawyer/profile-does-not-exist', '/sitemap-lawyers.xml']) {
    const response = await fetch(`${origin}${retiredPath}`, { redirect: 'manual' });
    const body = await response.text();
    assert(response.status === 410, `${retiredPath}: expected 410, received ${response.status}`);
    assert(!response.headers.has('location'), `${retiredPath}: retired page must not redirect`);
    assert(body.includes('name="robots" content="noindex,follow"'),
      `${retiredPath}: retired page is missing noindex`);
  }
}

async function expectChsiAppealCorrection() {
  const articleResponse = await fetch(origin + '/zhaloba-na-chsi');
  const article = await articleResponse.text();
  assert(articleResponse.status === 200, 'The CHSI appeal article must remain available');
  assert(article.includes('id="poryadok-obzhalovaniya"')
    && article.includes('10 рабочих дней со дня получения решения по жалобе')
    && article.includes('специализированный районный или приравненный к нему административный суд'),
  'The article must show the corrected deadline and administrative jurisdiction');
  assert(!/3\s*месяц|РАСО|руководител[а-я]+\s+ЧСИ|1\s*рабочего\s*дня|Скачать образец жалобы/iu.test(article),
    'The article or its structured data still contains old guidance');
  const faq = [...article.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map(([, json]) => JSON.parse(json)).find(item => item['@type'] === 'FAQPage');
  assert(faq?.mainEntity.some(item =>
    item.acceptedAnswer.text.includes('региональную палату частных судебных исполнителей по территориальности')),
  'FAQ markup must show the correct first step');
  assert(faq?.mainEntity.some(item =>
    item.acceptedAnswer.text.includes('10 рабочих дней со дня получения решения по жалобе')),
  'FAQ markup must show the corrected calculation of the court deadline');
  for (const item of faq.mainEntity) {
    assert(article.includes('>' + item.name + '</button>')
      && article.includes('<p>' + item.acceptedAnswer.text + '</p>'),
    'FAQ markup and the visible answers must match');
  }

  const retired = 'zhaloba-na-deystviya-chsi';
  const documents = await (await fetch(origin + '/dokumenty')).text();
  const card = documents.match(/id="shablon-zhaloby-na-chsi">([\s\S]+?)<\/article>/)?.[1];
  assert(card?.includes('Шаблон временно недоступен')
    && card.includes('href="/zhaloba-na-chsi#poryadok-obzhalovaniya"'),
  'The withdrawn template card must link to the current procedure');
  assert(!card.includes(' download') && !documents.includes(retired),
    'The documents catalog must not link to the retired files');
  assert((documents.match(/href="\/download-document\/[^"]+\.pdf"/g) || []).length === 5
    && (documents.match(/href="\/download-document\/[^"]+\.docx"/g) || []).length === 5,
  'All five unaffected templates must remain downloadable in both formats');
  for (const format of ['pdf', 'docx']) {
    assert(!fs.existsSync(path.join(__dirname, '..', 'public', 'downloads', retired + '.' + format)),
      'A retired file remains in public/downloads');
    for (const prefix of ['downloads', 'download-document']) {
      for (const method of ['GET', 'HEAD']) {
        for (const name of [retired + '.' + format, '%7A' + retired.slice(1) + '.' + format + '?old=1']) {
          const url = '/' + prefix + '/' + name;
          const response = await fetch(origin + url, { method, redirect: 'manual' });
          assert(response.status === 410 && !response.headers.has('content-disposition'),
            method + ' ' + url + ' must be blocked before sending a file');
          assert(response.headers.get('cache-control') === 'no-store',
            method + ' ' + url + ' must not cache the withdrawal response');
          await response.text();
        }
      }
      const unaffected = await fetch(origin + '/' + prefix + '/zayavlenie-chsi-oznakomlenie-s-ip.' + format,
        { method: 'HEAD' });
      assert(unaffected.status === 200, 'An unrelated CHSI template was blocked');
    }
  }
}

async function run() {
  try {
    await waitForServer();

    const health = await (await fetch(`${origin}/health`)).json();
    assert(health.kgdApi === 'missing', 'Smoke environment must report the missing KGD token');
    assert(health.goszakupApi === 'missing', 'Smoke environment must report the missing Goszakup token');

    const routes = [
      '/',
      '/news',
      '/services',
      '/contact',
      '/sms-1414',
      '/dokumenty',
      '/rezultaty',
      '/reviews',
      '/notaries',
      '/bailiffs',
      '/banks',
      '/mfo',
      '/lombards',
      '/courts',
      '/collectors',
      '/companies',
      '/kk/companies',
      '/en/companies',
      '/zh/companies',
      '/tr/companies',
      '/tools',
      '/poisk?q=%D0%B1%D0%B0%D0%BD%D0%BA',
      '/proverka-kontragenta',
      '/proverka-bankrotstva',
      '/marshrut-dolzhnika',
      '/tools/payment-plan',
      '/tools/mrp',
      '/tools/state-duty',
      '/tools/deadline',
      '/statyi',
      '/sitemap.xml',
      '/sitemap-news.xml',
      '/robots.txt',
      '/img/brand/zakonexpert-logo-transparent-hd.png',
      '/img/advocate-maulen.jpeg',
      '/img/mediator-nurgisa.jpeg',
      '/img/rezultaty/otmena-nadpisi-instagram-2025-09.webp',
      '/img/rezultaty/instagram-2025-09-22-111346.webp',
      '/img/rezultaty/instagram-2025-09-22-118723.webp',
      '/img/rezultaty/instagram-2025-09-22-chsi-5388.webp',
      '/js/sms-analyzer.js',
      '/css/sms-analyzer.css',
    ];
    for (const route of routes) await expectGet(route);
    await expectChsiAppealCorrection();
    for (const removedProfile of ['/advocate', '/mediator']) {
      const response = await fetch(`${origin}${removedProfile}`, { redirect: 'manual' });
      assert(response.status === 410, `${removedProfile}: expected 410, received ${response.status}`);
      assert(response.headers.get('content-security-policy')?.includes("default-src 'self'"), `${removedProfile}: missing security headers`);
    }
    for (const catalog of ['/courts', '/mfo', '/lombards', '/collectors']) {
      await expectLeanCatalog(catalog);
    }
    const senimCard = await fetch(`${origin}/mfo/mikrofinansovaya-organizatsiya-senim-credit`);
    assert(senimCard.status === 200, 'Senim Credit card is unavailable');
    const senimHtml = await senimCard.text();
    assert(senimHtml.includes('tel:+77273454702') && senimHtml.includes('https://kviku.kz/'),
      'Senim Credit card must show the official hotline and its source');
    assert(senimHtml.includes('Ергалиева Гульмира Конусбаевна')
      && senimHtml.includes('https://kompra.kz/organization/221040020140'),
      'Senim Credit card must show the corrected leader and source');
    assert(!/77027170008|702\D*717\D*00\D*08|АМИРОВА АНЕЛЬ БИРЖАНКЫЗЫ/i.test(senimHtml),
      'Senim Credit card still publishes disputed data');
    await expectRetiredLawyerRoutes();

    const reviewsAlias = await fetch(`${origin}/otzyvy`, { redirect: 'manual' });
    assert(reviewsAlias.status === 301 && reviewsAlias.headers.get('location') === '/reviews',
      '/otzyvy must permanently redirect to /reviews');

    const redirectCases = [
      ['/spornost-dolga?source=legacy', '/vozrazhenie-na-ispolnitelnuyu-nadpis?source=legacy'],
      [
        '/ispolnitelnaya-nadpis.html?utm_source=old&utm_campaign=site%20move&utm_source=legacy',
        '/otmena-ispolnitelnoi-nadpisi?utm_source=old&utm_campaign=site%20move&utm_source=legacy',
      ],
      ['/proverka-kontragenta?bin=260740044168', '/proverka-kontragenta#bin=260740044168'],
      ['/notary-search?fio=Иванов', '/notary-search#fio=%D0%98%D0%B2%D0%B0%D0%BD%D0%BE%D0%B2'],
      ['/news?cat=finance&page=2', '/news/category/finance?page=2'],
      ['/kk/company/7137221-alfa-pravo', '/company/7137221-alfa-pravo'],
      [
        '/lombards/ovarishchestvo-s-ogranichennoy-otvetstvennostyu-lombard-baybol',
        '/lombards/lombard-baybol',
      ],
    ];
    for (const [from, to] of redirectCases) {
      const response = await fetch(`${origin}${from}`, { redirect: 'manual' });
      assert(response.status === 301, `${from}: expected 301, received ${response.status}`);
      assert(response.headers.get('location') === to,
        `${from}: expected redirect to ${to}, received ${response.headers.get('location')}`);
    }
    const newsCategory = await fetch(`${origin}/news/category/finance`);
    const newsCategoryHtml = await newsCategory.text();
    assert(newsCategory.status === 200, `/news/category/finance returned ${newsCategory.status}`);
    assert(newsCategoryHtml.includes('rel="canonical" href="https://zakonexpert.kz/news/category/finance"'),
      'clean news category page has an incorrect canonical URL');

    const homepageResponse = await fetch(`${origin}/`, {
      headers: { 'user-agent': 'ZakonExpert-Smoke-Test' },
    });
    const homepageHtml = await homepageResponse.text();
    assert(homepageResponse.headers.get('content-security-policy')?.includes("default-src 'self'"),
      'Homepage is missing Content-Security-Policy');
    assert(!homepageResponse.headers.has('x-powered-by'), 'Express signature is exposed');
    assert(homepageHtml.includes('class="ze-home-company-check" href="/proverka-kontragenta"'),
      'Homepage does not expose the company BIN checker above the fold');
    assert(homepageHtml.includes('href="/proverka-bankrotstva"')
      && homepageHtml.includes('Проверить статус банкротства по ИИН'),
    'Homepage does not expose the bankruptcy checker below the company checker');
    assert(homepageHtml.includes('data-nav-kgd') && homepageHtml.includes('href="/proverka-kontragenta"'),
      'Homepage navigation does not expose the KGD company check');
    assert(!homepageHtml.includes('class="sticky-wa"'),
      'Homepage still renders a floating round WhatsApp button');
    assert(!homepageHtml.includes('notary-search?fio={search_term_string}'),
      'Homepage still advertises an obsolete crawlable SearchAction query URL');
    assert(homepageHtml.includes(siteScriptAsset),
      'Homepage is missing the shared global-search script');

    const globalSearchPage = await (await fetch(`${origin}/poisk?q=%D0%B1%D0%B0%D0%BD%D0%BA`)).text();
    assert(globalSearchPage.includes('data-global-site-search')
      && globalSearchPage.includes('Поиск по ZakonExpert')
      && globalSearchPage.includes('Банки Казахстана'),
    'Global search page is missing its form or cross-site results');

    const imageResponse = await fetch(`${origin}/img/brand/zakonexpert-logo-transparent-hd.png`);
    assert(imageResponse.headers.get('cache-control')?.includes('max-age=604800'),
      'Static image cache policy is missing');

    const companyCatalog = await fetch(`${origin}/companies`);
    assert(companyCatalog.headers.get('cache-control')?.includes('s-maxage='),
      'Company catalog is missing shared-cache headers');
    assert(companyCatalog.headers.get('server-timing')?.includes('company-db'),
      'Company catalog is missing database timing telemetry');
    const companySearch = await fetch(`${origin}/companies?q=test`);
    assert(companySearch.headers.get('cache-control')?.includes('no-store'),
      'Unbounded company search results must not enter the shared cache');

    const companyCheckPage = await (await fetch(`${origin}/proverka-kontragenta`)).text();
    assert(companyCheckPage.includes('Проверка контрагента'), 'Counterparty page is missing its H1');
    assert(companyCheckPage.includes('/css/company-check.css?v=20260816-1')
      && companyCheckPage.includes('/js/company-check.js?v=20260816-1')
      && companyCheckPage.includes(siteScriptAsset),
    'Counterparty page assets are missing');
    assert(companyCheckPage.includes('data-nav-kgd') && !companyCheckPage.includes('class="sticky-wa"'),
      'Counterparty page navigation or floating button state is incorrect');
    assert(companyCheckPage.includes('id="cc-sources"') && companyCheckPage.includes('id="cc-procurement"'),
      'Multi-source company report sections are missing');
    const bankruptcyCheckPage = await (await fetch(`${origin}/proverka-bankrotstva`)).text();
    assert(bankruptcyCheckPage.includes('Проверка статуса') && bankruptcyCheckPage.includes('банкротства по ИИН'),
      'Bankruptcy checker page is missing its H1');
    assert(bankruptcyCheckPage.includes('/css/bankruptcy-check.css?v=20260816-1')
      && bankruptcyCheckPage.includes('/js/bankruptcy-check.js?v=20260816-1'),
    'Bankruptcy checker page assets are missing');
    assert(bankruptcyCheckPage.includes('id="bc-consent"') && bankruptcyCheckPage.includes('privacyConsent'),
      'Bankruptcy checker must require privacy consent');
    const invalidBankruptcyCheck = await fetch(`${origin}/api/bankruptcy-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ iin: '123' }),
    });
    assert(invalidBankruptcyCheck.status === 400,
      'Bankruptcy checker must reject an invalid IIN');
    const companySuggest = await fetch(`${origin}/api/company-suggest?q=test`);
    assert(companySuggest.status === 200 && Array.isArray((await companySuggest.json()).items),
      'Company autocomplete endpoint is unavailable');
    const invalidCompanyCheck = await fetch(`${origin}/api/company-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bin: '123' }),
    });
    assert(invalidCompanyCheck.status === 400, 'Invalid counterparty BIN must return 400');
    const disabledCompanyCheck = await fetch(`${origin}/api/company-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bin: '260740044168' }),
    });
    const disabledCompanyPayload = await disabledCompanyCheck.json();
    assert(disabledCompanyCheck.status === 503 && disabledCompanyPayload.code === 'NO_OFFICIAL_DATA',
      'Counterparty API without any available official source must fail closed');

    const funnelEvent = await fetch(`${origin}/api/track-event`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0 (iPhone; Mobile)',
        'x-forwarded-for': '203.0.113.10',
      },
      body: JSON.stringify({
        type: 'click_cta_company',
        target: 'must-not-be-stored',
        page: '/en/company/7137221-alfa-pravo?bin=970540001234',
        cta: 'sidebar',
        offer_variant: 'b',
        company_name: 'must-not-be-stored',
      }),
    });
    assert((await funnelEvent.json()).ok === true, 'Company funnel event was rejected');
    const storedFunnel = await waitForStoredFunnel();
    assert(storedFunnel, 'Company funnel event was not persisted');
    assert(storedFunnel.page === '/en/company/7137221',
      `Company funnel path was not anonymized: ${storedFunnel.page}`);
    assert(storedFunnel.target === 'company-directory', 'Untrusted funnel target was persisted');
    assert(storedFunnel.page_type === 'company_card' && storedFunnel.page_locale === 'en',
      'Localized company page classification is incorrect');
    assert(storedFunnel.device_type === 'mobile' && storedFunnel.offer_variant === 'b',
      'Device or offer segmentation is incorrect');
    assert(!Object.hasOwn(storedFunnel, 'ip') && !Object.hasOwn(storedFunnel, 'ua'),
      'Privacy-safe funnel must not persist IP or raw user-agent');
    assert(!JSON.stringify(storedFunnel).includes('alfa-pravo')
      && !JSON.stringify(storedFunnel).includes('970540001234')
      && !JSON.stringify(storedFunnel).includes('must-not-be-stored'),
    'Company name, BIN or untrusted fields leaked into funnel analytics');

    const invalidFunnelEvent = await fetch(`${origin}/api/track-event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'view_company_page', page: '/contact' }),
    });
    assert((await invalidFunnelEvent.json()).ok === false,
      'Company funnel event from a non-company page must be rejected');

    const invalidLead = await fetch(`${origin}/api/lead`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone: '123', consent: true }),
    });
    assert(invalidLead.status === 400, 'Lead API must reject an invalid phone number');

    const adminStatus = await fetch(`${origin}/api/news/status`);
    assert(adminStatus.status === 503,
      `/api/news/status without ADMIN_KEY: expected 503, received ${adminStatus.status}`);
    const unsafeGet = await fetch(`${origin}/api/news/clear`);
    assert(unsafeGet.status === 405,
      `/api/news/clear GET: expected 405, received ${unsafeGet.status}`);
    const unauthenticatedPost = await fetch(`${origin}/api/news/clear`, { method: 'POST' });
    assert(unauthenticatedPost.status === 503,
      `/api/news/clear POST without ADMIN_KEY: expected 503, received ${unauthenticatedPost.status}`);
    const commentsAdmin = await fetch(`${origin}/admin/comments`);
    assert(commentsAdmin.status === 401,
      `/admin/comments without Basic auth: expected 401, received ${commentsAdmin.status}`);

    for (const missingPath of ['/news/article-does-not-exist', '/definitely-missing']) {
      const missing = await fetch(`${origin}${missingPath}`, { redirect: 'manual' });
      const missingBody = await missing.text();
      assert(missing.status === 404, `${missingPath}: expected real 404, received ${missing.status}`);
      assert(!missing.headers.has('location'), `${missingPath}: missing page must not redirect`);
      assert(missingBody.includes('name="robots" content="noindex,follow"'),
        `${missingPath}: 404 page is missing noindex`);
    }

    const newsSitemap = await (await fetch(`${origin}/sitemap-news.xml`)).text();
    assert(newsSitemap.includes('xmlns:news="http://www.google.com/schemas/sitemap-news/0.9"'),
      'News sitemap is missing the Google News namespace');

    await expectCheck({}, 400);
    await expectCheck({ iin: '123', consent: true }, 400);
    await expectCheck({ iin: '000000000000', consent: true }, 503);

    assert(logs.includes('Background jobs disabled by DISABLE_BACKGROUND_JOBS'),
      'Smoke mode did not disable background jobs');
    assert(!logs.includes('Telegram bot polling started'),
      'Telegram polling started during smoke test');

    console.log(`Smoke test passed: ${routes.length} routes, security headers, admin protection and 3 IIN error cases.`);
  } finally {
    server.kill('SIGTERM');
    try { fs.unlinkSync(clicksDbPath); } catch (_) { /* already absent */ }
  }
}

run().catch(error => {
  console.error(error.message);
  server.kill('SIGTERM');
  process.exitCode = 1;
});
