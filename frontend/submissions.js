'use strict';

const $ = id => document.getElementById(id);
const base = window.GUILD_CONFIG?.apiBase || '/api/index.php';
const endpoint = '/admin/submissions';
const labels = Object.fromEntries([...$('status').options].map(option => [option.value, option.text]));
const actions = {
  submit: '申請', resubmit: '再提出', cancel: '取消', edit: '施設情報を修正',
  approve: '承認・依頼を公開', return: '差戻し', reject: '却下', complete: 'OSM地物を確認',
};
const form = $('review-form');
const fields = form.elements;
let csrf;
let current;
let nextBefore;
let listRevision = 0;
let detailRevision = 0;
let saving = false;
let map;
let marker;

async function api(path, body) {
  const options = { credentials: 'include' };
  if (body) {
    options.method = 'PATCH';
    options.headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(base + path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'HTTP ' + response.status);
  return data;
}

function notice(message) {
  $('message').textContent = message;
}

function appendItem(list, text, id) {
  const li = document.createElement('li');
  if (id) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-small';
    button.textContent = text;
    button.addEventListener('click', () => showRecord(id, true).catch(error => notice(error.message)));
    li.append(button);
  } else {
    li.textContent = text;
  }
  list.append(li);
}

async function showList(more = false) {
  const revision = ++listRevision;
  const params = new URLSearchParams();
  if ($('status').value) params.set('status', $('status').value);
  if (more && nextBefore) params.set('before', nextBefore);
  $('more').hidden = true;
  if (!more) $('items').replaceChildren();
  try {
    const data = await api(endpoint + '?' + params);
    if (revision !== listRevision) return;
    nextBefore = data.next_before;
    $('more').hidden = !nextBefore;
    for (const row of data.submissions) appendItem($('items'), `#${row.id} ${row.name}（${labels[row.status]}）`, row.id);
    if (!more && !data.submissions.length) appendItem($('items'), '該当する申請はありません');
  } catch (error) {
    if (revision !== listRevision) return;
    $('more').hidden = !more;
    throw error;
  }
}

function showPoint() {
  if (fields.latitude.value === '' || fields.longitude.value === '') return;
  const lat = Number(fields.latitude.value);
  const lon = Number(fields.longitude.value);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
  const osm = 'https://www.openstreetmap.org';
  const view = `#map=19/${lat}/${lon}`;
  $('osm-point').href = `${osm}/?mlat=${lat}&mlon=${lon}${view}`;
  $('osm-nearby').href = `${osm}/query?lat=${lat}&lon=${lon}${view}`;
  $('osm-edit').href = `${osm}/edit?editor=id${view}`;
  if (!window.maplibregl) return;
  const center = [lon, Math.max(-85, Math.min(85, lat))];
  if (!map) {
    map = new maplibregl.Map({ container: 'submission-map', style: './tiles/osmfj_poi.json', center, zoom: 17 });
    map.addControl(new maplibregl.NavigationControl());
    marker = new maplibregl.Marker();
  }
  if (Math.abs(lat) <= 85) marker.setLngLat([lon, lat]).addTo(map);
  else marker.remove();
  map.jumpTo({ center, zoom: 17 });
}

function showResultLink() {
  const id = fields.osm_id.value;
  $('osm-result').hidden = !/^[1-9][0-9]*$/.test(id);
  $('osm-result').href = `https://www.openstreetmap.org/${fields.osm_type.value}/${id}`;
}

