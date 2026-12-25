'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const REQUEST_7 = {
  request: {
    id: 7, title: 'ディープリンク依頼', description: '説明', category: '建物', status: 'open',
    owner_name: '依頼者', participant_count: 0, reported_count: 0, approved_count: 0,
    updated_at: '2026-12-25', area: null,
  },
  assignments: [],
  events: [],
};

function makeWorld(initialHash) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      hidden: false, value: '', innerHTML: '', textContent: '', scrollTop: 0,
      focus() {}, scrollIntoView() {},
      setAttribute() {}, removeAttribute() {},
      addEventListener(type, callback) { this[type] = callback; },
      getAttribute() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      insertAdjacentHTML(_position, html) { this.innerHTML += html; },
    });
    return elements.get(id);
  };
  const handlers = [];
  const recordedUrls = [];
  const fetchCalls = [];
  const location = { hash: initialHash };
  const record = (url) => {
    recordedUrls.push(url);
    if (typeof url === 'string' && url.startsWith('#')) location.hash = url;
  };
  const history = {
    pushState(_state, _title, url) { record(url); },
    replaceState(_state, _title, url) { record(url); },
  };
  const response = (data) => ({ ok: true, json: async () => data });
  const map = { on() {}, addControl() {}, getSource() { return undefined; }, fitBounds() {}, resize() {} };
  const context = {
    document: {
      addEventListener() {},
      getElementById: element,
      querySelectorAll: () => [],
      querySelector: (selector) => (selector === '.guild-nav' ? element('guild-nav') : null),
      body: {
        classList: {
          _set: new Set(),
          add(c) { this._set.add(c); },
          remove(c) { this._set.delete(c); },
          toggle(c, force) {
            if (force === undefined) force = !this._set.has(c);
            if (force) this._set.add(c); else this._set.delete(c);
          },
          contains(c) { return this._set.has(c); },
        },
      },
    },
    window: {
      addEventListener(type, callback) { handlers.push({ type, callback }); },
      location,
      history,
    },
    location,
    history,
    maplibregl: { Map: function () { return map; }, NavigationControl: function () {} },
    URLSearchParams,
    setTimeout() { return 0; },
    clearTimeout() {},
    fetch: async (url) => {
      fetchCalls.push(url);
      if (url.endsWith('/me')) return response({ user: null, csrf_token: 'x', categories: [] });
      if (url.endsWith('/requests/7')) return response(REQUEST_7);
      if (url.includes('/requests')) return response({ requests: [], next_cursor: null });
      return response({ requests: [] });
    },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync('frontend/app.js', 'utf8'), context);
  return { context, document: context.document, element, handlers, recordedUrls, fetchCalls };
}

const tick = () => new Promise(setImmediate);

(async () => {
  // シナリオ1: '#/reception/map' で起動すると受付の地図モードになる
  {
    const world = makeWorld('#/reception/map');
    await tick();
    assert.equal(world.document.body.classList.contains('view-reception'), true,
      'シナリオ1: view-reception クラスが必要');
    assert.equal(world.document.body.classList.contains('guild-map-mode'), true,
      'シナリオ1: guild-map-mode クラスが必要');
    console.log('シナリオ1 OK: #/reception/map の Deeplink で受付・地図モードになる');
  }

  // シナリオ2: '#/request/7' で起動すると依頼詳細が読み込まれる
  const detailWorld = makeWorld('#/request/7');
  await tick();
  assert.ok(detailWorld.fetchCalls.some((url) => url.endsWith('/requests/7')),
    'シナリオ2: /requests/7 への fetch が必要');
  assert.match(detailWorld.element('page-view-content').innerHTML, /ディープリンク依頼/,
    'シナリオ2: 詳細画面に依頼タイトルが必要');
  console.log('シナリオ2 OK: #/request/7 の Deeplink で依頼詳細を開く');

  // シナリオ3: クリーンスタートから資料室へ遷移するとURLが '#/archive' になる
  {
    const world = makeWorld('');
    await tick();
    vm.runInContext("showGuildView('archive')", world.context);
    assert.equal(world.recordedUrls.at(-1), '#/archive',
      'シナリオ3: 最後の履歴URLが #/archive である必要あり');
    console.log('シナリオ3 OK: 資料室表示でURLが #/archive に更新される');
  }

  // シナリオ4: 詳細を閉じるとURLが '#/reception' に戻る
  vm.runInContext('closePanel()', detailWorld.context);
  assert.equal(detailWorld.recordedUrls.at(-1), '#/reception',
    'シナリオ4: 閉じた後の最後の履歴URLが #/reception である必要あり');
  console.log('シナリオ4 OK: 詳細を閉じるとURLが #/reception に戻る');

  console.log('ディープリンクの起動・URL同期: OK');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
