import { joinRoom } from "https://esm.sh/trystero@0.26.0/torrent";

// =========================================================================
// 1. FALLBACK & DYNAMIC ALL-INDIA RAILWAY STATIONS LOADER (DATAMEET GEOJSON)
// =========================================================================
const STATIONS_CACHE_KEY = "neardear_all_india_stations_v1";
const STATIONS_GEOJSON_URL = "https://cdn.jsdelivr.net/gh/datameet/railways@master/stations.json";

const FALLBACK_STATIONS = [
  { code: "PUNE", name: "Pune Junction", lat: 18.5289, lng: 73.8744 },
  { code: "SVJR", name: "Shivajinagar", lat: 18.5322, lng: 73.8453 },
  { code: "LNL",  name: "Lonavala", lat: 18.7485, lng: 73.4072 },
  { code: "KJT",  name: "Karjat Junction", lat: 18.9107, lng: 73.3208 },
  { code: "KYN",  name: "Kalyan Junction", lat: 19.2356, lng: 73.1305 },
  { code: "DR",   name: "Dadar Central", lat: 19.0185, lng: 72.8432 },
  { code: "CSMT", name: "CSMT Mumbai", lat: 18.9398, lng: 72.8355 },
  { code: "SC",   name: "Secunderabad Junction", lat: 17.4344, lng: 78.5013 },
  { code: "VSKP", name: "Visakhapatnam Junction", lat: 17.7219, lng: 83.2896 },
  { code: "BAM",  name: "Brahmapur", lat: 19.3075, lng: 84.7963 },
  { code: "BBS",  name: "Bhubaneswar", lat: 20.2665, lng: 85.8433 }
];

let STATIONS = [...FALLBACK_STATIONS];

async function loadAllIndiaStations() {
  const cached = localStorage.getItem(STATIONS_CACHE_KEY);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length > 500) {
        STATIONS = parsed;
        renderVisibleStationGeofences();
        return;
      }
    } catch (_) {}
  }

  try {
    const res = await fetch(STATIONS_GEOJSON_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const geojson = await res.json();

    const parsedStations = [];
    const features = geojson.features || [];

    for (const f of features) {
      if (!f.geometry || !Array.isArray(f.geometry.coordinates)) continue;
      const [lng, lat] = f.geometry.coordinates;
      const props = f.properties || {};
      const code = (props.code || props.station_code || "").trim().toUpperCase();
      const name = (props.name || props.station_name || code).trim();

      if (code && Number.isFinite(lat) && Number.isFinite(lng)) {
        parsedStations.push({ code, name, lat, lng });
      }
    }

    if (parsedStations.length > 500) {
      STATIONS = parsedStations;
      try {
        localStorage.setItem(STATIONS_CACHE_KEY, JSON.stringify(parsedStations));
      } catch (_) {}
      renderVisibleStationGeofences();
      showToast(`Loaded ${STATIONS.length.toLocaleString()} railway stations`);
    }
  } catch (err) {
    console.warn("Using fallback station corridor:", err);
  }
}

const MODE_LABELS = {
  auto:  "Auto",
  train: "Train",
  bus:   "Bus",
  bike:  "Bike",
  car:   "Car",
  walk:  "Walk"
};

// =========================================================================
// 2. PERSISTENT LOCAL STATE (Survives Reloads & Offline Tunnels)
// =========================================================================
const STORAGE_KEY = "neardear_session_v1";
const LOGS_KEY = "neardear_eod_logs_v1";
const BUFFER_KEY = "neardear_offline_buffer_v1";

let session = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
let eodLogs = JSON.parse(localStorage.getItem(LOGS_KEY) || "[]");
let offlineBuffer = JSON.parse(localStorage.getItem(BUFFER_KEY) || "[]");

let selectedMode = "auto";
let watchId = null;
let wakeLock = null;
let lastAnnouncedStation = null;

let p2pRoom = null;
let sendLocation = null;
let sendBufferBatch = null;
const liveMembers = {};
const friendMarkers = {};
let latestOwnPoint = null;
let eodPolyline = null;
let scrubberMarker = null;