async function showRecord(id, scroll = false) {
  if (saving && scroll) return;
  const revision = ++detailRevision;
  const data = await api(endpoint + '/' + id);
  if (revision !== detailRevision) return;
  const row = data.submission;
  current = row;
  form.reset();
  $('record').hidden = false;
  $('record-title').textContent = `#${row.id} ${row.name}`;
  $('record-meta').textContent = `${labels[row.status]} · ${row.source_app}`;
  $('linked-request').hidden = !row.request_id;
  $('linked-request').href = './?request=' + row.request_id;
  $('linked-request').textContent = 'マッピング依頼 #' + row.request_id;
  $('linked-osm').hidden = !row.osm_id;
  $('linked-osm').href = `https://www.openstreetmap.org/${row.osm_type}/${row.osm_id}`;
  $('linked-osm').textContent = `OSM ${row.osm_type}/${row.osm_id}`;
  for (const name of ['name', 'latitude', 'longitude', 'source_info']) fields[name].value = row[name];
  fields.tags.value = JSON.stringify(row.tags, null, 2);
  fields.osm_type.value = row.osm_type || 'node';
  fields.osm_id.value = row.osm_id || '';
  fields.changeset_id.value = row.changeset_id || '';
  $('facility').disabled = row.status !== 'pending';
  $('review-actions').hidden = row.status !== 'pending';
  $('resolution').hidden = !['pending', 'approved'].includes(row.status);
  $('result-fields').open = row.status === 'approved';
  for (const target of ['nearby', 'history']) $(target).replaceChildren();
  for (const candidate of data.nearby) {
    appendItem($('nearby'), `#${candidate.id} ${candidate.name}（${labels[candidate.status]}）`, candidate.id);
  }
  if (!data.nearby.length) appendItem($('nearby'), '周囲に照合候補の申請はありません');
  for (const event of data.history) {
    appendItem($('history'), `${event.created_at} · ${actions[event.action]} · アカウント #${event.actor_user_id}${event.comment ? ' · ' + event.comment : ''}`);
  }
  showPoint();
  showResultLink();
  if (scroll) $('record').scrollIntoView({ block: 'start' });
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!current || saving || !event.submitter) return;
  const { id, version } = current;
  const action = event.submitter.value;
  const body = { action, version };
  if (fields.comment.value.trim()) body.comment = fields.comment.value.trim();
  if (['approve', 'edit'].includes(action)) {
    try {
      body.tags = JSON.parse(fields.tags.value);
    } catch {
      notice('タグ候補をJSON形式で入力してください');
      return;
    }
    for (const name of ['name', 'source_info']) body[name] = fields[name].value;
    for (const name of ['latitude', 'longitude']) body[name] = Number(fields[name].value);
  }
  if (action === 'complete') {
    if (['name', 'latitude', 'longitude', 'source_info'].some(name => fields[name].value !== String(current[name])) ||
        fields.tags.value !== JSON.stringify(current.tags, null, 2)) {
      notice('施設情報の変更を保存してから、OSM地物との対応を確認してください');
      return;
    }
    for (const name of ['osm_type', 'osm_id']) body[name] = fields[name].value;
    if (fields.changeset_id.value) body.changeset_id = fields.changeset_id.value;
    body.match_confirmed = fields.match_confirmed.checked;
  }
  if (action === 'approve' && !confirm('施設名、位置、タグ候補をマッピング依頼として公開しますか？')) return;
  ++detailRevision;
  saving = true;
  event.submitter.disabled = true;
  try {
    await api(endpoint + '/' + id, body);
    notice(actions[action] + 'を記録しました');
    await Promise.all([showRecord(id), showList()]);
  } catch (error) {
    notice(error.message);
  } finally {
    saving = false;
    event.submitter.disabled = false;
  }
});

for (const name of ['latitude', 'longitude']) fields[name].addEventListener('change', showPoint);
for (const name of ['osm_type', 'osm_id']) {
  fields[name].addEventListener('input', () => {
    fields.match_confirmed.checked = false;
    showResultLink();
  });
}
$('status').addEventListener('change', () => showList().catch(error => notice(error.message)));
$('more').addEventListener('click', () => showList(true).catch(error => notice(error.message)));

(async () => {
  const me = await api('/me');
  if (!me.submission_admin) {
    notice('ギルドの管理者アカウントでログインしてください');
    return;
  }
  csrf = me.csrf_token;
  $('queue').hidden = false;
  await showList();
})().catch(error => notice(error.message));
