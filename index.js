// Waymark frontend application
// Tech stack: Vanilla JS + Leaflet + OpenStreetMap + Nominatim + OSRM + Python/PHP APIs

const DEFAULT_CENTER = [26.1445, 91.7520];
const DEFAULT_ZOOM = 13;

const BASEMAPS = {
  osm: L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19
  }),
  light: L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; OpenStreetMap &copy; CARTO',
    maxZoom: 19
  }),
  dark: L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; OpenStreetMap &copy; CARTO',
    maxZoom: 19
  })
};

let activeBasemapKey = 'osm';

const map = L.map('map', {
  dragging: true,
  scrollWheelZoom: true,
  doubleClickZoom: true,
  touchZoom: true,
  boxZoom: true,
  keyboard: true,
  zoomControl: false
}).setView(DEFAULT_CENTER, DEFAULT_ZOOM);

L.control.zoom({ position: 'bottomright' }).addTo(map);
BASEMAPS[activeBasemapKey].addTo(map);

map.on('mousemove', (e) => {
  const el = document.getElementById('cursorCoords');
  if (el) {
    el.textContent = `${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`;
  }
});

// Application State
let startPoint = null;
let endPoint = null;
let routeLayer = null;
let startMarker = null;
let endMarker = null;
let tempReportMarker = null;
let reportMarkers = [];
const reportMarkerById = new Map();

let currentRouteData = null;
let activeTrip = null;
let tripTimerInterval = null;
let selectionMode = '';
let usingLocalReportStore = false;

let preparedImageFile = null;
let preparedImageDataUrl = '';
let graphAnimTimer = null;

const syncChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('waymark_sync') : null;
let eventSource = null;
let fallbackPollTimer = null;
let isFetchingReports = false;
let pendingReportRefresh = false;
let lastReportsSignature = '';
let realtimeConnected = false;
const adminDraftEdits = new Map();

const mapLayers = {
  route: true,
  start: true,
  end: true,
  reports: true
};

let reports = [];
let trips = loadStoredJson('rwTrips', []);
let ownerTokens = loadStoredJson('rwOwnerTokens', {});
let myVotes = loadStoredJson('rwMyVotes', {});
let voterId = getOrCreateVoterId();
let adminToken = sessionStorage.getItem('rwAdminToken') || '';
let adminIdSession = sessionStorage.getItem('rwAdminId') || '';

const SAMPLE_GRAPH_NODES = [
  { id: 'A', name: 'Start', x: 58, y: 130 },
  { id: 'B', name: 'Market', x: 205, y: 55 },
  { id: 'C', name: 'College', x: 205, y: 205 },
  { id: 'D', name: 'Hospital', x: 385, y: 55 },
  { id: 'E', name: 'Station', x: 385, y: 205 },
  { id: 'F', name: 'Park', x: 542, y: 130 }
];

const SAMPLE_GRAPH_EDGES = [
  { a: 'A', b: 'B', w: 5 },
  { a: 'A', b: 'C', w: 4 },
  { a: 'B', b: 'C', w: 3 },
  { a: 'B', b: 'D', w: 4 },
  { a: 'C', b: 'E', w: 7 },
  { a: 'D', b: 'E', w: 2 },
  { a: 'D', b: 'F', w: 6 },
  { a: 'E', b: 'F', w: 3 }
];

let graphSourceMode = 'sample';
let activeGraph = {
  nodes: SAMPLE_GRAPH_NODES,
  edges: SAMPLE_GRAPH_EDGES,
  isRouteMode: false,
  unit: ''
};

// Storage & Formatting Helpers
function loadStoredJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function saveStoredJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function getOrCreateVoterId() {
  let id = localStorage.getItem('rwVoterId') || '';
  if (id.length >= 8) return id;
  id = 'v_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  localStorage.setItem('rwVoterId', id);
  return id;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[ch]);
}

function formatTimestamp(value) {
  if (!value) return '';
  let normalized = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(normalized)) {
    normalized = normalized.replace(' ', 'T') + 'Z';
  }
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
}

function isSafeImageSrc(src) {
  if (!src) return false;
  const value = String(src).trim();
  return /^uploads\/[a-zA-Z0-9._-]+$/.test(value) || /^data:image\/(jpeg|png|webp);base64,/i.test(value);
}

function setMessage(id, text, variant) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = text;
  if (variant && el.classList.contains('inline-notice')) {
    el.className = 'inline-notice inline-notice--' + variant;
  }
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  toast.className = `toast toast--${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 3600);
}

function updateStorageBadge(isLocal) {
  const badge = document.getElementById('storageBadge');
  if (isLocal) {
    badge.textContent = 'Browser Mode · Live';
    badge.className = 'conn-badge conn-badge--local';
    badge.title = 'No backend server detected; reports and trips sync across browser tabs locally.';
  } else {
    badge.textContent = realtimeConnected ? 'Server Online · Live' : 'Server Online';
    badge.className = 'conn-badge conn-badge--ok';
    badge.title = realtimeConnected
      ? 'Real-time updates active with the Waymark server.'
      : 'Connected to the local Waymark database.';
  }
}

function formatDurationMinutes(minutes) {
  const totalMins = Math.max(1, Math.round(minutes));
  if (totalMins < 60) return `${totalMins} min`;
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return mins ? `${hrs} hr ${mins} min` : `${hrs} hr`;
}

function formatElapsedSeconds(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Custom Leaflet Marker Icons
function createPinIcon(label, modifierClass) {
  return L.divIcon({
    className: 'rw-pin-icon',
    html: `<div class="rw-pin ${modifierClass}"><span>${escapeHtml(label)}</span></div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 28],
    popupAnchor: [0, -28]
  });
}

function getReportVisual(report) {
  const status = report.status || 'Pending verification';
  if (status === 'Resolved') return { color: '#059669', symbol: '✓' };
  switch (report.type) {
    case 'Accident':
    case 'Road Closure':
      return { color: '#dc2626', symbol: '!' };
    case 'Flooding':
      return { color: '#2563eb', symbol: '~' };
    case 'Road Construction':
    case 'Road Repair':
      return { color: '#d97706', symbol: '▲' };
    default:
      return { color: '#ea580c', symbol: '!' };
  }
}

function createReportIcon(report) {
  const { color, symbol } = getReportVisual(report);
  const opacity = report.status === 'Resolved' ? '0.72' : '1';
  return L.divIcon({
    className: 'rw-pin-icon',
    html: `<div class="rw-report-dot" style="background:${color};opacity:${opacity}">${escapeHtml(symbol)}</div>`,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
    popupAnchor: [0, -12]
  });
}

// Lightbox Helper
function openLightbox(src, caption) {
  if (!isSafeImageSrc(src)) return;
  document.getElementById('lightboxImg').src = src;
  document.getElementById('lightboxCaption').textContent = caption || '';
  document.getElementById('lightboxModal').hidden = false;
}

document.getElementById('closeLightboxBtn').addEventListener('click', () => {
  document.getElementById('lightboxModal').hidden = true;
});
document.getElementById('lightboxModal').addEventListener('click', (e) => {
  if (e.target.id === 'lightboxModal') document.getElementById('lightboxModal').hidden = true;
});

// Tab Navigation & Floating Drawer Collapse
function switchTab(tabName) {
  const drawer = document.getElementById('commandDrawer');
  if (drawer.classList.contains('collapsed')) {
    drawer.classList.remove('collapsed');
    document.getElementById('drawerToggle').setAttribute('aria-expanded', 'true');
  }
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    const active = panel.id === `tab-${tabName}`;
    panel.classList.toggle('active', active);
    panel.hidden = !active;
  });
  if (tabName === 'graph') syncActiveGraph();
  setTimeout(() => map.invalidateSize(), 60);
}

document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

document.getElementById('drawerToggle').addEventListener('click', () => {
  const drawer = document.getElementById('commandDrawer');
  const collapsed = drawer.classList.toggle('collapsed');
  document.getElementById('drawerToggle').setAttribute('aria-expanded', String(!collapsed));
  setTimeout(() => map.invalidateSize(), 240);
});

// Map Markers & Selection Mode
function updateRouteMarkers() {
  if (startMarker) {
    map.removeLayer(startMarker);
    startMarker = null;
  }
  if (endMarker) {
    map.removeLayer(endMarker);
    endMarker = null;
  }

  if (startPoint && mapLayers.start) {
    startMarker = L.marker([startPoint.lat, startPoint.lng], {
      icon: createPinIcon('A', 'rw-pin--start')
    })
      .addTo(map)
      .bindPopup(`<div class="rw-popup"><strong>Origin</strong><br>${escapeHtml(startPoint.name)}</div>`);
  }

  if (endPoint && mapLayers.end) {
    endMarker = L.marker([endPoint.lat, endPoint.lng], {
      icon: createPinIcon('B', 'rw-pin--end')
    })
      .addTo(map)
      .bindPopup(`<div class="rw-popup"><strong>Destination</strong><br>${escapeHtml(endPoint.name)}</div>`);
  }

  document.getElementById('startStatus').textContent = startPoint
    ? `${startPoint.name} (${startPoint.lat.toFixed(4)}, ${startPoint.lng.toFixed(4)})`
    : 'Not selected';
  document.getElementById('endStatus').textContent = endPoint
    ? `${endPoint.name} (${endPoint.lat.toFixed(4)}, ${endPoint.lng.toFixed(4)})`
    : 'Not selected';
}

function setTempReportPin(lat, lng, label) {
  if (tempReportMarker) map.removeLayer(tempReportMarker);
  tempReportMarker = L.marker([lat, lng], {
    icon: createPinIcon('!', 'rw-pin--temp')
  })
    .addTo(map)
    .bindPopup(`<div class="rw-popup"><strong>Draft incident pin</strong><br>${escapeHtml(label)}</div>`);

  const locationInput = document.getElementById('reportLocation');
  locationInput.value = label;
  locationInput.dataset.lat = String(lat);
  locationInput.dataset.lng = String(lng);
}

function clearTempReportPin() {
  if (tempReportMarker) {
    map.removeLayer(tempReportMarker);
    tempReportMarker = null;
  }
}

function enterSelectionMode(mode, bannerMessage) {
  selectionMode = mode;
  map.getContainer().style.cursor = 'crosshair';
  document.getElementById('pickingBannerText').textContent = bannerMessage;
  document.getElementById('pickingBanner').hidden = false;
  setMessage('mapMode', bannerMessage);
}

function exitSelectionMode() {
  selectionMode = '';
  map.getContainer().style.cursor = '';
  document.getElementById('pickingBanner').hidden = true;
}

const pickingBannerEl = document.getElementById('pickingBanner');
if (typeof L !== 'undefined' && L.DomEvent && pickingBannerEl) {
  L.DomEvent.disableClickPropagation(pickingBannerEl);
}

document.getElementById('cancelPickBtn').addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  exitSelectionMode();
  setMessage('mapMode', 'Selection cancelled');
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (selectionMode) {
    exitSelectionMode();
    setMessage('mapMode', 'Selection cancelled');
  }
  const lightbox = document.getElementById('lightboxModal');
  if (!lightbox.hidden) {
    lightbox.hidden = true;
    return;
  }
  const adminModal = document.getElementById('adminModal');
  if (!adminModal.hidden) {
    adminModal.hidden = true;
    return;
  }
  const guideModal = document.getElementById('guideModal');
  if (!guideModal.hidden) guideModal.hidden = true;
  document.getElementById('layersMenu').hidden = true;
});