// =========================================================================
// 3. INITIALIZE LEAFLET MAP & VIEWPORT GEOFENCE RENDERING
// =========================================================================
const tileLayers = {
  light: L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png", { attribution: "&copy; OpenStreetMap &copy; CARTO" }),
  street: L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { attribution: "&copy; OpenStreetMap" }),
  dark: L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", { attribution: "&copy; OpenStreetMap &copy; CARTO" })
};

const map = L.map("map", { zoomControl: true }).setView([18.5289, 73.8744], 12);
tileLayers.light.addTo(map);

const stationGeofenceLayer = L.layerGroup().addTo(map);

function renderVisibleStationGeofences() {
  stationGeofenceLayer.clearLayers();
  if (map.getZoom() < 9) return;

  const bounds = map.getBounds().pad(0.15);
  let count = 0;

  for (const st of STATIONS) {
    if (bounds.contains([st.lat, st.lng])) {
      L.circle([st.lat, st.lng], {
        radius: 500,
        color: "#1D4ED8",
        weight: 1,
        fillOpacity: 0.05
      })
        .addTo(stationGeofenceLayer)
        .bindPopup(`<strong>${st.name} (${st.code})</strong><br/>500m Arrival Geofence`);

      count++;
      if (count >= 120) break;
    }
  }
}

map.on("moveend", renderVisibleStationGeofences);

document.getElementById("mapStyleSelect").addEventListener("change", (e) => {
  Object.values(tileLayers).forEach(layer => map.removeLayer(layer));
  tileLayers[e.target.value].addTo(map);
});

// =========================================================================
// 4. HAVERSINE, NEAREST-STATION SEARCH & ARRIVAL ALERTS
// =========================================================================
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function findNearestStation(lat, lng) {
  let nearest = STATIONS[0];
  let minDist = Infinity;

  for (let i = 0; i < STATIONS.length; i++) {
    const st = STATIONS[i];
    if (Math.abs(st.lat - lat) > 0.5 || Math.abs(st.lng - lng) > 0.5) continue;
    const d = haversineMeters(lat, lng, st.lat, st.lng);
    if (d < minDist) {
      minDist = d;
      nearest = st;
    }
  }

  if (minDist === Infinity) {
    for (let i = 0; i < STATIONS.length; i++) {
      const st = STATIONS[i];
      const d = haversineMeters(lat, lng, st.lat, st.lng);
      if (d < minDist) {
        minDist = d;
        nearest = st;
      }
    }
  }

  return { station: nearest, distanceMeters: minDist };
}

function detectTravelMode(manualMode, speedKmh, nearestDistMeters) {
  if (manualMode && manualMode !== "auto") return manualMode;
  if (speedKmh < 6) return "walk";
  if (speedKmh > 65 && nearestDistMeters < 1500) return "train";
  if (speedKmh >= 45) return "car";
  if (speedKmh >= 20) return "bike";
  return "bus";
}

function showToast(msg) {
  const stack = document.getElementById("toastStack");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 5000);
}

function triggerArrivalAlert(friendName, station, modeKey) {
  const modeName = MODE_LABELS[modeKey] || "Train";
  const msg = `${friendName} (${modeName}) arrived at ${station.name} (${station.code})`;
  showToast(msg);

  const feed = document.getElementById("arrivalFeed");
  if (feed.querySelector(".empty-msg")) feed.innerHTML = "";
  const item = document.createElement("div");
  item.className = "list-card";
  item.innerHTML = `<strong>${msg}</strong><div class="meta-line">${new Date().toLocaleTimeString()}</div>`;
  feed.prepend(item);

  if ("Notification" in window && Notification.permission === "granted") {
    new Notification("Near Dear Map — Station Arrival", { body: msg });
  }
}

