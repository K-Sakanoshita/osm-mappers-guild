'use strict';

const osmReadApi = 'https://api.openstreetmap.org/api/0.6';

async function fetchOsmChangesetGeometry(id, signal) {
  async function osm(path) {
    const response = await fetch(osmReadApi + path, { signal });
    if (!response.ok) throw new Error('OSM からデータを取得できませんでした（HTTP ' + response.status + '）');
    return response;
  }
  const response = await osm('/changeset/' + id + '/download');
  const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
  if (xml.documentElement.localName !== 'osmChange') throw new Error('Changeset を読み取れませんでした');

  const objects = new Map();
  for (const action of xml.documentElement.children) {
    for (const element of action.children) {
      const type = element.localName;
      const osmId = element.getAttribute('id');
      if (!['node', 'way', 'relation'].includes(type) || !/^[1-9][0-9]*$/.test(osmId || '')) continue;
      const key = type + '/' + osmId;
      const version = Number(element.getAttribute('version'));
      if (objects.get(key)?.version > version) continue;
      const tags = Object.fromEntries([...element.children].filter(child => child.localName === 'tag')
        .map(tag => [tag.getAttribute('k'), tag.getAttribute('v')]));
      objects.set(key, {
        key, type, id: osmId, action: action.localName, version, name: tags.name || '',
        tags, element, geometries: [],
      });
    }
  }

  function nodePosition(element) {
    if (!element.hasAttribute('lon') || !element.hasAttribute('lat')) return null;
    return [Number(element.getAttribute('lon')), Number(element.getAttribute('lat'))];
  }
  const changedNodes = new Map([...objects.values()].filter(object => object.type === 'node')
    .map(object => [object.id, nodePosition(object.element)]));
  const wayNodes = object => [...object.element.children].filter(child => child.localName === 'nd')
    .map(child => child.getAttribute('ref'));
  const pathGeometry = coordinates => coordinates.length > 2 &&
    coordinates[0][0] === coordinates.at(-1)[0] && coordinates[0][1] === coordinates.at(-1)[1] && coordinates.length >= 4
    ? { type: 'Polygon', coordinates: [coordinates] }
    : { type: 'LineString', coordinates };
  function showWay(refs, nodes) {
    const coordinates = refs.map(ref => nodes.get(String(ref)));
    return coordinates.length > 1 && coordinates.every(Boolean) ? [pathGeometry(coordinates)] : [];
  }

  const unresolved = [];
  for (const object of objects.values()) {
    if (object.type === 'node') {
      const coordinates = changedNodes.get(object.id);
      if (coordinates) object.geometries = [{ type: 'Point', coordinates }];
    } else if (object.type === 'way') {
      object.geometries = showWay(wayNodes(object), changedNodes);
    }
    if (object.type !== 'node' && object.action !== 'delete' && !object.geometries.length) unresolved.push(object);
  }
  // Use the changeset's way membership with coordinates filled in by the current OSM data.
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, unresolved.length) }, async () => {
    while (cursor < unresolved.length) {
      const object = unresolved[cursor++];
      try {
        const full = await (await osm('/' + object.key + '/full.json')).json();
        const nodes = new Map(full.elements.filter(item => item.type === 'node')
          .map(item => [String(item.id), [item.lon, item.lat]]));
        for (const [ref, coordinates] of changedNodes) if (coordinates) nodes.set(ref, coordinates);
        if (object.type === 'way') {
          object.geometries = showWay(wayNodes(object), nodes);
        } else {
          const ways = new Map(full.elements.filter(item => item.type === 'way').map(way => [String(way.id), way]));
          object.geometries = [...object.element.children].filter(child => child.localName === 'member').flatMap(member => {
            const ref = member.getAttribute('ref');
            if (member.getAttribute('type') === 'node' && nodes.has(ref)) {
              return [{ type: 'Point', coordinates: nodes.get(ref) }];
            }
            if (member.getAttribute('type') === 'way') {
              const changed = objects.get('way/' + ref);
              return showWay(changed ? wayNodes(changed) : ways.get(ref)?.nodes || [], nodes);
            }
            return [];
          });
        }
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }
  }));
  return objects;
}

