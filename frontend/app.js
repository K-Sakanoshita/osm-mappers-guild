'use strict';
/* OSM Mappers Guild フロントエンド (Phase 1 MVP)
 * ビルド不要の素のJavaScript。地図は MapLibre GL JS + OSMFJベクタータイル。
 */

const API_BASE = (window.GUILD_CONFIG && window.GUILD_CONFIG.apiBase) || '/api/index.php';

const STATUS_LABELS = {
  open: '募集中',
  in_progress: '作業中',
  awaiting_review: '確認待ち',
  changes_requested: '修正依頼',
  completed: '完了',
  withdrawn: '取り下げ',
};
const ASSIGNMENT_LABELS = {
  joined: '作業中',
  reported: '確認待ち',
  changes_requested: '修正依頼',
  approved: '承認済み',
};
const QUEST_KINDS = { single: '単発', daily: 'デイリー', weekly: 'ウィークリー', monthly: 'マンスリー' };
const CATEGORY_TAGS = {
  '建物': ['building=*', 'building:levels=*'],
  '道路・交通': ['highway=*', 'public_transport=*'],
  '公園・緑地': ['leisure=park', 'leisure=playground'],
  '店舗・施設': ['shop=*', 'amenity=*'],
  '住所': ['addr:housenumber=*', 'addr:street=*'],
  '自然・水系': ['natural=*', 'waterway=*'],
};
const DIFFICULTIES = { beginner: '初級', intermediate: '中級', advanced: '上級' };
const DIFFICULTY_FACTORS = {
  high_volume: '作業量が多い',
  field_survey: '現地調査に手間がかかる',
  expert_knowledge: '専門知識が必要',
};
const EVENT_LABELS = {
  create: '依頼を掲示する',
  edit: '依頼を編集',
  withdraw: '依頼を取り下げ',
  join: '参加表明',
  leave: '参加解除',
  report: '作業報告',
  daily_complete: 'デイリー達成',
  approve: '承認',
  request_changes: '修正依頼',
};
const WORLDWIDE_LABEL = '場所を指定しない（世界中）';

const state = {
  me: null,
  csrf: '',
  submissionAdmin: false,
  categories: [],
  requests: [],
  room: 'board',
  detail: null,
  pick: { active: false, corners: [] },
  editingId: null,
};

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  setTimeout(() => { t.hidden = true; }, 3200);
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const method = opts.method || 'GET';
  if (method !== 'GET') {
    headers['X-CSRF-Token'] = state.csrf;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(API_BASE + path, {
    method,
    headers,
    credentials: 'include',
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    const error = new Error((data && data.error) || ('HTTP ' + res.status));
    error.status = res.status;
    throw error;
  }
  return data;
}

// --------------------------------------------------------------------- map

let map;

function ensureMap() {
  if (map) return map;
  try {
    map = new maplibregl.Map({
      container: 'map',
      style: './tiles/osmfj_poi.json',
      center: [135.5023, 34.6937], // 大阪
      zoom: 11,
    });
  } catch {
    const status = $('map-status');
    status.textContent = 'OpenStreetMap の地図を初期化できませんでした。';
    status.hidden = false;
    return null;
  }
  map.addControl(new maplibregl.NavigationControl(), 'top-right');

  map.on('load', () => {
    map.addSource('pick', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'pick-fill', type: 'fill', source: 'pick',
      paint: { 'fill-color': '#2e7d32', 'fill-opacity': 0.3 },
    });
    map.addLayer({
      id: 'pick-line', type: 'line', source: 'pick',
      paint: { 'line-color': '#1b5e20', 'line-width': 2 },
    });
    addRequestLayers();
    drawPick();
    if (state.room === 'map') loadRequests({ debounce: true });
  });

  map.on('error', (event) => {
    const status = $('map-status');
    if (status && (!map.getSource('request-pins') || event.sourceId === 'openmaptiles')) {
      status.textContent = 'OpenStreetMap の地図データを読み込めませんでした。';
      status.hidden = false;
    }
  });

  map.on('sourcedata', (event) => {
    const status = $('map-status');
    if (status && event.sourceId === 'openmaptiles' && event.tile?.state === 'loaded') status.hidden = true;
  });

  map.on('moveend', () => {
    if (state.room === 'map' && map.getSource('request-pins')) {
      loadRequests({ debounce: true });
    }
  });

  map.on('move', updatePickViewport);
  map.on('resize', updatePickViewport);
  return map;
}

function rectPolygon(a, b) {
  const w = Math.min(a[0], b[0]), e = Math.max(a[0], b[0]);
  const s = Math.min(a[1], b[1]), n = Math.max(a[1], b[1]);
  return {
    type: 'Polygon',
    coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]],
  };
}

function drawPick() {
  const src = map?.getSource('pick');
  if (!src) return;
  if (!state.pick.active && $('f-area-mode')?.value !== 'worldwide' && state.pick.corners.length === 2) {
    const poly = rectPolygon(state.pick.corners[0], state.pick.corners[1]);
    src.setData({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: poly, properties: {} }] });
  } else {
    src.setData({ type: 'FeatureCollection', features: [] });
  }
}

function pickedArea() {
  if (state.pick.corners.length !== 2) return null;
  return rectPolygon(state.pick.corners[0], state.pick.corners[1]);
}

function clearPickedArea() {
  state.pick.corners = [];
  drawPick();
}

function pickViewportBounds() {
  const bounds = map.getBounds();
  const sw = bounds.getSouthWest();
  const ne = bounds.getNorthEast();
  // Translate both corners by the same amount when viewing another world copy.
  // A rectangle that straddles the antimeridian cannot be saved as one BBOX.
  const offset = 360 * Math.floor(((sw.lng + ne.lng) / 2 + 180) / 360);
  const west = sw.lng - offset;
  const east = ne.lng - offset;
  if (west < -180 || east > 180 || west >= east || sw.lat < -85 || ne.lat > 85 || sw.lat >= ne.lat) {
    return null;
  }
  return [[west, sw.lat], [east, ne.lat]];
}

function updatePickViewport() {
  if (!state.pick.active || !map) return;
  const status = $('pick-viewport-status');
  if (pickWorldwide) {
    $('pick-confirm').disabled = false;
    status.textContent = '全世界が対象です。';
    return;
  }
  const bounds = pickViewportBounds();
  $('pick-confirm').disabled = !bounds;
  if (!bounds) {
    status.textContent = '表示範囲が日付変更線や地図の端をまたがないよう調整してください。';
    return;
  }
  const [[west, south], [east, north]] = bounds;
  const width = 111.32 * (east - west) * Math.cos((north + south) / 2 * Math.PI / 180);
  const height = 111.32 * (north - south);
  const length = km => km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
  status.textContent = `約 ${length(width)} × ${length(height)}`;
}

let restorePickGestures;
let restoreWorldwideGestures;
let pickWorldwide = false;

function setPickWorldwide(worldwide) {
  restoreWorldwideGestures?.();
  restoreWorldwideGestures = null;
  pickWorldwide = worldwide;
  const button = $('pick-worldwide');
  button.setAttribute('aria-pressed', String(worldwide));
  $('map').inert = worldwide;
  document.body.classList.toggle('pick-worldwide', worldwide);
  if (worldwide && map) {
    map.stop();
    const handlers = ['dragPan', 'scrollZoom', 'boxZoom', 'dragRotate', 'keyboard',
      'doubleClickZoom', 'touchZoomRotate', 'touchPitch'];
    const enabled = handlers.map(name => map[name]).filter(handler => handler?.isEnabled());
    enabled.forEach(handler => handler.disable());
    restoreWorldwideGestures = () => enabled.forEach(handler => handler.enable());
  }
  updatePickViewport();
}

function finishPicking() {
  state.pick.active = false;
  setPickWorldwide(false);
  restorePickGestures?.();
  restorePickGestures = null;
  document.body.classList.remove('picking');
  $('pick-controls').hidden = true;
  $('pick-worldwide').hidden = true;
  if ($('request-form')) showPane('form');
  map?.resize();
  drawPick();
  updateAreaBox();
  $('f-pick').focus();
}

function addRequestLayers() {
  map.addSource('request-pins', {
    type: 'geojson', data: { type: 'FeatureCollection', features: [] },
    cluster: true, clusterRadius: 45, clusterMaxZoom: 17,
  });
  const cluster = ['has', 'point_count'];
  map.addLayer({
    id: 'request-clusters', type: 'circle', source: 'request-pins', filter: cluster,
    paint: { 'circle-color': '#1565c0', 'circle-radius': 19, 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 },
  });
  map.addLayer({
    id: 'request-cluster-count', type: 'symbol', source: 'request-pins', filter: cluster,
    layout: { 'text-field': ['to-string', ['get', 'point_count_abbreviated']], 'text-font': ['Noto Sans Regular'], 'text-size': 13, 'text-allow-overlap': true },
    paint: { 'text-color': '#fff' },
  });
  map.addLayer({
    id: 'request-point', type: 'circle', source: 'request-pins', filter: ['!', cluster],
    paint: { 'circle-color': '#c62828', 'circle-radius': 9, 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 },
  });
  for (const layer of ['request-clusters', 'request-point']) {
    map.on('mouseenter', layer, () => {
      if (!state.pick.active) map.getCanvas().style.cursor = 'pointer';
    });
    map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
  }
  map.on('click', 'request-point', (e) => {
    if (state.pick.active || state.room !== 'map') return;
    const ids = new Set(e.features.map((feature) => feature.properties.id));
    const requests = state.requests.filter((request) => ids.has(request.id));
    if (requests.length === 1) openDetail(requests[0].id);
    else if (requests.length > 1) openOverlappingRequests(requests);
  });
  map.on('click', 'request-clusters', async (e) => {
    if (state.pick.active || state.room !== 'map' || state.requests.length === 0) return;
    const revision = listRevision;
    const feature = e.features[0];
    const [lng, lat] = feature.geometry.coordinates;
    const center = [lng + 360 * Math.round((e.lngLat.lng - lng) / 360), lat];
    try {
      const zoom = await map.getSource('request-pins').getClusterExpansionZoom(feature.properties.cluster_id);
      if (revision === listRevision && !state.pick.active && state.room === 'map') map.easeTo({ center, zoom });
    } catch {
      // The source can change while the expansion zoom is being looked up.
    }
  });
}

function wrapLongitude(lng) {
  return lng >= -180 && lng <= 180 ? lng : ((lng + 180) % 360 + 360) % 360 - 180;
}

function viewportBbox() {
  const bounds = map.getBounds();
  // Round outwards to keep edge intersections and avoid reloads from float noise.
  const west = Math.floor(bounds.getWest() * 1e6) / 1e6;
  const east = Math.ceil(bounds.getEast() * 1e6) / 1e6;
  const south = Math.max(-90, Math.floor(bounds.getSouth() * 1e6) / 1e6);
  const north = Math.min(90, Math.ceil(bounds.getNorth() * 1e6) / 1e6);
  if (east - west >= 360) return [-180, south, 180, north];
  return [wrapLongitude(west).toFixed(6), south, wrapLongitude(east).toFixed(6), north];
}

function refreshRequestPins(requests, bbox = null) {
  const source = map?.getSource('request-pins');
  if (!source) return;
  const viewport = bbox?.split(',').map(Number);
  const features = [];
  for (const request of requests) {
    const bounds = areaBounds(request.area);
    if (!bounds) continue;
    let [[west, south], [east, north]] = bounds;
    if (viewport) {
      const [viewWest, viewSouth, viewEast, viewNorth] = viewport;
      const end = viewEast < viewWest ? viewEast + 360 : viewEast;
      // Keep the pin on the visible part of a rectangle that overlaps the viewport.
      const shift = [0, 360, -360].find((offset) => west + offset <= end && east + offset >= viewWest);
      if (shift === undefined) continue;
      west = Math.max(west + shift, viewWest);
      east = Math.min(east + shift, end);
      south = Math.max(south, viewSouth);
      north = Math.min(north, viewNorth);
    }
    features.push({
      type: 'Feature', geometry: { type: 'Point', coordinates: [wrapLongitude((west + east) / 2), (south + north) / 2] },
      properties: { id: request.id },
    });
  }
  source.setData({ type: 'FeatureCollection', features });
}

function areaBounds(area) {
  const pts = area?.coordinates?.[0];
  if (!pts?.length) return null;
  const lngs = pts.map((p) => p[0]);
  const lats = pts.map((p) => p[1]);
  return [[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]];
}

function fitToArea(area) {
  const bounds = areaBounds(area);
  if (bounds) map?.fitBounds(bounds, { padding: 60, maxZoom: 16 });
}

let cardMapPreview;

function closeCardMapPreview() {
  if (!cardMapPreview) return;
  const { preview, panel, button } = cardMapPreview;
  cardMapPreview = null;
  preview?.remove();
  panel.hidden = true;
  button.setAttribute('aria-expanded', 'false');
}