// =========================================================================
// 5. SERVERLESS P2P WEBRTC ROOM (ZERO KEYS, ZERO BACKEND)
// =========================================================================
function connectPeerRoom(roomCode) {
  if (p2pRoom) {
    try { p2pRoom.leave(); } catch (_) {}
  }

  p2pRoom = joinRoom({ appId: "near-dear-map-live-v1" }, roomCode);
  const [broadcastLoc, onReceiveLoc] = p2pRoom.makeAction("loc");
  const [broadcastHistory, onReceiveHistory] = p2pRoom.makeAction("hist");

  sendLocation = broadcastLoc;
  sendBufferBatch = broadcastHistory;

  p2pRoom.onPeerJoin((peerId) => {
    showToast("A companion joined the room");
    if (latestOwnPoint) sendLocation(latestOwnPoint, peerId);
    if (offlineBuffer.length > 0) flushOfflineBuffer();
  });

  p2pRoom.onPeerLeave((peerId) => {
    if (liveMembers[peerId]) {
      showToast(`${liveMembers[peerId].name} went offline`);
      delete liveMembers[peerId];
      renderFriendsList();
    }
  });

  onReceiveLoc((member, peerId) => {
    liveMembers[peerId] = member;
    upsertMapPin(member);
    renderFriendsList();

    const { station, distanceMeters } = findNearestStation(member.lat, member.lng);
    const alertKey = `${member.userId}_${station.code}`;
    if (distanceMeters <= 500 && !window[alertKey]) {
      window[alertKey] = true;
      triggerArrivalAlert(member.name, station, member.mode);
    }
  });

  onReceiveHistory((points) => {
    if (!Array.isArray(points) || points.length === 0) return;
    eodLogs.push(...points);
    eodLogs.sort((a, b) => a.timestamp - b.timestamp);
    localStorage.setItem(LOGS_KEY, JSON.stringify(eodLogs));
    renderTimeline();
    showToast(`Synced ${points.length} offline route points`);
  });
}

// =========================================================================
// 6. REAL GPS TRACKING + OFFLINE BUFFERING
// =========================================================================
async function requestWakeLock() {
  try {
    if ("wakeLock" in navigator) {
      wakeLock = await navigator.wakeLock.request("screen");
    }
  } catch (_) {}
}

function updateNetworkUI() {
  const online = navigator.onLine;
  const badge = document.getElementById("netBadge");
  badge.className = `status-chip ${online ? "online" : "offline"}`;
  badge.querySelector(".net-text").textContent = online ? "Connected" : `Offline (${offlineBuffer.length})`;
  document.getElementById("teleBuffer").textContent = `${offlineBuffer.length} pts`;
}

window.addEventListener("online", () => {
  updateNetworkUI();
  flushOfflineBuffer();
  showToast("Connection restored — syncing offline log");
});

window.addEventListener("offline", () => {
  updateNetworkUI();
  showToast("Offline mode active — buffering GPS locally");
});

function flushOfflineBuffer() {
  if (!sendBufferBatch || offlineBuffer.length === 0 || !navigator.onLine) return;
  sendBufferBatch(offlineBuffer);
  offlineBuffer = [];
  localStorage.setItem(BUFFER_KEY, JSON.stringify(offlineBuffer));
  updateNetworkUI();
}

function handleNewCoordinates(lat, lng, speedMs) {
  if (!session) return;
  const speedKmh = speedMs && speedMs > 0 ? Math.round(speedMs * 3.6) : 0;

  const { station: nearest, distanceMeters: minDist } = findNearestStation(lat, lng);
  const activeMode = detectTravelMode(session.mode, speedKmh, minDist);
  const modeName = MODE_LABELS[activeMode] || "Auto";

  document.getElementById("teleMode").textContent = modeName;
  document.getElementById("teleSpeed").textContent = `${speedKmh} km/h`;
  document.getElementById("teleStation").textContent = `${nearest.code} (${(minDist / 1000).toFixed(1)} km)`;

  if (minDist <= 500 && lastAnnouncedStation !== nearest.code) {
    lastAnnouncedStation = nearest.code;
    triggerArrivalAlert(session.name, nearest, activeMode);
  }

  const point = {
    userId: session.userId,
    name: session.name,
    vehicle: session.vehicle || "",
    mode: activeMode,
    lat,
    lng,
    speedKmh,
    nearestStation: `${nearest.name} (${nearest.code})`,
    timestamp: Date.now()
  };

  latestOwnPoint = point;
  liveMembers["self"] = point;

  eodLogs.push(point);
  localStorage.setItem(LOGS_KEY, JSON.stringify(eodLogs));
  renderTimeline();
  renderFriendsList();
  upsertMapPin(point);

  if (sendLocation && navigator.onLine) {
    sendLocation(point);
    if (offlineBuffer.length > 0) flushOfflineBuffer();
  } else {
    offlineBuffer.push(point);
    localStorage.setItem(BUFFER_KEY, JSON.stringify(offlineBuffer));
    updateNetworkUI();
  }
}