function createChangesetReview(panel, ids, candidates, links) {
  const mapBox = document.createElement('div');
  mapBox.className = 'changeset-review-map';
  mapBox.setAttribute('aria-label', 'Changeset の地物');
  const select = document.createElement('select');
  for (const id of ids) select.add(new Option('Changeset #' + id, id));
  const label = document.createElement('label');
  label.append('地図に表示する Changeset ', select);
  const note = document.createElement('p');
  note.setAttribute('role', 'status');
  const controls = document.createElement('div');
  const staged = document.createElement('ul');
  const list = document.createElement('ul');
  panel.append(label, note, mapBox, controls, staged, list);

  const actions = { create: '追加', modify: '変更', delete: '削除' };
  const eligible = candidates.filter(candidate => candidate.status === 'approved');
  let objects = new Map();
  let controller;
  let map;
  const layers = ['changes-point', 'changes-line', 'changes-area'];
  function renderLinks() {
    staged.replaceChildren();
    for (const [id, link] of links) {
      const candidate = eligible.find(item => Number(item.id) === id);
      const row = document.createElement('li');
      row.textContent = `${candidate.name}（${candidate.source_app}: ${candidate.external_id}） ↔ ${link.osm_type}/${link.osm_id}`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn btn-small';
      remove.textContent = '選択を解除';
      remove.onclick = () => { links.delete(id); renderLinks(); };
      row.append(remove);
      staged.append(row);
    }
  }
  function choose(object) {
    controls.replaceChildren();
    const title = document.createElement('p');
    title.textContent = `${actions[object.action] || object.action} · ${object.key} ${object.name}`;
    controls.append(title);
    const tags = document.createElement('p');
    tags.textContent = Object.entries(object.tags).map(([key, value]) => key + '=' + value).join(' · ');
    controls.append(tags);
    if (object.action === 'delete' || !eligible.length) return;
    const destination = document.createElement('select');
    destination.add(new Option('紐づけるローカル ID を選択', ''));
    for (const candidate of eligible) {
      destination.add(new Option(`${candidate.name} · ${candidate.source_app}: ${candidate.external_id}`, candidate.id));
    }
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'btn btn-small';
    add.textContent = '紐づけを選択';
    add.disabled = true;
    destination.onchange = () => { add.disabled = !destination.value; };
    add.onclick = () => {
      const id = Number(destination.value);
      links.set(id, { submission_id: id, osm_type: object.type, osm_id: object.id, changeset_id: select.value });
      renderLinks();
    };
    const localLabel = document.createElement('label');
    localLabel.append('ローカル ID ', destination);
    controls.append(localLabel, add);
  }
  function openObjects(matches) {
    if (matches.length === 1) {
      choose(matches[0]);
      return;
    }
    controls.replaceChildren();
    const selector = document.createElement('select');
    selector.setAttribute('aria-label', '同じ場所の地物を選択');
    selector.add(new Option('重なっている地物を選択', ''));
    for (const object of matches) selector.add(new Option(object.key + ' ' + object.name, object.key));
    selector.onchange = () => { if (selector.value) choose(objects.get(selector.value)); };
    controls.append(selector);
  }
  async function load() {
    controller?.abort();
    const request = new AbortController();
    controller = request;
    controls.replaceChildren();
    list.replaceChildren();
    objects = new Map();
    map?.getSource('changes')?.setData({ type: 'FeatureCollection', features: [] });
    note.textContent = 'Changeset の地物を取得しています…';
    try {
      const result = await fetchOsmChangesetGeometry(select.value, request.signal);
      if (request.signal.aborted || !panel.isConnected) return;
      objects = result;
      const features = [...objects.values()].flatMap(object => object.geometries.map(geometry => ({
        type: 'Feature', geometry, properties: { key: object.key, action: object.action },
      })));
      for (const object of objects.values()) {
        const row = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-small';
        button.textContent = `${actions[object.action] || object.action} · ${object.key} ${object.name}`;
        button.onclick = () => choose(object);
        row.append(button);
        if (!object.geometries.length) row.append(' 地図上の位置なし');
        list.append(row);
      }
      note.textContent = `${objects.size}件の変更地物。地図または一覧から地物を選べます。`;
      if (!features.length || !window.maplibregl) return;
      const bounds = new maplibregl.LngLatBounds();
      function extend(coordinates) {
        if (typeof coordinates[0] === 'number') bounds.extend(coordinates);
        else coordinates.forEach(extend);
      }
      features.forEach(feature => extend(feature.geometry.coordinates));
      const collection = { type: 'FeatureCollection', features };
      if (!map) {
        map = new maplibregl.Map({ container: mapBox, style: './tiles/osmfj_poi.json', center: bounds.getCenter(), zoom: 17 });
        map.addControl(new maplibregl.NavigationControl());
        map.on('click', event => {
          if (!map.getSource('changes')) return;
          const keys = new Set(map.queryRenderedFeatures([[event.point.x - 5, event.point.y - 5],
            [event.point.x + 5, event.point.y + 5]], { layers }).map(feature => feature.properties.key));
          const matches = [...keys].map(key => objects.get(key)).filter(Boolean);
          if (matches.length) openObjects(matches);
        });
      }
      const show = () => {
        if (request.signal.aborted || !panel.isConnected) return;
        if (!map.getSource('changes')) {
          const color = ['match', ['get', 'action'], 'delete', '#aa2434', 'create', '#127249', '#254d83'];
          map.addSource('changes', { type: 'geojson', data: collection });
          map.addLayer({ id: layers[2], type: 'fill', source: 'changes', filter: ['==', ['geometry-type'], 'Polygon'],
            paint: { 'fill-color': color, 'fill-opacity': 0.38, 'fill-outline-color': color } });
          map.addLayer({ id: layers[1], type: 'line', source: 'changes', filter: ['==', ['geometry-type'], 'LineString'],
            paint: { 'line-color': color, 'line-width': 5 } });
          map.addLayer({ id: layers[0], type: 'circle', source: 'changes', filter: ['==', ['geometry-type'], 'Point'],
            paint: { 'circle-color': color, 'circle-radius': 7, 'circle-stroke-width': 2, 'circle-stroke-color': '#fff' } });
        } else map.getSource('changes').setData(collection);
        map.resize();
        map.fitBounds(bounds, { padding: 32, maxZoom: 18, duration: 0 });
      };
      if (map.isStyleLoaded() || map.getSource('changes')) show();
      else map.once('load', show);
    } catch (error) {
      if (!request.signal.aborted) note.textContent = error.message;
    }
  }
  select.onchange = load;
  const observer = new MutationObserver(() => {
    if (panel.isConnected) return;
    observer.disconnect();
    controller?.abort();
    map?.remove();
  });
  observer.observe(document.querySelector('#mapper-report-list'), { childList: true });
  load();
}