function choosePoint(which, point) {
  if (which === 'start') {
    startPoint = point;
    document.getElementById('startSearch').value = point.name;
    document.getElementById('startResults').hidden = true;
  } else {
    endPoint = point;
    document.getElementById('endSearch').value = point.name;
    document.getElementById('endResults').hidden = true;
  }
  updateRouteMarkers();

  if (startPoint && endPoint) {
    map.fitBounds(
      L.latLngBounds([
        [startPoint.lat, startPoint.lng],
        [endPoint.lat, endPoint.lng]
      ]),
      { padding: [55, 55], maxZoom: 15 }
    );
  } else {
    map.setView([point.lat, point.lng], Math.max(map.getZoom(), 14));
  }
}

async function reverseGeocode(lat, lng) {
  try {
    const resp = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}`
    );
    if (!resp.ok) return null;
    const data = await resp.json();
    return data && data.display_name ? data.display_name : null;
  } catch {
    return null;
  }
}

document.getElementById('pickStart').addEventListener('click', () => {
  enterSelectionMode('start', 'Click anywhere on the map to set origin (Esc to cancel).');
});
document.getElementById('pickEnd').addEventListener('click', () => {
  enterSelectionMode('end', 'Click anywhere on the map to set destination (Esc to cancel).');
});
document.getElementById('pickReport').addEventListener('click', () => {
  enterSelectionMode('report', 'Click anywhere on the map to place the incident pin (Esc to cancel).');
});

map.on('click', async (event) => {
  if (!selectionMode) return;
  const mode = selectionMode;
  const { lat, lng } = event.latlng;
  const coordLabel = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  exitSelectionMode();

  if (mode === 'start' || mode === 'end') {
    choosePoint(mode, { lat, lng, name: coordLabel });
    setMessage('mapMode', `${mode === 'start' ? 'Origin' : 'Destination'} pinned`);
    const resolvedName = await reverseGeocode(lat, lng);
    if (resolvedName) {
      const target = mode === 'start' ? startPoint : endPoint;
      if (target && target.lat === lat && target.lng === lng) {
        target.name = resolvedName;
        document.getElementById(mode === 'start' ? 'startSearch' : 'endSearch').value = resolvedName;
        updateRouteMarkers();
      }
    }
  } else if (mode === 'report') {
    setTempReportPin(lat, lng, coordLabel);
    setMessage('mapMode', 'Incident pin placed');
    showToast('Incident location pinned on the map.', 'info');
  }
});

// Address Search (Nominatim)
async function geocodePlace(query, which) {
  const trimmed = query.trim();
  const resultsEl = document.getElementById(which === 'start' ? 'startResults' : 'endResults');
  if (!trimmed) {
    showToast('Enter an address or landmark first.', 'warning');
    return;
  }

  setMessage('routeMessage', 'Searching OpenStreetMap locations…', 'info');
  resultsEl.hidden = true;
  resultsEl.innerHTML = '';

  try {
    const resp = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(trimmed)}`
    );
    if (!resp.ok) throw new Error('Location search service is temporarily unavailable.');
    const results = await resp.json();
    if (!Array.isArray(results) || !results.length) {
      throw new Error('No matching place found. Try a fuller address or pick on the map.');
    }

    if (results.length === 1) {
      const item = results[0];
      choosePoint(which, { lat: Number(item.lat), lng: Number(item.lon), name: item.display_name });
      setMessage('routeMessage', 'Location selected. Click Calculate route when ready.', 'info');
      return;
    }

    results.forEach((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'search-result-item';
      btn.textContent = item.display_name;
      btn.addEventListener('click', () => {
        choosePoint(which, { lat: Number(item.lat), lng: Number(item.lon), name: item.display_name });
        setMessage('routeMessage', 'Location selected. Click Calculate route when ready.', 'info');
      });
      resultsEl.appendChild(btn);
    });
    resultsEl.hidden = false;
    setMessage('routeMessage', `Found ${results.length} matches — choose one from the list.`, 'info');
  } catch (err) {
    setMessage('routeMessage', err.message, 'error');
    showToast(err.message, 'error');
  }
}

document.getElementById('searchStart').addEventListener('click', () => {
  geocodePlace(document.getElementById('startSearch').value, 'start');
});
document.getElementById('searchEnd').addEventListener('click', () => {
  geocodePlace(document.getElementById('endSearch').value, 'end');
});
document.getElementById('startSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    geocodePlace(e.target.value, 'start');
  }
});
document.getElementById('endSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    geocodePlace(e.target.value, 'end');
  }
});

document.getElementById('swapPoints').addEventListener('click', () => {
  const prevStart = startPoint;
  startPoint = endPoint;
  endPoint = prevStart;
  document.getElementById('startSearch').value = startPoint ? startPoint.name : '';
  document.getElementById('endSearch').value = endPoint ? endPoint.name : '';
  document.getElementById('startResults').hidden = true;
  document.getElementById('endResults').hidden = true;
  updateRouteMarkers();
  if (startPoint && endPoint && currentRouteData) {
    document.getElementById('findRoute').click();
  }
});

// Routing & Hazard Detection
function clearRouteOnly() {
  if (routeLayer) {
    map.removeLayer(routeLayer);
    routeLayer = null;
  }
  currentRouteData = null;
  document.getElementById('routeInfo').hidden = true;
  document.getElementById('routeHazardAlert').hidden = true;
  document.getElementById('routeStepsDetails').hidden = true;
  document.getElementById('routeStepsList').innerHTML = '';
  document.getElementById('startTrip').disabled = true;
  if (typeof syncActiveGraph === 'function' && graphSourceMode === 'route') {
    syncActiveGraph();
  }
}

function resetDirectionsWorkspace() {
  clearRouteOnly();
  startPoint = null;
  endPoint = null;
  document.getElementById('startSearch').value = '';
  document.getElementById('endSearch').value = '';
  document.getElementById('startResults').hidden = true;
  document.getElementById('endResults').hidden = true;
  updateRouteMarkers();
  setMessage(
    'routeMessage',
    'Set an origin and destination to compute distance, drive time, and nearby road incidents.',
    'neutral'
  );
}

function findReportsNearRoute(coords) {
  if (!coords.length || !reports.length) return [];
  const step = Math.max(1, Math.floor(coords.length / 180));
  const activeReports = reports.filter((r) => r.status !== 'Resolved');
  const nearby = [];

  for (const rep of activeReports) {
    let minDist = Infinity;
    for (let i = 0; i < coords.length; i += step) {
      const d = haversineMeters(rep.lat, rep.lng, coords[i][0], coords[i][1]);
      if (d < minDist) minDist = d;
      if (minDist <= 300) break;
    }
    if (minDist <= 300) nearby.push(rep);
  }
  return nearby;
}

function updateRouteHazardBanner() {
  const alertEl = document.getElementById('routeHazardAlert');
  if (typeof syncActiveGraph === 'function' && graphSourceMode === 'route') {
    syncActiveGraph();
  }
  if (!currentRouteData || !currentRouteData.coordinates) {
    alertEl.hidden = true;
    return;
  }
  const nearby = findReportsNearRoute(currentRouteData.coordinates);
  if (!nearby.length) {
    alertEl.hidden = true;
    return;
  }
  const summary = nearby.slice(0, 3).map((r) => `${r.type} (${r.status})`).join(', ');
  const extra = nearby.length > 3 ? ` + ${nearby.length - 3} more` : '';
  alertEl.textContent = `Heads up: ${nearby.length} active road incident${nearby.length === 1 ? '' : 's'} within 300 m of this route: ${summary}${extra}.`;
  alertEl.hidden = false;
}

function formatOsrmStep(step) {
  const maneuver = step.maneuver || {};
  const type = maneuver.type || 'continue';
  const modifier = maneuver.modifier ? ` ${maneuver.modifier}` : '';
  const road = step.name ? ` onto ${step.name}` : '';
  const dist = step.distance >= 1000
    ? `${(step.distance / 1000).toFixed(1)} km`
    : `${Math.round(step.distance)} m`;

  if (type === 'depart') return `Start${road} (${dist})`;
  if (type === 'arrive') return 'Arrive at destination';
  return `${type.charAt(0).toUpperCase() + type.slice(1)}${modifier}${road} (${dist})`;
}

document.getElementById('findRoute').addEventListener('click', async () => {
  if (!startPoint || !endPoint) {
    setMessage('routeMessage', 'Select both an origin and a destination first.', 'warn');
    showToast('Please set both origin and destination.', 'warning');
    return;
  }
  if (startPoint.lat === endPoint.lat && startPoint.lng === endPoint.lng) {
    setMessage('routeMessage', 'Origin and destination cannot be identical.', 'warn');
    return;
  }

  const findBtn = document.getElementById('findRoute');
  findBtn.disabled = true;
  findBtn.textContent = 'Calculating…';
  setMessage('routeMessage', 'Calculating driving route via OSRM…', 'info');

  const url =
    `https://router.project-osrm.org/route/v1/driving/` +
    `${startPoint.lng},${startPoint.lat};${endPoint.lng},${endPoint.lat}` +
    `?overview=full&geometries=geojson&steps=true&alternatives=true`;

  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('Routing service is unavailable right now.');
    const data = await resp.json();
    if (data.code !== 'Ok' || !data.routes || !data.routes.length) {
      throw new Error('No driving route found between these two locations.');
    }

    const route = data.routes[0];
    const coords = route.geometry.coordinates.map((c) => [c[1], c[0]]);
    clearRouteOnly();

    routeLayer = L.polyline(coords, {
      color: '#1a56db',
      weight: 6,
      opacity: 0.9
    });
    if (mapLayers.route) routeLayer.addTo(map);

    map.fitBounds(routeLayer.getBounds(), { padding: [45, 45] });

    const distanceKm = route.distance / 1000;
    const durationMin = route.duration / 60;
    currentRouteData = {
      distance: distanceKm,
      duration: durationMin,
      coordinates: coords,
      routes: data.routes,
      startName: startPoint.name,
      endName: endPoint.name
    };

    document.getElementById('routeDistance').textContent = `${distanceKm.toFixed(2)} km`;
    document.getElementById('routeDuration').textContent = formatDurationMinutes(durationMin);

    const stepsList = document.getElementById('routeStepsList');
    stepsList.innerHTML = '';
    const steps = (route.legs || []).flatMap((leg) => leg.steps || []);
    if (steps.length) {
      steps.forEach((step) => {
        const li = document.createElement('li');
        li.textContent = formatOsrmStep(step);
        stepsList.appendChild(li);
      });
      document.getElementById('routeStepsDetails').hidden = false;
    }

    document.getElementById('routeInfo').hidden = false;
    document.getElementById('startTrip').disabled = Boolean(activeTrip);
    updateRouteHazardBanner();
    setGraphSourceMode('route');
    setMessage('routeMessage', 'Route ready. Open the Graph tab to inspect Dijkstra on this route.', 'info');
  } catch (err) {
    clearRouteOnly();
    setMessage('routeMessage', err.message, 'error');
    showToast(err.message, 'error');
  } finally {
    findBtn.disabled = false;
    findBtn.textContent = 'Calculate route';
  }
});