function upsertMapPin(member) {
  const modeName = MODE_LABELS[member.mode] || "Train";
  const html = `<div class="vehicle-pin"><span>${member.name}</span><span class="pin-tag">${modeName} &bull; ${member.speedKmh} km/h</span></div>`;

  const customIcon = L.divIcon({
    className: "",
    html,
    iconSize: [160, 32],
    iconAnchor: [80, 16]
  });

  if (friendMarkers[member.userId]) {
    friendMarkers[member.userId].setLatLng([member.lat, member.lng]);
    friendMarkers[member.userId].setIcon(customIcon);
  } else {
    friendMarkers[member.userId] = L.marker([member.lat, member.lng], { icon: customIcon })
      .addTo(map)
      .bindPopup(`<strong>${member.name}</strong> (${modeName})<br/>${member.vehicle || "Live GPS"}<br/>Near: ${member.nearestStation}`);
  }
}

function renderFriendsList() {
  const listEl = document.getElementById("friendsList");
  const members = Object.values(liveMembers);
  document.getElementById("navFriendCount").textContent = members.length;

  if (members.length === 0) {
    listEl.innerHTML = `<div class="empty-msg">Waiting for companions to join room ${session?.room || ""}.</div>`;
    return;
  }

  listEl.innerHTML = "";
  members.forEach(member => {
    const modeName = MODE_LABELS[member.mode] || "Train";
    const isSelf = session && member.userId === session.userId;
    const card = document.createElement("div");
    card.className = "list-card friend-row";
    card.innerHTML = `
      <div>
        <strong>${member.name} ${isSelf ? "(You)" : ""}</strong> ${member.vehicle ? `&middot; ${member.vehicle}` : ""}
        <div class="meta-line">Near ${member.nearestStation} &bull; ${member.speedKmh} km/h</div>
      </div>
      <span class="mode-pill">${modeName}</span>
    `;
    card.onclick = () => map.setView([member.lat, member.lng], 15);
    listEl.appendChild(card);
  });
}

