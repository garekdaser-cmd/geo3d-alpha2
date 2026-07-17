/* geo3d — alpha 0.02
 * 1) пользователь тянет прямоугольник на 2D карте (MapLibre + OSM raster tiles)
 * 2) по кнопке тянутся: здания/дороги (Overpass API) + рельеф (открытые Terrarium DEM-тайлы)
 * 3) здания экструдируются по высоте и "ставятся" на рельеф по высоте в своей точке
 * 4) рендер в изометрии через Three.js (ортокамера + OrbitControls: крутить/зумить мышью)
 */

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const statusEl = document.getElementById("status");
const hintEl = document.getElementById("hint");
const buildBtn = document.getElementById("buildBtn");
const resetBtn = document.getElementById("resetBtn");
const loadingEl = document.getElementById("loading");
const sceneOverlay = document.getElementById("sceneOverlay");

function setStatus(text) { statusEl.textContent = text; }

/* ---------------------------------------------------------------------- */
/* 1. 2D карта: выбор области перетаскиванием                             */
/* ---------------------------------------------------------------------- */

const map = new maplibregl.Map({
  container: "map",
  style: {
    version: 8,
    sources: {
      osm: {
        type: "raster",
        tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
        tileSize: 256,
        attribution: "© OpenStreetMap contributors"
      }
    },
    layers: [{ id: "osm", type: "raster", source: "osm" }]
  },
  center: [37.6173, 55.7558],
  zoom: 15
});
map.addControl(new maplibregl.NavigationControl(), "top-right");

let startLngLat = null;
let endLngLat = null;
let isDrawing = false;
const MAX_SIDE_M = 800;

function emptyFC() { return { type: "FeatureCollection", features: [] }; }

function rectFeature(a, b) {
  const west = Math.min(a.lng, b.lng), east = Math.max(a.lng, b.lng);
  const south = Math.min(a.lat, b.lat), north = Math.max(a.lat, b.lat);
  return {
    type: "FeatureCollection",
    features: [{
      type: "Feature",
      properties: {},
      geometry: {
        type: "Polygon",
        coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]]
      }
    }]
  };
}

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad, dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

map.on("load", () => {
  map.addSource("bbox", { type: "geojson", data: emptyFC() });
  map.addLayer({
    id: "bbox-fill",
    type: "fill",
    source: "bbox",
    paint: { "fill-color": "#3d5afe", "fill-opacity": 0.15 }
  });
  map.addLayer({
    id: "bbox-line",
    type: "line",
    source: "bbox",
    paint: { "line-color": "#3d5afe", "line-width": 2 }
  });
});

map.on("mousedown", (e) => {
  isDrawing = true;
  startLngLat = e.lngLat;
  endLngLat = e.lngLat;
  map.dragPan.disable();
  map.getSource("bbox") && map.getSource("bbox").setData(emptyFC());
  buildBtn.disabled = true;
  hintEl.textContent = "Тяните, чтобы задать область…";
});

map.on("mousemove", (e) => {
  if (!isDrawing) return;
  endLngLat = e.lngLat;
  map.getSource("bbox").setData(rectFeature(startLngLat, endLngLat));
});

map.on("mouseup", () => {
  if (!isDrawing) return;
  isDrawing = false;
  map.dragPan.enable();
  if (!startLngLat || !endLngLat) return;

  const width = haversine(startLngLat.lat, startLngLat.lng, startLngLat.lat, endLngLat.lng);
  const height = haversine(startLngLat.lat, startLngLat.lng, endLngLat.lat, startLngLat.lng);

  if (width < 20 || height < 20) {
    hintEl.textContent = "Область слишком маленькая — потяните сильнее";
    buildBtn.disabled = true;
  } else if (width > MAX_SIDE_M || height > MAX_SIDE_M) {
    hintEl.textContent = `Область ${Math.round(width)}×${Math.round(height)} м — слишком большая для alpha (лимит ${MAX_SIDE_M} м). Потяните заново.`;
    buildBtn.disabled = true;
  } else {
    hintEl.textContent = `Область выбрана: ~${Math.round(width)}×${Math.round(height)} м`;
    buildBtn.disabled = false;
  }
});

resetBtn.addEventListener("click", () => {
  startLngLat = null; endLngLat = null; isDrawing = false;
  map.getSource("bbox") && map.getSource("bbox").setData(emptyFC());
  hintEl.textContent = "Перетащите прямоугольник на карте, чтобы задать область (не больше ~800×800 м)";
  buildBtn.disabled = true;
  setStatus("Готово");
});