function toggleCardMapPreview(button, area) {
  const wasOpen = cardMapPreview?.button === button;
  closeCardMapPreview();
  const bounds = areaBounds(area);
  if (wasOpen || !bounds) return;
  const panel = $(button.getAttribute('aria-controls'));
  const status = panel.querySelector('.card-map-status');
  panel.hidden = false;
  button.setAttribute('aria-expanded', 'true');
  const active = { panel, button, preview: null };
  cardMapPreview = active;
  active.preview = createAreaPreview(panel.querySelector('.card-map-canvas'), status, area, bounds);
}

function createAreaPreview(container, status, area, bounds, camera = {}) {
  status.textContent = '地図を読み込み中…';
  try {
    const preview = new maplibregl.Map({
      container,
      style: './tiles/osmfj_poi.json',
      ...(bounds ? { bounds, fitBoundsOptions: { padding: 24, maxZoom: 16 } } : camera),
      interactive: false,
      attributionControl: { compact: false },
    });
    preview.once('load', () => {
      if (area) {
        preview.addSource('request-area', { type: 'geojson', data: { type: 'Feature', geometry: area, properties: {} } });
        preview.addLayer({ id: 'request-area-fill', type: 'fill', source: 'request-area',
          paint: { 'fill-color': '#7d3041', 'fill-opacity': 0.24 } });
        preview.addLayer({ id: 'request-area-line', type: 'line', source: 'request-area',
          paint: { 'line-color': '#7d3041', 'line-width': 2 } });
      }
      status.textContent = '';
    });
    preview.on('error', () => {
      if (!preview.loaded()) status.textContent = '地図を読み込めませんでした。';
    });
    return preview;
  } catch {
    status.textContent = '地図を読み込めませんでした。';
    return null;
  }
}

// -------------------------------------------------------------------- list

let listRevision = 0;
let listQuery = '';
let listCursor = null;
let listTimer;
let listBusy = false;

const roomCache = new Map();

function loadRequests({ debounce = false, restore = false } = {}) {
  const inMap = state.room === 'map';
  if (inMap && !map?.getSource('request-pins')) {
    ++listRevision;
    clearTimeout(listTimer);
    listBusy = false;
    listQuery = '';
    closeCardMapPreview();
    $('request-list').innerHTML = '';
    $('request-list-status').textContent = map ? '地図を読み込み中…' : '地図を読み込めませんでした。';
    $('request-list-more').hidden = true;
    return;
  }
  const params = new URLSearchParams({ limit: '30' });
  for (const [field, name] of [[inMap ? 'status' : 'board-status', 'status'], ['category', 'category'], ['kind', 'quest_kind']]) {
    const value = $('filter-' + field)?.value;
    if (value) params.set(name, value);
  }
  if (inMap) {
    params.set('area', 'located');
    params.set('bbox', viewportBbox().join(','));
  } else {
    params.set('board', '1');
    const region = $('filter-prefecture')?.value;
    const keyword = $('filter-keyword')?.value?.trim();
    if (region) params.set('prefecture', region);
    if (keyword) params.set('q', keyword);
  }
  const query = params.toString();
  if (debounce && query === listQuery) return;
  listQuery = query;
  const revision = ++listRevision;
  clearTimeout(listTimer);
  listCursor = null;
  listBusy = false;
  state.requests = [];
  closeCardMapPreview();
  $('request-list').innerHTML = '';
  const cached = roomCache.get(state.room);
  if (restore && cached?.query === query) {
    state.requests = [...cached.requests];
    listCursor = cached.cursor;
    renderList(state.requests);
    updateRequestListStatus(params);
    if (inMap) refreshRequestPins(state.requests, params.get('bbox'));
    const sidebar = document.querySelector?.('.sidebar');
    if (sidebar) sidebar.scrollTop = cached.scroll;
    return;
  }
  if (inMap) refreshRequestPins([]);
  $('request-list-status').textContent = '読み込み中…';
  $('request-list-more').hidden = true;
  if (debounce) {
    listTimer = setTimeout(() => loadRequestPage(revision), 220);
  } else {
    return loadRequestPage(revision);
  }
}

async function loadRequestPage(revision) {
  if (revision !== listRevision || listBusy) return;
  listBusy = true;
  const params = new URLSearchParams(listQuery);
  if (listCursor) params.set('cursor', listCursor);
  const button = $('request-list-more');
  const status = $('request-list-status');
  button.disabled = true;
  status.textContent = '読み込み中…';
  try {
    const page = await api('/requests?' + params.toString());
    if (revision !== listRevision) return;
    const ids = new Set(state.requests.map((request) => request.id));
    const added = page.requests.filter((request) => !ids.has(request.id));
    state.requests.push(...added);
    listCursor = page.next_cursor;
    renderList(added);
    if (state.room === 'map') refreshRequestPins(state.requests, params.get('bbox'));
    updateRequestListStatus(params);
    roomCache.set(state.room, { query: listQuery, requests: [...state.requests], cursor: listCursor,
      scroll: document.querySelector?.('.sidebar')?.scrollTop || 0 });
  } catch (e) {
    if (revision !== listRevision) return;
    status.textContent = '依頼を取得できませんでした。' + e.message;
    button.textContent = '再試行';
    button.hidden = false;
  } finally {
    if (revision === listRevision) {
      listBusy = false;
      button.disabled = false;
    }
  }
}

function updateRequestListStatus(params) {
  const empty = params.has('bbox') ? '表示範囲内に条件に一致する依頼はありません。'
    : '条件に一致する依頼はありません。';
  $('request-list-status').textContent = state.requests.length ? '' : empty;
  $('request-list-more').textContent = 'さらに読み込む';
  $('request-list-more').hidden = !listCursor;
  $('request-list-more').disabled = false;
}

function renderDifficultyFactors(factors = []) {
  return factors.filter(value => Object.hasOwn(DIFFICULTY_FACTORS, value))
    .map(value => `<span class="card-factor">${DIFFICULTY_FACTORS[value]}</span>`).join('');
}

function renderList(requests) {
  const el = $('request-list');
  const regions = new Map(Array.from($('filter-prefecture')?.options ?? [], option => [option.value, option.text]));
  const onBoard = state.room === 'board';
  el.insertAdjacentHTML('beforeend', requests.map((r) => `
    <article class="request-card" data-id="${Number(r.id)}">
      <h3><button class="request-title" type="button">${esc(r.title)}</button></h3>
      <div class="meta card-tags">
        ${onBoard && !['completed', 'withdrawn'].includes(r.status)
          ? (r.registration_closed ? '<span class="badge badge-withdrawn">受付終了</span>'
            : '<span class="badge badge-open">参加受付中</span>')
          : `<span class="badge badge-${esc(r.status)}">${esc(STATUS_LABELS[r.status] || r.status)}</span>`}
        <span>${esc(QUEST_KINDS[r.quest_kind] || QUEST_KINDS.single)}</span>
        <span class="card-category">${esc(r.category)}</span>
        ${Object.hasOwn(DIFFICULTIES, r.difficulty) ? `<span class="card-difficulty">難易度 ${DIFFICULTIES[r.difficulty]}</span>` : ''}
        ${renderDifficultyFactors(r.difficulty_factors)}
        ${r.area == null ? '<span>場所指定なし</span>' : ''}
        ${r.region_status === 'overseas' ? '<span>日本国外</span>' : ''}
        ${(r.prefectures ?? []).map(code => regions.get(code)).filter(Boolean).map(name => `<span>${esc(name)}</span>`).join('')}
      </div>
      <p class="desc">${esc(r.description)}</p>
      <div class="meta card-activity">
        <span>依頼者: ${esc(r.owner_name)}</span>
        <span>参加 ${Number(r.participant_count || 0)} 人</span>
        ${!onBoard && Number(r.reported_count || 0) >= 1 ? `<span class="badge badge-awaiting_review">確認待ち ${Number(r.reported_count)} 件</span>` : ''}
        ${!onBoard && Number(r.approved_count || 0) >= 1 ? `<span class="badge badge-approved">承認済み ${Number(r.approved_count)} 名</span>` : ''}
        <span>いいね ${Number(r.support_count || 0)} 件</span>
      </div>
      ${state.room === 'board' && r.area ? `
        <div class="card-map-actions">
          <button class="btn btn-small" type="button" data-card-map aria-expanded="false"
            aria-controls="card-map-${Number(r.id)}">範囲プレビュー</button>
          <button class="btn btn-small" type="button" data-view-on-map>地図室で見る</button>
        </div>
        <div class="card-map-panel" id="card-map-${Number(r.id)}" hidden>
          <div class="card-map-canvas" role="group" aria-label="依頼の対象範囲"></div>
          <p class="card-map-status" role="status"></p>
        </div>` : ''}
    </article>`).join(''));
}

// ------------------------------------------------------------------ detail

let panelRevision = 0;
function openPanel(html, isDetail = false) {
  if (!isDetail && routeDetailId !== null) {
    routeDetailId = null;
    syncRoute();
  }
  closeFormAreaPreview();
  hideFormView();
  panelRevision++;
  const page = $('page-view');
  if (page) {
    $('page-view-content').innerHTML = html;
    showPane('page');
    page.scrollTop = 0;
    $('page-view-close')?.focus?.();
    return;
  }
  $('panel-content').innerHTML = html;
  $('panel').hidden = false;
  $('panel').scrollTop = 0;
}
function hidePageView() {
  showPane(state.room);
}
function closePanel() {
  closeFormAreaPreview();
  showPane(state.room);
  panelRevision++;
  $('panel').hidden = true;
  state.detail = null;
  state.editingId = null;
  clearPickedArea();
  routeDetailId = null;
  syncRoute();
}

function showPane(pane) {
  const form = $('form-view');
  const page = $('page-view');
  const isForm = pane === 'form';
  const isPage = pane === 'page';
  if (form) form.hidden = !isForm;
  if (page) page.hidden = !isPage;
  if (!isForm && !isPage) state.room = pane;
  const cl = document.body?.classList;
  if (!cl) return;
  if (isForm) cl.add('guild-form-mode');
  else cl.remove('guild-form-mode');
  if (isPage) cl.add('view-page');
  else cl.remove('view-page');
  if (!isForm && !isPage) {
    if (pane === 'map') cl.add('guild-map-mode');
    else cl.remove('guild-map-mode');
    if (pane === 'board') cl.add('guild-board-mode');
    else cl.remove('guild-board-mode');
  }
}
function hideFormView() {
  showPane(state.room);
}
function openFormView(html) {
  closeFormAreaPreview();
  hidePageView();
  panelRevision++;
  $('panel').hidden = true;
  if (!document.body.classList.contains('view-reception')) showGuildView('reception');
  $('form-view-content').innerHTML = html;
  showPane('form');
  $('form-view').scrollTop = 0;
  $('form-view-close')?.focus?.();
}
function closeFormView() {
  closeFormAreaPreview();
  panelRevision++;
  showPane(state.room);
  state.detail = null;
  state.editingId = null;
  clearPickedArea();
  if (state.room === 'map') map?.resize();
}

function openOverlappingRequests(requests) {
  clearPickedArea();
  state.detail = null;
  state.editingId = null;
  openPanel('<h2>この位置の依頼</h2>' + requests.map((request) =>
    `<button class="mypage-card" type="button" data-request-id="${Number(request.id)}">${esc(request.title)}</button>`
  ).join(''));
  $('panel-content').querySelectorAll('[data-request-id]').forEach((button) => {
    button.addEventListener('click', () => openDetail(Number(button.dataset.requestId)));
  });
}

const recordTabs = {
  participating: { title: '参加した依頼', empty: '参加した依頼はありません。', labels: ASSIGNMENT_LABELS },
  owner: { title: '自分が掲示した依頼', empty: '掲示した依頼はありません。',
    labels: { open: '募集中', in_progress: '作業中', awaiting_review: '報告の確認が必要', completed: '完了', withdrawn: '取り下げ' } },
};
const recordViews = new Map();
let recordTab = 'participating';
let fromRecord = false;

function resetRecordState() {
  recordViews.clear();
  recordTab = 'participating';
  fromRecord = false;
}

function recordView() {
  if (!recordViews.has(recordTab)) {
    recordViews.set(recordTab, { filters: {}, rows: [], cursor: null, loaded: false, scroll: 0, revision: 0 });
  }
  return recordViews.get(recordTab);
}

function filterOptions(labels, selected) {
  return '<option value="">すべて</option>' + Object.entries(labels).map(([value, label]) =>
    `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(label)}</option>`).join('');
}