// =========================================================================
// 7. PERSISTENT CONNECT & MANUAL-ONLY DISCONNECT HANDLERS
// =========================================================================
function copyInviteLink() {
  if (!session) return;
  const inviteUrl = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(session.room)}`;
  navigator.clipboard.writeText(inviteUrl);
  showToast(`Invite link copied for ${session.room}`);
}

function startTrackingSession() {
  if (!session) return;
  document.getElementById("setupCard").classList.add("hidden");
  document.getElementById("activeCard").classList.remove("hidden");
  document.getElementById("btnHeaderInvite").classList.remove("hidden");
  document.getElementById("activeRoomCode").textContent = session.room;

  document.querySelectorAll("#liveModeSwitcher .seg-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.mode === session.mode);
  });

  if ("Notification" in window && Notification.permission === "default") {
    Notification.requestPermission();
  }
  requestWakeLock();
  connectPeerRoom(session.room);

  if ("geolocation" in navigator) {
    watchId = navigator.geolocation.watchPosition(
      (pos) => handleNewCoordinates(pos.coords.latitude, pos.coords.longitude, pos.coords.speed),
      (err) => showToast(`Location notice: ${err.message}`),
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
    );
  }
}

document.getElementById("btnGenRoom").onclick = () => {
  const code = "ND-" + Math.random().toString(36).substring(2, 7).toUpperCase();
  document.getElementById("inputRoom").value = code;
};

document.querySelectorAll("#modeSelector .seg-btn").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll("#modeSelector .seg-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    selectedMode = btn.dataset.mode;
  };
});

document.querySelectorAll("#liveModeSwitcher .seg-btn").forEach(btn => {
  btn.onclick = () => {
    if (!session) return;
    session.mode = btn.dataset.mode;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    document.querySelectorAll("#liveModeSwitcher .seg-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    showToast(`Travel mode set to ${MODE_LABELS[session.mode]}`);
  };
});

document.getElementById("btnConnect").onclick = () => {
  const name = document.getElementById("inputName").value.trim() || "Traveler";
  const room = document.getElementById("inputRoom").value.trim().toUpperCase() || "ND-LIVE-01";
  const vehicle = document.getElementById("inputVehicle").value.trim();

  session = {
    userId: "user_" + Math.random().toString(36).substring(2, 9),
    name,
    room,
    mode: selectedMode,
    vehicle,
    connectedAt: Date.now()
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  startTrackingSession();
};

document.getElementById("btnDisconnect").onclick = () => {
  if (!confirm("End live location sharing and disconnect from this room?")) return;
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  if (wakeLock) wakeLock.release();
  if (p2pRoom) {
    try { p2pRoom.leave(); } catch (_) {}
    p2pRoom = null;
  }
  localStorage.removeItem(STORAGE_KEY);
  session = null;
  document.getElementById("activeCard").classList.add("hidden");
  document.getElementById("btnHeaderInvite").classList.add("hidden");
  document.getElementById("setupCard").classList.remove("hidden");
  showToast("Disconnected");
};

document.getElementById("btnCopyRoom").onclick = copyInviteLink;
document.getElementById("btnHeaderInvite").onclick = copyInviteLink;

document.getElementById("btnCenterMe").onclick = () => {
  if (session && friendMarkers[session.userId]) {
    map.setView(friendMarkers[session.userId].getLatLng(), 15);
  }
};

// =========================================================================
// 8. END-OF-DAY TIMELINE, ROUTE SCRUBBER & JSON EXPORT
// =========================================================================
function renderTimeline() {
  const list = document.getElementById("timelineList");
  const scrubber = document.getElementById("dayScrubber");
  if (eodLogs.length === 0) return;

  scrubber.max = eodLogs.length - 1;
  scrubber.value = eodLogs.length - 1;

  const coords = eodLogs.map(p => [p.lat, p.lng]);
  if (eodPolyline) map.removeLayer(eodPolyline);
  eodPolyline = L.polyline(coords, { color: "#1D4ED8", weight: 4, opacity: 0.75 }).addTo(map);

  list.innerHTML = "";
  [...eodLogs].reverse().slice(0, 40).forEach(pt => {
    const modeName = MODE_LABELS[pt.mode] || "Train";
    const div = document.createElement("div");
    div.className = "list-card";
    div.innerHTML = `
      <div class="section-row" style="margin-bottom:2px">
        <strong>${modeName} &bull; ${pt.speedKmh} km/h</strong>
        <span class="mono hint">${new Date(pt.timestamp).toLocaleTimeString()}</span>
      </div>
      <div class="meta-line">Near ${pt.nearestStation} (${pt.lat.toFixed(4)}, ${pt.lng.toFixed(4)})</div>
    `;
    list.appendChild(div);
  });
}

document.getElementById("dayScrubber").addEventListener("input", (e) => {
  const pt = eodLogs[Number(e.target.value)];
  if (!pt) return;
  document.getElementById("scrubberTime").textContent = new Date(pt.timestamp).toLocaleTimeString();
  if (scrubberMarker) map.removeLayer(scrubberMarker);
  scrubberMarker = L.circleMarker([pt.lat, pt.lng], {
    radius: 7, color: "#047857", fillColor: "#10B981", fillOpacity: 1
  }).addTo(map);
  map.setView([pt.lat, pt.lng], 14);
});

document.getElementById("btnExportJson").onclick = () => {
  const blob = new Blob([JSON.stringify(eodLogs, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `near-dear-timeline-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
};

document.querySelectorAll("[data-tab]").forEach(btn => {
  btn.onclick = () => {
    const target = btn.dataset.tab;
    document.querySelectorAll("[data-tab]").forEach(b => b.classList.toggle("active", b.dataset.tab === target));
    document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === `tab-${target}`));
  };
});

// Auto-fill room code if opened via ?room=CODE invite URL
const urlParams = new URLSearchParams(window.location.search);
const sharedRoom = urlParams.get("room");
if (sharedRoom && !session) {
  document.getElementById("inputRoom").value = sharedRoom.trim().toUpperCase();
}

// Boot sequence
updateNetworkUI();
renderVisibleStationGeofences();
loadAllIndiaStations();
renderTimeline();
if (session) startTrackingSession();
