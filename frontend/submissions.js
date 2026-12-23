'use strict';

const $ = id => document.getElementById(id);
const pageParams = new URLSearchParams(location.search);
const recordMode = pageParams.get('mode') === 'records';
if (recordMode) {
  const title = 'スクラップブックの申請データ';
  $('submission-page-header').querySelector('h1').textContent = title;
  $('submission-embedded-heading').textContent = title;
  document.title = title + ' | OSMマッパーズギルド';
  $('status').prepend(new Option('すべての状態', '', true, true));
  $('status').add(new Option('承認済み', 'approved'));
  $('status').add(new Option('確認済み', 'completed'));
  $('quest-editor').hidden = true;
  $('bulk-delete').hidden = false;
}
if (window.parent !== window && pageParams.get('embed') === '1') {
  $('submission-page-header').hidden = true;
  $('submission-embedded-heading').hidden = false;
}
const base = window.GUILD_CONFIG?.apiBase || '/api/index.php';
const endpoint = '/admin/submissions';
const labels = {
  ...Object.fromEntries([...$('status').options].map(option => [option.value, option.text])),
  approved: 'クエスト作成済み',
  completed: '確認済み',
};
const actions = {
  submit: '申請', resubmit: '再提出', cancel: '取消', edit: '施設情報を修正',
  edit_record: '申請データを修正', delete_record: '申請データを削除',
  quest: 'クエストに追加', approve: '承認・依頼を公開', return: '差戻し', reject: '却下', complete: 'OSM地物を確認',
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
const comparisonMarkers = [];
const selection = new Map();
let publishingQuest = false;
const deleteSelection = new Map();
let deletingRecords = false;

async function api(path, body, method = 'PATCH') {
  const options = { credentials: 'include' };
  if (body) {
    options.method = method;
    options.headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(base + path, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }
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
  return li;
}

function renderSelection() {
  const list = $('quest-selection');
  list.replaceChildren();
  for (const row of selection.values()) {
    const li = appendItem(list, `#${row.id} ${row.name}`);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-small';
    remove.textContent = '選択解除';
    remove.disabled = publishingQuest;
    remove.addEventListener('click', () => {
      selection.delete(row.id);
      const checkbox = $('items').querySelector(`[data-submission-id="${row.id}"]`);
      if (checkbox) checkbox.checked = false;
      renderSelection();
    });
    li.append(remove);
  }
  $('publish-quest').disabled = publishingQuest || !selection.size;
}

function renderBulkDelete() {
  if (!recordMode) return;
  const boxes = [...$('items').querySelectorAll('[data-record-id]')];
  const checked = boxes.filter(box => box.checked).length;
  const all = $('bulk-select-all');
  all.checked = boxes.length > 0 && checked === boxes.length;
  all.indeterminate = checked > 0 && checked < boxes.length;
  all.disabled = deletingRecords;
  $('bulk-delete-count').textContent = deleteSelection.size ? `${deleteSelection.size}件を選択中` : '';
  $('bulk-delete-button').disabled = deletingRecords || !deleteSelection.size;
}

function addQueueRow(row) {
  const li = appendItem($('items'), `#${row.id} ${row.name}（${labels[row.status]}）`, row.id);
  if (row.request_id) {
    const link = document.createElement('a');
    link.className = 'btn btn-small';
    link.href = './?request=' + row.request_id;
    link.textContent = 'クエスト #' + row.request_id + ' を開く';
    li.append(' ', link);
  }
  if (recordMode) {
    if (deleteSelection.has(row.id)) deleteSelection.set(row.id, Number(row.version));
    const recordBox = document.createElement('input');
    recordBox.type = 'checkbox';
    recordBox.dataset.recordId = row.id;
    recordBox.dataset.version = row.version;
    recordBox.setAttribute('aria-label', row.name + 'を削除対象に選択');
    recordBox.checked = deleteSelection.has(row.id);
    recordBox.disabled = deletingRecords;
    recordBox.addEventListener('change', () => {
      if (recordBox.checked) deleteSelection.set(row.id, Number(recordBox.dataset.version));
      else deleteSelection.delete(row.id);
      renderBulkDelete();
    });
    li.prepend(recordBox);
    return;
  }
  if (row.status !== 'pending') {
    selection.delete(row.id);
    return;
  }
  if (selection.has(row.id)) selection.set(row.id, row);
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.dataset.submissionId = row.id;
  checkbox.setAttribute('aria-label', row.name + 'をクエストに含める');
  checkbox.checked = selection.has(row.id);
  checkbox.addEventListener('change', () => {
    if (publishingQuest || (checkbox.checked && selection.size >= 50)) {
      checkbox.checked = selection.has(row.id);
      if (!publishingQuest) notice('1件のクエストにまとめられる候補は50件までです');
      return;
    }
    if (checkbox.checked) {
      selection.set(row.id, row);
      $('quest-editor').open = true;
    } else {
      selection.delete(row.id);
    }
    renderSelection();
  });
  li.prepend(checkbox);
}

$('quest-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!selection.size || publishingQuest || saving) return;
  if (!confirm(`選択した${selection.size}件の施設名・位置・タグ候補をクエストとして公開しますか？`)) return;
  const formData = new FormData(event.currentTarget);
  const body = Object.fromEntries(formData);
  body.submissions = [...selection.values()].map(({ id, version }) => ({ id, version }));
  publishingQuest = true;
  renderSelection();
  try {
    const result = await api(endpoint + '/quest', body, 'POST');
    selection.clear();
    $('quest-form').reset();
    $('published-quest').href = './?request=' + result.request_id;
    $('published-quest').hidden = false;
    notice(`クエスト #${result.request_id} を公開しました`);
    await Promise.all([showList(), current ? showRecord(current.id) : null]);
  } catch (error) {
    notice(error.message);
    if (error.status === 409) {
      selection.clear();
      await showList().catch(refreshError => notice(refreshError.message));
    }
  } finally {
    publishingQuest = false;
    renderSelection();
  }
});

async function showList(more = false) {
  const revision = ++listRevision;
  const params = new URLSearchParams();
  if (recordMode) params.set('source_app', 'machi-scrapbook');
  if ($('status').value) params.set('status', $('status').value);
  if (more && nextBefore) params.set('before', nextBefore);
  $('more').hidden = true;
  if (!more) {
    deleteSelection.clear();
    $('items').replaceChildren();
  }
  try {
    const data = await api(endpoint + '?' + params);
    if (revision !== listRevision) return;
    nextBefore = data.next_before;
    $('more').hidden = !nextBefore;
    for (const row of data.submissions) addQueueRow(row);
    renderSelection();
    renderBulkDelete();
    if (!more && !data.submissions.length) {
      appendItem($('items'), $('status').value === 'published' ? '作成済みのクエストはありません' : '該当する候補はありません');
    }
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
}

function comparisonTable(records) {
  const rows = $('comparison-rows');
  rows.replaceChildren();
  for (const [index, record] of records.entries()) {
    const row = rows.insertRow();
    row.id = 'comparison-' + record.id;
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.tabIndex = -1;
    row.append(heading);
    heading.textContent = `${index ? index : '対象'} · #${record.id} ${record.name}`;
    if (index) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-small';
      button.textContent = '候補を開く';
      button.addEventListener('click', () => showRecord(record.id, true).catch(error => notice(error.message)));
      heading.append(document.createElement('br'), button);
    }
    const location = `${Number(record.latitude).toFixed(6)}, ${Number(record.longitude).toFixed(6)}`;
    row.insertCell().textContent = index ? `約 ${record.distance_m} m\n${location}` : location;
    row.insertCell().textContent = Object.entries(record.tags).map(([key, value]) => `${key}=${value}`).join('\n');
    row.insertCell().textContent = `${record.source_app}\n${record.source_info}`;
    const status = row.insertCell();
    status.textContent = labels[record.status];
    if (record.osm_id) {
      const link = document.createElement('a');
      link.href = `https://www.openstreetmap.org/${record.osm_type}/${record.osm_id}`;
      link.textContent = `${record.osm_type}/${record.osm_id}`;
      link.target = '_blank';
      link.rel = 'noopener';
      status.append(document.createElement('br'), link);
    }
  }
}

function showComparisonMap(records) {
  const note = $('comparison-map-note');
  if (!window.maplibregl) {
    note.textContent = '地図を読み込めませんでした。位置は比較表で確認できます。';
    return;
  }
  const origin = Number(records[0].longitude);
  const positions = new Map();
  for (const [index, record] of records.entries()) {
    const lat = Number(record.latitude);
    if (Math.abs(lat) > 85) continue;
    const lon = origin + ((Number(record.longitude) - origin + 540) % 360 - 180);
    const key = `${lon.toFixed(6)},${lat.toFixed(6)}`;
    if (!positions.has(key)) positions.set(key, { coordinates: [lon, lat], records: [] });
    positions.get(key).records.push({ record, index });
  }

  for (const marker of comparisonMarkers.splice(0)) marker.remove();
  const plotted = [...positions.values()];
  const mapElement = $('submission-map');
  mapElement.hidden = !plotted.length;
  note.textContent = plotted.reduce((count, point) => count + point.records.length, 0) < records.length
    ? '地図の表示範囲外の位置は比較表で確認できます。' : '';
  if (!plotted.length) return;
  if (!map) {
    map = new maplibregl.Map({ container: 'submission-map', style: './tiles/osmfj_poi.json',
      center: plotted[0].coordinates, zoom: 17 });
    map.addControl(new maplibregl.NavigationControl());
  }
  map.resize();
  const bounds = new maplibregl.LngLatBounds();
  for (const point of plotted) {
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'comparison-pin';
    pin.classList.toggle('comparison-pin-current', point.records.some(({ index }) => index === 0));
    const numbers = point.records.map(({ index }) => index || '対象');
    pin.textContent = numbers.length > 3 ? `${numbers[0]} +${numbers.length - 1}` : numbers.join('・');
    pin.setAttribute('aria-label', point.records.map(({ record }) => record.name).join('、') + 'を比較表で確認');
    pin.addEventListener('click', () => {
      const rows = point.records.map(({ record }) => $('comparison-' + record.id));
      document.querySelectorAll('.comparison-highlight').forEach(row => row.classList.remove('comparison-highlight'));
      for (const row of rows) row.classList.add('comparison-highlight');
      rows[0].querySelector('th').focus({ preventScroll: true });
      rows[0].scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    comparisonMarkers.push(new maplibregl.Marker({ element: pin }).setLngLat(point.coordinates).addTo(map));
    bounds.extend(point.coordinates);
  }
  if (plotted.length === 1) map.jumpTo({ center: plotted[0].coordinates, zoom: 17 });
  else map.fitBounds(bounds, { padding: 40, maxZoom: 18, duration: 0 });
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
  for (const name of ['name', 'latitude', 'longitude', 'source_info']) fields[name].value = row[name];
  fields.tags.value = JSON.stringify(row.tags, null, 2);
  $('facility').disabled = !recordMode && row.status !== 'pending';
  $('record-actions').hidden = !recordMode;
  $('record-action-message').textContent = '';
  const identifiers = $('record-identifiers');
  identifiers.hidden = !recordMode;
  if (recordMode) {
    identifiers.replaceChildren();
    const values = {
      '外部ID': row.external_id, '送信アカウント': row.user_id ?? '匿名',
      '受付日時': row.created_at, '更新日時': row.updated_at,
      '確認された OSM 地物': row.osm_id ? `${row.osm_type}/${row.osm_id}` : null,
      'Changeset ID': row.changeset_id, '確認メモ': row.review_comment,
    };
    for (const [label, value] of Object.entries(values)) {
      const term = document.createElement('dt');
      const info = document.createElement('dd');
      term.textContent = label;
      info.textContent = value ?? '—';
      identifiers.append(term, info);
    }
  }
  $('review-actions').hidden = row.status !== 'pending';
  $('review-guidance').hidden = row.status !== 'pending';
  $('review-heading').textContent = row.status === 'approved' ? 'OSM での結果確認' : '候補の確認';
  $('review-comment-label').textContent = row.user_id == null ? '確認メモ（管理者のみ）' : '確認メモ（送信者にも表示）';
  $('return-submission').hidden = row.user_id == null;
  $('resolution').hidden = recordMode || row.status !== 'pending';
  const comparison = [row, ...data.nearby];
  $('comparison-empty').hidden = comparison.length > 1;
  comparisonTable(comparison);
  try {
    showComparisonMap(comparison);
  } catch {
    $('comparison-map-note').textContent = '地図を表示できませんでした。位置は比較表で確認できます。';
  }
  $('history').replaceChildren();
  for (const event of data.history) {
    appendItem($('history'), `${event.created_at} · ${actions[event.action]} · アカウント #${event.actor_user_id}${event.comment ? ' · ' + event.comment : ''}`);
  }
  showPoint();
  if (scroll) $('record').scrollIntoView({ block: 'start' });

}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!current || saving || publishingQuest || !event.submitter) return;
  const { id, version } = current;
  const action = event.submitter.value;
  const body = { action, version };
  if (!recordMode && fields.comment.value.trim()) body.comment = fields.comment.value.trim();
  const showMessage = recordMode ? message => { $('record-action-message').textContent = message; } : notice;
  if (['approve', 'edit', 'edit_record'].includes(action)) {
    try {
      body.tags = JSON.parse(fields.tags.value);
    } catch {
      showMessage('タグ候補をJSON形式で入力してください');
      return;
    }
    for (const name of ['name', 'source_info']) body[name] = fields[name].value;
    for (const name of ['latitude', 'longitude']) body[name] = Number(fields[name].value);
  }
  if (action === 'approve' && !confirm('施設名、位置、タグ候補をマッピング依頼として公開しますか？')) return;
  if (action === 'delete_record' && !confirm(`「${current.name}」の申請データを削除しますか？ 削除は元に戻せません。`)) return;
  ++detailRevision;
  saving = true;
  event.submitter.disabled = true;
  try {
    await api(endpoint + '/' + id, body);
    selection.delete(id);
    if (action === 'delete_record') {
      current = null;
      form.reset();
      $('record').hidden = true;
      await showList();
      notice('申請データを削除しました');
      $('message').scrollIntoView({ block: 'start' });
    } else {
      await Promise.all([showRecord(id), showList()]);
      showMessage(recordMode ? '変更を保存しました' : actions[action] + 'を記録しました');
    }
  } catch (error) {
    (current ? showMessage : notice)(error.message);
  } finally {
    saving = false;
    event.submitter.disabled = false;
  }
});