function bindGuildNameSettings() {
  const dialog = $('guild-name-dialog');
  const form = $('guild-name-form');
  const search = $('guild-name-search');
  const choices = $('guild-name-choices');
  const more = $('guild-name-more');
  const listStatus = $('guild-name-list-status');
  const saveStatus = $('guild-name-save-status');
  const save = $('guild-name-save');
  const clear = $('guild-name-clear');
  let revision = 0;
  let query = '';
  let cursor = null;
  let saving = false;

  async function loadNames(reset) {
    const request = ++revision;
    if (reset) {
      query = search.elements.q.value.trim();
      cursor = null;
      choices.replaceChildren();
    }
    const params = new URLSearchParams({q: query});
    if (cursor) params.set('after', cursor);
    more.hidden = true;
    listStatus.textContent = '候補を読み込んでいます…';
    try {
      const data = await api('/guild-names?' + params);
      if (request !== revision || !dialog.open) return;
      for (const name of data.items) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-small';
        button.textContent = name;
        button.addEventListener('click', () => { form.elements.guild_name.value = name; });
        choices.append(button);
      }
      cursor = data.next_after;
      more.textContent = 'さらに読み込む';
      more.hidden = !cursor;
      listStatus.textContent = choices.childElementCount ? '' : '該当するギルド名はありません';
    } catch (error) {
      if (request !== revision || !dialog.open) return;
      listStatus.textContent = '候補を取得できませんでした。' + error.message;
      more.textContent = '再試行';
      more.hidden = false;
    }
  }

  async function saveName(name) {
    if (saving) return;
    saving = true;
    save.disabled = clear.disabled = true;
    saveStatus.textContent = '保存しています…';
    const me = state.me;
    try {
      const data = await api('/me/guild-name', {method: 'PATCH', body: {guild_name: name}});
      if (state.me !== me) throw new Error('ログイン状態が変わりました');
      state.me.guild_name = data.guild_name;
      $('record-guild-name').textContent = data.guild_name ?? '未設定';
      renderAccountGuildName();
      dialog.close();
    } catch (error) {
      saveStatus.textContent = error.message;
    } finally {
      saving = false;
      save.disabled = clear.disabled = false;
    }
  }

  $('record-guild-settings').addEventListener('click', () => {
    form.elements.guild_name.value = state.me.guild_name ?? '';
    $('guild-name-current').textContent = state.me.guild_name ?? '未設定';
    search.reset();
    saveStatus.textContent = '';
    dialog.showModal();
    loadNames(true);
  });
  search.addEventListener('submit', event => { event.preventDefault(); loadNames(true); });
  more.addEventListener('click', () => loadNames(false));
  form.addEventListener('submit', event => {
    event.preventDefault();
    saveName(form.elements.guild_name.value);
  });
  clear.addEventListener('click', () => saveName(null));
  $('guild-name-cancel').addEventListener('click', () => { if (!saving) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
}

async function openMyPage(restore = false) {
  if (!state.me) { toast('ログインが必要です'); return; }
  clearPickedArea();
  state.detail = null;
  state.editingId = null;
  fromRecord = false;
  openPanel(`
    <div class="ledger-heading">
      <img src="./art/ledger.svg" width="68" height="49" alt="">
      <div><h2>記録室</h2>
        <p class="mypage-user">${$('account-image').hidden ? '' : `<img class="record-avatar" src="${esc($('account-image').src)}" alt="" referrerpolicy="no-referrer">`}<a href="https://www.openstreetmap.org/user/${encodeURIComponent(state.me.display_name)}" target="_blank" rel="noopener">${esc(state.me.display_name)} さん</a></p>
      </div>
    </div>
    <section class="record-profile" aria-label="ギルドプロフィール">
      <p>名乗っているギルド：<strong id="record-guild-name">${esc(state.me.guild_name ?? '未設定')}</strong></p>
      <button id="record-guild-settings" type="button" class="btn btn-small">ギルド名設定</button>
      <p class="hint">ギルド名は任意です。設定すると名前が公開候補に表示されます。</p>
    </section>
    <dialog id="guild-name-dialog" class="guild-name-dialog" aria-labelledby="guild-name-title">
      <h2 id="guild-name-title">ギルド名設定</h2>
      <p>現在の設定：<strong id="guild-name-current"></strong></p>
      <p class="hint">同じ名前を誰でも名乗れます。名前の一致は正式な所属や役職を保証しません。</p>
      <form id="guild-name-search" class="guild-name-search">
        <label>既存のギルド名を検索<input name="q" type="search" maxlength="80"></label>
        <button type="submit" class="btn btn-small">検索</button>
      </form>
      <div id="guild-name-choices" class="guild-name-choices" aria-label="ギルド名候補" role="group"></div>
      <p id="guild-name-list-status" class="hint" role="status"></p>
      <button id="guild-name-more" type="button" class="btn btn-small" hidden>さらに読み込む</button>
      <form id="guild-name-form">
        <label>ギルド名（40文字以内）<input name="guild_name" type="text" maxlength="80" autocomplete="off"></label>
        <p id="guild-name-save-status" class="hint" role="status"></p>
        <div class="actions">
          <button id="guild-name-clear" type="button" class="btn btn-small">未設定にする</button>
          <button id="guild-name-cancel" type="button" class="btn btn-small">キャンセル</button>
          <button id="guild-name-save" type="submit" class="btn btn-primary">保存</button>
        </div>
      </form>
    </dialog>
    <div class="actions">
      <button id="record-back" class="btn btn-small" type="button">ギルドホールに戻る</button>
      <button id="btn-new-request" class="btn btn-small" type="button">依頼を掲示する</button>
      <button id="btn-logout" class="btn btn-small" type="button">ログアウト</button>
    </div>
    <nav class="record-tabs" aria-label="記録室の表示">
      ${Object.entries(recordTabs).map(([key, tab]) => `<button id="record-tab-${key}" class="btn" type="button">${tab.title}</button>`).join('')}
    </nav>
    <section id="record-results" aria-label="記録室の検索結果"></section>`);
  bindGuildNameSettings();
  $('btn-logout').addEventListener('click', logout);
  $('record-back').addEventListener('click', closePanel);
  $('btn-new-request').addEventListener('click', () => openForm(null));
  for (const key of Object.keys(recordTabs)) {
    $('record-tab-' + key).addEventListener('click', () => {
      if (key === recordTab) return;
      const current = recordView();
      current.scroll = $('panel').scrollTop;
      ++current.revision;
      recordTab = key;
      return showRecordTab(true);
    });
  }
  return showRecordTab(restore);
}

async function showRecordTab(restore) {
  const view = recordView();
  const owner = recordTab === 'owner';
  const tab = recordTabs[recordTab];
  for (const key of Object.keys(recordTabs)) {
    $('record-tab-' + key).setAttribute('aria-pressed', String(key === recordTab));
  }
  $('record-results').innerHTML = `
    <form id="record-filters" class="record-filters">
      <label>種類<select name="quest_kind">${filterOptions(QUEST_KINDS, view.filters.quest_kind)}</select></label>
      <label>${owner ? '依頼の状態' : '自分の参加状態'}<select name="${owner ? 'status' : 'assignment_status'}">${filterOptions(tab.labels, view.filters[owner ? 'status' : 'assignment_status'])}</select></label>
      <label>カテゴリ<select name="category">${filterOptions(Object.fromEntries(state.categories.map(category => [category, category])), view.filters.category)}</select></label>
      <label>タイトル<input name="q" type="search" maxlength="120" value="${esc(view.filters.q || '')}"></label>
      <button class="btn" type="submit">検索</button>
    </form>
    <div id="record-list"></div><p id="record-status" class="hint" role="status"></p>
    <button id="record-more" class="btn" type="button" hidden>さらに読み込む</button>`;
  const form = $('record-filters');
  function applyFilters() {
    view.filters = Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, value.trim()]).filter(([, value]) => value));
    return loadRecordPage(view, tab, true);
  }
  form.addEventListener('submit', event => { event.preventDefault(); applyFilters(); });
  form.addEventListener('change', event => { if (event.target.tagName === 'SELECT') applyFilters(); });
  $('record-more').addEventListener('click', () => loadRecordPage(view, tab, !view.loaded));
  $('record-list').addEventListener('click', event => {
    const card = event.target.closest('[data-request-id]');
    if (!card) return;
    view.scroll = $('panel').scrollTop;
    return openDetail(Number(card.dataset.requestId), true);
  });
  if (restore && view.loaded) {
    renderRecordRows(view, tab);
    $('panel').scrollTop = view.scroll;
    return;
  }
  $('panel').scrollTop = 0;
  return loadRecordPage(view, tab, true);
}

function renderRecordRows(view, tab) {
  const owner = recordTab === 'owner';
  $('record-list').innerHTML = view.rows.map(r => {
    const ownStatus = r.my_assignment_status;
    const status = owner ? r.status : ownStatus;
    const label = !owner && r.quest_kind === 'daily' ? dailyAssignmentLabel(status) : (owner ? STATUS_LABELS : ASSIGNMENT_LABELS)[status];
    const badge = status ? `<span class="badge badge-${esc(status)}">${esc(label || status)}</span>` : '';
    return `<button class="mypage-card" type="button" data-request-id="${Number(r.id)}">
      <strong>${esc(r.title)}</strong>
      <span class="mypage-card-meta">${badge} ${esc(QUEST_KINDS[r.quest_kind] || QUEST_KINDS.single)} · ${esc(r.category)}
        ${owner && Number(r.reported_count) ? `<span class="badge badge-awaiting_review">報告を確認 ${Number(r.reported_count)} 件</span>` : ''}
        ${!owner ? ` · 依頼全体 ${r.expired ? '期限切れ' : esc(STATUS_LABELS[r.status] || r.status)}` : ''}</span>
    </button>`;
  }).join('');
  $('record-status').textContent = view.rows.length ? (view.cursor ? '' : 'すべての検索結果を表示しました。') : tab.empty;
  $('record-more').textContent = 'さらに読み込む';
  $('record-more').hidden = !view.cursor;
  $('record-more').disabled = false;
}


let statusSort = { key: 'date', desc: true };
const STATUS_SORT_ORDER = { changes_requested: 0, joined: 1, reported: 2, approved: 3 };

