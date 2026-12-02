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

function createChangesetMap(container, onSelect) {
  const map = new maplibregl.Map({ container, style: './tiles/osmfj_poi.json', center: [135.5, 34.7], zoom: 11, doubleClickZoom: false });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }));
  const layers = ['review-node', 'review-way', 'review-area', 'review-local'];
  const empty = { type: 'FeatureCollection', features: [] };
  const ready = new Promise(resolve => map.once('load', () => {
    const color = ['case', ['get', 'selected'], '#f7ac29',
      ['match', ['get', 'action'], 'create', '#107e51', 'delete', '#b52743', '#325ccc']];
    map.addSource('changes', { type: 'geojson', data: empty });
    map.addSource('local', { type: 'geojson', data: empty });
    map.addLayer({ id: layers[2], type: 'fill', source: 'changes', filter: ['==', ['geometry-type'], 'Polygon'],
      paint: { 'fill-color': color, 'fill-opacity': 0.4, 'fill-outline-color': color } });
    map.addLayer({ id: layers[1], type: 'line', source: 'changes', filter: ['==', ['geometry-type'], 'LineString'],
      paint: { 'line-color': color, 'line-width': 5 } });
    map.addLayer({ id: layers[0], type: 'circle', source: 'changes', filter: ['==', ['geometry-type'], 'Point'],
      paint: { 'circle-color': color, 'circle-radius': 8, 'circle-stroke-width': 2, 'circle-stroke-color': '#fff' } });
    map.addLayer({ id: layers[3], type: 'circle', source: 'local',
      paint: { 'circle-color': '#784aa8', 'circle-opacity': 0.3, 'circle-radius': 13, 'circle-stroke-width': 3, 'circle-stroke-color': '#784aa8' } });
    resolve();
  }));
  map.on('click', event => {
    if (!map.getSource('changes')) return;
    const { x, y } = event.point;
    const features = map.queryRenderedFeatures([[x - 12, y - 12], [x + 12, y + 12]], { layers });
    const unique = new Map(features.map(feature => [feature.properties.key, feature.properties]));
    if (unique.size) onSelect([...unique.values()]);
  });

  let features = [];
  let candidates = [];
  async function show(selected, fit = false) {
    await ready;
    const local = candidates.filter(candidate => Math.abs(Number(candidate.latitude)) <= 85).map(candidate => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [Number(candidate.longitude), Number(candidate.latitude)] },
      properties: { key: 'local/' + candidate.id, localId: Number(candidate.id) },
    }));
    map.getSource('changes').setData({ type: 'FeatureCollection',
      features: features.map(feature => ({ ...feature, properties: { ...feature.properties, selected: feature.properties.key === selected } })) });
    if (!fit) return;
    map.getSource('local').setData({ type: 'FeatureCollection', features: local });
    const bounds = new maplibregl.LngLatBounds();
    function extend(coordinates) {
      if (typeof coordinates[0] === 'number') bounds.extend(coordinates);
      else coordinates.forEach(extend);
    }
    [...features, ...local].forEach(feature => extend(feature.geometry.coordinates));
    map.resize();
    if (!bounds.isEmpty()) map.fitBounds(bounds, { padding: 35, maxZoom: 18, duration: 0 });
  }
  return {
    setChanges(objects, local) {
      features = [...objects.values()].flatMap(object => object.geometries.map(geometry => ({
        type: 'Feature', geometry, properties: { key: object.key, action: object.action },
      })));
      candidates = local;
      return show(null, true);
    },
    highlight(key) { return show(key); },
  };
}