document.getElementById('clearPath').addEventListener('click', () => {
  if (activeTrip) {
    clearInterval(tripTimerInterval);
    activeTrip = null;
    document.getElementById('tripLiveBanner').hidden = true;
    document.getElementById('endTrip').disabled = true;
  }
  resetDirectionsWorkspace();
  setMessage('mapMode', 'Route cleared');
});

// Trip Tracking & Travel History
function updateTripTimerDisplay() {
  if (!activeTrip) return;
  const elapsedSec = Math.max(0, Math.floor((Date.now() - new Date(activeTrip.startedAt).getTime()) / 1000));
  const mins = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
  const secs = String(elapsedSec % 60).padStart(2, '0');
  document.getElementById('tripElapsed').textContent = `${mins}:${secs}`;
}

document.getElementById('startTrip').addEventListener('click', () => {
  if (!currentRouteData || activeTrip) return;
  activeTrip = {
    startPoint: { ...startPoint },
    endPoint: { ...endPoint },
    startName: startPoint.name,
    endName: endPoint.name,
    distance: currentRouteData.distance,
    duration: currentRouteData.duration,
    startedAt: new Date().toISOString()
  };
  document.getElementById('startTrip').disabled = true;
  document.getElementById('endTrip').disabled = false;
  document.getElementById('tripLiveBanner').hidden = false;
  updateTripTimerDisplay();
  clearInterval(tripTimerInterval);
  tripTimerInterval = setInterval(updateTripTimerDisplay, 1000);
  setMessage('routeMessage', 'Trip in progress. Click End & save when you finish.', 'info');
  showToast('Trip started! End & save when you arrive.', 'success');
});

document.getElementById('endTrip').addEventListener('click', () => {
  if (!activeTrip) return;
  const startedMs = new Date(activeTrip.startedAt).getTime();
  const actualSeconds = Math.max(1, Math.round((Date.now() - startedMs) / 1000));

  const completedTrip = {
    ...activeTrip,
    endedAt: new Date().toISOString(),
    actualSeconds
  };

  trips.unshift(completedTrip);
  saveStoredJson('rwTrips', trips);

  activeTrip = null;
  clearInterval(tripTimerInterval);
  document.getElementById('tripLiveBanner').hidden = true;
  document.getElementById('endTrip').disabled = true;

  // Reset the active route & pins and take the user directly to their saved Trips view
  resetDirectionsWorkspace();
  renderTrips();
  switchTab('history');
  map.setView(DEFAULT_CENTER, DEFAULT_ZOOM);
  setMessage('mapMode', 'Trip saved');
  showToast(`Trip saved (${formatElapsedSeconds(actualSeconds)})!`, 'success');
});

function renderTrips() {
  document.getElementById('tripCountBadge').textContent = String(trips.length);
  const list = document.getElementById('travelHistory');
  list.innerHTML = '';

  if (!trips.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-well';
    empty.textContent = 'Start and end a trip to record it here.';
    list.appendChild(empty);
    return;
  }

  trips.forEach((trip) => {
    const card = document.createElement('article');
    card.className = 'history-card';

    const routeEl = document.createElement('div');
    routeEl.className = 'history-route';
    routeEl.innerHTML = `<strong>${escapeHtml(trip.startName)}</strong> → <strong>${escapeHtml(trip.endName)}</strong>`;

    const statsEl = document.createElement('div');
    statsEl.className = 'history-stats';
    const metaSpan = document.createElement('span');
    const tracked = trip.actualSeconds ? ` · tracked ${formatElapsedSeconds(trip.actualSeconds)}` : '';
    metaSpan.textContent = `${Number(trip.distance).toFixed(2)} km · est. ${formatDurationMinutes(trip.duration)}${tracked} · ${formatTimestamp(trip.startedAt)}`;
    statsEl.appendChild(metaSpan);

    if (trip.startPoint && trip.endPoint) {
      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.className = 'btn-chip';
      reloadBtn.textContent = 'Reload route';
      reloadBtn.addEventListener('click', () => {
        startPoint = { ...trip.startPoint };
        endPoint = { ...trip.endPoint };
        document.getElementById('startSearch').value = startPoint.name;
        document.getElementById('endSearch').value = endPoint.name;
        updateRouteMarkers();
        switchTab('route');
        document.getElementById('findRoute').click();
      });
      statsEl.appendChild(reloadBtn);
    }

    card.appendChild(routeEl);
    card.appendChild(statsEl);
    list.appendChild(card);
  });
}

document.getElementById('clearTravelHistory').addEventListener('click', () => {
  if (!trips.length) return;
  trips = [];
  localStorage.removeItem('rwTrips');
  renderTrips();
  showToast('Travel history cleared.', 'info');
});

// Image Optimization & Upload Dropzone
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read the selected image.'));
    reader.readAsDataURL(file);
  });
}

async function prepareReportImage(file) {
  const allowed = ['image/jpeg', 'image/png', 'image/webp'];
  if (!allowed.includes(file.type)) {
    throw new Error('Please upload a JPG, PNG, or WEBP image.');
  }
  if (file.size > 15 * 1024 * 1024) {
    throw new Error('Please choose an image smaller than 15 MB.');
  }

  const rawDataUrl = await readFileAsDataUrl(file);
  const needsCompression = file.size > 900 * 1024 || usingLocalReportStore;

  if (!needsCompression) {
    return {
      file,
      dataUrl: rawDataUrl,
      meta: `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`
    };
  }

  const img = await new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not decode the selected image.'));
    image.src = rawDataUrl;
  });

  const maxDim = usingLocalReportStore ? 960 : 1280;
  const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
  const width = Math.max(1, Math.round(img.width * scale));
  const height = Math.max(1, Math.round(img.height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(img, 0, 0, width, height);

  const outputType = file.type === 'image/png' && !usingLocalReportStore ? 'image/png' : 'image/jpeg';
  const quality = usingLocalReportStore ? 0.72 : 0.82;

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, outputType, quality));
  if (!blob) {
    return {
      file,
      dataUrl: rawDataUrl,
      meta: `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`
    };
  }

  const ext = outputType === 'image/png' ? 'png' : 'jpg';
  const compressedFile = new File([blob], `report.${ext}`, { type: outputType });
  const compressedDataUrl = await readFileAsDataUrl(compressedFile);

  return {
    file: compressedFile,
    dataUrl: compressedDataUrl,
    meta: `Optimized (${Math.max(1, Math.round(compressedFile.size / 1024))} KB)`
  };
}

async function handleSelectedImageFile(file) {
  if (!file) return;
  try {
    const prepared = await prepareReportImage(file);
    preparedImageFile = prepared.file;
    preparedImageDataUrl = prepared.dataUrl;
    document.getElementById('imagePreview').src = prepared.dataUrl;
    document.getElementById('imageMetaText').textContent = prepared.meta;
    document.getElementById('imagePreviewWrap').hidden = false;
  } catch (err) {
    clearSelectedImage();
    showToast(err.message, 'error');
  }
}

function clearSelectedImage() {
  preparedImageFile = null;
  preparedImageDataUrl = '';
  document.getElementById('reportImage').value = '';
  document.getElementById('imagePreview').src = '';
  document.getElementById('imagePreviewWrap').hidden = true;
}

document.getElementById('reportImage').addEventListener('change', (e) => {
  handleSelectedImageFile(e.target.files[0]);
});
document.getElementById('removeImage').addEventListener('click', clearSelectedImage);

const dropzone = document.getElementById('uploadDropzone');
['dragenter', 'dragover'].forEach((evt) => {
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-over');
  });
});
['dragleave', 'drop'].forEach((evt) => {
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-over');
  });
});
dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer && e.dataTransfer.files[0];
  if (file) handleSelectedImageFile(file);
});

document.getElementById('reportDescription').addEventListener('input', (e) => {
  document.getElementById('descCounter').textContent = `${e.target.value.length} / 500`;
});