function formatStatusDate(value) {
  if (!value) return '';
  const d = new Date(String(value).replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', dateStyle: 'medium' });
}


function maybeAutoOpenHallBoard() {
  if (!document.body.classList.contains('view-hall')) return;
  const board = document.querySelector('.hall-board');
  if (!board || !board.hidden) return;
  if (typeof window.matchMedia !== 'function') return;
  if (!window.matchMedia('(min-width: 861px) and (orientation: landscape)').matches) return;
  board.hidden = false;
  const btn = $('nav-rumors');
  if (btn) {
    btn.setAttribute('aria-expanded', 'true');
    btn.setAttribute('aria-pressed', 'true');
  }
  loadHallRumors();
}

function showGuildView(view) {
  routeView = view;
  const brandTitle = $('brand-title');
  if (brandTitle?.textContent !== undefined) {
    brandTitle.textContent = { hall: 'ギルドホール', reception: '受付', archive: '資料室' }[view];
  }
  hidePageView();
  hideFormView();
  document.body.classList.toggle('view-hall', view === 'hall');
  document.body.classList.toggle('view-reception', view === 'reception');
  document.body.classList.toggle('view-archive', view === 'archive');
  $('room-tab-hall')?.setAttribute('aria-pressed', String(view === 'hall'));
  $('room-tab-reception')?.setAttribute('aria-pressed', String(view === 'reception'));
  $('room-tab-archive')?.setAttribute('aria-pressed', String(view === 'archive'));
  if (view === 'reception') map?.resize();
  if (view === 'archive') loadArchive();
  if (view === 'hall') maybeAutoOpenHallBoard();
  syncRoute();
}

async function loadHallRumors() {
  const box = $('hall-rumors');
  if (!box) return;
  try {
    const data = await api('/rumors?limit=20');
    const rows = data.rumors || [];
    box.innerHTML = rows.length === 0
      ? '<p class="hint">まだ達成したクエストはありません。</p>'
      : rows.map((x) => `
        <button class="rumor-note" type="button" data-request-id="${Number(x.request_id)}">
          <span>${esc(x.mapper_name)} さんが『${esc(x.request_title)}』を達成しました</span>
          <span class="rumor-date">${esc(formatStatusDate(x.approved_at))}</span>
        </button>`).join('');
    box.querySelectorAll('[data-request-id]').forEach((button) => {
      button.addEventListener('click', () => openDetail(Number(button.dataset.requestId)));
    });
  } catch (e) {
    box.innerHTML = '<p class="hint">マッパーの噂を読み込めませんでした。</p>';
  }
}


async function loadArchive() {
  loadArchiveCounts();
  loadArchiveRecords();
}

async function loadArchiveCounts() {
  const box = $('archive-counts');
  if (!box) return;
  try {
    const data = await api('/mapper-achievements');
    const rows = data.mappers || [];
    box.innerHTML = rows.length === 0
      ? '<p class="hint">まだ達成したマッパーはいません。</p>'
      : rows.map((x, i) => `<div class="count-row"><span class="count-rank">${i + 1}</span><span class="count-name">${esc(x.mapper_name)}</span><span class="count-num">${Number(x.approved_count)} 件</span></div>`).join('');
  } catch (e) {
    box.innerHTML = '<p class="hint">達成数を読み込めませんでした。</p>';
  }
}

let archiveSearchTimer = 0;
async function loadArchiveRecords() {
  const box = $('archive-results');
  if (!box) return;
  if (!state.me) {
    box.innerHTML = '<p class="hint">ログインすると自分の記録が表示されます。</p>';
    return;
  }
  const status = $('archive-status')?.value || '';
  const keyword = ($('archive-keyword')?.value || '').trim();
  const kw = keyword ? '&q=' + encodeURIComponent(keyword) : '';
  box.innerHTML = '<p class="hint">読み込み中…</p>';
  try {
    let rows = [];
    if (status) {
      const data = await api('/requests?participating=me&limit=100&assignment_status=' + encodeURIComponent(status) + kw);
      rows = data.requests || [];
    } else {
      const [a, b] = await Promise.all([
        api('/requests?participating=me&limit=100' + kw),
        api('/requests?participating=me&limit=100&assignment_status=left' + kw),
      ]);
      rows = [...(a.requests || []), ...(b.requests || [])];
      rows.sort((x, y) => String(y.my_assignment_updated_at || y.updated_at || '').localeCompare(String(x.my_assignment_updated_at || x.updated_at || '')));
    }
    box.innerHTML = rows.length === 0
      ? '<p class="hint">該当するクエストはありません。</p>'
      : rows.map((r) => {
          const s = r.my_assignment_status || '';
          const label = s === 'left' ? '辞退' : (ASSIGNMENT_LABELS[s] || s);
          return `
        <button class="mypage-card" type="button" data-request-id="${Number(r.id)}">
          <strong>${esc(r.title)}</strong>
          <span class="mypage-card-meta">${label ? `<span class="badge">${esc(label)}</span> ` : ''}${esc(formatStatusDate(r.my_assignment_updated_at || r.updated_at))}</span>
        </button>`;
        }).join('');
    box.querySelectorAll('[data-request-id]').forEach((button) => {
      button.addEventListener('click', () => openDetail(Number(button.dataset.requestId)));
    });
  } catch (e) {
    box.innerHTML = '<p class="hint">記録を読み込めませんでした。</p>';
  }
}

async function openStatusList() {
  if (!state.me) { toast('ログインが必要です'); return; }
  clearPickedArea();
  state.detail = null;
  state.editingId = null;
  fromRecord = false;
  openPanel(`
    <h2>達成状況</h2>
    <p class="hint">自分が受けたクエストの状況です。タップすると詳細を開きます。</p>
    <div class="record-tabs" role="group" aria-label="並び替え">
      <button id="sort-date" class="btn" type="button">最終更新日</button>
      <button id="sort-status" class="btn" type="button">ステータス</button>
    </div>
    <p id="status-list-status" class="hint" role="status">読み込み中…</p>
    <section id="status-list" aria-label="受けたクエスト一覧"></section>`);
  const panel = panelRevision;
  let rows = [];
  const render = () => {
    const sorted = [...rows].sort((a, b) => {
      if (statusSort.key === 'status') {
        const d = (STATUS_SORT_ORDER[a.my_assignment_status] ?? 9) - (STATUS_SORT_ORDER[b.my_assignment_status] ?? 9);
        if (d !== 0) return statusSort.desc ? d : -d;
      }
      const da = a.my_assignment_updated_at || a.updated_at || '';
      const db = b.my_assignment_updated_at || b.updated_at || '';
      const d = da < db ? -1 : da > db ? 1 : 0;
      return statusSort.desc ? -d : d;
    });
    $('sort-date').setAttribute('aria-pressed', String(statusSort.key === 'date'));
    $('sort-status').setAttribute('aria-pressed', String(statusSort.key === 'status'));
    $('status-list').innerHTML = sorted.length === 0
      ? '<p>受けたクエストはまだありません。</p>'
      : sorted.map((r) => `
        <button class="mypage-card" type="button" data-request-id="${Number(r.id)}">
          <strong>${esc(r.title)}</strong>
          <span class="mypage-card-meta"><span class="badge badge-${esc(r.my_assignment_status)}">${esc(ASSIGNMENT_LABELS[r.my_assignment_status] || r.my_assignment_status)}</span> 最終更新: ${esc(formatStatusDate(r.my_assignment_updated_at || r.updated_at))}</span>
        </button>`).join('');
    $('status-list').querySelectorAll('[data-request-id]').forEach((button) => {
      button.addEventListener('click', () => openDetail(Number(button.dataset.requestId)));
    });
  };
  const bindSort = (id, key) => $(id).addEventListener('click', () => {
    if (statusSort.key === key) statusSort.desc = !statusSort.desc;
    else statusSort = { key, desc: true };
    render();
  });
  bindSort('sort-date', 'date');
  bindSort('sort-status', 'status');
  try {
    const data = await api('/requests?participating=me&limit=100');
    if (panelRevision !== panel) return;
    rows = data.requests || [];
    $('status-list-status').textContent = rows.length ? rows.length + ' 件' : '';
    render();
  } catch (e) {
    if (panelRevision !== panel) return;
    $('status-list-status').textContent = '取得できませんでした。' + e.message;
  }
}

async function loadRecordPage(view, tab, reset) {
  if (reset) {
    view.rows = [];
    view.cursor = null;
    view.loaded = false;
    $('record-list').replaceChildren();
    $('record-more').hidden = true;
  }
  const requestedTab = recordTab;
  const panel = panelRevision;
  const revision = ++view.revision;
  const active = () => recordTab === requestedTab && panelRevision === panel && revision === view.revision;
  const params = new URLSearchParams({ [recordTab]: 'me', limit: '30', ...view.filters });
  if (view.cursor) params.set('cursor', view.cursor);
  $('record-status').textContent = '読み込み中…';
  $('record-more').disabled = true;
  try {
    const data = await api('/requests?' + params);
    if (!active()) return;
    const seen = new Set(view.rows.map(row => row.id));
    view.rows.push(...data.requests.filter(row => !seen.has(row.id)));
    view.cursor = data.next_cursor;
    view.loaded = true;
    renderRecordRows(view, tab);
  } catch (e) {
    if (!active()) return;
    $('record-status').textContent = '依頼を取得できませんでした。' + e.message;
    $('record-more').textContent = '再試行';
    $('record-more').hidden = false;
    $('record-more').disabled = false;
  }
}

async function openDetail(id, returnToRecord = fromRecord && state.detail?.request.id === id) {
  try {
    const data = await api('/requests/' + id);
    clearPickedArea();
    state.detail = data;
    fromRecord = returnToRecord;
    renderDetail();
    if (state.room === 'map') fitToArea(data.request.area);
    routeDetailId = id;
    syncRoute();
  } catch (e) {
    toast(e.message);
  }
}

function changesetLinks(ids) {
  if (!ids || ids.length === 0) return '<div class="cs-links">Changeset: なし</div>';
  return '<div class="cs-links">Changeset: ' + ids.map((id) =>
    `<a href="https://www.openstreetmap.org/changeset/${id}" target="_blank" rel="noopener">${id}</a>`
  ).join(', ') + '</div>';
}

function changesetSearchUrl(userId, area) {
  const params = new URLSearchParams({
    user: String(userId),
    limit: '100',
  });
  const bounds = areaBounds(area);
  if (bounds) params.set('bbox', bounds.flat().join(','));
  return 'https://api.openstreetmap.org/api/0.6/changesets.json?' + params;
}

function dailyAssignmentLabel(status) {
  if (status === 'approved') return 'デイリー達成';
  if (status === 'reported') return '報告済み・締め切り後に自動完了';
  return ASSIGNMENT_LABELS[status] || status;
}


const CATEGORY_PHRASES = {
  '建物': '建物を地図に描くクエスト',
  '道路・交通': '道や交通まわりを整えるクエスト',
  '公園・緑地': '公園や緑地を調べるクエスト',
  '店舗・施設': 'お店や施設を載せるクエスト',
  '住所': '住所を整えるクエスト',
  '自然・水系': '自然や川などを描くクエスト',
  'その他': '地図をよくするクエスト',
};

function detailSpeech(r, daily) {
  const speaker = r.difficulty === 'advanced'
    ? '気難しそうなお姉さん'
    : (r.difficulty || r.id % 2 === 0 ? 'やさしいお姉さん' : '気難しそうなお姉さん');
  let lead;
  if (daily) lead = '今日のデイリークエストです。';
  else if (r.status === 'completed') lead = 'こちらのクエストは完了しました。';
  else if (r.status === 'withdrawn') lead = 'こちらのクエストは取り下げられました。';
  else if (r.expired) lead = 'こちらのクエストは期限切れです。';
  else lead = 'こんなクエストがありますよ。';
  let text = lead + (CATEGORY_PHRASES[r.category] || '地図をよくするクエスト') + 'です。';
  if (r.status !== 'completed' && r.status !== 'withdrawn') {
    if (r.difficulty === 'beginner') text += 'はじめての方にも受けやすいですよ。';
    else if (r.difficulty === 'intermediate') text += '少し慣れた方向けです。';
    else if (r.difficulty === 'advanced') text += 'なかなか歯ごたえがありますよ。';
  }
  return { speaker, text };
}


const TAG_VALUE_LABELS = {
  amenity: { restaurant: 'レストラン', cafe: 'カフェ', fast_food: 'ファストフード', food_court: 'フードコート', bar: 'バー', pub: 'パブ', izakaya: '居酒屋', convenience: 'コンビニ', pharmacy: '薬局', hospital: '病院', clinic: '診療所', dentist: '歯科医院', school: '学校', university: '大学', kindergarten: '幼稚園・保育園', library: '図書館', post_office: '郵便局', post_box: '郵便ポスト', bank: '銀行', atm: 'ATM', parking: '駐車場', parking_entrance: '駐車場の入口', bicycle_parking: '駐輪場', toilets: 'トイレ', bench: 'ベンチ', waste_basket: 'ゴミ箱', vending_machine: '自動販売機', drinking_water: '飲料水', fountain: '噴水', fuel: 'ガソリンスタンド', charging_station: 'EV充電スタンド', taxi: 'タクシー乗り場', bus_station: 'バスターミナル', ferry_terminal: 'フェリーターミナル', place_of_worship: '礼拝所', community_centre: 'コミュニティセンター', theatre: '劇場', cinema: '映画館', marketplace: '市場', police: '警察署', fire_station: '消防署', townhall: '行政庁舎' },
  shop: { convenience: 'コンビニ', supermarket: 'スーパーマーケット', bakery: 'パン屋', cake: 'ケーキ屋', confectionery: '菓子店', clothes: '衣料品店', shoes: '靴店', books: '書店', stationery: '文房具店', drugstore: 'ドラッグストア', chemist: 'ドラッグストア', hairdresser: '美容室', beauty: '美容サロン', laundry: 'クリーニング店', car_repair: '自動車修理工場', bicycle: '自転車店', electronics: '家電店', mobile_phone: '携帯電話店', florist: '花屋', gift: 'ギフトショップ', alcohol: '酒屋', butcher: '精肉店', greengrocer: '八百屋', seafood: '鮮魚店', department_store: '百貨店', mall: 'ショッピングモール', variety_store: 'バラエティストア', hardware: 'ホームセンター', doityourself: 'ホームセンター', furniture: '家具店', jewelry: '宝飾店', optician: '眼鏡店', photo: '写真店', toys: '玩具店', sports: 'スポーツ用品店', pet: 'ペットショップ', anime: 'アニメショップ', yes: '小売店' },
  tourism: { hotel: 'ホテル', hostel: 'ホステル', guest_house: 'ゲストハウス', museum: '博物館', attraction: '観光スポット', viewpoint: 'ビューポイント', information: '案内所', gallery: 'ギャラリー', artwork: 'アート作品', zoo: '動物園', aquarium: '水族館' },
  leisure: { park: '公園', playground: '遊具のある広場', garden: '庭園', pitch: 'スポーツグラウンド', swimming_pool: 'プール', sports_centre: 'スポーツセンター', marina: 'マリーナ', dog_park: 'ドッグラン', nature_reserve: '自然保護区' },
  building: { yes: '建物', true: '建物', apartments: '集合住宅', house: '住宅', detached: '住宅', residential: '住宅', commercial: '商業ビル', retail: '商業ビル', office: 'オフィスビル', school: '学校', university: '大学', hospital: '病院', hotel: 'ホテル', shrine: '神社', temple: '寺院', church: '教会', station: '駅舎', train_station: '駅舎', industrial: '工場', warehouse: '倉庫', garage: '車庫', parking: '駐車場' },
  office: { company: '会社の事務所', government: '行政機関', ngo: '団体の事務所' },
  healthcare: { pharmacy: '薬局', clinic: '診療所', hospital: '病院', dentist: '歯科医院' },
  natural: { water: '水域', wood: '林', tree: '木', beach: '砂浜', peak: '山頂' },
  man_made: { tower: '塔', mast: 'マスト', works: '工場', water_tower: '給水塔', surveillance: '監視カメラ' },
  highway: { bus_stop: 'バス停', street_lamp: '街灯' },
  railway: { station: '駅', halt: '駅', tram_stop: '路面電車の停留所' },
};
const TAG_KEY_LABELS = { amenity: '施設の種類', shop: 'お店の種類', tourism: '観光施設の種類', leisure: '余暇施設の種類', building: '建物の種類', office: '事務所の種類', craft: '職種', healthcare: '医療施設の種類', natural: '自然物の種類', man_made: '構造物の種類', highway: '道路関連', railway: '鉄道関連' };

function explainTagCandidates(jsonText) {
  let tags;
  try { tags = JSON.parse(jsonText); } catch { return null; }
  const parts = [];
  for (const [key, value] of Object.entries(tags)) {
    if (key === 'name') { parts.push('名前は『' + value + '』'); continue; }
    if (key === 'name:ja') { parts.push('日本語名は『' + value + '』'); continue; }
    if (key === 'opening_hours') { parts.push('営業時間は ' + value); continue; }
    const byKey = TAG_VALUE_LABELS[key];
    if (byKey && byKey[value]) { parts.push(byKey[value]); continue; }
    if (TAG_KEY_LABELS[key]) { parts.push(TAG_KEY_LABELS[key] + '（' + value + '）'); continue; }
    parts.push(key + '=' + value);
  }
  return parts.join('、');
}

function renderLetterBody(description) {
  const out = [];
  for (const rawLine of String(description || '').split('\n')) {
    const line = rawLine.trimEnd();
    if (line.trim() === '対象施設') {
      out.push('<span class="letter-facilities-title">対象施設</span>');
      continue;
    }
    const facility = line.match(/^\s*[・\-*]\s*(.+?)\s*(https?:\/\/\S+)\s*$/);
    if (facility && facility[2].includes('openstreetmap.org')) {
      out.push('<span class="letter-facility"><a href="' + esc(facility[2]) + '" target="_blank" rel="noopener">' + esc(facility[1]) + '</a></span>');
      continue;
    }
    const tagLine = line.match(/^\s*タグ候補\s*(\{.*\})\s*$/);
    if (tagLine) {
      const explained = explainTagCandidates(tagLine[1]);
      out.push('<span class="letter-tags">' + (explained ? 'タグ候補：' + esc(explained) : esc(line.trim())) + '</span>');
      continue;
    }
    out.push(esc(line));
  }
  return out.join('\n');
}

function renderDetail() {
  const d = state.detail;
  if (!d) return;
  const r = d.request;
  const dailyTopics = r.daily_topics ?? [];
  const daily = dailyTopics.length > 0;
  const questFacilities = d.quest_facilities || [];
  const unconfirmedFacilities = questFacilities.filter(facility => facility.status === 'approved');
  const me = state.me;
  const isOwner = me && me.id === r.user_id;
  const speech = detailSpeech(r, daily);
  const myAssignment = me ? d.assignments.find((a) => a.user_id === me.id) : null;

  let html = `
    ${fromRecord ? '<button id="back-to-record" class="btn btn-small" type="button">記録室に戻る</button>' : ''}
    <div class="detail-intro">
      <img class="detail-art" src="./art/guild-counter.png" width="800" height="600" alt="受付で相談する様子">
      <div class="detail-speech">
        <span class="detail-speaker">${esc(speech.speaker)}</span>
        <p>${esc(speech.text)}</p>
      </div>
    </div>
    <h2>${esc(r.title)}</h2>
    <div class="meta">
      <span class="badge badge-${r.expired ? 'withdrawn' : esc(r.status)}">${r.expired ? '期限切れ' : esc(STATUS_LABELS[r.status] || r.status)}</span>
      <span>${esc(r.category)}</span>
      ${Object.hasOwn(DIFFICULTIES, r.difficulty) ? `<span class="card-difficulty">難易度 ${DIFFICULTIES[r.difficulty]}</span>` : ''}
      ${renderDifficultyFactors(r.difficulty_factors)}
      ${r.area == null ? `<span>${WORLDWIDE_LABEL}</span>` : ''}
      <span>依頼者: ${esc(r.owner_name)}</span>
      <span>参加 ${Number(r.participant_count || 0)} 人</span>
      ${Number(r.reported_count || 0) >= 1 ? `<span class="badge badge-awaiting_review">${daily ? '報告済み' : '確認待ち'} ${Number(r.reported_count)} 件</span>` : ''}
      ${Number(r.approved_count || 0) >= 1 ? `<span class="badge badge-approved">${daily ? '達成' : '承認済み'} ${Number(r.approved_count)} 名</span>` : ''}
      <span>更新: ${esc(r.updated_at)}</span>
    </div>
    ${r.expired ? `<p class="hint">${daily ? '参加と報告の受付は終了しました。' : '参加期限は終了しました。参加済みのマッパーは作業報告できます。'}</p>`
      : r.registration_closed ? '<p class="hint">参加受付は締め切られています</p>' : ''}
    ${r.expires_at ? `<p>${daily ? '参加・報告期限' : '参加期限'} ${esc(new Date(r.expires_at.replace(' ', 'T') + 'Z').toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', dateStyle: 'medium', timeStyle: 'short' }))}（日本時間）</p>` : ''}
    ${r.verification_method ? `<p><strong>報告の確認方法</strong> ${esc(r.verification_method)}</p>` : ''}
    <div class="request-letter">
      <p class="letter-text">${renderLetterBody(r.description)}</p>
      <p class="letter-sign">${esc(r.owner_name)}</p>
      <span class="letter-seal" aria-hidden="true">依頼</span>
    </div>
    ${daily ? `<ol>${dailyTopics.map(topic => `<li><strong>${esc(topic.title)}</strong>
      ${topic.description ? `<p>${esc(topic.description)}</p>` : ''}
      ${topic.verification_method ? `<p class="hint">${esc(topic.verification_method)}</p>` : ''}
    </li>`).join('')}</ol>` : ''}
    <p class="social-stat">依頼へのいいね <span id="support-count">${Number(r.support_count || 0)}</span> 件</p>
    ${r.reward_text ? `<p><strong>報酬・謝礼:</strong> ${esc(r.reward_text)}<br>
      <span class="hint" style="color:var(--muted);font-size:12px">※ 報酬の受け渡しは当事者間で行ってください。ギルドは決済・支払い保証・仲介を行いません。</span></p>` : ''}
    <div class="actions" id="detail-actions"></div>

    <h3>参加マッパー（${d.assignments.length}人）</h3>
    <div id="participants">
      ${d.assignments.length === 0 ? '<p>まだ参加者はいません。</p>' : d.assignments.map((a) => `
        <div class="participant">
          <div class="p-head">
            <span class="p-name">${esc(a.user_name)}</span>
            <span class="badge badge-${esc(a.status)}">${esc(daily ? dailyAssignmentLabel(a.status) : ASSIGNMENT_LABELS[a.status] || a.status)}</span>
          </div>
          ${daily && a.daily_topic_id ? `<p>${esc(dailyTopics.find(topic => topic.id === a.daily_topic_id)?.title)}</p>` : ''}
          ${changesetLinks(a.changeset_ids)}
          <div class="social-stat">いいね <span id="like-count-${a.id}">${Number(a.like_count || 0)}</span> 件
          ${me && a.user_id !== me.id && (a.liked_by_me || (a.status === 'approved' && r.status !== 'withdrawn')) ? `
            <button class="btn btn-small" data-like-toggle="${a.id}" data-next-active="${a.liked_by_me ? 'false' : 'true'}" type="button">${a.liked_by_me ? 'いいねを取り消す' : 'いいね'}</button>` : ''}
          </div>
          ${(d.can_review ?? (isOwner && !questFacilities.length)) && a.status === 'reported' ? `
            <a class="btn btn-primary btn-small" href="./quest-review.html?request=${Number(r.id)}&amp;report=${Number(a.id)}">地図で作業報告を確認</a>` : ''}
        </div>`).join('')}
    </div>

    <div id="report-area"></div>

    <h3>履歴</h3>
    <div>
      ${d.events.map((e) => `
        <div class="event">
          <span class="e-meta">${esc(e.created_at)} / ${esc(e.actor_name)} / ${esc(EVENT_LABELS[e.event_type] || e.event_type)}</span>
          ${e.comment ? `<div class="e-comment">${esc(e.comment)}</div>` : ''}
        </div>`).join('')}
    </div>`;

  openPanel(html, true);
  if (fromRecord) $('back-to-record')?.addEventListener('click', () => openMyPage(true));

  // アクションボタン
  const actions = $('detail-actions');
  let btns = '';
  if (!me) {
    btns = '<p>参加・報告にはログインが必要です。</p>';
  } else {
    if (isOwner && ['open', 'in_progress'].includes(r.status)) {
      btns += '<button id="act-edit" class="btn" type="button">編集</button>';
      btns += '<button id="act-withdraw" class="btn btn-danger" type="button">取り下げ</button>';
    }
    if (isOwner && ['open', 'in_progress'].includes(r.status)) {
      btns += '<button id="act-complete" class="btn btn-primary" type="button">依頼を完了にする</button>';
      if (r.status === 'in_progress' && r.all_approved) {
        btns += '<p class="hint">全員の報告が承認済みです。完了にできます。</p>';
      }
    }
    if (isOwner && !r.registration_closed && ['open', 'in_progress'].includes(r.status)) {
      btns += '<button id="act-close-reg" class="btn" type="button">参加受付を締め切る</button>';
    }
    if (!myAssignment && !r.registration_closed && !r.expired && !['completed', 'withdrawn'].includes(r.status)) {
      btns += '<button id="act-join" class="btn btn-primary" type="button">参加する</button>';
    } else if (myAssignment && !(daily && r.expired) && ['joined', 'changes_requested'].includes(myAssignment.status)) {
      btns += '<button id="act-leave" class="btn" type="button">参加を解除</button>';
    }
  }
  if (me && !isOwner && (d.supported_by_me || r.status !== 'withdrawn')) {
    btns += `<button id="act-support" class="btn" type="button">${d.supported_by_me ? '依頼へのいいねを取り消す' : '依頼にいいね'}</button>`;
  }
  actions.innerHTML = btns;

  const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  on('act-join', async () => { await mutate('/requests/' + r.id + '/join'); });
  on('act-leave', async () => { if (confirm('参加を解除しますか？')) await mutate('/requests/' + r.id + '/leave'); });
  on('act-withdraw', async () => { if (confirm('この依頼を取り下げますか？')) await mutate('/requests/' + r.id + '/withdraw'); });
  on('act-complete', async () => {
    const pending = Number(r.working_count || 0) + Number(r.changes_requested_count || 0) + Number(r.reported_count || 0);
    if (pending > 0 && !confirm(`未報告・未承認の参加者が ${pending} 名います。完了にしますか？`)) return;
    await mutate('/requests/' + r.id + '/complete');
  });
  on('act-close-reg', async () => {
    if (confirm('参加受付を締め切りますか？')) await mutate('/requests/' + r.id + '/close-registration');
  });
  on('act-edit', () => openForm(r));
  on('act-support', async () => {
    const button = $('act-support');
    button.disabled = true;
    try {
      const result = await api('/requests/' + r.id + '/support', { method: 'POST', body: { active: !d.supported_by_me } });
      if (state.detail === d && !$('panel').hidden && button.isConnected && $('support-count')) {
        d.supported_by_me = result.supported_by_me;
        r.support_count = result.support_count;
        $('support-count').textContent = result.support_count;
        button.textContent = result.supported_by_me ? '依頼へのいいねを取り消す' : '依頼にいいね';
        if (!result.supported_by_me && r.status === 'withdrawn') button.remove();
      }
      loadRequests();
    } catch (e) { toast(e.message); } finally { button.disabled = false; }
  });
  document.querySelectorAll('[data-like-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const assignmentId = Number(btn.dataset.likeToggle);
        const result = await api('/assignments/' + assignmentId + '/like', {
          method: 'POST', body: { active: btn.dataset.nextActive === 'true' },
        });
        if (state.detail === d && !$('panel').hidden && btn.isConnected && $('like-count-' + assignmentId)) {
          const assignment = d.assignments.find((a) => a.id === assignmentId);
          assignment.like_count = result.like_count;
          assignment.liked_by_me = result.liked_by_me;
          $('like-count-' + assignmentId).textContent = result.like_count;
          btn.dataset.nextActive = result.liked_by_me ? 'false' : 'true';
          btn.textContent = result.liked_by_me ? 'いいねを取り消す' : 'いいね';
          if (!result.liked_by_me && (r.status === 'withdrawn' || assignment.status !== 'approved')) btn.remove();
        }
      } catch (e) { toast(e.message); } finally { btn.disabled = false; }
    });
  });

  // 作業報告フォーム（参加中で未報告/修正依頼のとき）
  if (me && myAssignment && ['joined', 'changes_requested'].includes(myAssignment.status) &&
      !(daily && r.expired) && !['withdrawn', 'completed'].includes(r.status) && (!questFacilities.length || unconfirmedFacilities.length)) {
    $('report-area').innerHTML = `
      <h3>作業報告</h3>
      <form class="form" id="report-form">
        ${daily ? `<label>取り組んだお題
          <select id="daily-report-topic" required>
            <option value="">1つ選択してください</option>
            ${dailyTopics.map(topic => `<option value="${esc(topic.id)}">${esc(topic.title)}</option>`).join('')}
          </select>
        </label>` : ''}
        <label>報告コメント${questFacilities.length ? '（任意）' : ''}
          <textarea id="report-comment" rows="4" ${questFacilities.length ? '' : 'required'} maxlength="2000" placeholder="実施した内容、現地確認の結果など"></textarea>
        </label>
        <div class="changeset-picker">
          <strong>Changeset（${r.expires_at ? '任意' : '必須'}、複数選択可）</strong>
          <p class="hint">${r.area ? '対象エリアと重なるあなたの Changeset を取得します。' : 'あなたの最近の Changeset を取得します。'}依頼に関係するものを選んでください。</p>
          <button id="report-fetch-changesets" class="btn btn-small" type="button">Changeset を取得</button>
          <div id="report-changeset-list" aria-live="polite"></div>
          ${questFacilities.length ? '<label>Changeset ID を直接指定（複数はカンマ・空白区切り） <input id="quest-changeset-ids" inputmode="text"></label>' : ''}
        </div>
        <p class="error-text" id="report-error"></p>
        <button class="btn btn-primary" type="submit">報告する</button>
      </form>`;
    const selectedChangesets = new Set();
    $('report-fetch-changesets').addEventListener('click', async () => {
      const button = $('report-fetch-changesets');
      const list = $('report-changeset-list');
      button.disabled = true;
      selectedChangesets.clear();
      list.textContent = '取得しています…';
      try {
        const response = await fetch(changesetSearchUrl(me.osm_user_id, r.area));
        if (!response.ok) throw new Error('OSM API の応答: HTTP ' + response.status);
        const data = await response.json();
        if (!Array.isArray(data.changesets)) throw new Error('OSM API の応答形式が正しくありません');
        const changesets = data.changesets.filter((cs) => Number.isSafeInteger(cs.id) && cs.id > 0 && cs.changes_count > 0);
        if (!changesets.length) {
          list.textContent = r.area ? '対象エリアに該当する Changeset が見つかりませんでした。' : 'あなたの Changeset が見つかりませんでした。';
          return;
        }
        list.innerHTML = changesets.map((cs) => {
          const date = new Date(cs.created_at);
          const when = Number.isNaN(date.getTime()) ? cs.created_at || '' : date.toLocaleString('ja-JP');
          const comment = cs.tags && cs.tags.comment ? cs.tags.comment : 'コメントなし';
          return `<label class="changeset-option"><input type="checkbox" value="${cs.id}" ${selectedChangesets.has(cs.id) ? 'checked' : ''}>
            <span><strong>#${cs.id}</strong> ${esc(when)}<br>${esc(comment)}</span></label>`;
        }).join('') + (data.changesets.length >= 100 ? '<p class="hint">最新の100件を表示しています。</p>' : '');
        list.querySelectorAll('input[type="checkbox"]').forEach((checkbox) => {
          checkbox.addEventListener('change', () => {
            const id = Number(checkbox.value);
            if (checkbox.checked) selectedChangesets.add(id);
            else selectedChangesets.delete(id);
          });
        });
      } catch (e) {
        list.textContent = '取得できませんでした。時間をおいて再度お試しください。（' + e.message + '）';
      } finally {
        button.disabled = false;
      }
    });
    $('report-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const body = { comment: $('report-comment').value, changeset_ids: [...selectedChangesets] };
      if (daily) body.daily_topic_id = $('daily-report-topic').value;
      if (questFacilities.length) {
        const manual = $('quest-changeset-ids').value.trim().split(/[\s,、]+/).filter(Boolean);
        if (manual.some(id => !/^[1-9][0-9]*$/.test(id))) {
          $('report-error').textContent = 'Changeset ID は正の整数で指定してください';
          return;
        }
        body.changeset_ids = [...new Set([...body.changeset_ids.map(String), ...manual])];
      }
      if ((!r.expires_at && !body.changeset_ids.length) || body.changeset_ids.length > 50) {
        $('report-error').textContent = r.expires_at ? 'Changeset は50件まで選べます' : 'Changeset を1〜50件選んでください';
        return;
      }
      try {
        await api('/requests/' + r.id + '/report', {
          method: 'POST',
          body,
        });
        toast('報告しました');
        await openDetail(r.id);
        loadRequests();
      } catch (e) {
        $('report-error').textContent = e.message;
      }
    });
  }
}

