/* geo3d — alpha 0.01
 * 1) пользователь выбирает bbox на 2D карте (MapLibre + OSM raster tiles)
 * 2) по кнопке данные (здания, дороги) тянутся из Overpass API
 * 3) здания экструдируются по высоте (height / building:levels), дороги — лентами
 * 4) рендер в изометрии через Three.js (ортокамера)
 * Рельеф в этой версии не подключён — плоская подложка (см. README, roadmap).
 */

const statusEl = document.getElementById("status");
const hintEl = document.getElementById("hint");
const buildBtn = document.getElementById("buildBtn");
const resetBtn = document.getElementById("resetBtn");
const loadingEl = document.getElementById("loading");
const sceneOverlay = document.getElementById("sceneOverlay");

function setStatus(text) { statusEl.textContent = text; }

/* ---------------------------------------------------------------------- */
/* 1. 2D карта и выбор области                                            */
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

let corner1 = null;
let corner2 = null;
const MAX_SIDE_M = 800; // ограничение alpha-версии, чтобы Overpass не задыхался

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

map.on("click", (e) => {
  if (!corner1 || (corner1 && corner2)) {
    corner1 = e.lngLat;
    corner2 = null;
    map.getSource("bbox").setData(emptyFC());
    hintEl.textContent = "Кликните второй раз, чтобы завершить область";
    buildBtn.disabled = true;
    return;
  }
  corner2 = e.lngLat;
  map.getSource("bbox").setData(rectFeature(corner1, corner2));

  const width = haversine(corner1.lat, corner1.lng, corner1.lat, corner2.lng);
  const height = haversine(corner1.lat, corner1.lng, corner2.lat, corner1.lng);

  if (width > MAX_SIDE_M || height > MAX_SIDE_M) {
    hintEl.textContent = `Область ${Math.round(width)}×${Math.round(height)} м — слишком большая для alpha (лимит ${MAX_SIDE_M} м). Выберите заново.`;
    buildBtn.disabled = true;
  } else {
    hintEl.textContent = `Область выбрана: ~${Math.round(width)}×${Math.round(height)} м`;
    buildBtn.disabled = false;
  }
});

map.on("mousemove", (e) => {
  if (corner1 && !corner2) {
    map.getSource("bbox").setData(rectFeature(corner1, e.lngLat));
  }
});

resetBtn.addEventListener("click", () => {
  corner1 = null; corner2 = null;
  map.getSource("bbox") && map.getSource("bbox").setData(emptyFC());
  hintEl.textContent = "Кликните дважды на карте, чтобы задать прямоугольную область (не больше ~700×700 м)";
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
/* 3. Three.js сцена                                                      */
/* ---------------------------------------------------------------------- */

const canvas = document.getElementById("three-canvas");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(window.devicePixelRatio);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0c0d12);

let camera, controls, groundMesh;
const cityGroup = new THREE.Group();
scene.add(cityGroup);

function initCamera(viewSize) {
  const aspect = canvas.clientWidth / canvas.clientHeight || 1;
  camera = new THREE.OrthographicCamera(
    -viewSize * aspect, viewSize * aspect, viewSize, -viewSize, -2000, 4000
  );
  // классический изометрический угол
  const dist = viewSize * 2.5;
  camera.position.set(dist, dist * 0.9, dist);
  camera.lookAt(0, 0, 0);

  controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0, 0);
  controls.enableDamping = true;
  controls.minZoom = 0.3;
  controls.maxZoom = 6;
  controls.maxPolarAngle = Math.PI / 2.05;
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

function addGround(sizeX, sizeZ) {
  const geo = new THREE.PlaneGeometry(sizeX * 1.4, sizeZ * 1.4);
  const mat = new THREE.MeshStandardMaterial({ color: 0x1c1f28, roughness: 1 });
  groundMesh = new THREE.Mesh(geo, mat);
  groundMesh.rotation.x = -Math.PI / 2;
  groundMesh.position.y = -0.05;
  cityGroup.add(groundMesh);
}

function addBuilding(footprint, height, tags) {
  // footprint: массив {x, yNorth} в локальных метрах, минимум 3 точки, замкнут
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
  cityGroup.add(mesh);

  const edges = new THREE.EdgesGeometry(geo, 25);
  const lineMat = new THREE.LineBasicMaterial({ color: 0x14161c, transparent: true, opacity: 0.35 });
  cityGroup.add(new THREE.LineSegments(edges, lineMat));
}

function addRoad(points, width) {
  if (points.length < 2) return;
  const positions = [];
  const indices = [];
  let vi = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    const dx = b.x - a.x, dz = -(b.yNorth) - (-(a.yNorth));
    const len = Math.hypot(dx, dz) || 1;
    const nx = -dz / len * (width / 2), nz = dx / len * (width / 2);
    const ax = a.x, az = -a.yNorth, bx = b.x, bz = -b.yNorth;

    positions.push(ax + nx, 0.03, az + nz);
    positions.push(ax - nx, 0.03, az - nz);
    positions.push(bx - nx, 0.03, bz - nz);
    positions.push(bx + nx, 0.03, bz + nz);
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
  const w = canvas.clientWidth, h = canvas.clientHeight;
  renderer.setSize(w, h, false);
  if (camera) {
    const aspect = w / h;
    const viewHeight = camera.top; // сохраняем текущий масштаб по Y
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
/* 4. Сборка сцены по данным Overpass                                     */
/* ---------------------------------------------------------------------- */

buildBtn.addEventListener("click", async () => {
  if (!corner1 || !corner2) return;
  const west = Math.min(corner1.lng, corner2.lng), east = Math.max(corner1.lng, corner2.lng);
  const south = Math.min(corner1.lat, corner2.lat), north = Math.max(corner1.lat, corner2.lat);
  const originLat = (south + north) / 2, originLon = (west + east) / 2;
  const project = makeProjector(originLat, originLon);

  loadingEl.classList.remove("hidden");
  sceneOverlay.classList.add("hidden");
  buildBtn.disabled = true;
  setStatus("Запрашиваю Overpass API…");

  try {
    const data = await fetchOverpass(south, west, north, east);
    setStatus(`Получено объектов: ${data.elements.length}. Строю сцену…`);

    clearCity();
    setupLights();

    const sizeX = haversine(originLat, west, originLat, east);
    const sizeZ = haversine(south, originLon, north, originLon);
    addGround(sizeX, sizeZ);

    let buildingsCount = 0, roadsCount = 0;
    for (const el of data.elements) {
      if (el.type !== "way" || !el.geometry) continue;
      const tags = el.tags || {};
      const pts = el.geometry.map(g => project(g.lon, g.lat));

      if (tags.building) {
        addBuilding(pts, buildingHeight(tags), tags);
        buildingsCount++;
      } else if (tags.highway) {
        addRoad(pts, roadWidth(tags));
        roadsCount++;
      }
    }

    const viewSize = Math.max(sizeX, sizeZ) / 2 * 1.15 || 100;
    initCamera(viewSize);
    resizeRenderer();

    setStatus(`Готово: зданий — ${buildingsCount}, дорог — ${roadsCount}`);
  } catch (err) {
    console.error(err);
    setStatus("Ошибка: " + err.message);
    sceneOverlay.classList.remove("hidden");
  } finally {
    loadingEl.classList.add("hidden");
    buildBtn.disabled = false;
  }
});