/* ---------------------------------------------------------------------- */
/* 2. Overpass — здания и дороги в bbox                                   */
/* ---------------------------------------------------------------------- */

async function fetchOverpass(south, west, north, east) {
  const bbox = `${south},${west},${north},${east}`;
  const query = `[out:json][timeout:25];(way["building"](${bbox});way["highway"](${bbox}););out geom;`;
  const url = "https://overpass-api.de/api/interpreter";
  const resp = await fetch(url, { method: "POST", body: "data=" + encodeURIComponent(query) });
  if (!resp.ok) throw new Error("Overpass API вернул ошибку: " + resp.status);
  return resp.json();
}

function buildingHeight(tags) {
  if (tags.height) {
    const h = parseFloat(tags.height);
    if (!isNaN(h)) return h;
  }
  if (tags["building:levels"]) {
    const l = parseFloat(tags["building:levels"]);
    if (!isNaN(l)) return l * 3;
  }
  return 6;
}

const ROAD_WIDTH = {
  motorway: 12, trunk: 11, primary: 9, secondary: 7.5, tertiary: 6.5,
  residential: 5, service: 3, footway: 1.5, path: 1.2, cycleway: 1.5,
  unclassified: 4.5, living_street: 4.5
};
function roadWidth(tags) { return ROAD_WIDTH[tags.highway] || 4; }

/* Проекция lon/lat -> локальные метры относительно центра bbox */
function makeProjector(originLat, originLon) {
  const R = 6378137, toRad = Math.PI / 180;
  return (lon, lat) => {
    const x = (lon - originLon) * toRad * R * Math.cos(originLat * toRad);
    const yNorth = (lat - originLat) * toRad * R;
    return { x, yNorth };
  };
}

/* ---------------------------------------------------------------------- */
/* 2b. Рельеф — открытые Terrarium DEM-тайлы (AWS Open Data, без ключа)    */
/* ---------------------------------------------------------------------- */

function lonLatToTileFrac(lon, lat, zoom) {
  const n = Math.pow(2, zoom);
  const x = (lon + 180) / 360 * n;
  const latRad = lat * Math.PI / 180;
  const y = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n;
  return { x, y };
}

