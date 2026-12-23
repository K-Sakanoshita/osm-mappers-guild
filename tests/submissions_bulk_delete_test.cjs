'use strict';
// スクラップブック申請データ（mode=records）の一括削除UIを確認する。
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

function matches(el, sel) {
  if (sel === 'h1') return el.tagName === 'H1';
  const m = sel.match(/^\[data-([a-z-]+)(?:="([^"]*)")?\]$/);
  if (!m) return false;
  const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const value = el.dataset[key];
  if (value === undefined) return false;
  return m[2] === undefined || String(value) === m[2];
}

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.dataset = {};
    this.attrs = {};
    this.listeners = {};
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      toggle: (name, force) => { if (force === undefined) force = !classes.has(name); force ? classes.add(name) : classes.delete(name); },
      contains: name => classes.has(name),
    };
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this._text = '';
  }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); }
  append(...items) { this.children.push(...items); }
  prepend(item) { this.children.unshift(item); }
  appendChild(item) { this.children.push(item); return item; }
  replaceChildren(...items) { this.children = [...items]; this._text = ''; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type, event = {}) { if (!('target' in event)) event.target = this; for (const fn of this.listeners[type] || []) fn(event); }
  querySelectorAll(sel) {
    const found = [];
    const walk = el => { for (const child of el.children) { if (typeof child === 'string') continue; if (matches(child, sel)) found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  scrollIntoView() {}
  focus() {}
}

class SelectEl extends El {
  constructor() { super('select'); this.options = []; }
  prepend(option) { this.options.unshift(option); if (option.selected) this.value = option.value; }
  add(option) { this.options.push(option); }
}
class FormEl extends El {
  constructor(elements) { super('form'); this.elements = elements; }
  reset() {}
}
class OptionFake {
  constructor(text, value, defaultSelected, selected) {
    this.text = text;
    this.value = value === undefined ? text : value;
    this.selected = !!selected;
  }
}

const elements = {};
function el(id) { return elements[id] ||= new El('div'); }
const header = el('submission-page-header');
header.append(new El('h1'));
const status = new SelectEl();
status.value = 'pending';
for (const [value, text] of [['pending', '審査待ち'], ['published', 'クエスト作成済み'], ['returned', '差戻し'], ['rejected', '却下'], ['cancelled', '取消']]) {
  const option = new OptionFake(text, value);
  status.options.push(option);
}
elements['status'] = status;
elements['review-form'] = new FormEl({
  name: new El('input'), latitude: new El('input'), longitude: new El('input'),
  source_info: new El('textarea'), tags: new El('textarea'), comment: new El('textarea'),
});
elements['quest-form'] = new FormEl({ category: new SelectEl() });

let listRows = [
  { id: 45, name: 'テスト喫茶店', status: 'pending', version: 3, request_id: null },
  { id: 44, name: 'TEST01', status: 'pending', version: 1, request_id: null },
  { id: 43, name: 'テスト喫茶店', status: 'approved', version: 2, request_id: 9 },
];
const calls = [];
const confirmMessages = [];
const respond = data => ({ ok: true, status: 200, json: async () => data });
const win = {};
win.parent = win;
const context = {
  document: {
    title: '',
    getElementById: el,
    createElement: tag => new El(tag),
    querySelectorAll: () => [],
    addEventListener() {},
  },
  window: win,
  location: { search: '?mode=records' },
  URLSearchParams,
  Option: OptionFake,
  confirm: message => { confirmMessages.push(message); return true; },
  fetch: async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/me')) return respond({ submission_admin: true, csrf_token: 'tok', categories: ['店舗・施設'] });
    if (url.includes('/admin/submissions?')) return respond({ submissions: listRows, next_before: null });
    const match = url.match(/\/admin\/submissions\/(\d+)$/);
    if (match) {
      const id = Number(match[1]);
      if (id === 44) return { ok: false, status: 409, json: async () => ({ error: '申請状態が変わりました。再読み込みしてください' }) };
      listRows = listRows.filter(row => row.id !== id);
      return respond({ ok: true });
    }
    throw new Error('unexpected fetch: ' + url);
  },
};
vm.createContext(context);
vm.runInContext(fs.readFileSync('frontend/submissions.js', 'utf8'), context);

const tick = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  for (let i = 0; i < 50 && el('items').children.length < 3; i++) await tick();
  assert.equal(el('items').children.length, 3, '一覧が3件描画される');
  assert.equal(el('bulk-delete').hidden, false, '一括削除バーが records モードで表示される');

  const boxes = () => el('items').querySelectorAll('[data-record-id]');
  assert.equal(boxes().length, 3, '各行にチェックボックスがある');
  const boxFor = id => boxes().find(box => Number(box.dataset.recordId) === id);

  boxFor(45).checked = true; boxFor(45).dispatch('change');
  boxFor(43).checked = true; boxFor(43).dispatch('change');
  assert.equal(el('bulk-delete-count').textContent, '2件を選択中');
  assert.equal(el('bulk-delete-button').disabled, false);

  el('bulk-select-all').checked = true; el('bulk-select-all').dispatch('change');
  assert.equal(boxes().filter(box => box.checked).length, 3, 'すべて選択で全行が選択される');
  assert.equal(el('bulk-delete-count').textContent, '3件を選択中');

  boxFor(45).checked = false; boxFor(45).dispatch('change');
  assert.equal(el('bulk-delete-count').textContent, '2件を選択中');

  el('bulk-delete-button').dispatch('click');
  for (let i = 0; i < 50 && !el('message').textContent.includes('削除'); i++) await tick();
  assert.match(confirmMessages[0], /選択した2件の申請データを削除しますか/);
  const patches = calls.filter(call => call.options.method === 'PATCH');
  assert.equal(patches.length, 2, '選択した2件だけ削除APIを呼ぶ');
  const byId = Object.fromEntries(patches.map(call => [Number(call.url.match(/(\d+)$/)[1]), JSON.parse(call.options.body)]));
  assert.deepEqual(byId[43], { action: 'delete_record', version: 2 });
  assert.deepEqual(byId[44], { action: 'delete_record', version: 1 });
  assert.match(el('message').textContent, /1件の申請データを削除しました。1件は削除できませんでした/);
  assert.equal(el('items').children.length, 2, '削除できなかった行と未選択の行が一覧に残る');
  console.log('申請データ一括削除UI: OK');
})().catch(error => { console.error(error); process.exit(1); });