for (const name of ['latitude', 'longitude']) fields[name].addEventListener('change', showPoint);
$('bulk-select-all').addEventListener('change', event => {
  if (deletingRecords) return;
  for (const box of $('items').querySelectorAll('[data-record-id]')) {
    box.checked = event.target.checked;
    if (box.checked) deleteSelection.set(Number(box.dataset.recordId), Number(box.dataset.version));
    else deleteSelection.delete(Number(box.dataset.recordId));
  }
  renderBulkDelete();
});

$('bulk-delete-button').addEventListener('click', async () => {
  if (deletingRecords || !deleteSelection.size) return;
  const targets = [...deleteSelection.entries()];
  if (!confirm(`選択した${targets.length}件の申請データを削除しますか？ 削除は元に戻せません。`)) return;
  deletingRecords = true;
  renderBulkDelete();
  for (const box of $('items').querySelectorAll('[data-record-id]')) box.disabled = true;
  let deleted = 0;
  let failed = 0;
  for (const [id, version] of targets) {
    try {
      await api(endpoint + '/' + id, { action: 'delete_record', version });
      deleteSelection.delete(id);
      deleted++;
      if (current && current.id === id) {
        current = null;
        form.reset();
        $('record').hidden = true;
      }
    } catch {
      failed++;
    }
  }
  deletingRecords = false;
  await showList().catch(error => notice(error.message));
  renderBulkDelete();
  notice(failed
    ? `${deleted}件の申請データを削除しました。${failed}件は削除できませんでした（状態が変わった可能性があります）`
    : `${deleted}件の申請データを削除しました`);
});

$('status').addEventListener('change', () => showList().catch(error => notice(error.message)));
$('more').addEventListener('click', () => showList(true).catch(error => notice(error.message)));

(async () => {
  const me = await api('/me');
  if (!me.submission_admin) {
    notice('ギルドの管理者アカウントでログインしてください');
    return;
  }
  csrf = me.csrf_token;
  const categories = $('quest-form').elements.category;
  for (const category of me.categories) categories.add(new Option(category, category));
  categories.value = '店舗・施設';
  $('queue').hidden = false;
  await showList();
})().catch(error => notice(error.message));