function loadTileImage(z, x, y) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Не удалось загрузить тайл рельефа ${z}/${x}/${y}`));
    img.src = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
  });
}

async function loadTerrain(south, west, north, east) {
  let range = null;
  for (let zoom = 15; zoom >= 12; zoom--) {
    const c1 = lonLatToTileFrac(west, north, zoom);
    const c2 = lonLatToTileFrac(east, south, zoom);
    const minTX = Math.floor(c1.x), maxTX = Math.floor(c2.x);
    const minTY = Math.floor(c1.y), maxTY = Math.floor(c2.y);
    const count = (maxTX - minTX + 1) * (maxTY - minTY + 1);
    if (count <= 9) { range = { zoom, minTX, maxTX, minTY, maxTY }; break; }
  }
  if (!range) throw new Error("область слишком велика для загрузки рельефа");

  const { zoom: z, minTX, maxTX, minTY, maxTY } = range;
  const tilesX = maxTX - minTX + 1, tilesY = maxTY - minTY + 1;
  const canvas = document.createElement("canvas");
  canvas.width = tilesX * 256;
  canvas.height = tilesY * 256;
  const ctx = canvas.getContext("2d");

  const loads = [];
  for (let ty = minTY; ty <= maxTY; ty++) {
    for (let tx = minTX; tx <= maxTX; tx++) {
      loads.push(loadTileImage(z, tx, ty).then(img => {
        ctx.drawImage(img, (tx - minTX) * 256, (ty - minTY) * 256);
      }));
    }
  }
  await Promise.all(loads);

  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;

  function decodeAt(px, py) {
    px = Math.min(Math.max(px, 0), canvas.width - 1);
    py = Math.min(Math.max(py, 0), canvas.height - 1);
    const idx = (py * canvas.width + px) * 4;
    // Terrarium: height = R*256 + G + B/256 - 32768
    return imgData[idx] * 256 + imgData[idx + 1] + imgData[idx + 2] / 256 - 32768;
  }

  function heightAt(lon, lat) {
    const frac = lonLatToTileFrac(lon, lat, z);
    const px = (frac.x - minTX) * 256;
    const py = (frac.y - minTY) * 256;
    const x0 = Math.floor(px), y0 = Math.floor(py);
    const dx = px - x0, dy = py - y0;
    const h00 = decodeAt(x0, y0), h10 = decodeAt(x0 + 1, y0);
    const h01 = decodeAt(x0, y0 + 1), h11 = decodeAt(x0 + 1, y0 + 1);
    return h00 * (1 - dx) * (1 - dy) + h10 * dx * (1 - dy) + h01 * (1 - dx) * dy + h11 * dx * dy;
  }

  return { heightAt };
}

/* ---------------------------------------------------------------------- */
/* 3. Three.js сцена                                                      */
/* ---------------------------------------------------------------------- */

const canvas3d = document.getElementById("three-canvas");
const renderer = new THREE.WebGLRenderer({ canvas: canvas3d, antialias: true, alpha: true });
renderer.setPixelRatio(window.devicePixelRatio);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0c0d12);

let camera, controls;
const cityGroup = new THREE.Group();
scene.add(cityGroup);

function initCamera(viewSize) {
  const aspect = canvas3d.clientWidth / canvas3d.clientHeight || 1;
  camera = new THREE.OrthographicCamera(
    -viewSize * aspect, viewSize * aspect, viewSize, -viewSize, -2000, 4000
  );
  const dist = viewSize * 2.5;
  camera.position.set(dist, dist * 0.9, dist);
  camera.lookAt(0, 0, 0);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0, 0);
  controls.enableDamping = true;
  controls.minZoom = 0.3;
  controls.maxZoom = 6;
  controls.maxPolarAngle = Math.PI / 2.05;
  controls.update();
}

function setupLights() {
  scene.children = scene.children.filter(c => c === cityGroup);
  const hemi = new THREE.HemisphereLight(0xbfd4ff, 0x30303a, 0.9);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xfff2d9, 1.1);
  sun.position.set(300, 500, 200);
  scene.add(sun);
}

function clearCity() {
  while (cityGroup.children.length) {
    const obj = cityGroup.children.pop();
    obj.geometry && obj.geometry.dispose();
    obj.material && obj.material.dispose();
  }
}

const BUILDING_COLORS = {
  residential: 0xb8b4ac, apartments: 0xb0aca4, house: 0xc4bfae,
  commercial: 0x9fb0c4, retail: 0xa8b8c8, industrial: 0x8f8f8f,
  default: 0xaaa89f
};

function buildTerrainGround(south, west, north, east, project, terrain, originHeight, segs = 40) {
  const positions = [];
  const indices = [];
  for (let j = 0; j <= segs; j++) {
    const lat = south + (north - south) * j / segs;
    for (let i = 0; i <= segs; i++) {
      const lon = west + (east - west) * i / segs;
      const p = project(lon, lat);
      const h = terrain ? (terrain.heightAt(lon, lat) - originHeight) : 0;
      positions.push(p.x, h, -p.yNorth);
    }
  }
  for (let j = 0; j < segs; j++) {
    for (let i = 0; i < segs; i++) {
      const a = j * (segs + 1) + i;
      const b = a + 1;
      const c = a + (segs + 1);
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({ color: 0x1c1f28, roughness: 1 });
  const mesh = new THREE.Mesh(geo, mat);
  cityGroup.add(mesh);
}

function addBuilding(footprint, height, tags, baseY) {
  if (footprint.length < 3) return;
  const shape = new THREE.Shape();
  shape.moveTo(footprint[0].x, footprint[0].yNorth);
  for (let i = 1; i < footprint.length; i++) shape.lineTo(footprint[i].x, footprint[i].yNorth);

  const geo = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false });
  geo.rotateX(-Math.PI / 2); // экструзия по Z становится высотой по Y

  const colorKey = tags.building && BUILDING_COLORS[tags.building] ? tags.building : "default";
  const mat = new THREE.MeshStandardMaterial({
    color: BUILDING_COLORS[colorKey],
    roughness: 0.85,
    metalness: 0.05
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.y = baseY;
  cityGroup.add(mesh);

  const edges = new THREE.EdgesGeometry(geo, 25);
  const lineMat = new THREE.LineBasicMaterial({ color: 0x14161c, transparent: true, opacity: 0.35 });
  const lines = new THREE.LineSegments(edges, lineMat);
  lines.position.y = baseY;
  cityGroup.add(lines);
}

function addRoad(points, width, elevations) {
  if (points.length < 2) return;
  const positions = [];
  const indices = [];
  let vi = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    const dx = b.x - a.x, dz = (-b.yNorth) - (-a.yNorth);
    const len = Math.hypot(dx, dz) || 1;
    const nx = -dz / len * (width / 2), nz = dx / len * (width / 2);
    const ax = a.x, az = -a.yNorth, bx = b.x, bz = -b.yNorth;
    const ya = elevations[i] + 0.08, yb = elevations[i + 1] + 0.08;

    positions.push(ax + nx, ya, az + nz);
    positions.push(ax - nx, ya, az - nz);
    positions.push(bx - nx, yb, bz - nz);
    positions.push(bx + nx, yb, bz + nz);
    indices.push(vi, vi + 1, vi + 2, vi, vi + 2, vi + 3);
    vi += 4;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({ color: 0x3a3d47, roughness: 1 });
  cityGroup.add(new THREE.Mesh(geo, mat));
}

function resizeRenderer() {
  const w = canvas3d.clientWidth, h = canvas3d.clientHeight;
  renderer.setSize(w, h, false);
  if (camera) {
    const aspect = w / h;
    const viewHeight = camera.top;
    camera.left = -viewHeight * aspect;
    camera.right = viewHeight * aspect;
    camera.updateProjectionMatrix();
  }
}
window.addEventListener("resize", resizeRenderer);

function animate() {
  requestAnimationFrame(animate);
  if (controls) controls.update();
  if (camera) renderer.render(scene, camera);
}
animate();

/* ---------------------------------------------------------------------- */
/* 4. Сборка сцены по данным Overpass + рельефу                           */
/* ---------------------------------------------------------------------- */

buildBtn.addEventListener("click", async () => {
  if (!startLngLat || !endLngLat) return;
  const west = Math.min(startLngLat.lng, endLngLat.lng), east = Math.max(startLngLat.lng, endLngLat.lng);
  const south = Math.min(startLngLat.lat, endLngLat.lat), north = Math.max(startLngLat.lat, endLngLat.lat);
  const originLat = (south + north) / 2, originLon = (west + east) / 2;
  const project = makeProjector(originLat, originLon);

  loadingEl.classList.remove("hidden");
  sceneOverlay.classList.add("hidden");
  buildBtn.disabled = true;
  setStatus("Запрашиваю здания/дороги и рельеф…");

  try {
    const [overpassData, terrain] = await Promise.all([
      fetchOverpass(south, west, north, east),
      loadTerrain(south, west, north, east).catch(err => {
        console.warn("Рельеф недоступен:", err.message);
        return null;
      })
    ]);

    setStatus(`Получено объектов: ${overpassData.elements.length}. Строю сцену…`);

    clearCity();
    setupLights();

    const originHeight = terrain ? terrain.heightAt(originLon, originLat) : 0;
    buildTerrainGround(south, west, north, east, project, terrain, originHeight);

    let buildingsCount = 0, roadsCount = 0;
    for (const el of overpassData.elements) {
      if (el.type !== "way" || !el.geometry) continue;
      const tags = el.tags || {};
      const pts = el.geometry.map(g => project(g.lon, g.lat));

      if (tags.building) {
        let clon = 0, clat = 0;
        for (const g of el.geometry) { clon += g.lon; clat += g.lat; }
        clon /= el.geometry.length; clat /= el.geometry.length;
        const baseY = terrain ? (terrain.heightAt(clon, clat) - originHeight) : 0;
        addBuilding(pts, buildingHeight(tags), tags, baseY);
        buildingsCount++;
      } else if (tags.highway) {
        const elevations = el.geometry.map(g => terrain ? (terrain.heightAt(g.lon, g.lat) - originHeight) : 0);
        addRoad(pts, roadWidth(tags), elevations);
        roadsCount++;
      }
    }

    const sizeX = haversine(originLat, west, originLat, east);
    const sizeZ = haversine(south, originLon, north, originLon);
    const viewSize = Math.max(sizeX, sizeZ) / 2 * 1.15 || 100;
    initCamera(viewSize);
    resizeRenderer();

    setStatus(`Готово: зданий — ${buildingsCount}, дорог — ${roadsCount}${terrain ? ", рельеф загружен" : ", рельеф недоступен (плоская подложка)"}`);
  } catch (err) {
    console.error(err);
    setStatus("Ошибка: " + err.message);
    sceneOverlay.classList.remove("hidden");
  } finally {
    loadingEl.classList.add("hidden");
    buildBtn.disabled = false;
  }
});