async function mutate(path, body) {
  try {
    await api(path, { method: 'POST', body: body || {} });
    toast('更新しました');
    if (state.detail) await openDetail(state.detail.request.id);
    loadRequests();
  } catch (e) {
    toast(e.message);
  }
}

// -------------------------------------------------------------------- form

let formAreaPreview;

function closeFormAreaPreview() {
  formAreaPreview?.remove();
  formAreaPreview = null;
}

function updateAreaBox() {
  const box = $('form-area-summary');
  if (!box) return;
  const worldwide = $('f-area-mode').value === 'worldwide';
  const area = worldwide ? null : pickedArea();
  const bounds = areaBounds(area);
  if (worldwide) {
    box.textContent = '場所指定なし（全世界）';
  } else if (bounds) {
    const [[west, south], [east, north]] = bounds;
    box.textContent = `設定済み: 経度 ${west.toFixed(5)}〜${east.toFixed(5)} / 緯度 ${south.toFixed(5)}〜${north.toFixed(5)}`;
  } else {
    box.textContent = '「地図で範囲を指定」を押し、地図に対象範囲を表示してください。';
  }

  closeFormAreaPreview();
  const camera = worldwide
    ? { center: [0, 15], zoom: 0 }
    : { center: map?.getCenter() ?? [135.5023, 34.6937], zoom: map?.getZoom() ?? 11 };
  formAreaPreview = createAreaPreview($('form-area-map'), $('form-area-status'), area, bounds, camera);
}

