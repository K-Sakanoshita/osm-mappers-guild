'use strict';

const $ = id => document.getElementById(id);
const base = window.GUILD_CONFIG?.apiBase || '/api/index.php';
const endpoint = '/admin/submissions';
const labels = Object.fromEntries([...$('status').options].map(option => [option.value, option.text]));
const actions = {
  submit: '申請', resubmit: '再提出', cancel: '取消', edit: '施設情報を修正',
  quest: 'クエストに追加', approve: '承認・依頼を公開', return: '差戻し', reject: '却下', complete: 'OSM地物を確認',
};
const form = $('review-form');
const fields = form.elements;
let csrf;
let adminUserId;
let current;
let nextBefore;
let listRevision = 0;
let detailRevision = 0;
let saving = false;
let map;
const comparisonMarkers = [];
const selection = new Map();
let publishingQuest = false;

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

function addQueueRow(row) {
  const li = appendItem($('items'), `#${row.id} ${row.name}（${labels[row.status]}）`, row.id);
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
  if ($('status').value) params.set('status', $('status').value);
  if (more && nextBefore) params.set('before', nextBefore);
  $('more').hidden = true;
  if (!more) $('items').replaceChildren();
  try {
    const data = await api(endpoint + '?' + params);
    if (revision !== listRevision) return;
    nextBefore = data.next_before;
    $('more').hidden = !nextBefore;
    for (const row of data.submissions) addQueueRow(row);
    renderSelection();
    if (!more && !data.submissions.length) appendItem($('items'), '該当する候補はありません');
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


function reportLink(text, path) {
  const link = document.createElement('a');
  link.textContent = text;
  link.href = 'https://www.openstreetmap.org/' + path;
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

async function showMapperReports(row, revision, candidates) {
  const section = $('mapper-reports');
  const list = $('mapper-report-list');
  section.hidden = !row.request_id;
  list.replaceChildren();
  if (!row.request_id) return;
  list.textContent = '作業報告を読み込み中…';
  try {
    const data = await api('/requests/' + row.request_id);
    if (revision !== detailRevision) return;
    list.replaceChildren();
    const assignments = data.assignments.filter(report => ['reported', 'approved', 'changes_requested'].includes(report.status));
    if (!assignments.length) list.textContent = 'まだ作業報告はありません。';
    for (const report of assignments) {
      const card = document.createElement('fieldset');
      const heading = document.createElement('legend');
      const states = { reported: '確認待ち', approved: '承認済み', changes_requested: '差戻し済み' };
      heading.textContent = report.user_name + ' · ' + states[report.status];
      card.append(heading);
      const comment = data.events.find(event => event.event_type === 'report' && Number(event.assignment_id) === report.id);
      if (comment?.comment) {
        const paragraph = document.createElement('p');
        paragraph.textContent = comment.comment;
        card.append(paragraph);
      }
      const changesets = document.createElement('p');
      changesets.textContent = 'Changeset ';
      for (const id of report.changeset_ids) changesets.append(reportLink('#' + id, 'changeset/' + id), ' ');
      if (!report.changeset_ids.length) changesets.append('記録なし');
      card.append(changesets);
      const links = new Map();
      if (report.changeset_ids.length) {
        const panel = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Changeset の内訳と地図';
        panel.append(summary);
        panel.addEventListener('toggle', () => {
          if (panel.open && panel.childElementCount === 1) {
            createChangesetReview(panel, report.changeset_ids,
              report.status === 'reported' && Number(report.user_id) !== adminUserId ? candidates : [], links);
          }
        });
        card.append(panel);
      }
      if (report.status === 'reported' && Number(report.user_id) !== adminUserId) {
        const review = document.createElement('textarea');
        review.setAttribute('aria-label', '報告への確認コメント');
        review.placeholder = '確認コメント（任意）';
        review.maxLength = 2000;
        card.append(review, document.createElement('br'));
        const controls = [];
        for (const [action, label] of [['approve', '報告を承認'], ['request_changes', '却下して差し戻す']]) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn ' + (action === 'approve' ? 'btn-primary' : 'btn-danger');
          button.textContent = label;
          button.disabled = action === 'approve' && !report.changeset_ids.length;
          controls.push(button);
          button.addEventListener('click', async () => {
            if (action === 'approve' && !links.size) {
              notice('Changeset の地図で地物を選び、ローカル ID に紐づけてください');
              return;
            }
            if (action === 'approve' && !confirm(`作業報告を承認し、${links.size}件の紐づけを保存しますか？`)) return;
            controls.forEach(control => { control.disabled = true; });
            try {
              await api('/requests/' + row.request_id + '/review', {
                action, assignment_id: report.id, report_version: report.report_version,
                links: [...links.values()],
                comment: review.value.trim() || null,
              }, 'POST');
              notice(action === 'approve' ? '作業報告を承認しました' : '作業報告を差し戻しました');
              if (revision === detailRevision) await Promise.all([showRecord(row.id), showList()]);
            } catch (error) {
              notice(error.message);
              controls.forEach(control => { control.disabled = control.textContent === '報告を承認' && !report.changeset_ids.length; });
            }
          });
          card.append(button);
        }
      }
      list.append(card);
    }
  } catch (error) {
    if (revision === detailRevision) list.textContent = error.message;
  }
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
  $('facility').disabled = row.status !== 'pending';
  $('review-actions').hidden = row.status !== 'pending';
  $('review-guidance').hidden = row.status !== 'pending';
  $('review-heading').textContent = row.status === 'approved' ? 'OSM での結果確認' : '候補の確認';
  $('review-comment-label').textContent = row.user_id == null ? '確認メモ（管理者のみ）' : '確認メモ（送信者にも表示）';
  $('return-submission').hidden = row.user_id == null;
  $('resolution').hidden = row.status !== 'pending';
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
  await showMapperReports(row, revision, data.quest_candidates || []);
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!current || saving || publishingQuest || !event.submitter) return;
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
  if (action === 'approve' && !confirm('施設名、位置、タグ候補をマッピング依頼として公開しますか？')) return;
  ++detailRevision;
  saving = true;
  event.submitter.disabled = true;
  try {
    await api(endpoint + '/' + id, body);
    selection.delete(id);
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
$('status').addEventListener('change', () => showList().catch(error => notice(error.message)));
$('more').addEventListener('click', () => showList(true).catch(error => notice(error.message)));

(async () => {
  const me = await api('/me');
  if (!me.submission_admin) {
    notice('ギルドの管理者アカウントでログインしてください');
    return;
  }
  csrf = me.csrf_token;
  adminUserId = Number(me.user.id);
  const categories = $('quest-form').elements.category;
  for (const category of me.categories) categories.add(new Option(category, category));
  categories.value = '店舗・施設';
  $('queue').hidden = false;
  await showList();
})().catch(error => notice(error.message));
