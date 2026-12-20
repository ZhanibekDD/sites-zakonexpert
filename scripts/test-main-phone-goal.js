'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { load } = require('cheerio');

const source = fs.readFileSync(path.join(__dirname, '../public/js/analytics-events.js'), 'utf8');
const goal = [110748931, 'reachGoal', 'ze_main_phone_click', {}];
const mainPhone = 'tel:+77003097566';

function loadAnalytics({ phoneOnly = false } = {}) {
  const $ = load('<main></main>');
  const clickHandlers = [];
  const calls = [];
  const storage = new Map();
  let consent = false;
  const window = {
    addEventListener() {},
    ZEPrivacy: { analyticsAllowed: () => consent },
    ym: (...args) => calls.push(JSON.parse(JSON.stringify(args))),
  };
  const context = vm.createContext({
    document: {
      currentScript: { hasAttribute: name => phoneOnly && name === 'data-ze-phone-goal-only' },
      referrer: '',
      addEventListener(type, handler, options) {
        if (type === 'click') clickHandlers.push({ handler, options });
      },
    },
    fetch: () => assert.fail('The narrow goal must not call a backend endpoint'),
    navigator: { sendBeacon: () => assert.fail('The narrow goal must not use a beacon') },
    location: { pathname: '/services', search: '' },
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    URLSearchParams,
    window,
  });
  const evaluate = () => vm.runInContext(source, context, { filename: 'analytics-events.js' });
  evaluate();

  function click(href, { target = 'icon', isTrusted = true } = {}) {
    // Insert each CTA after the script has loaded, including nested SVG nodes.
    const link = $('<a><span><svg><path></path></svg></span></a>').attr('href', href).appendTo('main');
    const element = node => ({
      nodeType: 1,
      closest: selector => $(node).closest(selector).get(0) || null,
    });
    const parentElement = element(link.get(0));
    const event = {
      isTrusted,
      target: target === 'anchor' ? parentElement :
        target === 'text' ? { nodeType: 3, parentElement, closest: () => assert.fail('Not an element') } :
          target === 'document' ? { nodeType: 9 } : element(link.find('path').get(0)),
      preventDefault: () => assert.fail('Must not cancel telephone navigation'),
      stopPropagation: () => assert.fail('Must not stop other click handlers'),
      stopImmediatePropagation: () => assert.fail('Must not suppress other click handlers'),
    };
    for (const { handler } of clickHandlers.filter(({ options }) => options?.capture)) handler(event);
    assert.equal(link.attr('href'), href);
    link.remove();
  }

  return { click, calls, clickHandlers, evaluate, window, setConsent: value => { consent = value; } };
}

test('trusted anchor, nested icon and text clicks each send exactly one goal with no parameters', () => {
  const harness = loadAnalytics();
  harness.setConsent(true);
  for (const target of ['anchor', 'icon', 'text']) harness.click(mainPhone, { target });
  assert.deepEqual(harness.calls, [goal, goal, goal]);
  const capture = harness.clickHandlers.filter(({ options }) => options?.capture);
  assert.equal(capture.length, 1);
  assert.equal(capture[0].options.passive, true);
});

test('directory, legacy and substring matches, WhatsApp and synthetic clicks never reach the goal', () => {
  const harness = loadAnalytics();
  harness.setConsent(true);
  for (const href of [
    'tel:+77273454702', // Directory listing.
    'tel:+77058762795', // Legacy business line.
    'tel:+77777457577', // Different line accepted by the general tracker.
    `${mainPhone}0`,
    'tel:+177003097566',
    `${mainPhone};ext=1`,
    'tel:77003097566',
    'https://wa.me/77003097566',
  ]) harness.click(href);
  harness.click(mainPhone, { isTrusted: false });
  harness.click(mainPhone, { target: 'document' });
  assert.deepEqual(harness.calls, []);
});

test('obeys the current consent choice and never replays a pre-consent or revoked click', () => {
  const harness = loadAnalytics();
  harness.click(mainPhone);
  harness.setConsent(true);
  assert.deepEqual(harness.calls, []);
  harness.click(mainPhone);
  harness.setConsent(false);
  harness.click(mainPhone);
  assert.deepEqual(harness.calls, [goal]);
});

test('does not double-count on repeated script inclusion, or interfere if Metrika is unavailable', () => {
  const harness = loadAnalytics();
  harness.setConsent(true);
  harness.evaluate();
  harness.click(mainPhone);
  assert.deepEqual(harness.calls, [goal]);

  delete harness.window.ym;
  assert.doesNotThrow(() => harness.click(mainPhone));
  harness.window.ym = () => { throw new Error('Metrika unavailable'); };
  assert.doesNotThrow(() => harness.click(mainPhone));
});

test('phone-only layouts install only the narrow listener and leave the existing analytics untouched', () => {
  const harness = loadAnalytics({ phoneOnly: true });
  harness.setConsent(true);
  harness.click(mainPhone);
  assert.deepEqual(harness.calls, [goal]);
  assert.equal(harness.clickHandlers.length, 1);
  assert.equal(harness.window.ZE_sendYandexGoal, undefined);
  assert.equal(harness.window.ZE_trackEvent, undefined);
});