function bindScrapbookCandidates(form) {
  const picker = $('scrapbook-candidates');
  if (!picker) return null;
  const list = $('scrapbook-options');
  const more = $('scrapbook-more');
  const status = $('scrapbook-status');
  const area = $('request-area-box');
  const automaticArea = $('scrapbook-area');
  const selected = new Map();
  let cursor = null;
  let loading = false;
  let loaded = false;
  let revision = 0;

  function syncSelection() {
    area.hidden = selected.size > 0;
    automaticArea.hidden = !selected.size;
    automaticArea.textContent = selected.size
      ? `${selected.size}件を選択中。対象エリアは候補の位置から設定されます。` : '';
    if (selected.size) closeFormAreaPreview();
    else updateAreaBox();
  }

  async function load(reset = false) {
    if (loading && !reset) return;
    const request = ++revision;
    loading = true;
    more.hidden = true;
    status.textContent = '候補を読み込んでいます…';
    const params = new URLSearchParams({ status: 'pending', source_app: 'machi-scrapbook' });
    if (cursor) params.set('before', cursor);
    try {
      const data = await api('/admin/submissions?' + params);
      if (request !== revision || !picker.isConnected) return;
      loaded = true;
      cursor = data.next_before;
      for (const row of data.submissions) {
        const label = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        const caption = document.createElement('span');
        caption.textContent = `#${row.id} ${row.name}（${row.latitude.toFixed(5)}, ${row.longitude.toFixed(5)}）`;
        label.append(checkbox, caption);
        list.append(label);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked && selected.size >= 50) {
            checkbox.checked = false;
            status.textContent = '選択できる候補は50件までです';
            return;
          }
          if (checkbox.checked) {
            selected.set(row.id, { id: row.id, version: row.version });
            if (!$('f-title').value.trim()) $('f-title').value = row.name;
            if (!$('f-description').value.trim()) {
              $('f-description').value = '対象施設の情報と既存のOSM地物を確認し、必要に応じて更新してください。';
            }
            if (!form.querySelector('[name="category"]:checked')) {
              const facility = [...form.querySelectorAll('[name="category"]')].find(input => input.value === '店舗・施設');
              if (facility) facility.checked = true;
            }
          } else {
            selected.delete(row.id);
          }
          syncSelection();
        });
      }
      status.textContent = list.childElementCount ? '' : '審査待ちの候補はありません';
      more.textContent = 'さらに読み込む';
      more.hidden = !cursor;
    } catch (error) {
      if (request !== revision || !picker.isConnected) return;
      status.textContent = error.message;
      more.textContent = '再試行';
      more.hidden = false;
    } finally {
      if (request === revision) loading = false;
    }
  }

  picker.addEventListener('toggle', () => { if (picker.open && !loaded) load(); });
  more.addEventListener('click', () => load());
  return {
    selected,
    refresh() {
      selected.clear();
      list.replaceChildren();
      cursor = null;
      loaded = false;
      syncSelection();
      return load(true);
    },
  };
}

