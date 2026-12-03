'use strict';

const $ = id => document.getElementById(id);
const base = window.GUILD_CONFIG?.apiBase || '/api/index.php';
const path = '/admin/submissions/mapping';
const lookup = $('mapping-lookup');
const editor = $('mapping-edit');
let csrf;
let current;
let saving = false;

async function api(path, body) {
  const response = await fetch(base + path, body ? {
    credentials: 'include', method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(body),
  } : { credentials: 'include' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'HTTP ' + response.status);
  return result;
}

function notice(message) {
  $('mapping-message').textContent = message;
}

function toggleTarget() {
  const correcting = editor.elements.action.value === 'correct';
  $('mapping-target').hidden = !correcting;
  editor.elements.osm_type.disabled = !correcting;
  editor.elements.osm_id.disabled = !correcting;
}

function showMapping(sourceApp, mapping) {
  current = { source_app: sourceApp, external_id: mapping.external_id, version: mapping.version };
  $('mapping-id').textContent = [sourceApp, mapping.external_id, '版 ' + mapping.version].join(' · ');
  const link = $('current-osm');
  link.textContent = mapping.osm_id ? mapping.osm_type + '/' + mapping.osm_id : '無効';
  if (mapping.osm_id) link.href = 'https://www.openstreetmap.org/' + link.textContent;
  else link.removeAttribute('href');
  editor.reset();
  editor.elements.osm_type.value = mapping.osm_type || 'node';
  editor.elements.osm_id.value = mapping.osm_id || '';
  toggleTarget();
  editor.hidden = false;
}

lookup.addEventListener('submit', async event => {
  event.preventDefault();
  if (saving) return;
  const source = lookup.elements.source_app.value.trim();
  const query = new URLSearchParams({ source_app: source, external_id: lookup.elements.external_id.value.trim() });
  saving = true;
  editor.hidden = true;
  notice('照会中…');
  try {
    const data = await api(path + '?' + query);
    showMapping(source, data.mapping);
    notice('');
  } catch (error) {
    notice(error.message);
  } finally {
    saving = false;
  }
});

editor.elements.action.onchange = toggleTarget;
editor.addEventListener('submit', async event => {
  event.preventDefault();
  if (!current || saving) return;
  const fields = Object.fromEntries(new FormData(editor));
  if (fields.action === 'invalidate' && !confirm('このローカル ID の対応を無効化しますか？')) return;
  saving = true;
  try {
    const data = await api(path, { ...current, ...fields });
    showMapping(current.source_app, data.mapping);
    notice('対応を更新しました');
  } catch (error) {
    notice(error.message);
  } finally {
    saving = false;
  }
});

(async () => {
  const me = await api('/me');
  if (!me.submission_admin) throw new Error('施設IDの対応管理にはギルド管理者のログインが必要です');
  csrf = me.csrf_token;
  lookup.hidden = false;
})().catch(error => notice(error.message));
