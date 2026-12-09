'use strict';

const $ = id => document.getElementById(id);
const apiBase = window.GUILD_CONFIG?.apiBase || '/api/index.php';
const params = new URLSearchParams(location.search);
const requestId = params.get('request');
const reportSelect = $('review-report');
const changesetSelect = $('review-changeset');
const localSelect = $('local-id');
const drafts = new Map();
const actionLabels = { create: '追加', modify: '変更', delete: '削除' };
let csrf;
let detail;
let report;
let objects = new Map();
let selected;
let map;
let controller;
let saving = false;

async function reviewApi(path, body) {
  const options = { credentials: 'include' };
  if (body) {
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(apiBase + path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'HTTP ' + response.status);
  return data;
}

function message(text) {
  $('review-message').textContent = text;
}

function objectLabel(object) {
  return [actionLabels[object.action] || object.action, object.name || object.key].join(' · ');
}

function candidateLabel(candidate) {
  return `${candidate.name}（${candidate.external_id}）`;
}

function renderDrafts() {
  const list = $('review-links');
  list.replaceChildren();
  const links = drafts.get(report.id);
  for (const [id, link] of links) {
    const candidate = detail.review_candidates.find(item => Number(item.id) === id);
    const row = document.createElement('li');
    const compare = document.createElement('button');
    compare.type = 'button';
    compare.className = 'btn btn-small';
    compare.textContent = '比較を表示';
    compare.onclick = async () => {
      const key = `${link.osm_type}/${link.osm_id}`;
      if (changesetSelect.value === link.changeset_id && objects.has(key)) {
        selectObject(objects.get(key), id);
      } else {
        changesetSelect.value = link.changeset_id;
        await loadChangeset(key, id);
        if (selected?.key !== key) return;
      }
      $('object-heading').scrollIntoView({ block: 'nearest' });
    };
    row.textContent = `${candidateLabel(candidate)} ↔ ${link.osm_type}/${link.osm_id}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-small';
    remove.textContent = '解除';
    remove.onclick = () => { links.delete(id); renderDrafts(); };
    row.append(' ', compare, ' ', remove);
    list.append(row);
  }
  $('staged-links').hidden = links.size === 0;
  const needsLink = detail.review_candidates.length > 0 && links.size === 0;
  $('review-link-required').hidden = !needsLink;
  $('approve-report').disabled = saving || needsLink;
  $('approve-report').textContent = links.size ? `承認して ${links.size} 件を保存` : '作業報告を承認';
}

function canApproveReport() {
  return report && (report.user_id !== reviewerId || detail.request.user_id === reviewerId);
}

function renderTagComparison() {
  const candidate = detail.review_candidates.find(item => String(item.id) === localSelect.value);
  const inferred = candidate?.tags || {};
  const reported = selected?.tags || {};
  const keys = [...new Set([...Object.keys(inferred), ...Object.keys(reported)])].sort();
  const rows = $('object-tags');
  $('candidate-tags-heading').hidden = !candidate;
  rows.replaceChildren();
  let hasDifferences = false;
  for (const key of keys) {
    const row = rows.insertRow();
    const label = document.createElement('th');
    label.scope = 'row';
    label.textContent = key;
    row.append(label);
    const requestValue = Object.hasOwn(inferred, key) ? inferred[key] : undefined;
    const reportValue = Object.hasOwn(reported, key) ? reported[key] : undefined;
    if (candidate) {
      row.insertCell().textContent = requestValue ?? '—';
      if (requestValue !== reportValue) {
        row.classList.add('tag-difference');
        hasDifferences = true;
      }
    }
    row.insertCell().textContent = reportValue ?? '—';
  }
  $('object-tag-details').hidden = !selected;
  const note = $('review-tag-note');
  note.textContent = !keys.length ? '表示できるタグがありません。'
    : candidate && !Object.keys(inferred).length ? 'この施設の推測タグはありません。'
    : hasDifferences ? '色付きの行は値が異なるか、片方にだけあるタグです。' : '';
  note.hidden = !note.textContent;
  $('stage-link').disabled = !candidate;
}

function selectObject(object, candidateId) {
  selected = object;
  map?.highlight(object?.key);
  $('object-choices').replaceChildren();
  $('object-heading').textContent = object ? objectLabel(object) : '地物を選択';
  $('object-hint').textContent = !object ? '地図の地物をタップしてください。'
    : object.action === 'delete' ? `${object.key} · 削除された地物`
    : canApproveReport() && detail.review_candidates.length ? `${object.key} · 地図の紫の候補をタップするか、メニューから施設を選びます。` : object.key;
  $('clear-review-object').hidden = !object;
  const canLink = canApproveReport() && object && object.action !== 'delete' && detail.review_candidates.length;
  $('object-links').hidden = !canLink;
  $('stage-link').hidden = !canLink;
  const candidates = detail.review_candidates;
  localSelect.value = canLink ? String(candidateId ?? (candidates.length === 1 ? candidates[0].id : '')) : '';
  renderTagComparison();
}

function showMapChoices(items) {
  const eligible = items.filter(item => selected && selected.action !== 'delete' ? item.localId : !item.localId);
  const choices = eligible.length ? eligible : items.filter(item => !item.localId);
  const box = $('object-choices');
  box.replaceChildren();
  function choose(item) {
    if (item.localId) {
      localSelect.value = String(item.localId);
      renderTagComparison();
      box.replaceChildren();
    } else {
      selectObject(objects.get(item.key));
    }
  }
  if (choices.length === 1) {
    choose(choices[0]);
    return;
  }
  for (const item of choices) {
    const object = objects.get(item.key);
    const candidate = detail.review_candidates.find(row => Number(row.id) === item.localId);
    if (!candidate && !object) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn';
    button.textContent = candidate ? candidateLabel(candidate) : objectLabel(object);
    button.onclick = () => choose(item);
    box.append(button);
  }
}

async function loadChangeset(objectKey, candidateId) {
  controller?.abort();
  const current = new AbortController();
  controller = current;
  const id = changesetSelect.value;
  objects = new Map();
  selectObject(null);
  $('changed-objects').replaceChildren();
  $('changeset-osm').href = 'https://www.openstreetmap.org/changeset/' + id;
  $('changeset-osm').hidden = !id;
  $('review-map-status').textContent = id ? 'Changeset を取得中…' : 'Changeset の記録がありません';
  map?.setChanges(objects, []);
  if (!id) return;
  try {
    const results = await fetchOsmChangesetGeometry(id, current.signal);
    if (current.signal.aborted) return;
    objects = results;
    if (window.maplibregl) {
      map ??= createChangesetMap($('quest-review-map'), showMapChoices);
      map.setChanges(objects, canApproveReport() ? detail.review_candidates : []);
    }
    for (const object of objects.values()) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-small';
      button.textContent = objectLabel(object) + ' · ' + object.key;
      button.onclick = () => { selectObject(object); $('object-heading').scrollIntoView({ block: 'nearest' }); };
      item.append(button);
      if (!object.geometries.length) item.append(' 地図に位置を表示できません');
      $('changed-objects').append(item);
    }
    const preferred = objectKey ? objects.get(objectKey) : objects.size === 1 ? objects.values().next().value : null;
    if (preferred) selectObject(preferred, candidateId);
    const mapped = [...objects.values()].filter(object => object.geometries.length).length;
    $('review-map-status').textContent = window.maplibregl
      ? `${objects.size} 地物 · 地図に ${mapped} 地物表示${canApproveReport() && detail.review_candidates.length ? ' · 紫の円は紐づけ候補' : ''}`
      : '地図を読み込めませんでした。変更地物の一覧を確認できます。';
  } catch (error) {
    if (!current.signal.aborted) $('review-map-status').textContent = error.message;
  }
}

function selectReport() {
  report = detail.assignments.find(item => item.id === Number(reportSelect.value));
  if (!report) return;
  if (!drafts.has(report.id)) drafts.set(report.id, new Map());
  changesetSelect.replaceChildren(...report.changeset_ids.map(id => new Option('#' + id, id)));
  $('report-comment').textContent = detail.events.find(event => event.event_type === 'report' &&
    String(event.id) === report.report_version)?.comment || '報告コメントなし';
  $('review-footer').hidden = !canApproveReport();
  $('return-report').hidden = report.user_id === reviewerId;
  $('review-comment').value = '';
  renderDrafts();
  loadChangeset();
}

async function decide(action) {
  if (saving || !canApproveReport() || (action === 'request_changes' && report.user_id === reviewerId)) return;
  const links = [...drafts.get(report.id).values()];
  if (action === 'approve' && detail.review_candidates.length && !links.length) {
    message('地物をタップし、施設のローカル ID との紐づけを追加してください');
    return;
  }
  const question = action === 'approve'
    ? (links.length ? `報告を承認し、${links.length}件の紐づけを保存しますか？` : '作業報告を承認しますか？')
    : '作業報告をマッパーに差し戻しますか？';
  const selfApproval = action === 'approve' && report.user_id === reviewerId;
  if (!confirm(selfApproval ? `${question} 自分の報告の承認ではポイントは付与されません。` : question)) return;
  saving = true;
  $('approve-report').disabled = true;
  $('return-report').disabled = true;
  reportSelect.disabled = true;
  try {
    await reviewApi('/requests/' + requestId + '/review', {
      assignment_id: report.id, report_version: report.report_version,
      action, links: action === 'approve' ? links : [],
      comment: $('review-comment').value.trim() || null,
    });
    drafts.delete(report.id);
    await loadReports();
    message(action === 'approve' ? '作業報告を承認しました' : '作業報告を差し戻しました');
  } catch (error) {
    message(error.message);
  } finally {
    saving = false;
    $('approve-report').disabled = detail.review_candidates.length > 0 && !drafts.get(report.id)?.size;
    $('return-report').disabled = false;
    reportSelect.disabled = false;
  }
}

async function loadReports() {
  detail = await reviewApi('/requests/' + requestId);
  if (!detail.can_review) throw new Error('この報告を確認する権限がありません');
  $('quest-title').textContent = detail.request.title;
  $('quest-title').hidden = false;
  const reports = detail.assignments.filter(item => item.status === 'reported');
  $('quest-review').hidden = !reports.length;
  if (!reports.length) {
    $('review-footer').hidden = true;
    controller?.abort();
    message('確認待ちの作業報告はありません');
    return;
  }
  reportSelect.replaceChildren(...reports.map(item => new Option(item.user_name, item.id)));
  if (reports.some(item => String(item.id) === params.get('report'))) reportSelect.value = params.get('report');
  const currentCandidates = new Set(detail.review_candidates.map(item => Number(item.id)));
  for (const links of drafts.values()) {
    for (const id of links.keys()) if (!currentCandidates.has(id)) links.delete(id);
  }
  localSelect.replaceChildren(new Option('ローカル ID を選択', ''),
    ...detail.review_candidates.map(item => new Option(candidateLabel(item), item.id)));
  selectReport();
}

reportSelect.onchange = selectReport;
changesetSelect.onchange = () => loadChangeset();
$('clear-review-object').onclick = () => selectObject(null);
localSelect.onchange = renderTagComparison;
$('stage-link').onclick = () => {
  if (!canApproveReport() || !selected || !localSelect.value) return;
  const id = Number(localSelect.value);
  drafts.get(report.id).set(id, {
    submission_id: id, changeset_id: changesetSelect.value, osm_type: selected.type, osm_id: selected.id,
  });
  renderDrafts();
  message('');
};
$('approve-report').onclick = () => decide('approve');
$('return-report').onclick = () => decide('request_changes');

let reviewerId;
(async () => {
  if (!/^[1-9][0-9]*$/.test(requestId || '')) throw new Error('クエストを選んで作業報告を開いてください');
  $('back-to-quest').href = './?request=' + requestId;
  const me = await reviewApi('/me');
  if (!me.user) throw new Error('作業報告を確認するにはログインしてください');
  csrf = me.csrf_token;
  reviewerId = me.user.id;
  await loadReports();
})().catch(error => message(error.message));