function openForm(existing, adminSearch = null) {
  if (!state.me) {
    toast('ログインが必要です');
    return;
  }
  state.editingId = existing ? existing.id : null;
  const bounds = existing ? areaBounds(existing.area)
    : (state.room === 'map' && map?.getSource('request-pins') ? pickViewportBounds() : null);
  const worldwide = !!existing && !bounds;
  state.pick.corners = bounds || [];
  state.pick.active = false;

  openFormView(`
    <h2>${existing ? '依頼を編集' : '依頼を掲示する'}</h2>
    ${adminSearch ? '<button class="btn btn-small" id="back-to-quest-admin" type="button">クエスト管理に戻る</button>' : ''}
    <form class="form" id="request-form">
      ${!existing && state.submissionAdmin ? `<details id="scrapbook-candidates">
        <summary>まちのスクラップブックから届いた候補を選ぶ</summary>
        <p class="hint">選んだ候補の施設名・位置・タグ候補をまとめて掲示します。</p>
        <div id="scrapbook-options" class="scrapbook-options" role="group" aria-label="審査待ちの候補"></div>
        <p id="scrapbook-status" class="hint" role="status"></p>
        <button class="btn btn-small" id="scrapbook-more" type="button" hidden>さらに読み込む</button>
      </details>
      <p id="scrapbook-area" class="hint" role="status" hidden></p>` : ''}
      <input id="f-area-mode" type="hidden" value="${worldwide ? 'worldwide' : 'area'}">
      <div id="request-area-box" class="area-box">
        <strong>対象エリア</strong>
        <p id="form-area-summary" class="hint"></p>
        <div class="form-area-map-panel">
          <div id="form-area-map" role="group" aria-label="対象エリアの地図"></div>
          <p id="form-area-status" class="card-map-status" role="status"></p>
        </div>
        <button id="f-pick" class="btn btn-small" type="button">地図で範囲を指定</button>
      </div>
      <label>タイトル
        <input id="f-title" type="text" required maxlength="120" value="${existing ? esc(existing.title) : ''}">
      </label>
      <fieldset class="quest-categories" aria-describedby="quest-category-hint">
        <legend>カテゴリ（必須）</legend>
        <p id="quest-category-hint" class="hint">主に確認・編集するOSMタグを目安に選んでください。</p>
        <div class="quest-category-options">
          ${state.categories.map(category => `
            <label class="quest-category-option">
              <input type="radio" name="category" value="${esc(category)}" required
                ${existing?.category === category ? 'checked' : ''}>
              <span><strong>${esc(category)}</strong>
                ${(CATEGORY_TAGS[category] ?? []).map(tag => `<code>${esc(tag)}</code>`).join('')}
                ${category === 'その他' ? '<small>当てはまるカテゴリがない場合</small>' : ''}
              </span>
            </label>`).join('')}
        </div>
      </fieldset>
      <label>難易度
        <select id="f-difficulty">
          <option value="">未設定</option>
          ${Object.entries(DIFFICULTIES).map(([value, label]) =>
            `<option value="${value}"${existing?.difficulty === value ? ' selected' : ''}>${label}</option>`).join('')}
        </select>
      </label>
      <fieldset class="difficulty-factors">
        <legend>難しさの理由（複数選択可）</legend>
        ${Object.entries(DIFFICULTY_FACTORS).map(([value, label]) => `
          <label><input type="checkbox" name="difficulty_factors" value="${value}"
            ${existing?.difficulty_factors?.includes(value) ? 'checked' : ''}> ${label}</label>`).join('')}
      </fieldset>
      <label>説明
        <textarea id="f-description" rows="7" required maxlength="5000" placeholder="確認・編集してほしい内容を書いてください">${existing ? esc(existing.description) : ''}</textarea>
      </label>
      <label>報酬・謝礼（任意）
        <input id="f-reward" type="text" maxlength="300" value="${existing && existing.reward_text ? esc(existing.reward_text) : ''}" placeholder="例: 交通費実費を負担します">
        <span class="hint">金銭・物品・交通費負担などを自由に記載できます。受け渡しは当事者間で行い、ギルドは決済・支払い保証・仲介を行いません。</span>
      </label>
      <p class="error-text" id="form-error"></p>
      <button class="btn btn-primary" type="submit">${existing ? '保存する' : '掲示する'}</button>
    </form>`);
  updateAreaBox();
  drawPick();
  if (existing && bounds) fitToArea(existing.area);

  $('back-to-quest-admin')?.addEventListener('click', () => openGuildAdmin('quests', adminSearch));
  const areaMode = $('f-area-mode');
  $('f-pick').addEventListener('click', () => {
    closeFormAreaPreview();
    state.pick.active = true;
    showPane(state.room);
    $('pick-controls').hidden = false;
    $('pick-worldwide').hidden = false;
    document.body.classList.add('picking');
    if (!ensureMap()) {
      finishPicking();
      $('form-error').textContent = '地図を読み込めませんでした。';
      return;
    }
    const rotateEnabled = map.dragRotate.isEnabled();
    const pitchEnabled = map.touchPitch.isEnabled();
    map.dragRotate.disable();
    map.touchZoomRotate.disableRotation();
    map.touchPitch.disable();
    restorePickGestures = () => {
      if (rotateEnabled) map.dragRotate.enable();
      if (pitchEnabled) map.touchPitch.enable();
      map.touchZoomRotate.enableRotation();
    };
    map.resize();
    map.jumpTo({ bearing: 0, pitch: 0 });
    drawPick();
    setPickWorldwide(areaMode.value === 'worldwide');
    if (pickWorldwide) $('pick-worldwide').focus();
    else map.getCanvas().focus();
  });
  const form = $('request-form');
  const candidates = bindScrapbookCandidates(form);
  const submit = form.querySelector('[type="submit"]');
  const error = $('form-error');
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (submit.disabled) return;
    const submissions = candidates ? [...candidates.selected.values()] : [];
    const needsArea = !submissions.length && areaMode.value === 'area';
    const area = needsArea ? pickedArea() : null;
    if (needsArea && !area) {
      $('form-error').textContent = '対象エリアを設定してください';
      return;
    }
    const fields = new FormData(ev.currentTarget);
    const payload = {
      title: $('f-title').value,
      category: fields.get('category'),
      description: $('f-description').value,
      difficulty: $('f-difficulty').value || null,
      difficulty_factors: fields.getAll('difficulty_factors'),
      reward_text: $('f-reward').value.trim() === '' ? null : $('f-reward').value,
      area,
    };
    submit.disabled = true;
    error.textContent = '';
    try {
      if (submissions.length) {
        delete payload.area;
        const res = await api('/admin/submissions/quest', {
          method: 'POST', body: { ...payload, submissions },
        });
        toast('掲示しました');
        if (form.isConnected) await openDetail(res.request_id);
      } else if (state.editingId) {
        await api('/requests/' + state.editingId, { method: 'PATCH', body: payload });
        toast('保存しました');
        const id = state.editingId;
        state.editingId = null;
        if (adminSearch) openGuildAdmin('quests', adminSearch);
        else await openDetail(id);
      } else {
        const res = await api('/requests', { method: 'POST', body: payload });
        toast('掲示しました');
        await openDetail(res.request.id);
      }
      loadRequests();
    } catch (e) {
      if (!form.isConnected) return;
      if (submissions.length && e.status === 409) {
        error.textContent = '候補の状態が変わりました。候補を選び直してください。';
        await candidates.refresh();
      } else {
        error.textContent = e.message;
      }
    } finally {
      submit.disabled = false;
    }
  });
}

$('pick-cancel').addEventListener('click', finishPicking);
$('pick-worldwide')?.addEventListener('click', () => setPickWorldwide(!pickWorldwide));
$('pick-confirm')?.addEventListener('click', () => {
  const bounds = pickWorldwide ? null : pickViewportBounds();
  if (!pickWorldwide && !bounds) return;
  $('f-area-mode').value = pickWorldwide ? 'worldwide' : 'area';
  state.pick.corners = bounds || [];
  finishPicking();
  toast('対象範囲を設定しました');
});

const QUEST_TEMPLATE_KINDS = { daily: 'デイリー', weekly: 'ウィークリー' };

async function openQuestTemplates() {
  openPanel(`
    <h2>定期クエストの設定</h2>
    <p class="hint">日本時間の毎日0時・毎週月曜0時が周期の境目です。変更は次に発行される依頼に適用されます。</p>
    <button id="quest-template-back" type="button" class="btn btn-small">クエスト管理に戻る</button>
    <button id="quest-template-new" type="button" class="btn btn-small">テンプレートを追加</button>
    <p id="quest-template-status" role="status">読み込み中…</p>
    <div id="quest-template-items" class="guild-admin-list"></div>`);
  $('quest-template-back').addEventListener('click', () => openGuildAdmin('quests'));
  $('quest-template-new').addEventListener('click', () => openQuestTemplateForm());
  const revision = panelRevision;
  try {
    const { items } = await api('/admin/quests/templates');
    if (revision !== panelRevision) return;
    const list = $('quest-template-items');
    $('quest-template-status').textContent = items.length ? '' : 'テンプレートがありません。';
    list.innerHTML = items.map(item => `
      <article class="guild-admin-item">
        <strong>${esc(item.title)}</strong>
        <p>${esc(QUEST_TEMPLATE_KINDS[item.quest_kind])} · ${esc(item.category)} · ${item.enabled ? '発行する' : '発行しない'}</p>
        <button type="button" class="btn btn-small" data-template-id="${Number(item.id)}">編集</button>
      </article>`).join('');
    list.addEventListener('click', event => {
      const button = event.target.closest('[data-template-id]');
      if (button) openQuestTemplateForm(items.find(item => item.id === Number(button.dataset.templateId)));
    });
  } catch (error) {
    if (revision === panelRevision) $('quest-template-status').textContent = error.message;
  }
}