document.getElementById('useMyLocationForReport').addEventListener('click', () => {
  if (!navigator.geolocation) {
    showToast('Geolocation is not supported in this browser.', 'warning');
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude } = pos.coords;
      setTempReportPin(latitude, longitude, `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);
      map.setView([latitude, longitude], 16);
      showToast('GPS location pinned for your report.', 'success');
    },
    () => {
      showToast('Unable to get GPS location. Click Pick on map to set manually.', 'warning');
    },
    { enableHighAccuracy: true, timeout: 8000 }
  );
});

// Community Reports API, Voting & Map Markers
async function parseApiJson(response) {
  const text = await response.text();
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('<?php') || trimmed.startsWith('<')) {
    const err = new Error('Backend API unavailable');
    err.isStaticBackend = true;
    throw err;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const parseErr = new Error('Invalid JSON response from server');
    parseErr.isStaticBackend = true;
    throw parseErr;
  }
}

function normalizeServerReport(row) {
  return {
    id: Number(row.id),
    type: row.issue_type,
    description: row.description,
    lat: Number(row.latitude),
    lng: Number(row.longitude),
    image: row.image_path || '',
    status: row.status || 'Pending verification',
    confirmCount: Number(row.confirm_count || 0),
    clearCount: Number(row.clear_count || 0),
    adminNote: row.admin_note || '',
    createdAt: row.created_at
  };
}

function getStatusBadgeClass(status) {
  if (status === 'Verified') return 'badge-status--verified';
  if (status === 'Resolved') return 'badge-status--resolved';
  return 'badge-status--pending';
}

function refreshReportMarkers() {
  let openReportId = null;
  for (const [id, existingMarker] of reportMarkerById.entries()) {
    if (existingMarker.isPopupOpen && existingMarker.isPopupOpen()) {
      openReportId = id;
      break;
    }
  }

  reportMarkers.forEach((m) => map.removeLayer(m));
  reportMarkers = [];
  reportMarkerById.clear();

  if (!mapLayers.reports) return;

  reports.forEach((report) => {
    const marker = L.marker([report.lat, report.lng], {
      icon: createReportIcon(report)
    }).addTo(map);

    const safeImg = isSafeImageSrc(report.image)
      ? `<img src="${escapeHtml(report.image)}" alt="Road incident evidence">`
      : '';
    const adminRemark = report.adminNote
      ? `<div class="admin-note-tag"><strong>Official note:</strong> ${escapeHtml(report.adminNote)}</div>`
      : '';

    const popupHtml = `
      <div class="rw-popup">
        <strong>${escapeHtml(report.type)}</strong>
        <div style="margin:4px 0;"><span class="badge-status ${getStatusBadgeClass(report.status)}">${escapeHtml(report.status)}</span></div>
        <div>${escapeHtml(report.description)}</div>
        ${adminRemark}
        <div style="margin-top:5px;color:#64748b;font-size:11px;">
          ${report.confirmCount} confirmed · ${report.clearCount} cleared<br>
          ${escapeHtml(formatTimestamp(report.createdAt))}
        </div>
        ${safeImg}
      </div>
    `;
    marker.bindPopup(popupHtml);
    reportMarkers.push(marker);
    reportMarkerById.set(report.id, marker);
  });

  if (openReportId !== null && reportMarkerById.has(openReportId)) {
    reportMarkerById.get(openReportId).openPopup();
  }

  updateRouteHazardBanner();
}

function focusReportOnMap(report) {
  if (!mapLayers.reports) {
    mapLayers.reports = true;
    document.getElementById('showReports').checked = true;
    refreshReportMarkers();
  }
  map.setView([report.lat, report.lng], Math.max(map.getZoom(), 16));
  const marker = reportMarkerById.get(report.id);
  if (marker) marker.openPopup();
}

async function voteOnReport(reportId, voteType) {
  if (usingLocalReportStore) {
    const target = reports.find((r) => r.id === reportId);
    if (!target) return;
    const prev = myVotes[reportId];
    if (prev === voteType) {
      showToast('You already submitted this feedback.', 'info');
      return;
    }
    if (prev === 'confirm') target.confirmCount = Math.max(0, (target.confirmCount || 0) - 1);
    if (prev === 'clear') target.clearCount = Math.max(0, (target.clearCount || 0) - 1);
    if (voteType === 'confirm') target.confirmCount = (target.confirmCount || 0) + 1;
    if (voteType === 'clear') target.clearCount = (target.clearCount || 0) + 1;
    myVotes[reportId] = voteType;
    saveStoredJson('rwMyVotes', myVotes);
    saveStoredJson('rwReports', reports);
    lastReportsSignature = JSON.stringify(reports);
    renderReports();
    refreshReportMarkers();
    if (!document.getElementById('adminDashboardView').hidden) renderAdminDashboard();
    broadcastLocalSync();
    showToast('Feedback recorded.', 'success');
    return;
  }

  try {
    const resp = await fetch('api/vote_report.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: reportId, vote: voteType, voter_id: voterId })
    });
    const res = await parseApiJson(resp);
    if (!resp.ok || !res.success) {
      throw new Error(res.message || 'Could not record vote.');
    }
    myVotes[reportId] = voteType;
    saveStoredJson('rwMyVotes', myVotes);
    await loadReports();
    broadcastLocalSync();
    showToast('Feedback recorded for admin review.', 'success');
  } catch (err) {
    showToast(err.message, 'warning');
  }
}

async function deleteOwnReport(reportId) {
  const token = ownerTokens[reportId];
  if (!token && !adminToken) {
    showToast('Only the original reporter or an admin can delete this report.', 'error');
    return;
  }

  if (usingLocalReportStore) {
    reports = reports.filter((r) => r.id !== reportId);
    delete ownerTokens[reportId];
    saveStoredJson('rwOwnerTokens', ownerTokens);
    saveStoredJson('rwReports', reports);
    lastReportsSignature = JSON.stringify(reports);
    renderReports();
    refreshReportMarkers();
    if (!document.getElementById('adminDashboardView').hidden) renderAdminDashboard();
    broadcastLocalSync();
    showToast('Your report was deleted.', 'info');
    return;
  }

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (adminToken) headers['X-Admin-Token'] = adminToken;
    const resp = await fetch('api/delete_report.php', {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: reportId, owner_token: token || '' })
    });
    const res = await parseApiJson(resp);
    if (!resp.ok || !res.success) {
      throw new Error(res.message || 'Could not delete report.');
    }
    delete ownerTokens[reportId];
    saveStoredJson('rwOwnerTokens', ownerTokens);
    await loadReports();
    broadcastLocalSync();
    showToast('Report deleted.', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderReports() {
  const statusFilter = document.getElementById('reportStatusFilter').value;
  const typeFilter = document.getElementById('reportTypeFilter').value;

  document.getElementById('reportCountBadge').textContent = String(reports.length);
  document.getElementById('reportCount').textContent = `${reports.length} incident${reports.length === 1 ? '' : 's'}`;

  const filtered = reports.filter((r) => {
    if (statusFilter !== 'all' && r.status !== statusFilter) return false;
    if (typeFilter !== 'all' && r.type !== typeFilter) return false;
    return true;
  });

  const list = document.getElementById('reportsList');
  list.innerHTML = '';

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-well';
    empty.textContent = reports.length
      ? 'No incidents match the selected filters.'
      : 'No incidents reported yet.';
    list.appendChild(empty);
    return;
  }

  filtered.forEach((report) => {
    const card = document.createElement('article');
    card.className = 'report-card';

    const main = document.createElement('div');
    main.className = 'report-card-main';
    main.title = 'Click to view on map';
    main.addEventListener('click', () => focusReportOnMap(report));

    if (isSafeImageSrc(report.image)) {
      const img = document.createElement('img');
      img.className = 'report-thumb';
      img.src = report.image;
      img.alt = `${report.type} photo`;
      img.addEventListener('click', (e) => {
        e.stopPropagation();
        openLightbox(report.image, `${report.type} — ${report.description}`);
      });
      main.appendChild(img);
    } else {
      const placeholder = document.createElement('div');
      placeholder.className = 'report-thumb-placeholder';
      placeholder.textContent = report.type;
      main.appendChild(placeholder);
    }

    const body = document.createElement('div');

    const header = document.createElement('div');
    header.className = 'report-card-header';
    const title = document.createElement('strong');
    title.textContent = report.type;
    const statusPill = document.createElement('span');
    statusPill.className = `badge-status ${getStatusBadgeClass(report.status)}`;
    statusPill.textContent = report.status;
    header.appendChild(title);
    header.appendChild(statusPill);

    const desc = document.createElement('p');
    desc.className = 'report-desc';
    desc.textContent = report.description;

    const meta = document.createElement('div');
    meta.className = 'report-meta';
    meta.textContent = `${formatTimestamp(report.createdAt)} · ${report.lat.toFixed(4)}, ${report.lng.toFixed(4)}`;

    body.appendChild(header);
    body.appendChild(desc);
    if (report.adminNote) {
      const noteEl = document.createElement('div');
      noteEl.className = 'admin-note-tag';
      noteEl.innerHTML = `<strong>Admin note:</strong> ${escapeHtml(report.adminNote)}`;
      body.appendChild(noteEl);
    }
    body.appendChild(meta);
    main.appendChild(body);
    card.appendChild(main);

    const voteBar = document.createElement('div');
    voteBar.className = 'vote-bar';

    const myVote = myVotes[report.id];

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = `vote-chip ${myVote === 'confirm' ? 'voted-confirm' : ''}`;
    confirmBtn.textContent = `Confirm active (${report.confirmCount || 0})`;
    confirmBtn.title = 'Confirm this hazard is still present';
    confirmBtn.addEventListener('click', () => voteOnReport(report.id, 'confirm'));

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = `vote-chip ${myVote === 'clear' ? 'voted-clear' : ''}`;
    clearBtn.textContent = `Vote cleared (${report.clearCount || 0})`;
    clearBtn.title = 'Flag that this road looks clear (reviewed by Admin)';
    clearBtn.addEventListener('click', () => voteOnReport(report.id, 'clear'));

    voteBar.appendChild(confirmBtn);
    voteBar.appendChild(clearBtn);

    if (ownerTokens[report.id]) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-chip btn-chip--danger';
      delBtn.textContent = 'Delete mine';
      delBtn.addEventListener('click', () => deleteOwnReport(report.id));
      voteBar.appendChild(delBtn);
    }

    card.appendChild(voteBar);
    list.appendChild(card);
  });
}

document.getElementById('reportStatusFilter').addEventListener('change', renderReports);
document.getElementById('reportTypeFilter').addEventListener('change', renderReports);

document.getElementById('reportForm').addEventListener('submit', async (event) => {
  event.preventDefault();

  const issueType = document.getElementById('reportType').value;
  const description = document.getElementById('reportDescription').value.trim();
  const locationInput = document.getElementById('reportLocation');
  const lat = Number(locationInput.dataset.lat);
  const lng = Number(locationInput.dataset.lng);

  if (!issueType) {
    showToast('Please select an incident category.', 'warning');
    document.getElementById('reportType').focus();
    return;
  }
  if (!description) {
    showToast('Please describe the road incident.', 'warning');
    document.getElementById('reportDescription').focus();
    return;
  }
  if (!locationInput.dataset.lat || !locationInput.dataset.lng || Number.isNaN(lat) || Number.isNaN(lng)) {
    showToast('Click "Pick on map" or "Use current GPS" to set the location.', 'warning');
    return;
  }

  const submitBtn = document.getElementById('submitReportBtn');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Publishing…';

  const formData = new FormData();
  formData.append('issue_type', issueType);
  formData.append('description', description);
  formData.append('latitude', String(lat));
  formData.append('longitude', String(lng));
  if (preparedImageFile) formData.append('image', preparedImageFile);

  try {
    let savedLocally = usingLocalReportStore;

    if (!usingLocalReportStore) {
      try {
        const resp = await fetch('api/submit_report.php', {
          method: 'POST',
          body: formData
        });
        if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
          usingLocalReportStore = true;
          savedLocally = true;
        } else {
          const result = await parseApiJson(resp);
          if (!resp.ok || !result.success) {
            throw new Error(result.message || 'Report submission failed.');
          }
          if (result.report_id && result.owner_token) {
            ownerTokens[result.report_id] = result.owner_token;
            saveStoredJson('rwOwnerTokens', ownerTokens);
          }
        }
      } catch (apiError) {
        if (apiError && (apiError.isStaticBackend || apiError.name === 'TypeError')) {
          usingLocalReportStore = true;
          savedLocally = true;
        } else {
          throw apiError;
        }
      }
    }

    if (savedLocally) {
      updateStorageBadge(true);
      const id = Date.now();
      const localReport = {
        id,
        type: issueType,
        description,
        lat,
        lng,
        image: preparedImageDataUrl || '',
        status: 'Pending verification',
        confirmCount: 0,
        clearCount: 0,
        adminNote: '',
        createdAt: new Date().toISOString()
      };
      reports.unshift(localReport);
      ownerTokens[id] = 'local_owner';
      saveStoredJson('rwOwnerTokens', ownerTokens);
      if (!saveStoredJson('rwReports', reports)) {
        reports.shift();
        throw new Error('Browser storage is full. Delete older reports or omit the photo.');
      }
      lastReportsSignature = JSON.stringify(reports);
      renderReports();
      refreshReportMarkers();
      if (!document.getElementById('adminDashboardView').hidden) renderAdminDashboard();
      broadcastLocalSync();
    } else {
      await loadReports();
      broadcastLocalSync();
    }

    event.target.reset();
    document.getElementById('descCounter').textContent = '0 / 500';
    locationInput.value = '';
    delete locationInput.dataset.lat;
    delete locationInput.dataset.lng;
    clearSelectedImage();
    clearTempReportPin();

    switchTab('feed');
    if (reports.length) focusReportOnMap(reports[0]);
    showToast(
      savedLocally ? 'Report saved in browser storage!' : 'Road report published! Pending admin verification.',
      'success'
    );
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Publish road report';
  }
});

function broadcastLocalSync() {
  if (syncChannel) {
    try {
      syncChannel.postMessage({ type: 'reports_updated', ts: Date.now() });
    } catch {
      // Ignore closed channel
    }
  }
}

function stopFallbackPolling() {
  if (fallbackPollTimer) {
    clearInterval(fallbackPollTimer);
    fallbackPollTimer = null;
  }
}

function startFallbackPolling() {
  if (fallbackPollTimer) return;
  fallbackPollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      loadReports({ silent: true });
    }
  }, 3000);
}

function startRealtimeSync() {
  if (usingLocalReportStore) {
    stopFallbackPolling();
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    realtimeConnected = false;
    updateStorageBadge(true);
    return;
  }

  if (typeof EventSource === 'undefined') {
    startFallbackPolling();
    return;
  }

  if (eventSource && eventSource.readyState !== EventSource.CLOSED) {
    return;
  }

  eventSource = new EventSource('api/events.php');

  eventSource.addEventListener('connected', () => {
    realtimeConnected = true;
    stopFallbackPolling();
    updateStorageBadge(false);
  });

  eventSource.addEventListener('reports_updated', () => {
    loadReports({ silent: true });
  });

  eventSource.onerror = () => {
    realtimeConnected = false;
    updateStorageBadge(usingLocalReportStore);
    if (eventSource && eventSource.readyState === EventSource.CLOSED) {
      eventSource.close();
      eventSource = null;
    }
    startFallbackPolling();
  };
}

if (syncChannel) {
  syncChannel.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'reports_updated') {
      loadReports({ silent: true });
    }
  });
}

window.addEventListener('storage', (e) => {
  if (e.key === 'rwReports' || e.key === 'rwMyVotes' || e.key === 'rwOwnerTokens') {
    ownerTokens = loadStoredJson('rwOwnerTokens', {});
    myVotes = loadStoredJson('rwMyVotes', {});
    if (usingLocalReportStore) {
      reports = loadStoredJson('rwReports', []);
      lastReportsSignature = JSON.stringify(reports);
      renderReports();
      refreshReportMarkers();
      if (!document.getElementById('adminDashboardView').hidden) renderAdminDashboard();
    } else {
      loadReports({ silent: true });
    }
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    loadReports({ silent: true });
  }
});

window.addEventListener('focus', () => {
  loadReports({ silent: true });
});

window.addEventListener('beforeunload', () => {
  stopFallbackPolling();
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
});

async function loadReports({ silent = false } = {}) {
  if (isFetchingReports) {
    pendingReportRefresh = true;
    return;
  }
  isFetchingReports = true;

  try {
    const resp = await fetch('api/get_reports.php', { cache: 'no-store' });
    if (!resp.ok) {
      throw Object.assign(new Error('Unable to load reports.'), { isStaticBackend: resp.status === 404 });
    }
    const result = await parseApiJson(resp);
    if (!result.success) {
      throw new Error(result.message || 'Failed to load reports.');
    }

    usingLocalReportStore = false;
    updateStorageBadge(false);
    startRealtimeSync();

    const normalized = (result.reports || []).map(normalizeServerReport);
    const nextSignature = JSON.stringify(normalized);
    if (nextSignature === lastReportsSignature) {
      return;
    }

    lastReportsSignature = nextSignature;
    reports = normalized;
    renderReports();
    refreshReportMarkers();
    if (!document.getElementById('adminDashboardView').hidden) {
      renderAdminDashboard();
      loadAdminLogs();
    }
  } catch (err) {
    if (err && (err.isStaticBackend || err.name === 'TypeError')) {
      usingLocalReportStore = true;
      startRealtimeSync();
      const localList = loadStoredJson('rwReports', []);
      const nextSig = JSON.stringify(localList);
      if (nextSig !== lastReportsSignature || !reports.length) {
        lastReportsSignature = nextSig;
        reports = localList;
        renderReports();
        refreshReportMarkers();
        if (!document.getElementById('adminDashboardView').hidden) renderAdminDashboard();
      }
      if (!silent) setMessage('mapMode', 'Browser storage mode');
      return;
    }
    if (!silent) setMessage('mapMode', 'Could not load incidents');
  } finally {
    isFetchingReports = false;
    if (pendingReportRefresh) {
      pendingReportRefresh = false;
      loadReports({ silent: true });
    }
  }
}

// Admin Command Center
function updateAdminHeaderState() {
  const btn = document.getElementById('openAdminBtn');
  const label = document.getElementById('adminBtnLabel');
  if (adminToken) {
    btn.classList.add('authenticated');
    label.textContent = 'Admin Console';
  } else {
    btn.classList.remove('authenticated');
    label.textContent = 'Admin';
  }
}

async function openAdminModal() {
  document.getElementById('adminModal').hidden = false;
  document.getElementById('adminLoginError').hidden = true;

  if (adminToken && !usingLocalReportStore) {
    try {
      const resp = await fetch('api/admin_verify.php', {
        headers: { 'X-Admin-Token': adminToken }
      });
      if (!resp.ok) throw new Error('Expired');
      showAdminDashboard();
      return;
    } catch {
      clearAdminSession();
    }
  } else if (adminToken && usingLocalReportStore) {
    showAdminDashboard();
    return;
  }

  document.getElementById('adminLoginView').hidden = false;
  document.getElementById('adminDashboardView').hidden = true;
  document.getElementById('adminIdInput').focus();
}

function clearAdminSession() {
  adminToken = '';
  adminIdSession = '';
  sessionStorage.removeItem('rwAdminToken');
  sessionStorage.removeItem('rwAdminId');
  updateAdminHeaderState();
}

function showAdminDashboard() {
  document.getElementById('adminLoginView').hidden = true;
  document.getElementById('adminDashboardView').hidden = false;
  document.getElementById('adminSessionLabel').textContent = `Signed in as ${adminIdSession || 'BIN@ADMN_123'}`;
  updateAdminHeaderState();
  renderAdminDashboard();
  loadAdminLogs();
}

document.getElementById('openAdminBtn').addEventListener('click', openAdminModal);
document.getElementById('closeAdminLoginBtn').addEventListener('click', () => {
  document.getElementById('adminModal').hidden = true;
});
document.getElementById('closeAdminDashBtn').addEventListener('click', () => {
  document.getElementById('adminModal').hidden = true;
});
document.getElementById('adminModal').addEventListener('click', (e) => {
  if (e.target.id === 'adminModal') document.getElementById('adminModal').hidden = true;
});

document.getElementById('toggleAdminPw').addEventListener('click', (e) => {
  const input = document.getElementById('adminPasswordInput');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  e.target.textContent = show ? 'Hide' : 'Show';
});

document.getElementById('adminLoginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const adminId = document.getElementById('adminIdInput').value.trim();
  const password = document.getElementById('adminPasswordInput').value;
  const errEl = document.getElementById('adminLoginError');
  errEl.hidden = true;

  const submitBtn = document.getElementById('adminLoginSubmit');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Verifying…';

  try {
    if (usingLocalReportStore) {
      if (adminId !== 'BIN@ADMN_123' || password !== 'Waymark#2026!Admin') {
        throw new Error('Invalid Admin ID or password.');
      }
      adminToken = 'local_admin_session';
      adminIdSession = adminId;
    } else {
      const resp = await fetch('api/admin_login.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ admin_id: adminId, password })
      });
      const res = await parseApiJson(resp);
      if (!resp.ok || !res.success) {
        throw new Error(res.message || 'Authentication failed.');
      }
      adminToken = res.token;
      adminIdSession = res.admin_id;
    }

    sessionStorage.setItem('rwAdminToken', adminToken);
    sessionStorage.setItem('rwAdminId', adminIdSession);
    document.getElementById('adminPasswordInput').value = '';
    showAdminDashboard();
    showToast('Signed in to Waymark Admin Console.', 'success');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Sign in to Admin Console';
  }
});

document.getElementById('adminLogoutBtn').addEventListener('click', async () => {
  if (adminToken && !usingLocalReportStore) {
    try {
      await fetch('api/admin_logout.php', {
        method: 'POST',
        headers: { 'X-Admin-Token': adminToken }
      });
    } catch {
      // Ignore network errors on logout
    }
  }
  clearAdminSession();
  document.getElementById('adminLoginView').hidden = false;
  document.getElementById('adminDashboardView').hidden = true;
  showToast('Signed out of Admin Console.', 'info');
});

document.querySelectorAll('.admin-tab').forEach((tabBtn) => {
  tabBtn.addEventListener('click', () => {
    const target = tabBtn.dataset.adminTab;
    document.querySelectorAll('.admin-tab').forEach((b) => b.classList.toggle('active', b === tabBtn));
    document.getElementById('adminQueuePanel').hidden = target !== 'queue';
    document.getElementById('adminQueueFilters').hidden = target !== 'queue';
    document.getElementById('adminLogsPanel').hidden = target !== 'logs';
    if (target === 'logs') loadAdminLogs();
  });
});

async function adminModerateReport(reportId, updates) {
  if (usingLocalReportStore) {
    const target = reports.find((r) => r.id === reportId);
    if (!target) return;
    Object.assign(target, {
      status: updates.status ?? target.status,
      type: updates.issue_type ?? target.type,
      description: updates.description ?? target.description,
      adminNote: updates.admin_note ?? target.adminNote
    });
    adminDraftEdits.delete(reportId);
    saveStoredJson('rwReports', reports);
    lastReportsSignature = JSON.stringify(reports);
    renderReports();
    refreshReportMarkers();
    renderAdminDashboard();
    broadcastLocalSync();
    showToast(`Report #${reportId} updated.`, 'success');
    return;
  }

  try {
    const resp = await fetch('api/update_report.php', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': adminToken
      },
      body: JSON.stringify({ id: reportId, ...updates })
    });
    const res = await parseApiJson(resp);
    if (resp.status === 401) {
      clearAdminSession();
      openAdminModal();
      throw new Error('Admin session expired. Please sign in again.');
    }
    if (!resp.ok || !res.success) {
      throw new Error(res.message || 'Moderation update failed.');
    }
    adminDraftEdits.delete(reportId);
    await loadReports();
    await loadAdminLogs();
    broadcastLocalSync();
    showToast(res.message, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function adminDeleteReport(reportId) {
  if (usingLocalReportStore) {
    reports = reports.filter((r) => r.id !== reportId);
    adminDraftEdits.delete(reportId);
    saveStoredJson('rwReports', reports);
    lastReportsSignature = JSON.stringify(reports);
    renderReports();
    refreshReportMarkers();
    renderAdminDashboard();
    broadcastLocalSync();
    showToast(`Report #${reportId} deleted.`, 'info');
    return;
  }

  try {
    const resp = await fetch('api/delete_report.php', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': adminToken
      },
      body: JSON.stringify({ id: reportId })
    });
    const res = await parseApiJson(resp);
    if (!resp.ok || !res.success) {
      throw new Error(res.message || 'Delete failed.');
    }
    adminDraftEdits.delete(reportId);
    await loadReports();
    await loadAdminLogs();
    broadcastLocalSync();
    showToast('Report deleted by admin.', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderAdminDashboard() {
  const pending = reports.filter((r) => r.status === 'Pending verification').length;
  const verified = reports.filter((r) => r.status === 'Verified').length;
  const resolved = reports.filter((r) => r.status === 'Resolved').length;
  const totalVotes = reports.reduce((acc, r) => acc + (r.confirmCount || 0) + (r.clearCount || 0), 0);

  document.getElementById('kpiTotal').textContent = String(reports.length);
  document.getElementById('kpiPending').textContent = String(pending);
  document.getElementById('kpiVerified').textContent = String(verified);
  document.getElementById('kpiResolved').textContent = String(resolved);
  document.getElementById('kpiVotes').textContent = String(totalVotes);

  const query = document.getElementById('adminSearchInput').value.trim().toLowerCase();
  const statusFilter = document.getElementById('adminStatusFilter').value;
  const typeFilter = document.getElementById('adminTypeFilter').value;

  const filtered = reports.filter((r) => {
    if (statusFilter !== 'all' && r.status !== statusFilter) return false;
    if (typeFilter !== 'all' && r.type !== typeFilter) return false;
    if (query) {
      const hay = `#${r.id} ${r.type} ${r.description} ${r.adminNote || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const panel = document.getElementById('adminQueuePanel');
  const adminBody = panel.parentElement;
  const savedScrollTop = adminBody ? adminBody.scrollTop : 0;

  let focusSnapshot = null;
  const activeEl = document.activeElement;
  if (activeEl && panel.contains(activeEl) && activeEl.dataset && activeEl.dataset.reportId) {
    focusSnapshot = {
      reportId: activeEl.dataset.reportId,
      field: activeEl.dataset.field,
      selStart: typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null,
      selEnd: typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null
    };
  }

  panel.innerHTML = '';

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-well';
    empty.textContent = reports.length ? 'No reports match the current admin filters.' : 'No incidents in the database yet.';
    panel.appendChild(empty);
    return;
  }

  const CATEGORIES = [
    'Road Construction',
    'Accident',
    'Flooding',
    'Road Closure',
    'Road Repair',
    'Damaged Road',
    'Traffic Obstruction',
    'Other'
  ];

  filtered.forEach((report) => {
    const draft = adminDraftEdits.get(report.id) || {};
    const currentType = draft.issue_type ?? report.type;
    const currentNote = draft.admin_note ?? (report.adminNote || '');

    const row = document.createElement('article');
    row.className = 'admin-item-card';

    if (isSafeImageSrc(report.image)) {
      const img = document.createElement('img');
      img.className = 'admin-item-thumb';
      img.src = report.image;
      img.alt = `Evidence for report #${report.id}`;
      img.addEventListener('click', () => openLightbox(report.image, `Report #${report.id} · ${report.type}`));
      row.appendChild(img);
    } else {
      const ph = document.createElement('div');
      ph.className = 'admin-item-placeholder';
      ph.textContent = 'No photo attached';
      row.appendChild(ph);
    }

    const body = document.createElement('div');

    const top = document.createElement('div');
    top.className = 'admin-item-top';
    top.innerHTML = `
      <div>
        <span class="admin-item-id">#${report.id}</span>
        <strong style="margin-left:6px;">${escapeHtml(report.type)}</strong>
        <span class="badge-status ${getStatusBadgeClass(report.status)}" style="margin-left:6px;">${escapeHtml(report.status)}</span>
      </div>
      <div class="admin-votes-pill" title="Community authenticity votes">
        <span class="v-up">${report.confirmCount || 0} confirmed</span>
        <span>·</span>
        <span class="v-clr">${report.clearCount || 0} cleared</span>
      </div>
    `;

    const desc = document.createElement('p');
    desc.className = 'report-desc';
    desc.textContent = report.description;

    const meta = document.createElement('div');
    meta.className = 'report-meta';
    meta.textContent = `${formatTimestamp(report.createdAt)} · ${report.lat.toFixed(5)}, ${report.lng.toFixed(5)}`;

    const editGrid = document.createElement('div');
    editGrid.className = 'admin-edit-grid';

    const typeSelect = document.createElement('select');
    typeSelect.setAttribute('aria-label', `Category for report ${report.id}`);
    typeSelect.dataset.reportId = String(report.id);
    typeSelect.dataset.field = 'type';
    CATEGORIES.forEach((cat) => {
      const opt = document.createElement('option');
      opt.value = cat;
      opt.textContent = cat;
      if (cat === currentType) opt.selected = true;
      typeSelect.appendChild(opt);
    });
    typeSelect.addEventListener('change', () => {
      const prev = adminDraftEdits.get(report.id) || {};
      adminDraftEdits.set(report.id, { ...prev, issue_type: typeSelect.value });
    });

    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.maxLength = 300;
    noteInput.value = currentNote;
    noteInput.placeholder = 'Official moderator note (visible to drivers)…';
    noteInput.dataset.reportId = String(report.id);
    noteInput.dataset.field = 'note';
    noteInput.addEventListener('input', () => {
      const prev = adminDraftEdits.get(report.id) || {};
      adminDraftEdits.set(report.id, { ...prev, admin_note: noteInput.value });
    });

    editGrid.appendChild(typeSelect);
    editGrid.appendChild(noteInput);

    const actions = document.createElement('div');
    actions.className = 'admin-controls-row';

    const verifyBtn = document.createElement('button');
    verifyBtn.type = 'button';
    verifyBtn.className = 'btn-chip';
    verifyBtn.textContent = 'Verify authentic';
    verifyBtn.addEventListener('click', () => {
      adminModerateReport(report.id, {
        status: 'Verified',
        issue_type: typeSelect.value,
        admin_note: noteInput.value.trim()
      });
    });

    const resolveBtn = document.createElement('button');
    resolveBtn.type = 'button';
    resolveBtn.className = 'btn-chip';
    resolveBtn.textContent = 'Mark resolved';
    resolveBtn.addEventListener('click', () => {
      adminModerateReport(report.id, {
        status: 'Resolved',
        issue_type: typeSelect.value,
        admin_note: noteInput.value.trim()
      });
    });

    const pendingBtn = document.createElement('button');
    pendingBtn.type = 'button';
    pendingBtn.className = 'btn-chip';
    pendingBtn.textContent = 'Set pending';
    pendingBtn.addEventListener('click', () => {
      adminModerateReport(report.id, {
        status: 'Pending verification',
        issue_type: typeSelect.value,
        admin_note: noteInput.value.trim()
      });
    });

    const saveEditBtn = document.createElement('button');
    saveEditBtn.type = 'button';
    saveEditBtn.className = 'btn-chip';
    saveEditBtn.textContent = 'Save note';
    saveEditBtn.addEventListener('click', () => {
      adminModerateReport(report.id, {
        status: report.status,
        issue_type: typeSelect.value,
        admin_note: noteInput.value.trim()
      });
    });

    const mapBtn = document.createElement('button');
    mapBtn.type = 'button';
    mapBtn.className = 'btn-chip';
    mapBtn.textContent = 'Locate';
    mapBtn.addEventListener('click', () => {
      document.getElementById('adminModal').hidden = true;
      focusReportOnMap(report);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-chip btn-chip--danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => adminDeleteReport(report.id));

    actions.append(verifyBtn, resolveBtn, pendingBtn, saveEditBtn, mapBtn, delBtn);
    body.append(top, desc, meta, editGrid, actions);
    row.appendChild(body);
    panel.appendChild(row);
  });

  if (adminBody) adminBody.scrollTop = savedScrollTop;
  if (focusSnapshot) {
    const targetInput = panel.querySelector(
      `[data-report-id="${focusSnapshot.reportId}"][data-field="${focusSnapshot.field}"]`
    );
    if (targetInput) {
      targetInput.focus();
      if (focusSnapshot.selStart !== null && typeof targetInput.setSelectionRange === 'function') {
        targetInput.setSelectionRange(focusSnapshot.selStart, focusSnapshot.selEnd);
      }
    }
  }
}

async function loadAdminLogs() {
  const logsPanel = document.getElementById('adminLogsPanel');
  if (usingLocalReportStore) {
    logsPanel.innerHTML = '<div class="empty-well">Audit logs are stored on the server database when running server.py or PHP/MySQL.</div>';
    return;
  }
  if (!adminToken) return;
  try {
    const resp = await fetch('api/admin_logs.php', {
      headers: { 'X-Admin-Token': adminToken }
    });
    const res = await parseApiJson(resp);
    if (!resp.ok || !res.success) return;

    logsPanel.innerHTML = '';
    if (!res.logs.length) {
      logsPanel.innerHTML = '<div class="empty-well">No admin activity recorded yet.</div>';
      return;
    }
    res.logs.forEach((log) => {
      const el = document.createElement('div');
      el.className = 'admin-log-row';
      const targetTag = log.report_id ? ` #${log.report_id}` : '';
      el.innerHTML = `
        <div>
          <span class="admin-log-action">${escapeHtml(log.action)}${targetTag}</span>
          <span style="margin-left:8px;">${escapeHtml(log.details || '')}</span>
        </div>
        <span class="report-meta">${escapeHtml(log.admin_id)} · ${escapeHtml(formatTimestamp(log.created_at))}</span>
      `;
      logsPanel.appendChild(el);
    });
  } catch {
    // Ignore transient log fetch failure
  }
}

document.getElementById('adminSearchInput').addEventListener('input', renderAdminDashboard);
document.getElementById('adminStatusFilter').addEventListener('change', renderAdminDashboard);
document.getElementById('adminTypeFilter').addEventListener('change', renderAdminDashboard);
document.getElementById('adminRefreshBtn').addEventListener('click', loadReports);

document.getElementById('adminClearResolvedBtn').addEventListener('click', async () => {
  const resolvedList = reports.filter((r) => r.status === 'Resolved');
  if (!resolvedList.length) {
    showToast('No resolved reports to purge.', 'info');
    return;
  }
  for (const r of resolvedList) {
    await adminDeleteReport(r.id);
  }
  showToast(`Purged ${resolvedList.length} resolved report(s).`, 'success');
});

document.getElementById('adminExportCsvBtn').addEventListener('click', () => {
  if (!reports.length) {
    showToast('No reports available to export.', 'warning');
    return;
  }
  const csvCell = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
  const headers = ['ID', 'Category', 'Status', 'Description', 'Latitude', 'Longitude', 'Confirmed', 'Cleared', 'AdminNote', 'CreatedAt'];
  const lines = [headers.join(',')];
  reports.forEach((r) => {
    lines.push([
      r.id,
      r.type,
      r.status,
      r.description,
      r.lat,
      r.lng,
      r.confirmCount || 0,
      r.clearCount || 0,
      r.adminNote || '',
      r.createdAt
    ].map(csvCell).join(','));
  });
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `waymark-reports-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
  showToast('Exported reports CSV.', 'success');
});

// Map Toolbar Controls
document.getElementById('locateMeBtn').addEventListener('click', () => {
  if (!navigator.geolocation) {
    showToast('Geolocation is not supported in this browser.', 'warning');
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      map.setView([pos.coords.latitude, pos.coords.longitude], 15);
      showToast('Map centered on your location.', 'info');
    },
    () => showToast('Location permission denied or unavailable.', 'warning'),
    { enableHighAccuracy: true, timeout: 8000 }
  );
});

document.getElementById('layersButton').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = document.getElementById('layersMenu');
  menu.hidden = !menu.hidden;
  document.getElementById('layersButton').setAttribute('aria-expanded', String(!menu.hidden));
});

document.addEventListener('click', (e) => {
  const menu = document.getElementById('layersMenu');
  const btn = document.getElementById('layersButton');
  if (!menu.hidden && !menu.contains(e.target) && e.target !== btn) {
    menu.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
  }
});

[
  ['showRoute', 'route'],
  ['showStart', 'start'],
  ['showEnd', 'end'],
  ['showReports', 'reports']
].forEach(([checkboxId, layerKey]) => {
  document.getElementById(checkboxId).addEventListener('change', (e) => {
    mapLayers[layerKey] = e.target.checked;
    if (layerKey === 'route' && routeLayer) {
      if (e.target.checked) routeLayer.addTo(map);
      else map.removeLayer(routeLayer);
    }
    if (layerKey === 'start' || layerKey === 'end') updateRouteMarkers();
    if (layerKey === 'reports') refreshReportMarkers();
  });
});

document.querySelectorAll('.basemap-opt').forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextKey = btn.dataset.basemap;
    if (!BASEMAPS[nextKey] || nextKey === activeBasemapKey) return;
    map.removeLayer(BASEMAPS[activeBasemapKey]);
    activeBasemapKey = nextKey;
    BASEMAPS[activeBasemapKey].addTo(map);
    document.querySelectorAll('.basemap-opt').forEach((b) => {
      b.classList.toggle('active', b.dataset.basemap === nextKey);
    });
  });
});

document.getElementById('resetMap').addEventListener('click', () => {
  map.setView(DEFAULT_CENTER, DEFAULT_ZOOM);
  setMessage('mapMode', 'View reset');
});

// Guide Modal
document.getElementById('openGuideBtn').addEventListener('click', () => {
  document.getElementById('guideModal').hidden = false;
});
document.getElementById('closeGuideBtn').addEventListener('click', () => {
  document.getElementById('guideModal').hidden = true;
});
document.getElementById('closeGuideConfirm').addEventListener('click', () => {
  document.getElementById('guideModal').hidden = true;
});
document.getElementById('guideModal').addEventListener('click', (e) => {
  if (e.target.id === 'guideModal') document.getElementById('guideModal').hidden = true;
});

// Interactive Routing Algorithm Lab (Sample Network + Live Selected Route)
function roundWeight(val) {
  return Math.max(0.5, Math.round(val * 10) / 10);
}

function shortPlaceLabel(name, fallback) {
  const raw = String(name || '').split(',')[0].trim();
  if (!raw) return fallback;
  return raw.length > 13 ? raw.slice(0, 12) + '…' : raw;
}

function findClosestCoordIndex(coords, targetLat, targetLng) {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const d = haversineMeters(coords[i][0], coords[i][1], targetLat, targetLng);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function extractRouteSegments(osrmRoute, fallbackPrefix) {
  const coords = (osrmRoute.geometry && osrmRoute.geometry.coordinates || []).map((c) => [c[1], c[0]]);
  const totalMin = Math.max(1.5, (osrmRoute.duration || 180) / 60);
  if (coords.length < 3) {
    const segMin = roundWeight(totalMin / 3);
    return {
      cp1: { name: `${fallbackPrefix} 1`, coord: coords[0] || DEFAULT_CENTER },
      cp2: { name: `${fallbackPrefix} 2`, coord: coords[coords.length - 1] || DEFAULT_CENTER },
      segs: [
        { w: segMin, coords },
        { w: segMin, coords },
        { w: segMin, coords }
      ]
    };
  }

  const steps = (osrmRoute.legs || []).flatMap((leg) => leg.steps || []);
  let idx1 = Math.max(1, Math.floor(coords.length / 3));
  let idx2 = Math.max(idx1 + 1, Math.floor((coords.length * 2) / 3));
  let name1 = `${fallbackPrefix} 1`;
  let name2 = `${fallbackPrefix} 2`;
  let dur1 = totalMin / 3;
  let dur2 = totalMin / 3;
  let dur3 = totalMin / 3;

  if (steps.length >= 3) {
    let elapsed = 0;
    let picked1 = null;
    let picked2 = null;
    for (const s of steps) {
      elapsed += (s.duration || 0) / 60;
      if (!picked1 && elapsed >= totalMin / 3 && s.maneuver && s.maneuver.location) {
        picked1 = { step: s, atMin: elapsed };
      } else if (picked1 && !picked2 && elapsed >= (totalMin * 2) / 3 && s.maneuver && s.maneuver.location) {
        picked2 = { step: s, atMin: elapsed };
        break;
      }
    }
    if (picked1 && picked2) {
      const i1 = findClosestCoordIndex(coords, picked1.step.maneuver.location[1], picked1.step.maneuver.location[0]);
      const i2 = findClosestCoordIndex(coords, picked2.step.maneuver.location[1], picked2.step.maneuver.location[0]);
      if (i1 > 0 && i2 > i1 && i2 < coords.length - 1) {
        idx1 = i1;
        idx2 = i2;
        dur1 = picked1.atMin;
        dur2 = Math.max(0.5, picked2.atMin - picked1.atMin);
        dur3 = Math.max(0.5, totalMin - picked2.atMin);
      }
      if (picked1.step.name) name1 = shortPlaceLabel(picked1.step.name, name1);
      if (picked2.step.name) name2 = shortPlaceLabel(picked2.step.name, name2);
    }
  }

  return {
    cp1: { name: name1, coord: coords[idx1] },
    cp2: { name: name2, coord: coords[idx2] },
    segs: [
      { w: roundWeight(dur1), coords: coords.slice(0, idx1 + 1) },
      { w: roundWeight(dur2), coords: coords.slice(idx1, idx2 + 1) },
      { w: roundWeight(dur3), coords: coords.slice(idx2) }
    ]
  };
}

function inspectSegmentIncidents(segCoords, avoidIncidents) {
  if (!avoidIncidents || !segCoords || !segCoords.length || !reports.length) {
    return { penalty: 0, incidentType: '' };
  }
  const active = reports.filter((r) => r.status !== 'Resolved');
  const stride = Math.max(1, Math.floor(segCoords.length / 40));
  let maxPenalty = 0;
  let worstType = '';

  for (const rep of active) {
    let hit = false;
    for (let i = 0; i < segCoords.length; i += stride) {
      if (haversineMeters(rep.lat, rep.lng, segCoords[i][0], segCoords[i][1]) <= 300) {
        hit = true;
        break;
      }
    }
    if (!hit) continue;
    const isSevere = rep.status === 'Verified' && (rep.type === 'Accident' || rep.type === 'Road Closure');
    const penalty = isSevere ? 20 : 8;
    if (penalty > maxPenalty) {
      maxPenalty = penalty;
      worstType = rep.type;
    }
  }
  return { penalty: maxPenalty, incidentType: worstType };
}

function buildSelectedRouteGraph() {
  if (!currentRouteData || !currentRouteData.routes || !currentRouteData.routes.length) {
    return null;
  }

  const avoidIncidents = document.getElementById('graphAvoidIncidents').checked;
  const primary = extractRouteSegments(currentRouteData.routes[0], 'Main');
  const hasAlt = currentRouteData.routes.length > 1;
  const alt = hasAlt ? extractRouteSegments(currentRouteData.routes[1], 'Alt') : null;

  const nodes = [
    { id: 'A', name: shortPlaceLabel(currentRouteData.startName, 'Origin'), x: 58, y: 130 },
    { id: 'B', name: primary.cp1.name, x: 205, y: 55 },
    { id: 'C', name: alt ? alt.cp1.name : 'Detour 1', x: 205, y: 205 },
    { id: 'D', name: primary.cp2.name, x: 385, y: 55 },
    { id: 'E', name: alt ? alt.cp2.name : 'Detour 2', x: 385, y: 205 },
    { id: 'F', name: shortPlaceLabel(currentRouteData.endName, 'Dest'), x: 542, y: 130 }
  ];

  const makeEdge = (a, b, baseW, segCoords) => {
    const info = inspectSegmentIncidents(segCoords, avoidIncidents);
    return {
      a,
      b,
      baseW,
      penalty: info.penalty,
      incidentType: info.incidentType,
      w: roundWeight(baseW + info.penalty)
    };
  };

  const edges = [
    makeEdge('A', 'B', primary.segs[0].w, primary.segs[0].coords),
    makeEdge('B', 'D', primary.segs[1].w, primary.segs[1].coords),
    makeEdge('D', 'F', primary.segs[2].w, primary.segs[2].coords)
  ];

  if (alt) {
    edges.push(
      makeEdge('A', 'C', alt.segs[0].w, alt.segs[0].coords),
      makeEdge('C', 'E', alt.segs[1].w, alt.segs[1].coords),
      makeEdge('E', 'F', alt.segs[2].w, alt.segs[2].coords)
    );
    const link1Min = roundWeight((haversineMeters(primary.cp1.coord[0], primary.cp1.coord[1], alt.cp1.coord[0], alt.cp1.coord[1]) / 1000 / 30) * 60);
    const link2Min = roundWeight((haversineMeters(primary.cp2.coord[0], primary.cp2.coord[1], alt.cp2.coord[0], alt.cp2.coord[1]) / 1000 / 30) * 60);
    edges.push({ a: 'B', b: 'C', baseW: link1Min, penalty: 0, incidentType: '', w: link1Min });
    edges.push({ a: 'D', b: 'E', baseW: link2Min, penalty: 0, incidentType: '', w: link2Min });
  } else {
    // Estimated local parallel detour around primary checkpoints
    const d0 = roundWeight(primary.segs[0].w * 1.35);
    const d1 = roundWeight(primary.segs[1].w * 1.4);
    const d2 = roundWeight(primary.segs[2].w * 1.35);
    const cross = roundWeight(Math.max(1.5, primary.segs[1].w * 0.45));
    edges.push(
      { a: 'A', b: 'C', baseW: d0, penalty: 0, incidentType: '', w: d0 },
      { a: 'C', b: 'E', baseW: d1, penalty: 0, incidentType: '', w: d1 },
      { a: 'E', b: 'F', baseW: d2, penalty: 0, incidentType: '', w: d2 },
      { a: 'B', b: 'C', baseW: cross, penalty: 0, incidentType: '', w: cross },
      { a: 'D', b: 'E', baseW: cross, penalty: 0, incidentType: '', w: cross }
    );
  }

  return { nodes, edges, isRouteMode: true, hasAlt, unit: 'm' };
}

function populateGraphSelectors() {
  const startSel = document.getElementById('graphStartSelect');
  const endSel = document.getElementById('graphEndSelect');
  const blockSel = document.getElementById('graphBlockedEdge');

  const prevStart = startSel.value || 'A';
  const prevEnd = endSel.value || 'F';
  const prevBlocked = blockSel.value || '';

  startSel.innerHTML = '';
  endSel.innerHTML = '';

  activeGraph.nodes.forEach((n) => {
    const opt1 = document.createElement('option');
    opt1.value = n.id;
    opt1.textContent = `${n.id} — ${n.name}`;
    startSel.appendChild(opt1);

    const opt2 = document.createElement('option');
    opt2.value = n.id;
    opt2.textContent = `${n.id} — ${n.name}`;
    endSel.appendChild(opt2);
  });

  startSel.value = activeGraph.nodes.some((n) => n.id === prevStart) ? prevStart : 'A';
  endSel.value = activeGraph.nodes.some((n) => n.id === prevEnd) ? prevEnd : 'F';

  blockSel.innerHTML = '<option value="">None — all segments open</option>';
  activeGraph.edges.forEach((e) => {
    const opt = document.createElement('option');
    const key = `${e.a}-${e.b}`;
    opt.value = key;
    const na = getGraphNode(e.a);
    const nb = getGraphNode(e.b);
    opt.textContent = `Block ${e.a} ↔ ${e.b} (${na ? na.name : e.a}–${nb ? nb.name : e.b}, ${e.w}${activeGraph.unit})`;
    blockSel.appendChild(opt);
  });
  if ([...blockSel.options].some((o) => o.value === prevBlocked)) {
    blockSel.value = prevBlocked;
  }
}

function setGraphSourceMode(mode) {
  graphSourceMode = mode;
  document.getElementById('graphModeRoute').classList.toggle('active', mode === 'route');
  document.getElementById('graphModeSample').classList.toggle('active', mode === 'sample');
  syncActiveGraph();
}

function syncActiveGraph() {
  clearInterval(graphAnimTimer);
  const infoEl = document.getElementById('graphModeInfo');
  const runBtn = document.getElementById('runAlgorithm');

  if (graphSourceMode === 'route') {
    const routeGraph = buildSelectedRouteGraph();
    if (!routeGraph) {
      activeGraph = { nodes: SAMPLE_GRAPH_NODES, edges: SAMPLE_GRAPH_EDGES, isRouteMode: false, unit: '' };
      populateGraphSelectors();
      drawGraph();
      runBtn.disabled = true;
      infoEl.textContent = 'No active driving route yet. Calculate a route in Directions first, or switch to Sample Network.';
      setMessage('algorithmMessage', 'Waiting for a route in the Directions tab.', 'neutral');
      return;
    }
    activeGraph = routeGraph;
    runBtn.disabled = false;
    const incidentEdges = activeGraph.edges.filter((e) => e.penalty > 0).length;
    const branchDesc = activeGraph.hasAlt ? 'OSRM primary + alternative routes' : 'OSRM route + local detour branch';
    infoEl.textContent = `Live route graph (${branchDesc}, weights in minutes${incidentEdges ? `, ${incidentEdges} incident penalty active` : ''}).`;
  } else {
    activeGraph = { nodes: SAMPLE_GRAPH_NODES, edges: SAMPLE_GRAPH_EDGES, isRouteMode: false, unit: '' };
    runBtn.disabled = false;
    infoEl.textContent = 'Viewing the 6-node sample road network. Switch to Selected Route after calculating a trip.';
  }

  populateGraphSelectors();
  const blockedEdge = document.getElementById('graphBlockedEdge').value;
  drawGraph({ blockedEdge });

  // Automatically compute & highlight current Dijkstra path in Selected Route mode for instant clarity
  if (graphSourceMode === 'route') {
    const result = runDijkstraDemo(
      document.getElementById('graphStartSelect').value,
      document.getElementById('graphEndSelect').value,
      blockedEdge
    );
    if (result) {
      drawGraph({ activePath: result.path, visitedNodes: result.visited, blockedEdge });
      const incidentNote = activeGraph.edges.some((e) => e.penalty > 0)
        ? ' Active road reports added delay penalties to affected segments.'
        : '';
      setMessage(
        'algorithmMessage',
        `Live Dijkstra optimal path: ${result.path.join(' → ')} (${result.distance} min).${incidentNote}`,
        'info'
      );
    }
  }
}

function getGraphNode(id) {
  return activeGraph.nodes.find((n) => n.id === id);
}

function isEdgeBlocked(edge, blockedKey) {
  if (!blockedKey) return false;
  const [x, y] = blockedKey.split('-');
  return (edge.a === x && edge.b === y) || (edge.a === y && edge.b === x);
}

function drawGraph({ activePath = null, visitedNodes = [], currentNode = null, blockedEdge = '' } = {}) {
  const svg = document.getElementById('graphView');
  let html = '';

  activeGraph.edges.forEach((edge) => {
    const a = getGraphNode(edge.a);
    const b = getGraphNode(edge.b);
    if (!a || !b) return;
    const blocked = isEdgeBlocked(edge, blockedEdge);
    const hasIncident = !blocked && (edge.penalty || 0) > 0;
    let active = false;
    if (activePath && !blocked) {
      for (let i = 0; i < activePath.length - 1; i++) {
        if (
          (activePath[i] === edge.a && activePath[i + 1] === edge.b) ||
          (activePath[i] === edge.b && activePath[i + 1] === edge.a)
        ) {
          active = true;
          break;
        }
      }
    }
    const cls = blocked ? 'blocked' : active ? 'active' : hasIncident ? 'incident' : '';
    html += `<line class="graph-edge ${cls}" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}"/>`;
    const unit = activeGraph.unit || '';
    const weightLabel = blocked
      ? '✕'
      : hasIncident
        ? `⚠ ${edge.w}${unit}`
        : `${edge.w}${unit}`;
    html += `<text class="graph-weight" x="${(a.x + b.x) / 2}" y="${(a.y + b.y) / 2 - 9}">${escapeHtml(weightLabel)}</text>`;
  });

  activeGraph.nodes.forEach((node) => {
    const isPath = Boolean(activePath && activePath.includes(node.id));
    const isCurrent = currentNode === node.id;
    const isVisited = visitedNodes.includes(node.id);
    const cls = isPath ? 'path' : isCurrent ? 'current' : isVisited ? 'visited' : '';
    html += `<circle class="graph-node ${cls}" cx="${node.x}" cy="${node.y}" r="16"/>`;
    html += `<text class="graph-label" x="${node.x}" y="${node.y + 4}">${escapeHtml(node.id)}</text>`;
    html += `<text class="graph-label" x="${node.x}" y="${node.y + 34}">${escapeHtml(node.name)}</text>`;
  });

  svg.innerHTML = html;
}

function getActiveGraphEdges(blockedEdge) {
  return activeGraph.edges.filter((e) => !isEdgeBlocked(e, blockedEdge));
}

function runUnweightedSearch(type, startId, endId, blockedEdge) {
  const edges = getActiveGraphEdges(blockedEdge);
  const frontier = [startId];
  const visited = [];
  const previous = {};

  while (frontier.length) {
    const current = type === 'dfs' ? frontier.pop() : frontier.shift();
    if (visited.includes(current)) continue;
    visited.push(current);
    if (current === endId) break;

    const neighbors = [];
    edges.forEach((e) => {
      if (e.a === current) neighbors.push(e.b);
      if (e.b === current) neighbors.push(e.a);
    });
    if (type === 'dfs') neighbors.reverse();

    neighbors.forEach((nextId) => {
      if (visited.includes(nextId)) return;
      if (type === 'bfs' && frontier.includes(nextId)) return;
      previous[nextId] = current;
      frontier.push(nextId);
    });
  }

  if (!visited.includes(endId)) return null;
  const path = [];
  let cursor = endId;
  while (cursor) {
    path.unshift(cursor);
    if (cursor === startId) break;
    cursor = previous[cursor];
  }

  let totalWeight = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const edge = edges.find(
      (e) => (e.a === path[i] && e.b === path[i + 1]) || (e.b === path[i] && e.a === path[i + 1])
    );
    if (edge) totalWeight += edge.w;
  }

  return { path, visited, distance: Math.round(totalWeight * 10) / 10 };
}

function runDijkstraDemo(startId, endId, blockedEdge) {
  const edges = getActiveGraphEdges(blockedEdge);
  const dist = {};
  const prev = {};
  const remaining = activeGraph.nodes.map((n) => n.id);
  const visited = [];
  activeGraph.nodes.forEach((n) => {
    dist[n.id] = n.id === startId ? 0 : Infinity;
  });

  while (remaining.length) {
    remaining.sort((a, b) => dist[a] - dist[b]);
    const u = remaining.shift();
    if (dist[u] === Infinity) break;
    visited.push(u);
    if (u === endId) break;

    edges.forEach((e) => {
      const v = e.a === u ? e.b : e.b === u ? e.a : null;
      if (v && remaining.includes(v) && dist[u] + e.w < dist[v]) {
        dist[v] = dist[u] + e.w;
        prev[v] = u;
      }
    });
  }

  if (dist[endId] === Infinity) return null;
  const path = [];
  let cursor = endId;
  while (cursor) {
    path.unshift(cursor);
    if (cursor === startId) break;
    cursor = prev[cursor];
  }
  return { path, visited, distance: Math.round(dist[endId] * 10) / 10 };
}

document.getElementById('graphModeRoute').addEventListener('click', () => setGraphSourceMode('route'));
document.getElementById('graphModeSample').addEventListener('click', () => setGraphSourceMode('sample'));
document.getElementById('graphAvoidIncidents').addEventListener('change', syncActiveGraph);

document.getElementById('graphBlockedEdge').addEventListener('change', (e) => {
  clearInterval(graphAnimTimer);
  drawGraph({ blockedEdge: e.target.value });
});

document.getElementById('runAlgorithm').addEventListener('click', () => {
  clearInterval(graphAnimTimer);
  const startId = document.getElementById('graphStartSelect').value;
  const endId = document.getElementById('graphEndSelect').value;
  const blockedEdge = document.getElementById('graphBlockedEdge').value;
  const type = document.getElementById('algorithmSelect').value;

  if (startId === endId) {
    drawGraph({ activePath: [startId], visitedNodes: [startId], blockedEdge });
    setMessage('algorithmMessage', `Start and target are both ${startId} (cost: 0).`, 'info');
    return;
  }

  const result = type === 'dijkstra'
    ? runDijkstraDemo(startId, endId, blockedEdge)
    : runUnweightedSearch(type, startId, endId, blockedEdge);

  if (!result) {
    drawGraph({ blockedEdge });
    setMessage('algorithmMessage', `No open path from ${startId} to ${endId} with the selected segment blocked.`, 'warn');
    return;
  }

  let stepIdx = 0;
  setMessage('algorithmMessage', `Tracing ${type.toUpperCase()} from ${startId} to ${endId}…`, 'info');

  graphAnimTimer = setInterval(() => {
    if (stepIdx < result.visited.length) {
      const visitedSoFar = result.visited.slice(0, stepIdx + 1);
      drawGraph({
        visitedNodes: visitedSoFar,
        currentNode: result.visited[stepIdx],
        blockedEdge
      });
      stepIdx += 1;
      return;
    }

    clearInterval(graphAnimTimer);
    drawGraph({
      activePath: result.path,
      visitedNodes: result.visited,
      blockedEdge
    });

    const unitSuffix = activeGraph.unit ? ' min' : '';
    const note =
      type === 'dijkstra'
        ? `Optimal lowest weight: ${result.distance}${unitSuffix}.`
        : `Total weight: ${result.distance}${unitSuffix} (unweighted search ignores edge weights).`;
    setMessage(
      'algorithmMessage',
      `${type.toUpperCase()} visited: ${result.visited.join(' → ')}. Path: ${result.path.join(' → ')}. ${note}`,
      'info'
    );
  }, 340);
});

// Resize & Startup
window.addEventListener('resize', () => map.invalidateSize());

updateAdminHeaderState();
syncActiveGraph();
updateRouteMarkers();
renderTrips();
loadReports();
setTimeout(() => map.invalidateSize(), 150);