function openQuestTemplateForm(template = {}) {
  openPanel(`
    <h2>${template.id ? 'テンプレートを編集' : 'テンプレートを追加'}</h2>
    <button id="quest-template-back" type="button" class="btn btn-small">定期クエストの設定に戻る</button>
    <form class="form" id="quest-template-form">
      <label>周期<select name="quest_kind">
        ${Object.entries(QUEST_TEMPLATE_KINDS).map(([kind, label]) =>
          `<option value="${kind}"${template.quest_kind === kind ? ' selected' : ''}>${label}</option>`).join('')}
      </select></label>
      <label>タイトル<input type="text" name="title" required maxlength="120" value="${esc(template.title || '')}"></label>
      <label>説明<textarea name="description" required rows="4" maxlength="5000">${esc(template.description || '')}</textarea></label>
      <label>カテゴリ<select name="category" required>
        <option value="">選択してください</option>
        ${state.categories.map(category => `<option value="${esc(category)}"${template.category === category ? ' selected' : ''}>${esc(category)}</option>`).join('')}
      </select></label>
      <label>難易度<select name="difficulty"><option value="">未設定</option>
        ${Object.entries(DIFFICULTIES).map(([difficulty, label]) =>
          `<option value="${difficulty}"${template.difficulty === difficulty ? ' selected' : ''}>${label}</option>`).join('')}
      </select></label>
      <label>報告の確認方法<textarea name="verification_method" required rows="3" maxlength="2000"
        placeholder="例：調査した場所と確認結果を報告。編集した場合はChangesetも添付。">${esc(template.verification_method || '')}</textarea></label>
      <label><span><input name="enabled" type="checkbox"${template.enabled ? ' checked' : ''}> 自動発行する</span></label>
      <p id="quest-template-status" role="status"></p>
      <button type="submit" class="btn btn-primary">保存する</button>
    </form>`);
  $('quest-template-back').addEventListener('click', openQuestTemplates);
  const form = $('quest-template-form');
  const revision = panelRevision;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('[type=submit]');
    const body = Object.fromEntries(new FormData(form));
    body.enabled = form.elements.enabled.checked;
    body.difficulty = body.difficulty || null;
    button.disabled = true;
    try {
      await api('/admin/quests/templates' + (template.id ? '/' + template.id : ''),
        { method: template.id ? 'PATCH' : 'POST', body });
      if (revision === panelRevision) {
        toast('テンプレートを保存しました');
        openQuestTemplates();
      }
    } catch (error) {
      if (revision === panelRevision) $('quest-template-status').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

function openGuildAdmin(kind, initialSearch = { q: '', status: '' }) {
  const quests = kind === 'quests';
  const path = '/admin/' + kind;
  openPanel(`
    <h2>${quests ? 'クエスト管理' : 'マッパー管理'}</h2>
    ${quests ? `<div class="actions">
      <button class="btn" id="guild-candidates-admin" type="button">クエスト候補の管理</button>
      <button class="btn" id="guild-scrapbook-admin" type="button">スクラップブックの申請データ</button>
    </div>` : ''}
    ${quests ? '<button class="btn" id="guild-quest-templates" type="button">定期クエストの設定</button>' : ''}
    <form class="form" id="guild-admin-search">
      <label>${quests ? 'タイトル・説明・依頼者・クエストID' : '表示名・OSMユーザーID'}
        <input name="q" maxlength="120" value="${esc(initialSearch.q)}">
      </label>
      ${quests ? `<label>状態
        <select name="status">
          <option value="">すべて</option>
          ${Object.entries(STATUS_LABELS).map(([value, label]) =>
            `<option value="${value}"${initialSearch.status === value ? ' selected' : ''}>${esc(label)}</option>`).join('')}
        </select>
      </label>` : ''}
      <button class="btn btn-small" type="submit">検索</button>
    </form>
    <p id="guild-admin-status" role="status"></p>
    <div id="guild-admin-results" class="guild-admin-list"></div>
    <button class="btn" id="guild-admin-more" type="button" hidden>さらに表示</button>`);
  $('guild-quest-templates')?.addEventListener('click', openQuestTemplates);
  const form = $('guild-admin-search');
  const status = $('guild-admin-status');
  const results = $('guild-admin-results');
  const more = $('guild-admin-more');
  let search = initialSearch;
  let nextBefore = null;
  let revision = 0;

  function openSubmissionAdmin(records) {
    const label = records ? 'スクラップブックの申請データ' : 'クエスト候補の管理';
    openPanel(`
      <h2>クエスト管理</h2>
      <button class="btn btn-small" id="guild-candidates-back" type="button">クエスト一覧に戻る</button>
      <iframe class="guild-candidates-frame" src="./submissions.html?embed=1${records ? '&mode=records' : ''}" title="${label}"></iframe>`);
    $('guild-candidates-back').addEventListener('click', () => openGuildAdmin('quests', search));
    $('guild-candidates-back').focus();
  }
  $('guild-candidates-admin')?.addEventListener('click', () => openSubmissionAdmin(false));
  $('guild-scrapbook-admin')?.addEventListener('click', () => openSubmissionAdmin(true));

  async function load(append = false) {
    const version = ++revision;
    const params = new URLSearchParams(search);
    if (append) params.set('before', nextBefore);
    else results.innerHTML = '';
    more.hidden = true;
    status.textContent = '読み込み中…';
    try {
      const data = await api(path + '?' + params);
      if (version !== revision) return;
      results.insertAdjacentHTML('beforeend', data.items.map((item) => quests
        ? `<article class="guild-admin-item" data-id="${item.id}">
            <strong>#${item.id} ${esc(item.title)}</strong>
            <p>${item.expired ? '期限切れ' : esc(STATUS_LABELS[item.status])} · ${esc(QUEST_KINDS[item.quest_kind])} · ${esc(item.category)} · ${esc(item.owner_name)}</p>
            <a class="btn btn-small" href="./?request=${Number(item.id)}">詳細・報告の確認</a>
            <button class="btn btn-small" type="button" data-action="edit">編集</button>
            <button class="btn btn-small btn-danger" type="button" data-action="delete">削除</button>
          </article>`
        : `<article class="guild-admin-item" data-id="${item.id}">
            <strong>${esc(item.display_name)}</strong>
            <p>OSM ID ${esc(item.osm_user_id)} · ${item.is_admin ? '管理者' : 'マッパー'}${item.is_self ? '（自分）' : ''}</p>
            ${item.is_self ? '' : `<button class="btn btn-small" type="button" data-action="${item.is_admin ? 'revoke' : 'grant'}">
              ${item.is_admin ? '管理者を解除' : '管理者に指定'}</button>`}
          </article>`).join(''));
      nextBefore = data.next_before;
      more.hidden = !nextBefore;
      status.textContent = results.childElementCount ? '' : '該当する項目がありません。';
    } catch (error) {
      if (version !== revision) return;
      more.hidden = !append;
      status.textContent = error.message;
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const fields = new FormData(form);
    search = { q: fields.get('q').trim(), status: fields.get('status') ?? '' };
    load();
  });
  more.addEventListener('click', () => load(true));
  results.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const article = button.closest('[data-id]');
    const id = article.dataset.id;
    const name = article.querySelector('strong').textContent;
    const action = button.dataset.action;
    const currentPanel = panelRevision;
    const currentSearch = search;
    const deleting = action === 'delete';
    if (deleting && !window.confirm(`「${name}」を削除しますか？ 参加・報告履歴も削除され、元に戻せません。`)) return;
    if (!quests && !window.confirm(`「${name}」の管理者権限を${action === 'grant' ? '付与' : '解除'}しますか？`)) return;
    button.disabled = true;
    try {
      if (action === 'edit') {
        const data = await api('/requests/' + id);
        if (panelRevision === currentPanel && search === currentSearch) openForm(data.request, currentSearch);
        return;
      }
      await api(path + '/' + id, deleting
        ? { method: 'DELETE' }
        : { method: 'PATCH', body: { is_admin: action === 'grant' } });
      if (deleting) {
        roomCache.clear();
        loadRequests();
      }
      if (panelRevision === currentPanel) load();
      toast(deleting ? 'クエストを削除しました' : '管理者権限を更新しました');
    } catch (error) {
      if (panelRevision === currentPanel) status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  load();
}

// -------------------------------------------------------------------- auth

async function loadMe() {
  try {
    const data = await api('/me');
    state.me = data.user;
    state.csrf = data.csrf_token;
    if ($('account-admin-section')) $('account-admin-section').hidden = !data.submission_admin;
    const adminHeading = $('guild-admin-heading');
    if (adminHeading) adminHeading.hidden = !data.submission_admin;
    state.submissionAdmin = !!data.submission_admin;
    const mappings = $('btn-mappings');
    if (mappings) {
      mappings.hidden = !data.submission_admin;
      mappings.onclick = () => { location.href = './mapping-admin.html'; };
    }
    state.categories = data.categories || [];
    const catSel = $('filter-category');
    catSel.innerHTML = '<option value="">すべて</option>' +
      state.categories.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
    renderAuth();
  } catch (e) {
    toast('APIに接続できません: ' + e.message);
  }
}

function renderAuth() {
  const me = state.me;
  const menu = $('account-menu');
  const image = $('account-image');
  $('btn-login').hidden = !!me;
  menu.hidden = !me;
  menu.open = false;
  image.hidden = true;
  image.removeAttribute('src');
  if (!me) return;

  const name = me.display_name;
  $('account-name').textContent = name;
  renderAccountGuildName();
  $('account-initial').textContent = [...name.trim()][0]?.toUpperCase() || '?';
  loadAccountAvatar(me);
}

function renderAccountGuildName() {
  const {display_name, guild_name} = state.me;
  $('account-toggle').title = guild_name ? display_name + ' / ' + guild_name : display_name;
  $('account-guild-name').textContent = guild_name ?? '';
  $('account-guild-name').hidden = !guild_name;
}

async function loadAccountAvatar(me) {
  try {
    const response = await fetch('https://api.openstreetmap.org/api/0.6/user/' + Number(me.osm_user_id) + '.json', {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) return;
    const data = await response.json();
    const href = data.user?.img?.href;
    if (state.me === me && typeof href === 'string' && href.startsWith('https://')) {
      $('account-image').src = href;
    }
  } catch {
    // 画像が取得できない場合はユーザー名の先頭文字を表示する。
  }
}

function dismissAccountMenu(event) {
  const menu = $('account-menu');
  if (!menu.open) return;
  if (event.type === 'keydown') {
    if (event.key !== 'Escape') return;
    $('account-toggle').focus();
  } else if (menu.contains(event.target)) {
    return;
  }
  menu.open = false;
}

document.addEventListener('click', dismissAccountMenu);
document.addEventListener('keydown', dismissAccountMenu);
$('account-image').addEventListener('load', () => { $('account-image').hidden = false; });
$('account-image').addEventListener('error', () => { $('account-image').hidden = true; });

$('btn-login').addEventListener('click', () => {
  window.location.href = API_BASE + '/auth/login';
});
async function logout() {
  try {
    await api('/auth/logout', { method: 'POST', body: {} });
    state.me = null;
    if ($('account-admin-section')) $('account-admin-section').hidden = true;
    state.submissionAdmin = false;
    if ($('guild-admin-heading')) $('guild-admin-heading').hidden = true;
    if ($('btn-mappings')) $('btn-mappings').hidden = true;
    roomCache.clear();
    resetRecordState();
    renderAuth();
    closePanel();
    loadRequests();
    toast('ログアウトしました');
  } catch (e) { toast(e.message); }
}
$('btn-mypage').addEventListener('click', () => {
  $('account-menu').open = false;
  const page = openMyPage();
  $('panel-close').focus();
  return page;
});
$('panel-close').addEventListener('click', closePanel);
$('request-list').addEventListener('click', (event) => {
  const card = event.target.closest('.request-card');
  if (!card) return;
  const id = Number(card.dataset.id);
  const previewButton = event.target.closest('[data-card-map]');
  if (previewButton) {
    toggleCardMapPreview(previewButton, state.requests.find(item => item.id === id)?.area);
    return;
  }
  if (event.target.closest('.card-map-panel')) return;
  if (event.target.closest('[data-view-on-map]')) {
    const request = state.requests.find(item => item.id === id);
    if (request?.area) {
      setGuildRoom('map', request.area);
      return;
    }
  }
  openDetail(id);
});
$('request-list-more').addEventListener('click', () => {
  if (!$('request-list-more').hidden) return loadRequestPage(listRevision);
});
for (const field of ['status', 'board-status', 'category', 'kind', 'prefecture']) {
  $('filter-' + field)?.addEventListener('change', () => loadRequests());
}

$('filter-keyword')?.addEventListener('input', () => loadRequests({ debounce: true }));

async function loadDailyQuest() {
  const section = $('board-daily-quest');
  if (!section) return;
  try {
    const { request } = await api('/daily-quest');
    section.hidden = !request;
    if (!request) return;
    $('board-daily-topics').innerHTML = request.daily_topics.map(topic => `<li>${esc(topic.title)}</li>`).join('');
    $('board-daily-open').onclick = () => openDetail(request.id);
  } catch {
    section.hidden = true;
  }
}

function setGuildRoom(room, targetArea = null) {
  if ($('form-view') && !$('form-view').hidden) closeFormView();
  if (room === state.room && !targetArea) return;
  const cached = roomCache.get(state.room);
  if (cached) cached.scroll = document.querySelector('.sidebar').scrollTop;
  showPane(room);
  if (room === 'board') loadDailyQuest();
  $('nav-map').setAttribute('aria-pressed', String(room === 'map'));
  $('nav-board').setAttribute('aria-pressed', String(room === 'board'));
  $('board-location').hidden = room === 'map';
  $('board-keyword').hidden = room === 'map';
  $('board-region-source').hidden = room === 'map';
  $('map-list-toggle').hidden = room !== 'map';
  $('request-list-heading').textContent = room === 'map' ? '地図室の検索' : '依頼掲示板';
  if (room === 'map') {
    ensureMap()?.resize();
    if (targetArea) fitToArea(targetArea);
  }
  loadRequests({ restore: !targetArea });
  syncRoute();
}

let routeView = 'hall';
let routeDetailId = null;
let applyingRoute = false;

function syncRoute(replace = false) {
  if (applyingRoute || typeof location === 'undefined' || typeof history === 'undefined') return;
  let hash = '#/';
  if (routeDetailId !== null) hash = '#/request/' + routeDetailId;
  else if (routeView === 'archive') hash = '#/archive';
  else if (routeView === 'reception') {
    hash = state.room === 'map' ? '#/reception/map' : '#/reception';
  }
  if (hash === location.hash) return;
  if (replace) history.replaceState?.(null, '', hash);
  else history.pushState?.(null, '', hash);
}

function applyRoute() {
  if (typeof location === 'undefined' || typeof history === 'undefined') return;
  const hash = location.hash;
  const requestMatch = hash?.match(/^#\/request\/([^/]+)$/);
  const id = requestMatch?.[1];
  applyingRoute = true;
  try {
    if (state.detail && String(state.detail.request.id) !== id) closePanel();
    if (id !== undefined) {
      if (routeView !== 'reception') showGuildView('reception');
      setGuildRoom('board');
      openDetail(id);
    } else if (hash === '#/archive') {
      showGuildView('archive');
    } else if (hash === '#/reception' || hash === '#/reception/map') {
      showGuildView('reception');
      setGuildRoom(hash === '#/reception/map' ? 'map' : 'board');
    } else {
      showGuildView('hall');
    }
    // Keep the request hash while its detail is loading.
    if (id === undefined) applyingRoute = false;
    syncRoute(true);
  } finally {
    applyingRoute = false;
  }
}

if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('popstate', applyRoute);
  window.addEventListener('hashchange', applyRoute);
}

if (document.querySelector?.('.guild-nav')) {
  $('nav-quest-admin')?.addEventListener('click', () => {
    openGuildAdmin('quests');
    if ($('account-menu')) $('account-menu').open = false;
    $('panel-close').focus();
  });
  $('nav-mapper-admin')?.addEventListener('click', () => {
    openGuildAdmin('mappers');
    if ($('account-menu')) $('account-menu').open = false;
    $('panel-close').focus();
  });
  $('nav-board').addEventListener('click', () => {
    setGuildRoom('board');
    $('request-list-heading').focus({ preventScroll: true });
  });
  $('nav-map').addEventListener('click', () => setGuildRoom('map'));
  $('map-list-toggle').addEventListener('click', () => {
    const button = $('map-list-toggle');
    const open = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', String(open));
    button.textContent = open ? '範囲内の依頼を閉じる' : '範囲内の依頼を表示';
    document.body.classList.toggle('guild-map-list-open', open);
    map?.resize();
  });
  $('nav-record')?.addEventListener('click', () => {
    if (!state.me) { $('btn-login').click(); return; }
    openStatusList();
    $('panel-close').focus();
  });
  $('nav-rumors')?.addEventListener('click', (event) => {
    const board = document.querySelector('.hall-board');
    if (!board) return;
    const expanded = board.hidden;
    board.hidden = !expanded;
    event.currentTarget.setAttribute('aria-expanded', String(expanded));
    event.currentTarget.setAttribute('aria-pressed', String(expanded));
    if (expanded) {
      loadHallRumors();
      board.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
  window.matchMedia?.('(min-width: 861px) and (orientation: landscape)').addEventListener?.('change', () => {
    maybeAutoOpenHallBoard();
  });
  maybeAutoOpenHallBoard();
  $('room-tab-hall')?.addEventListener('click', () => showGuildView('hall'));
  $('room-tab-reception')?.addEventListener('click', () => showGuildView('reception'));
  $('room-tab-archive')?.addEventListener('click', () => showGuildView('archive'));
  $('rec-post')?.addEventListener('click', () => {
    if (!state.me) { $('btn-login').click(); return; }
    openForm(null);
  });
  $('form-view-close')?.addEventListener('click', () => closeFormView());
  $('page-view-close')?.addEventListener('click', () => closePanel());
  $('rec-report')?.addEventListener('click', () => {
    if (!state.me) { $('btn-login').click(); return; }
    openStatusList();
    $('panel-close').focus();
  });
  $('rec-back')?.addEventListener('click', () => showGuildView('hall'));
  $('archive-status')?.addEventListener('change', () => loadArchiveRecords());
  $('archive-keyword')?.addEventListener('input', () => {
    window.clearTimeout(archiveSearchTimer);
    archiveSearchTimer = window.setTimeout(() => loadArchiveRecords(), 300);
  });
  $('arc-back')?.addEventListener('click', () => showGuildView('hall'));
  $('nav-post')?.addEventListener('click', () => {
    if (!state.me) { $('btn-login').click(); return; }
    openForm(null);
  });
}

if (document.querySelector?.('.guild-nav')) {
  loadRequests();
  if (typeof location !== 'undefined' && typeof history !== 'undefined' &&
      location.hash && location.hash !== '#/') applyRoute();
  loadDailyQuest();
  loadHallRumors();
}
loadMe().then(() => {
  const search = window.location?.search;
  if (!search) return;
  const id = new URLSearchParams(search).get('request');
  if (!id || !/^[1-9][0-9]*$/.test(id)) return;
  openDetail(id);
});
